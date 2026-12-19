import { App as CapacitorApp } from '@capacitor/app';
import type { PlatformAdapter, SyncPort } from '@tripatlas/core';

export interface InstallSyncTriggersOptions {
  readonly sync?: SyncPort;
  readonly platform?: PlatformAdapter;
  /** 测试注入：订阅应用前后台切换；默认走 Capacitor App。 */
  readonly subscribeAppState?: (listener: (isActive: boolean) => void) => () => void;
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
 * 同步触发时机：回到前台与网络恢复。
 *
 * - 只在已连接并登录、协议兼容时触发，未连接/退出/待重登不会发同步请求；
 * - 不做常驻后台同步，不注册定时器；退避状态仍由手动同步或下一次触发推进；
 * - 网络状态只经 PlatformAdapter，不直接访问浏览器或原生网络 API。
 */
export function installSyncTriggers(options: InstallSyncTriggersOptions): () => void {
  const { sync, platform } = options;
  if (!sync) return () => {};
  let disposed = false;

  const trigger = async (reason: 'foreground' | 'network'): Promise<void> => {
    if (disposed) return;
    try {
      const connection = await sync.readConnection();
      if (
        disposed ||
        connection.phase !== 'connected_signed_in' ||
        connection.requiresRelogin ||
        !connection.clientCompatible
      ) {
        return;
      }
      await sync.syncNow({ reason });
    } catch {
      // 触发失败由同步状态与错误提示呈现，不在此处弹窗或自动重试。
    }
  };

  const unsubscribeOnline = platform?.subscribeOnline?.((online) => {
    if (online) void trigger('network');
  });
  const unsubscribeAppState = (options.subscribeAppState ?? defaultSubscribeAppState)((isActive) => {
    if (isActive) void trigger('foreground');
  });

  return () => {
    disposed = true;
    unsubscribeOnline?.();
    unsubscribeAppState();
  };
}
