import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SyncConnectionView, SyncPort } from '@tripatlas/core';

import {
  installSyncTriggers,
  SYNC_FOREGROUND_INTERVAL_MS,
  SYNC_LOCAL_CHANGE_DEBOUNCE_MS,
  type InstallSyncTriggersOptions,
} from '../src/syncTriggers.js';

const SIGNED_IN: SyncConnectionView = {
  phase: 'connected_signed_in',
  serverUrl: 'https://sync.example.test',
  instanceId: 'inst-1',
  protocolVersion: 1,
  mergeRulesVersion: 1,
  minClientVersion: '0.2.0',
  clientCompatible: true,
  account: { accountId: 'acc-1', displayName: '小明', email: 'm@example.test' },
  deviceCredential: { deviceId: 'dev-1', label: '手机', issuedAt: '2026-12-19T00:00:00.000Z', state: 'active' },
  requiresRelogin: false,
  failure: null,
};

type SyncNowImpl = () => Promise<unknown>;

interface SetupOptions {
  connection?: SyncConnectionView;
  intervalMs?: number;
  localChangeDebounceMs?: number;
  online?: boolean;
  isOnline?: () => Promise<boolean>;
  syncNow?: SyncNowImpl;
  subscribeLocalChange?: InstallSyncTriggersOptions['subscribeLocalChange'];
  subscribeAppState?: InstallSyncTriggersOptions['subscribeAppState'];
  onTrigger?: (reason: string) => void;
}

const disposers: Array<() => void> = [];

function setup(options: SetupOptions = {}) {
  const syncNow = vi.fn(options.syncNow ?? (async () => ({}) as never));
  const sync = {
    readConnection: vi.fn(async () => options.connection ?? SIGNED_IN),
    connect: vi.fn(async () => SIGNED_IN),
    syncNow,
  } as unknown as SyncPort;
  let online = options.online ?? true;
  const isOnline = vi.fn(options.isOnline ?? (async () => online));
  let onlineListener: ((value: boolean) => void) | null = null;
  let onlineUnsubscribed = false;
  const platform = {
    isOnline,
    subscribeOnline(listener: (value: boolean) => void) {
      onlineListener = listener;
      return () => {
        onlineUnsubscribed = true;
        onlineListener = null;
      };
    },
  } as never;
  let appStateListener: ((active: boolean) => void) | null = null;
  let appUnsubscribed = false;
  let localChangeListener: (() => void) | null = null;
  let localUnsubscribed = false;
  const subscribeLocalChange = vi.fn(options.subscribeLocalChange ?? ((listener: () => void) => {
    localChangeListener = listener;
    return () => {
      localUnsubscribed = true;
      localChangeListener = null;
    };
  }));
  const subscribeAppState = options.subscribeAppState ?? ((listener: (active: boolean) => void) => {
    appStateListener = listener;
    return () => {
      appUnsubscribed = true;
      appStateListener = null;
    };
  });
  const onTrigger = vi.fn(options.onTrigger ?? (() => undefined));
  const dispose = installSyncTriggers({
    sync,
    platform,
    subscribeLocalChange,
    subscribeAppState,
    onTrigger,
    intervalMs: options.intervalMs ?? SYNC_FOREGROUND_INTERVAL_MS,
    localChangeDebounceMs: options.localChangeDebounceMs ?? SYNC_LOCAL_CHANGE_DEBOUNCE_MS,
  });
  disposers.push(dispose);
  return {
    sync,
    syncNow,
    onTrigger,
    isOnline,
    subscribeLocalChange,
    setOnline(value: boolean) {
      online = value;
    },
    triggerNetwork(value: boolean) {
      onlineListener?.(value);
    },
    triggerApp(active: boolean) {
      appStateListener?.(active);
    },
    notifyLocalChange() {
      localChangeListener?.();
    },
    isUnsubscribed() {
      return { online: onlineUnsubscribed, app: appUnsubscribed, local: localUnsubscribed };
    },
    dispose,
  };
}

async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  vi.useRealTimers();
});

