import { describe, expect, it, vi } from 'vitest';
import {
  createCapabilityProfile,
  createWorkspaceApp,
  hasFeature,
  type AppFeature,
  type ServerCapabilityManifest,
  type SyncChangeEvent,
  type SyncConnectionView,
  type SyncPort,
  type SyncStatusView,
  type SyncTransport,
  type SyncTransportRequest,
  type SyncTransportResponse,
  type WorkspaceOperatorBinding,
} from '@tripatlas/core';
import {
  createMemoryAttachmentFileStore,
  createSqliteBackupPort,
  createSqliteBoundCommandRunner,
  createSqliteMaintenanceCoordinator,
  createSqliteOperatorBindingProvider,
  createSqliteWorkspaceStore,
  createSyncCoordinator,
  createSyncPort,
  LOCAL_MIGRATIONS,
  migrate,
} from '@tripatlas/local-data';
import { createNodeSqliteDriver } from '@tripatlas/local-data/node';
import { LOCAL_OWNER_USER, resolveRole, type OnlineUser } from '@tripatlas/ui/online';

import {
  capabilityProfileKey,
  createMobileOnlineRuntime,
  MOBILE_SERVER_URL_META_KEY,
  normalizeCapabilityHash,
  type MobileOnlineRuntimeDeps,
} from '../src/onlineRuntime.js';
import { createMobileSyncCredentialStore } from '../src/adapters/syncCredentialStore.js';
import { createLocalUiServices } from '../src/sharedServices.js';

const BASE = createCapabilityProfile('local', { remoteConnection: true, ownPlanSync: true });
const SERVER_URL = 'https://sync.example.test';

const DISCONNECTED: SyncConnectionView = {
  phase: 'disconnected',
  serverUrl: null,
  instanceId: 'inst-1',
  protocolVersion: null,
  mergeRulesVersion: null,
  minClientVersion: null,
  clientCompatible: true,
  account: null,
  deviceCredential: null,
  requiresRelogin: false,
  failure: null,
};

const SIGNED_IN: SyncConnectionView = {
  ...DISCONNECTED,
  phase: 'connected_signed_in',
  serverUrl: SERVER_URL,
  protocolVersion: 1,
  mergeRulesVersion: 1,
  minClientVersion: '0.1.0',
  account: { accountId: 'u1', displayName: '小林', email: 'lin@example.com' },
  deviceCredential: {
    deviceId: 'dev-1',
    label: '我的手机',
    issuedAt: '2026-05-01T00:00:00.000Z',
    state: 'active',
  },
};

const SIGNED_OUT: SyncConnectionView = {
  ...DISCONNECTED,
  phase: 'connected_signed_out',
  serverUrl: SERVER_URL,
  protocolVersion: 1,
  mergeRulesVersion: 1,
  minClientVersion: '0.1.0',
};

const OFFLINE_WITH_CREDENTIAL: SyncConnectionView = {
  ...SIGNED_IN,
  protocolVersion: null,
  mergeRulesVersion: null,
  minClientVersion: null,
  clientCompatible: false,
  account: { accountId: 'u1', displayName: '', email: '' },
};

const UNBOUND: SyncStatusView = {
  binding: 'unbound',
  libraryId: null,
  epoch: null,
  cursorLibrarySeq: 0,
  runtime: null,
  pendingCount: 0,
  quarantinedCount: 0,
  openConflictCount: 0,
  maintenance: { active: false, reason: null },
  readOnly: false,
  canSync: false,
  failure: null,
};

const BOUND: SyncStatusView = {
  ...UNBOUND,
  binding: 'bound',
  libraryId: 'lib-1',
  epoch: 1,
  cursorLibrarySeq: 4,
  runtime: {
    state: 'idle',
    reasonCode: null,
    attemptCount: 0,
    retryAfterAt: null,
    lastSuccessAt: '2026-05-01T00:00:00.000Z',
    lastErrorCode: null,
  },
  canSync: true,
};

const CLOUD_FEATURES: AppFeature[] = [
  'accounts',
  'collaboration',
  'publicShare',
  'platformAdmin',
  'platformAi',
  'mcp',
  'sync',
  'externalAi',
  'maps',
];

const MANIFEST: ServerCapabilityManifest = {
  features: CLOUD_FEATURES,
  account: {
    id: 'u1',
    email: 'lin@example.com',
    display_name: '小林',
    platform_role: 'user',
  },
  plan_capabilities: [],
};

