import { describe, expect, it } from 'vitest';
import type { SyncCredentialScope } from '@tripatlas/core';

import type { NativeSecretStore } from '../src/adapters/secureStore.js';
import { createMobileSyncCredentialStore } from '../src/adapters/syncCredentialStore.js';

class MemorySecretStore implements NativeSecretStore {
  readonly data = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.data.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<void> {
    this.data.set(key, value);
  }

  async remove(key: string): Promise<void> {
    this.data.delete(key);
  }

  async listKeys(): Promise<string[]> {
    return [...this.data.keys()];
  }
}

const SCOPE_A: SyncCredentialScope = { instanceId: 'inst-1', accountId: 'acc-a' };
const SCOPE_B: SyncCredentialScope = { instanceId: 'inst-1', accountId: 'acc-b' };

describe('移动端同步凭证存储', () => {
  it('按实例与账号隔离读写设备凭证与会话，并使用 sync: 命名空间', async () => {
    const store = new MemorySecretStore();
    const credentials = createMobileSyncCredentialStore(store);

    await credentials.write({
      scope: SCOPE_A,
      deviceId: 'dev-1',
      token: 'dev-token-a',
      label: '我的手机',
      issuedAt: '2026-12-19T00:00:00.000Z',
      state: 'active',
    });
    await credentials.writeSession({
      scope: SCOPE_A,
      sessionToken: 'sess-token-a',
      accountId: 'acc-a',
      issuedAt: '2026-12-19T00:00:00.000Z',
    });
    await credentials.write({
      scope: SCOPE_B,
      deviceId: 'dev-2',
      token: 'dev-token-b',
      label: '备用机',
      issuedAt: '2026-12-19T00:00:01.000Z',
      state: 'active',
    });

    expect(await credentials.read(SCOPE_A)).toMatchObject({ scope: SCOPE_A, deviceId: 'dev-1', token: 'dev-token-a' });
    expect(await credentials.read(SCOPE_B)).toMatchObject({ scope: SCOPE_B, deviceId: 'dev-2', token: 'dev-token-b' });
    expect(await credentials.readSession(SCOPE_A)).toMatchObject({ sessionToken: 'sess-token-a', accountId: 'acc-a' });
    expect(await credentials.readSession(SCOPE_B)).toBeNull();
    expect([...store.data.keys()].sort()).toEqual([
      'sync:inst-1:acc-a:device',
      'sync:inst-1:acc-a:session',
      'sync:inst-1:acc-b:device',
    ]);
  });

  it('标记撤销后保留记录、不再解析为活动设备凭证', async () => {
    const store = new MemorySecretStore();
    const credentials = createMobileSyncCredentialStore(store);
    await credentials.write({
      scope: SCOPE_A,
      deviceId: 'dev-1',
      token: 'dev-token-a',
      label: '我的手机',
      issuedAt: '2026-12-19T00:00:00.000Z',
      state: 'active',
    });

    await credentials.markRevoked({ scope: SCOPE_A, revokedAt: '2026-12-19T01:00:00.000Z' });

    const record = await credentials.read(SCOPE_A);
    expect(record).toMatchObject({ state: 'revoked', revokedAt: '2026-12-19T01:00:00.000Z', token: 'dev-token-a' });
    expect(await credentials.readActiveDeviceToken('inst-1')).toBeNull();
  });

  it('解析当前实例最近签发的活动设备凭证以附加 auth=device 请求头', async () => {
    const store = new MemorySecretStore();
    const credentials = createMobileSyncCredentialStore(store);
    await credentials.write({
      scope: { instanceId: 'inst-1', accountId: 'acc-old' },
      deviceId: 'dev-old',
      token: 'token-old',
      label: '旧设备',
      issuedAt: '2026-12-18T00:00:00.000Z',
      state: 'active',
    });
    await credentials.write({
      scope: SCOPE_A,
      deviceId: 'dev-1',
      token: 'token-new',
      label: '当前设备',
      issuedAt: '2026-12-19T00:00:00.000Z',
      state: 'active',
    });
    await credentials.write({
      scope: { instanceId: 'inst-2', accountId: 'acc-x' },
      deviceId: 'dev-x',
      token: 'token-other-instance',
      label: '其他实例',
      issuedAt: '2026-12-19T02:00:00.000Z',
      state: 'active',
    });

    expect(await credentials.readActiveDeviceToken('inst-1')).toBe('token-new');
    expect(await credentials.readActiveDeviceToken('inst-2')).toBe('token-other-instance');
    expect(await credentials.readActiveDeviceToken('missing')).toBeNull();
  });

  it('多本地空间使用独立凭证命名空间与活动凭证扫描', async () => {
    const store = new MemorySecretStore();
    const credentials = createMobileSyncCredentialStore(store);
    const scopeDefault = { instanceId: 'inst-1', accountId: 'acc-a' };
    const scopeSpaceA = { instanceId: 'inst-1', accountId: 'acc-a', spaceId: 'space_a' };
    const scopeSpaceB = { instanceId: 'inst-1', accountId: 'acc-a', spaceId: 'space_b' };
    await credentials.write({
      scope: scopeSpaceA,
      deviceId: 'dev-a',
      token: 'token-space-a',
      label: '空间 A',
      issuedAt: '2026-12-19T00:00:00.000Z',
      state: 'active',
    });
    await credentials.write({
      scope: scopeSpaceB,
      deviceId: 'dev-b',
      token: 'token-space-b',
      label: '空间 B',
      issuedAt: '2026-12-20T00:00:00.000Z',
      state: 'active',
    });
    await credentials.write({
      scope: scopeDefault,
      deviceId: 'dev-default',
      token: 'token-default',
      label: '默认空间',
      issuedAt: '2026-12-21T00:00:00.000Z',
      state: 'active',
    });

    expect([...store.data.keys()].sort()).toEqual([
      'sync:inst-1:acc-a:device',
      'sync:inst-1:space_a:acc-a:device',
      'sync:inst-1:space_b:acc-a:device',
    ]);
    expect(await credentials.read(scopeSpaceA)).toMatchObject({ token: 'token-space-a' });
    expect(await credentials.read(scopeSpaceB)).toMatchObject({ token: 'token-space-b' });
    expect(await credentials.readActiveDeviceToken('inst-1', 'space_a')).toBe('token-space-a');
    expect(await credentials.readActiveDeviceToken('inst-1', 'space_b')).toBe('token-space-b');
    expect(await credentials.readActiveDeviceToken('inst-1')).toBe('token-default');

    expect(await credentials.clearSyncCredentials(scopeSpaceA)).toBe(1);
    expect(await credentials.read(scopeSpaceA)).toBeNull();
    expect(await credentials.read(scopeSpaceB)).not.toBeNull();
    expect(await credentials.read(scopeDefault)).not.toBeNull();
    // 默认空间账号与另一空间 ID 同名时，不能跨层清理。
    expect(await credentials.clearSyncCredentials({ instanceId: 'inst-1', accountId: 'space_b' })).toBe(0);
    expect(await credentials.read(scopeSpaceB)).toMatchObject({ token: 'token-space-b' });
  });

  it('只清指定作用域或全部同步凭证，绝不触碰 AI Key', async () => {
    const store = new MemorySecretStore();
    const credentials = createMobileSyncCredentialStore(store);
    store.data.set('ai.openrouter.key', 'sk-keep');
    for (const scope of [SCOPE_A, SCOPE_B]) {
      await credentials.write({
        scope,
        deviceId: `dev-${scope.accountId}`,
        token: `token-${scope.accountId}`,
        label: '设备',
        issuedAt: '2026-12-19T00:00:00.000Z',
        state: 'active',
      });
      await credentials.writeSession({
        scope,
        sessionToken: `sess-${scope.accountId}`,
        accountId: scope.accountId,
        issuedAt: '2026-12-19T00:00:00.000Z',
      });
    }

    expect(await credentials.clearSyncCredentials(SCOPE_A)).toBe(2);
    expect(await credentials.read(SCOPE_A)).toBeNull();
    expect(await credentials.readSession(SCOPE_A)).toBeNull();
    expect(await credentials.read(SCOPE_B)).not.toBeNull();
    expect(store.data.get('ai.openrouter.key')).toBe('sk-keep');

    expect(await credentials.clearSyncCredentials()).toBe(2);
    expect(await credentials.read(SCOPE_B)).toBeNull();
    expect(await credentials.readSession(SCOPE_B)).toBeNull();
    expect(store.data.get('ai.openrouter.key')).toBe('sk-keep');
  });

  it('损坏或字段不完整的记录按不存在处理，不抛异常', async () => {
    const store = new MemorySecretStore();
    const credentials = createMobileSyncCredentialStore(store);
    store.data.set('sync:inst-1:acc-a:device', '{bad json');
    store.data.set('sync:inst-1:acc-a:session', JSON.stringify({ sessionToken: 'only-token' }));

    expect(await credentials.read(SCOPE_A)).toBeNull();
    expect(await credentials.readSession(SCOPE_A)).toBeNull();
    expect(await credentials.readActiveDeviceToken('inst-1')).toBeNull();
  });
});
