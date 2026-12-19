import { describe, expect, it, vi } from 'vitest';
import type { SyncConnectionView, SyncPort } from '@tripatlas/core';

import { installSyncTriggers } from '../src/syncTriggers.js';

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

function setup(connection: SyncConnectionView) {
  const syncNow = vi.fn(async () => ({}) as never);
  const sync = {
    readConnection: vi.fn(async () => connection),
    syncNow,
  } as unknown as SyncPort;
  let onlineListener: ((value: boolean) => void) | null = null;
  const platform = {
    subscribeOnline(listener: (value: boolean) => void) {
      onlineListener = listener;
      return () => {
        onlineListener = null;
      };
    },
  } as never;
  let appStateListener: ((active: boolean) => void) | null = null;
  const dispose = installSyncTriggers({
    sync,
    platform,
    subscribeAppState(listener) {
      appStateListener = listener;
      return () => {
        appStateListener = null;
      };
    },
  });
  return {
    sync,
    syncNow,
    triggerNetwork(online: boolean) {
      onlineListener?.(online);
    },
    triggerApp(active: boolean) {
      appStateListener?.(active);
    },
    dispose,
  };
}

describe('移动端同步触发时机', () => {
  it('回前台与网络恢复分别以 foreground/network 触发同步，且无定时器', async () => {
    const harness = setup(SIGNED_IN);
    harness.triggerApp(true);
    await vi.waitFor(() => expect(harness.syncNow).toHaveBeenCalledWith({ reason: 'foreground' }));
    harness.triggerNetwork(true);
    await vi.waitFor(() => expect(harness.syncNow).toHaveBeenCalledWith({ reason: 'network' }));

    harness.triggerNetwork(false);
    harness.triggerApp(false);
    await Promise.resolve();
    expect(harness.syncNow).toHaveBeenCalledTimes(2);
  });

  it('未连接、需要重新登录、协议不兼容或已释放时不触发网络同步', async () => {
    const disconnected = setup({ ...SIGNED_IN, phase: 'disconnected' });
    disconnected.triggerApp(true);
    disconnected.triggerNetwork(true);
    await Promise.resolve();
    expect(disconnected.syncNow).not.toHaveBeenCalled();

    const relogin = setup({ ...SIGNED_IN, requiresRelogin: true });
    relogin.triggerApp(true);
    await Promise.resolve();
    expect(relogin.syncNow).not.toHaveBeenCalled();

    const incompatible = setup({ ...SIGNED_IN, clientCompatible: false });
    incompatible.triggerNetwork(true);
    await Promise.resolve();
    expect(incompatible.syncNow).not.toHaveBeenCalled();

    const active = setup(SIGNED_IN);
    active.dispose();
    active.triggerApp(true);
    active.triggerNetwork(true);
    await Promise.resolve();
    expect(active.syncNow).not.toHaveBeenCalled();
  });

  it('没有同步端口时不注册任何触发', () => {
    const subscribeAppState = vi.fn(() => () => {});
    const dispose = installSyncTriggers({ subscribeAppState });
    expect(subscribeAppState).not.toHaveBeenCalled();
    expect(() => dispose()).not.toThrow();
  });
});