const SERVER_USER: OnlineUser = {
  id: 'u1',
  email: 'lin@example.com',
  display_name: '小林',
  platform_role: 'user',
  status: 'active',
  created_at: '2026-01-01T00:00:00.000Z',
};

function harness(initial?: {
  connection?: SyncConnectionView;
  status?: SyncStatusView;
  savedUrl?: string;
  bindingAccountId?: string | null;
}) {
  let connection = initial?.connection ?? DISCONNECTED;
  let status = initial?.status ?? UNBOUND;
  const listeners = new Set<(event: SyncChangeEvent) => void>();
  const metaValues = new Map<string, string>();
  if (initial?.savedUrl) metaValues.set(MOBILE_SERVER_URL_META_KEY, initial.savedUrl);

  const sync = {
    readConnection: vi.fn(async () => connection),
    readStatus: vi.fn(async () => status),
    subscribe: vi.fn((listener: (event: SyncChangeEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    connect: vi.fn(async (url: string) => {
      connection = { ...SIGNED_IN, serverUrl: url };
      status = BOUND;
      return connection;
    }),
    signIn: vi.fn(async () => {
      connection = SIGNED_IN;
      status = BOUND;
      return connection;
    }),
    signOut: vi.fn(async () => {
      connection = { ...SIGNED_OUT, serverUrl: connection.serverUrl };
      return connection;
    }),
    disconnect: vi.fn(async () => {
      connection = DISCONNECTED;
      status = UNBOUND;
      return connection;
    }),
  } as unknown as SyncPort;

  let baseUrl = '';
  const send = vi.fn(async (request: SyncTransportRequest): Promise<SyncTransportResponse> => {
    if (request.path === '/api/capabilities') return { status: 200, json: MANIFEST };
    if (request.path === '/api/auth/device-session') {
      return { status: 200, json: { token: 'session-1', user: SERVER_USER } };
    }
    throw new Error(`unexpected request ${request.path}`);
  });
  const transport: MobileOnlineRuntimeDeps['transport'] = {
    get baseUrl() {
      return baseUrl;
    },
    setBaseUrl: vi.fn((url: string) => {
      baseUrl = url;
    }),
    send,
    download: vi.fn(async () => {
      throw new Error('not used');
    }),
  };

  const meta = {
    get: vi.fn(async (key: string) => metaValues.get(key) ?? null),
    set: vi.fn(async (key: string, value: string | null) => {
      if (value === null) metaValues.delete(key);
      else metaValues.set(key, value);
    }),
  };

  const runtime = createMobileOnlineRuntime({
    sync,
    operatorBinding: (): WorkspaceOperatorBinding => ({
      state: status.binding,
      accountId: initial?.bindingAccountId === undefined ? 'u1' : initial.bindingAccountId,
    }),
    transport,
    baseCapabilities: BASE,
    meta,
    log: vi.fn(),
  });

  function setState(nextConnection: SyncConnectionView, nextStatus: SyncStatusView): void {
    connection = nextConnection;
    status = nextStatus;
  }

  function emit(event: SyncChangeEvent): void {
    for (const listener of listeners) listener(event);
  }

  return { runtime, sync, transport, send, meta, metaValues, setState, emit };
}

describe('移动在线能力运行时', () => {
  it('飞行模式冷启动凭持久绑定和安全存储设备凭证打开本地计划，仍拒绝已失效成员', async () => {
    const driver = createNodeSqliteDriver(':memory:');
    await driver.open();
    try {
      await migrate(driver, LOCAL_MIGRATIONS);
      const now = '2026-05-01T00:00:00.000Z';
      const clock = { nowIso: () => now };
      const files = createMemoryAttachmentFileStore();
      const store = createSqliteWorkspaceStore(driver);
      const operatorBinding = createSqliteOperatorBindingProvider(driver);
      const maintenance = createSqliteMaintenanceCoordinator(driver);
      const boundCommands = createSqliteBoundCommandRunner(driver, { now: clock.nowIso });
      const entries = new Map<string, string>();
      const secrets = {
        get: async (key: string) => entries.get(key) ?? null,
        set: async (key: string, value: string) => { entries.set(key, value); },
        remove: async (key: string) => { entries.delete(key); },
        listKeys: async () => [...entries.keys()],
      };
      const credentials = createMobileSyncCredentialStore(secrets);
      await credentials.write({
        scope: { accountId: 'u1', instanceId: 'inst-1', spaceId: 'space-test' },
        deviceId: 'dev-1', token: 'test-device-credential', label: '本机', issuedAt: now, state: 'active',
      });
      await driver.execute(
        `INSERT INTO sync_binding (id, state, library_id, account_id, instance_id, epoch, binding_generation,
            replica_id, bound_at, updated_at, read_only)
         VALUES (1, 'bound', 'lib-1', 'u1', 'inst-1', 1, 1, 'replica-test', ?, ?, 0)`, [now, now],
      );
      for (const [planId, role, state] of [['p1', 'participant', 'active'], ['p2', 'owner', 'left']] as const) {
        await driver.execute(
          `INSERT INTO plans (id, title, origin, destinations_json, travelers, preferences_json, member_roles_json,
             owner_user_id, revision, created_at, updated_at) VALUES (?, '离线计划', '', '[]', 2, '{}', '[]', ?, 0, ?, ?)`,
          [planId, role === 'owner' ? 'u1' : 'another-user', now, now],
        );
        await store.members.insert({
          planId, id: 'm1', userId: 'u1', role, displayName: '小林', joinedAt: now,
          seq: 1, status: state, contactType: 'none',
        });
        await driver.execute(
          `INSERT INTO sync_member_links (plan_id, member_id, account_id) VALUES (?, 'm1', 'u1')`, [planId],
        );
      }

      const send = vi.fn(async (_request: SyncTransportRequest): Promise<SyncTransportResponse> => {
        throw new Error('网络不可达');
      });
      const transport: SyncTransport = { baseUrl: SERVER_URL, send, download: vi.fn() };
      const clientVersion = '1.2.4';
      const coordinator = createSyncCoordinator({ driver, maintenance, transport, boundCommands, clock, clientVersion });
      const sync = createSyncPort({
        driver, coordinator, boundCommands, transport, credentials, maintenance, clock, clientVersion,
        attachmentFiles: files, store, operatorBinding, instanceId: 'inst-1', spaceId: 'space-test',
      });
      const app = createWorkspaceApp({
        store, operatorBinding, files, secrets, clock, ids: { newId: () => 'unused' },
        backup: createSqliteBackupPort(driver, clock.nowIso, files),
        transport: { send: vi.fn() },
      });
      const local = createLocalUiServices({ app, store, sync });
      await store.meta.set(MOBILE_SERVER_URL_META_KEY, SERVER_URL);
      const runtime = createMobileOnlineRuntime({
        sync, operatorBinding, transport, baseCapabilities: BASE, meta: {
          get: (key) => store.meta.get(key),
          set: (key, value) => store.meta.set(key, value ?? ''),
        },
      });
      try {
        await runtime.start();
        const session = await runtime.auth.restoreSession();
        expect(session).toMatchObject({ token: 'local', user: { id: 'u1', platform_role: 'user' } });
        expect(runtime.getSnapshot()).toMatchObject({ bound: true, remoteActive: false, manifest: null, capabilities: BASE });
        expect(send.mock.calls.map(([request]) => request.path)).toEqual(['/api/sync/v1/protocol']);
        const members = await local.members.listMembers('p1');
        expect(resolveRole(members, 'another-user', session!.user.id)).toBe('participant');
        await expect(local.plans.updatePlan('p1', { title: '不应改写' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await expect(local.members.listMembers('p2')).rejects.toMatchObject({ code: 'FORBIDDEN' });
      } finally {
        runtime.dispose();
      }
    } finally {
      await driver.close();
    }
  });

  it.each([
    ['未绑定', OFFLINE_WITH_CREDENTIAL, UNBOUND, 'u1'],
    ['仅共享副本且自有库未绑定', OFFLINE_WITH_CREDENTIAL, { ...UNBOUND, sharedPlanIds: ['p1'] }, 'u1'],
    ['已注销', { ...OFFLINE_WITH_CREDENTIAL, phase: 'connected_signed_out' }, BOUND, 'u1'],
    ['无凭证', { ...OFFLINE_WITH_CREDENTIAL, deviceCredential: null }, BOUND, 'u1'],
    ['凭证已撤销', { ...OFFLINE_WITH_CREDENTIAL, deviceCredential: { ...SIGNED_IN.deviceCredential!, state: 'revoked' } }, BOUND, 'u1'],
    ['要求重新登录', { ...OFFLINE_WITH_CREDENTIAL, requiresRelogin: true }, BOUND, 'u1'],
    ['同步状态要求重新登录', OFFLINE_WITH_CREDENTIAL, { ...BOUND, runtime: { ...BOUND.runtime!, state: 'needs_relogin' } }, 'u1'],
    ['持久绑定缺账号', OFFLINE_WITH_CREDENTIAL, BOUND, null],
    ['账号与持久绑定错配', { ...SIGNED_IN, account: { ...SIGNED_IN.account!, accountId: 'u2' } }, BOUND, 'u1'],
  ] satisfies ReadonlyArray<readonly [string, SyncConnectionView, SyncStatusView, string | null]>)(
    '冷启动不恢复账号：%s', async (_, connection, status, bindingAccountId) => {
      const h = harness({ connection, status, bindingAccountId, savedUrl: SERVER_URL });
      try {
        await h.runtime.start();
        expect(h.runtime.getSnapshot().session.user).toBe(LOCAL_OWNER_USER);
        expect(h.runtime.getSnapshot()).toMatchObject({ remoteActive: false, manifest: null });
        expect(h.send).not.toHaveBeenCalled();
      } finally {
        h.runtime.dispose();
      }
    },
  );

  it('断开服务器后清除持久化的服务端地址，下次启动不再自动重连', async () => {
    const h = harness({ connection: SIGNED_IN, status: BOUND, savedUrl: SERVER_URL });
    try {
      await h.runtime.start();
      expect(h.sync.connect).not.toHaveBeenCalled();
      expect(h.metaValues.get(MOBILE_SERVER_URL_META_KEY)).toBe(SERVER_URL);
      expect(h.runtime.getSnapshot().remoteActive).toBe(true);
      await h.sync.disconnect();
      h.emit({ type: 'connection', connection: DISCONNECTED });
      await vi.waitFor(() => expect(h.metaValues.has(MOBILE_SERVER_URL_META_KEY)).toBe(false));
      await vi.waitFor(() => expect(h.runtime.getSnapshot().remoteActive).toBe(false));
      expect(h.runtime.getSnapshot().bound).toBe(false);
    } finally {
      h.runtime.dispose();
    }
    const restarted = harness();
    try {
      await restarted.runtime.start();
      expect(restarted.sync.connect).not.toHaveBeenCalled();
      expect(restarted.runtime.getSnapshot().remoteActive).toBe(false);
    } finally {
      restarted.runtime.dispose();
    }
  });

  it('未绑定时保持本地静态能力档案与本地所有者会话', async () => {
    const { runtime, transport } = harness();
    try {
      await runtime.refresh();
      const snapshot = runtime.getSnapshot();
      expect(snapshot.bound).toBe(false);
      expect(snapshot.remoteActive).toBe(false);
      expect(snapshot.error).toBeNull();
      expect(capabilityProfileKey(snapshot.capabilities)).toBe(capabilityProfileKey(BASE));
      expect(hasFeature(snapshot.capabilities, 'accounts')).toBe(false);
      expect(snapshot.session.user).toBe(LOCAL_OWNER_USER);
      expect(snapshot.session.token).toBe('local');
      expect(transport.send).not.toHaveBeenCalled();
      expect(await runtime.auth.restoreSession()).toBe(snapshot.session);
    } finally {
      runtime.dispose();
    }
  });

  it('已绑定且已登录时拉取服务端清单、兑换账号会话并合并能力', async () => {
    const { runtime, transport, send, metaValues } = harness({
      connection: SIGNED_IN,
      status: BOUND,
    });
    try {
      await runtime.refresh();
      const snapshot = runtime.getSnapshot();
      expect(snapshot.bound).toBe(true);
      expect(snapshot.remoteActive).toBe(true);
      expect(snapshot.error).toBeNull();
      expect(snapshot.manifest).toEqual(MANIFEST);
      expect(snapshot.session.token).toBe('session-1');
      expect(snapshot.session.user.id).toBe('u1');
      expect(hasFeature(snapshot.capabilities, 'accounts')).toBe(true);
      expect(hasFeature(snapshot.capabilities, 'collaboration')).toBe(true);
      expect(hasFeature(snapshot.capabilities, 'localExport')).toBe(true);
      expect(transport.setBaseUrl).toHaveBeenCalledWith(SERVER_URL);
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ method: 'GET', path: '/api/capabilities', auth: 'device' }),
      );
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ method: 'POST', path: '/api/auth/device-session', auth: 'device' }),
      );
      expect(await runtime.auth.restoreSession()).toBe(snapshot.session);
      await vi.waitFor(() => expect(metaValues.get(MOBILE_SERVER_URL_META_KEY)).toBe(SERVER_URL));

      await runtime.refresh();
      expect(send.mock.calls.filter(([request]) => request.path === '/api/auth/device-session')).toHaveLength(1);
      expect(send.mock.calls.filter(([request]) => request.path === '/api/capabilities')).toHaveLength(2);
    } finally {
      runtime.dispose();
    }
  });

  it('仅存在共享计划副本（自有库未绑定）时也激活在线能力与账号会话', async () => {
    const sharedOnly: SyncStatusView = {
      ...UNBOUND,
      canSync: true,
      sharedPlanIds: ['plan-shared'],
    };
    const h = harness({ connection: SIGNED_IN, status: sharedOnly });
    try {
      await h.runtime.refresh();
      const snapshot = h.runtime.getSnapshot();
      expect(snapshot.bound).toBe(true);
      expect(snapshot.remoteActive).toBe(true);
      expect(snapshot.manifest).toEqual(MANIFEST);
      expect(snapshot.session.token).toBe('session-1');
      expect(hasFeature(snapshot.capabilities, 'collaboration')).toBe(true);
      expect(hasFeature(snapshot.capabilities, 'publicShare')).toBe(true);
    } finally {
      h.runtime.dispose();
    }
  });

  it('清单拉取暂时失败时使用本地能力与已绑定账号身份并保留错误', async () => {
    const { runtime, send } = harness({ connection: SIGNED_IN, status: BOUND });
    send.mockResolvedValueOnce({
      status: 503,
      json: { error: { code: 'SERVICE_UNAVAILABLE', message: '服务暂不可用' } },
    });
    try {
      await runtime.refresh();
      const snapshot = runtime.getSnapshot();
      expect(snapshot.bound).toBe(true);
      expect(snapshot.remoteActive).toBe(false);
      expect(snapshot.manifest).toBeNull();
      expect(snapshot.session).toMatchObject({ token: 'local', user: { id: 'u1', platform_role: 'user' } });
      expect(capabilityProfileKey(snapshot.capabilities)).toBe(capabilityProfileKey(BASE));
      expect(snapshot.error).toContain('服务暂不可用');
      expect(snapshot.error).toContain('503');
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      runtime.dispose();
    }
  });

  it.each([
    ['服务器拒绝设备凭证', { status: 403, json: { error: { code: 'DEVICE_REVOKED' } } }],
    ['服务器返回另一账号的清单', { status: 200, json: { ...MANIFEST, account: { ...MANIFEST.account, id: 'u2' } } }],
  ] satisfies ReadonlyArray<readonly [string, SyncTransportResponse]>)(
    '%s后，即使安全存储未及时更新，离线刷新也不恢复旧身份', async (_, response) => {
      const h = harness({ connection: OFFLINE_WITH_CREDENTIAL, status: BOUND });
      try {
        await h.runtime.start();
        expect(h.runtime.getSnapshot().session.user.id).toBe('u1');
        h.setState(SIGNED_IN, BOUND);
        h.send.mockResolvedValueOnce(response);
        await h.runtime.refresh();
        expect(h.runtime.getSnapshot()).toMatchObject({ bound: true, remoteActive: false, manifest: null });
        expect(h.runtime.getSnapshot().session.user).toBe(LOCAL_OWNER_USER);
        h.setState(OFFLINE_WITH_CREDENTIAL, BOUND);
        await h.runtime.refresh();
        expect(h.runtime.getSnapshot().session.user).toBe(LOCAL_OWNER_USER);
        expect(h.send).toHaveBeenCalledTimes(1);
      } finally {
        h.runtime.dispose();
      }
    },
  );

  it('已激活后遇到临时服务不可用保留账号会话与能力，恢复后重新激活在线能力', async () => {
    const h = harness({ connection: SIGNED_IN, status: BOUND });
    try {
      await h.runtime.refresh();
      const active = h.runtime.getSnapshot();
      expect(active.remoteActive).toBe(true);
      expect(active.session.user.id).toBe('u1');
      expect(hasFeature(active.capabilities, 'accounts')).toBe(true);

      h.send.mockResolvedValueOnce({
        status: 503,
        json: { error: { code: 'SERVICE_UNAVAILABLE', message: '服务暂不可用' } },
      });
      await h.runtime.refresh();
      const degraded = h.runtime.getSnapshot();
      expect(degraded.remoteActive).toBe(false);
      expect(degraded.bound).toBe(true);
      expect(degraded.session.user.id).toBe('u1');
      expect(degraded.manifest).toEqual(MANIFEST);
      expect(hasFeature(degraded.capabilities, 'accounts')).toBe(true);
      expect(degraded.error).toContain('服务暂不可用');

      // 离线期间再次刷新仍应保留账号身份与能力，避免权限按本地所有者过滤成无权限。
      h.send.mockRejectedValueOnce(new Error('网络不可达'));
      await h.runtime.refresh();
      const degradedAgain = h.runtime.getSnapshot();
      expect(degradedAgain.remoteActive).toBe(false);
      expect(degradedAgain.session.user.id).toBe('u1');
      expect(degradedAgain.manifest).toEqual(MANIFEST);
      expect(hasFeature(degradedAgain.capabilities, 'accounts')).toBe(true);
      expect(degradedAgain.error).toContain('网络不可达');

      await h.runtime.refresh();
      const restored = h.runtime.getSnapshot();
      expect(restored.remoteActive).toBe(true);
      expect(restored.error).toBeNull();
      expect(restored.session.user.id).toBe('u1');
      expect(hasFeature(restored.capabilities, 'accounts')).toBe(true);
    } finally {
      h.runtime.dispose();
    }
  });

  it('解绑事件额外触发刷新并回退本地档案，signOut 后恢复本地会话', async () => {
    const h = harness({ connection: SIGNED_IN, status: BOUND });
    try {
      await h.runtime.refresh();
      expect(h.runtime.getSnapshot().remoteActive).toBe(true);

      h.setState({ ...DISCONNECTED, serverUrl: SERVER_URL }, UNBOUND);
      h.emit({ type: 'binding', state: 'unbound', libraryId: null });
      await vi.waitFor(() => expect(h.runtime.getSnapshot().remoteActive).toBe(false));
      expect(h.runtime.getSnapshot().session.user).toBe(LOCAL_OWNER_USER);
      expect(hasFeature(h.runtime.getSnapshot().capabilities, 'accounts')).toBe(false);

      h.setState(SIGNED_IN, BOUND);
      await h.runtime.refresh();
      expect(h.runtime.getSnapshot().remoteActive).toBe(true);
      await h.runtime.auth.signOut();
      expect(h.sync.signOut).toHaveBeenCalledTimes(1);
      expect(h.runtime.getSnapshot().bound).toBe(true);
      expect(h.runtime.getSnapshot().remoteActive).toBe(false);
      expect(h.runtime.getSnapshot().session.user).toBe(LOCAL_OWNER_USER);
    } finally {
      h.runtime.dispose();
    }
  });

  it('启动时恢复保存的服务端地址并应用在线清单', async () => {
    const h = harness({ savedUrl: SERVER_URL });
    try {
      await h.runtime.start();
      expect(h.sync.connect).toHaveBeenCalledWith(SERVER_URL);
      expect(h.runtime.getSnapshot().remoteActive).toBe(true);
    } finally {
      h.runtime.dispose();
    }

    const alreadyConnected = harness({
      connection: SIGNED_IN,
      status: BOUND,
      savedUrl: SERVER_URL,
    });
    try {
      await alreadyConnected.runtime.start();
      expect(alreadyConnected.sync.connect).not.toHaveBeenCalled();
      expect(alreadyConnected.runtime.getSnapshot().remoteActive).toBe(true);
    } finally {
      alreadyConnected.runtime.dispose();
    }
  });

  it('解绑后重启保留服务器地址但维持本地能力，不请求在线能力清单', async () => {
    const h = harness({ connection: SIGNED_OUT, status: UNBOUND, savedUrl: SERVER_URL });
    try {
      await h.runtime.start();
      const snapshot = h.runtime.getSnapshot();
      expect(snapshot.remoteActive).toBe(false);
      expect(snapshot.bound).toBe(false);
      expect(snapshot.session.user).toBe(LOCAL_OWNER_USER);
      expect(hasFeature(snapshot.capabilities, 'accounts')).toBe(false);
      expect(h.sync.connect).not.toHaveBeenCalled();
      expect(h.send).not.toHaveBeenCalled();
      expect(h.metaValues.get(MOBILE_SERVER_URL_META_KEY)).toBe(SERVER_URL);
    } finally {
      h.runtime.dispose();
    }
  });

  it('账号会话过期时用设备凭证强制续期，并发续期共用一次兑换', async () => {
    const h = harness({ connection: SIGNED_IN, status: BOUND });
    try {
      await h.runtime.refresh();
      expect(h.runtime.getSnapshot().session.token).toBe('session-1');
      h.send.mockImplementation(async (request: SyncTransportRequest) => {
        if (request.path === '/api/auth/device-session') {
          return { status: 200, json: { token: 'session-2', user: SERVER_USER } };
        }
        throw new Error(`unexpected request ${request.path}`);
      });

      const sessions = await Promise.all([
        h.runtime.renewSession(),
        h.runtime.renewSession(),
        h.runtime.renewSession(),
      ]);
      expect(sessions.every((session) => session.token === 'session-2')).toBe(true);
      expect(h.runtime.getSnapshot().session.token).toBe('session-2');
      expect(h.runtime.getSnapshot().remoteActive).toBe(true);
      expect(
        h.send.mock.calls.filter(([request]) => request.path === '/api/auth/device-session'),
      ).toHaveLength(2);
    } finally {
      h.runtime.dispose();
    }
  });

  it('续期失败（设备凭证被撤销）时回退本地档案并保留错误', async () => {
    const h = harness({ connection: SIGNED_IN, status: BOUND });
    try {
      await h.runtime.refresh();
      expect(h.runtime.getSnapshot().remoteActive).toBe(true);
      h.send.mockImplementation(async (request: SyncTransportRequest) => {
        if (request.path === '/api/auth/device-session') {
          return {
            status: 403,
            json: { error: { code: 'DEVICE_REVOKED', message: '设备凭证已撤销，请重新登录' } },
          };
        }
        throw new Error(`unexpected request ${request.path}`);
      });

      await expect(h.runtime.renewSession()).rejects.toThrow('设备凭证已撤销');
      const snapshot = h.runtime.getSnapshot();
      expect(snapshot.remoteActive).toBe(false);
      expect(snapshot.manifest).toBeNull();
      expect(snapshot.bound).toBe(true);
      expect(snapshot.session.user).toBe(LOCAL_OWNER_USER);
      expect(snapshot.error).toContain('设备凭证已撤销');
      expect(hasFeature(snapshot.capabilities, 'accounts')).toBe(false);
    } finally {
      h.runtime.dispose();
    }
  });

  it('能力切换时规范账号/设置路由并生成稳定能力键', () => {
    const local = createCapabilityProfile('local');
    const cloud = createCapabilityProfile('cloud');
    expect(normalizeCapabilityHash('#/account?from=bind', local)).toBe('#/settings?from=bind');
    expect(normalizeCapabilityHash('#/plans/p1/conflicts?from=sync', local)).toBe('#/plans?from=sync');
    expect(normalizeCapabilityHash('#/invite/token?source=push', local)).toBe('#/plans?source=push');
    expect(normalizeCapabilityHash('#/s/token', local)).toBe('#/plans');
    expect(normalizeCapabilityHash('#/login', local)).toBe('#/plans');
    expect(normalizeCapabilityHash('#/plans', local)).toBeNull();
    expect(normalizeCapabilityHash('#/settings?from=bind', cloud)).toBeNull();
    expect(normalizeCapabilityHash('#/account', cloud)).toBeNull();
    expect(capabilityProfileKey(cloud)).toBe([...cloud.features].sort().join('|'));
    const a = createCapabilityProfile('local', { remoteConnection: true, ownPlanSync: true });
    const b = createCapabilityProfile('local', { ownPlanSync: true, remoteConnection: true });
    expect(capabilityProfileKey(a)).toBe(capabilityProfileKey(b));
    expect(capabilityProfileKey(a)).toContain('remoteConnection');
    expect(capabilityProfileKey(a)).toContain('ownPlanSync');
  });
});
