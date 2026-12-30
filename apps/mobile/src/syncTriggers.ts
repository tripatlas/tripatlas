import { App as CapacitorApp } from '@capacitor/app';
import type { PlatformAdapter, SyncPort } from '@tripatlas/core';

/** 前台定时同步间隔：仅应用在前台时运行，退后台立即停止。 */
export const SYNC_FOREGROUND_INTERVAL_MS = 60_000;
/** 本地可同步写入后的去抖时长：连续写入合并为一次同步。 */
export const SYNC_LOCAL_CHANGE_DEBOUNCE_MS = 2_500;

type AutoSyncReason = 'foreground' | 'network' | 'local-change' | 'interval';

export interface InstallSyncTriggersOptions {
  readonly sync?: SyncPort;
  readonly platform?: PlatformAdapter;
  /** 本地可同步写入提交后的通知订阅，由宿主组合根注入。 */
  readonly subscribeLocalChange?: (listener: () => void) => () => void;
  /** 测试注入：订阅应用前后台切换；默认走 Capacitor App。 */
  readonly subscribeAppState?: (listener: (isActive: boolean) => void) => () => void;
  /** 任一触发时机（前台/网络恢复/本地变更/定时）到达时回调，用于刷新运行时能力与会话。 */
  readonly onTrigger?: (reason: AutoSyncReason) => void;
  /** 前台定时同步间隔（毫秒）；<=0 关闭定时同步。 */
  readonly intervalMs?: number;
  /** 本地写入去抖时长（毫秒）。 */
  readonly localChangeDebounceMs?: number;
}

function defaultSubscribeAppState(listener: (isActive: boolean) => void): () => void {
  let disposed = false;
  let remove: (() => Promise<void> | void) | null = null;
  void CapacitorApp.addListener('appStateChange', (state) => {
    listener(state.isActive);
  })
    .then((handle) => {
      const cleanup = () => handle.remove();
      if (disposed) void cleanup();
      else remove = cleanup;
    })
    .catch(() => {
      // 原生插件不可用（如浏览器预览）时不注册前台触发，不影响手动同步。
    });
  return () => {
    disposed = true;
    void remove?.();
  };
}

/**
 * 同步触发时机：回前台、网络恢复、本地可同步写入去抖后，以及应用在前台时的定时同步。
 *
 * - 只在已连接并登录、协议兼容且在线时触发，未连接/退出/待重登/离线不会发同步请求；
 * - 离线期间的本地变更留待网络恢复或下一次前台触发推进，不排队补发；
 * - 不做常驻后台同步：退后台立即停止定时同步与待触发的本地变更去抖；
 * - 同步请求串行执行；同步进行期间产生的本地变更会在本轮结束后补跑一次；
 * - 网络状态只经 PlatformAdapter，不直接访问浏览器或原生网络 API。
 */
export function installSyncTriggers(options: InstallSyncTriggersOptions): () => void {
  const { sync, platform } = options;
  if (!sync) return () => {};
  const activeSync = sync;

  const intervalMs = options.intervalMs ?? SYNC_FOREGROUND_INTERVAL_MS;
  const debounceMs = options.localChangeDebounceMs ?? SYNC_LOCAL_CHANGE_DEBOUNCE_MS;
  let disposed = false;
  let appActive = true;
  let intervalTimer: ReturnType<typeof setInterval> | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<void> | null = null;
  let pendingLocalChange = false;

  const canAutoSync = (): boolean => !disposed && appActive;

  async function probeOnline(): Promise<boolean> {
    if (!platform || typeof platform.isOnline !== 'function') return true;
    try {
      return await platform.isOnline();
    } catch {
      // 网络状态探测失败时不拦截触发，交给同步请求的失败状态与下一次触发处理。
      return true;
    }
  }

  async function runSync(reason: AutoSyncReason): Promise<void> {
    if (!canAutoSync()) return;
    try {
      if (!(await probeOnline())) return;
      if (!canAutoSync()) return;
      let connection = await activeSync.readConnection();
      // 离线冷启动可能只恢复了地址和设备凭证。经 connect 同时恢复传输地址与协议，
      // 不重试明确拒绝的版本，也不在每次本地写入时发起协商。
      if (
        canAutoSync() && reason !== 'local-change' &&
        connection.phase === 'connected_signed_in' && !connection.requiresRelogin &&
        connection.deviceCredential?.state === 'active' && connection.serverUrl &&
        !connection.clientCompatible && connection.protocolVersion === null && !connection.failure
      ) {
        connection = await activeSync.connect(connection.serverUrl);
      }
      if (
        !canAutoSync() ||
        connection.phase !== 'connected_signed_in' ||
        connection.requiresRelogin ||
        !connection.clientCompatible
      ) {
        return;
      }
      await activeSync.syncNow({ reason });
    } catch {
      // 同步失败由同步状态与错误提示呈现；等下一次触发或前台定时同步继续推进。
    }
  }

  function trigger(reason: AutoSyncReason): Promise<void> {
    try {
      options.onTrigger?.(reason);
    } catch {
      // 回调仅用于辅助刷新，不影响同步触发主流程。
    }
    if (!canAutoSync()) {
      if (reason === 'local-change') pendingLocalChange = false;
      return Promise.resolve();
    }
    if (running) {
      if (reason === 'local-change') pendingLocalChange = true;
      return running;
    }
    const task = (async () => {
      try {
        let next: AutoSyncReason | null = reason;
        while (next && canAutoSync()) {
          await runSync(next);
          if (pendingLocalChange && canAutoSync()) {
            pendingLocalChange = false;
            next = 'local-change';
          } else {
            next = null;
          }
        }
      } finally {
        running = null;
        if (!canAutoSync()) {
          pendingLocalChange = false;
        } else if (pendingLocalChange) {
          pendingLocalChange = false;
          void trigger('local-change');
        }
      }
    })();
    running = task;
    return task;
  }

  function clearDebounce(): void {
    if (debounceTimer === null) return;
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }

  function scheduleLocalChange(): void {
    if (!canAutoSync()) return;
    clearDebounce();
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (canAutoSync()) void trigger('local-change');
    }, Math.max(0, debounceMs));
  }

  function stopInterval(): void {
    if (intervalTimer === null) return;
    clearInterval(intervalTimer);
    intervalTimer = null;
  }

  function startInterval(): void {
    stopInterval();
    if (!canAutoSync() || intervalMs <= 0) return;
    intervalTimer = setInterval(() => {
      void trigger('interval');
    }, intervalMs);
  }

  const unsubscribeOnline = platform?.subscribeOnline?.((online) => {
    if (online) void trigger('network');
  });
  const unsubscribeLocalChange = options.subscribeLocalChange?.(() => {
    scheduleLocalChange();
  });
  const unsubscribeAppState = (options.subscribeAppState ?? defaultSubscribeAppState)((isActive) => {
    if (disposed) return;
    if (!isActive) {
      appActive = false;
      stopInterval();
      clearDebounce();
      pendingLocalChange = false;
      return;
    }
    appActive = true;
    clearDebounce();
    startInterval();
    void trigger('foreground');
  });
  startInterval();

  return () => {
    disposed = true;
    appActive = false;
    pendingLocalChange = false;
    stopInterval();
    clearDebounce();
    unsubscribeOnline?.();
    unsubscribeLocalChange?.();
    unsubscribeAppState();
  };
}