describe('移动端同步触发时机', () => {
  const unnegotiated = { ...SIGNED_IN, protocolVersion: null, mergeRulesVersion: null, minClientVersion: null, clientCompatible: false };

  it('离线启动后恢复网络，先恢复原地址的协议协商再同步；协商失败留待回前台重试', async () => {
    const h = setup({ connection: unnegotiated });
    vi.mocked(h.sync.connect).mockRejectedValueOnce(new Error('offline'));
    h.triggerNetwork(true);
    await flush();
    expect(h.sync.connect).toHaveBeenCalledWith(SIGNED_IN.serverUrl);
    expect(h.syncNow).not.toHaveBeenCalled();
    h.triggerApp(true);
    await flush();
    expect(h.sync.connect).toHaveBeenCalledTimes(2);
    expect(h.syncNow).toHaveBeenCalledWith({ reason: 'foreground' });
  });

  it('没有可用设备凭证、要求重新登录或已经协商出不兼容时不自动重连', async () => {
    for (const connection of [
      { ...unnegotiated, deviceCredential: null },
      { ...unnegotiated, requiresRelogin: true },
      { ...SIGNED_IN, clientCompatible: false },
      { ...unnegotiated, failure: { code: 'UNSUPPORTED_PROTOCOL_VERSION', message: '协议不兼容', retry: 'none' } },
    ] satisfies SyncConnectionView[]) {
      const h = setup({ connection });
      h.triggerNetwork(true);
      await flush();
      expect(h.sync.connect).not.toHaveBeenCalled();
      expect(h.syncNow).not.toHaveBeenCalled();
      h.dispose();
    }
  });

  it('重新协商后若已退出，不继续同步', async () => {
    const h = setup({ connection: unnegotiated });
    vi.mocked(h.sync.connect).mockResolvedValueOnce({ ...SIGNED_IN, phase: 'connected_signed_out', account: null, deviceCredential: null });
    h.triggerNetwork(true);
    await flush();
    expect(h.sync.connect).toHaveBeenCalledOnce();
    expect(h.syncNow).not.toHaveBeenCalled();
  });

  it('触发同步前先通知外部刷新（网络恢复/回前台）', async () => {
    const harness = setup();
    harness.triggerApp(true);
    await flush();
    expect(harness.onTrigger).toHaveBeenCalledWith('foreground');
    harness.triggerNetwork(true);
    await flush();
    expect(harness.onTrigger).toHaveBeenCalledWith('network');
    harness.triggerApp(false);
    await flush();
    expect(harness.onTrigger).toHaveBeenCalledWith('foreground');
  });

  it('回前台与网络恢复分别以 foreground/network 触发同步', async () => {
    const harness = setup();
    harness.triggerApp(true);
    await flush();
    expect(harness.syncNow).toHaveBeenCalledWith({ reason: 'foreground' });

    harness.triggerNetwork(true);
    await flush();
    expect(harness.syncNow).toHaveBeenCalledWith({ reason: 'network' });

    harness.triggerNetwork(false);
    harness.triggerApp(false);
    await flush();
    expect(harness.syncNow).toHaveBeenCalledTimes(2);
  });

  it('本地连续写入按去抖合并为一次 local-change 同步', async () => {
    const harness = setup({ localChangeDebounceMs: 2_500 });
    harness.notifyLocalChange();
    await vi.advanceTimersByTimeAsync(1_000);
    harness.notifyLocalChange();
    await vi.advanceTimersByTimeAsync(2_499);
    expect(harness.syncNow).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(harness.syncNow).toHaveBeenCalledTimes(1);
    expect(harness.syncNow).toHaveBeenCalledWith({ reason: 'local-change' });
  });

  it('应用在前台时按间隔定时同步，退后台停止，回前台恢复', async () => {
    const harness = setup({ intervalMs: 10_000, localChangeDebounceMs: 1_000 });
    await vi.advanceTimersByTimeAsync(10_000);
    await flush();
    expect(harness.syncNow).toHaveBeenCalledTimes(1);
    expect(harness.syncNow).toHaveBeenLastCalledWith({ reason: 'interval' });

    harness.triggerApp(false);
    harness.notifyLocalChange();
    await vi.advanceTimersByTimeAsync(30_000);
    await flush();
    expect(harness.syncNow).toHaveBeenCalledTimes(1);

    harness.triggerApp(true);
    await flush();
    expect(harness.syncNow).toHaveBeenLastCalledWith({ reason: 'foreground' });
    const afterForeground = harness.syncNow.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    await flush();
    expect(harness.syncNow).toHaveBeenLastCalledWith({ reason: 'interval' });
    expect(harness.syncNow.mock.calls.length).toBe(afterForeground + 1);
  });

  it('退后台会取消尚未触发的本地变更去抖', async () => {
    const harness = setup({ intervalMs: 60_000, localChangeDebounceMs: 1_000 });
    harness.notifyLocalChange();
    await vi.advanceTimersByTimeAsync(500);
    harness.triggerApp(false);
    await vi.advanceTimersByTimeAsync(5_000);
    await flush();
    expect(harness.syncNow).not.toHaveBeenCalled();
  });

  it('离线时本地变更、回前台与定时同步都跳过，网络恢复后触发同步', async () => {
    const harness = setup({ online: false, intervalMs: 5_000, localChangeDebounceMs: 1_000 });
    harness.notifyLocalChange();
    harness.triggerApp(true);
    harness.triggerNetwork(true);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(5_000);
    await flush();
    expect(harness.syncNow).not.toHaveBeenCalled();
    expect(harness.isOnline).toHaveBeenCalled();

    harness.setOnline(true);
    harness.triggerNetwork(true);
    await flush();
    expect(harness.syncNow).toHaveBeenCalledTimes(1);
    expect(harness.syncNow).toHaveBeenCalledWith({ reason: 'network' });
  });

  it('网络状态探测失败时不拦截触发，交给同步请求处理失败', async () => {
    const harness = setup({
      isOnline: async () => {
        throw new Error('network status unavailable');
      },
    });
    harness.triggerApp(true);
    await flush();
    expect(harness.syncNow).toHaveBeenCalledWith({ reason: 'foreground' });
  });

  it('同步进行期间产生的本地变更在本轮结束后补跑一次', async () => {
    let releaseFirst: (() => void) | null = null;
    let first = true;
    const harness = setup({
      localChangeDebounceMs: 1_000,
      syncNow: () => {
        if (!first) return Promise.resolve({});
        first = false;
        return new Promise((resolve) => {
          releaseFirst = () => resolve({});
        });
      },
    });
    harness.triggerApp(true);
    await flush();
    expect(harness.syncNow).toHaveBeenCalledTimes(1);

    harness.notifyLocalChange();
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    expect(harness.syncNow).toHaveBeenCalledTimes(1);

    releaseFirst?.();
    await flush();
    expect(harness.syncNow).toHaveBeenCalledTimes(2);
    expect(harness.syncNow).toHaveBeenLastCalledWith({ reason: 'local-change' });
  });

  it('未连接、需要重新登录、协议不兼容或已释放时不触发同步', async () => {
    const disconnected = setup({ connection: { ...SIGNED_IN, phase: 'disconnected' } });
    disconnected.triggerApp(true);
    disconnected.triggerNetwork(true);
    await flush();
    expect(disconnected.syncNow).not.toHaveBeenCalled();

    const relogin = setup({ connection: { ...SIGNED_IN, requiresRelogin: true } });
    relogin.triggerApp(true);
    await flush();
    expect(relogin.syncNow).not.toHaveBeenCalled();

    const incompatible = setup({ connection: { ...SIGNED_IN, clientCompatible: false } });
    incompatible.triggerNetwork(true);
    await flush();
    expect(incompatible.syncNow).not.toHaveBeenCalled();

    const active = setup();
    active.dispose();
    active.triggerApp(true);
    active.triggerNetwork(true);
    await flush();
    expect(active.syncNow).not.toHaveBeenCalled();
  });

  it('释放后清理定时器、去抖与全部订阅', async () => {
    const harness = setup({ intervalMs: 1_000, localChangeDebounceMs: 500 });
    harness.notifyLocalChange();
    harness.dispose();
    expect(harness.isUnsubscribed()).toEqual({ online: true, app: true, local: true });
    await vi.advanceTimersByTimeAsync(10_000);
    await flush();
    expect(harness.syncNow).not.toHaveBeenCalled();
  });

  it('没有同步端口时不注册任何触发', () => {
    const subscribeAppState = vi.fn(() => () => {});
    const subscribeLocalChange = vi.fn(() => () => {});
    const dispose = installSyncTriggers({ subscribeAppState, subscribeLocalChange });
    expect(subscribeAppState).not.toHaveBeenCalled();
    expect(subscribeLocalChange).not.toHaveBeenCalled();
    expect(() => dispose()).not.toThrow();
  });
});
