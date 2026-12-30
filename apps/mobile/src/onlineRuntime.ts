/**
 * 移动宿主在线能力与会话运行时。
 *
 * - 未绑定时使用本地静态能力档案与本地所有者会话；
 * - 已绑定离线冷启动时凭本机设备凭证恢复 UI 账号身份，仍使用本地能力与数据；
 * - 已绑定且连接已登录时用设备凭证读取服务端能力清单并兑换普通账号会话；
 * - 订阅 SyncPort 事件刷新；解绑、退出登录或连接失效时回退到本地档案。
 */
import {
  hasFeature,
  withServerCapabilities,
  type AppFeature,
  type CapabilityProfile,
  type OperatorBindingProvider,
  type ServerCapabilityManifest,
  type SyncConnectionAccountView,
  type SyncConnectionView,
  type SyncPort,
  type SyncStatusView,
  type SyncTransport,
  type SyncTransportResponse,
} from '@tripatlas/core';
import {
  LOCAL_OWNER_USER,
  type AuthPort,
  type OnlineSession,
  type OnlineUser,
} from '@tripatlas/ui/online';

/** 本地元数据存储（保存服务端地址）。 */
export interface MobileOnlineMeta {
  get(key: string): Promise<string | null>;
  set(key: string, value: string | null): Promise<void>;
}

/** 在线运行时依赖。 */
export interface MobileOnlineRuntimeDeps {
  readonly sync: SyncPort;
  readonly operatorBinding: OperatorBindingProvider;
  readonly transport: SyncTransport & { setBaseUrl?(url: string): void };
  readonly baseCapabilities: CapabilityProfile;
  readonly meta: MobileOnlineMeta;
  readonly log?: (line: string) => void;
}

/** 运行时快照：供 React 根渲染与测试读取。 */
export interface MobileOnlineSnapshot {
  readonly capabilities: CapabilityProfile;
  readonly manifest: ServerCapabilityManifest | null;
  readonly session: OnlineSession;
  readonly bound: boolean;
  readonly remoteActive: boolean;
  readonly error: string | null;
}

/** 在线运行时接口。 */
export interface MobileOnlineRuntime {
  readonly auth: AuthPort;
  start(): Promise<void>;
  refresh(): Promise<void>;
  /** 用设备凭证强制续期在线账号会话；并发调用共用一次兑换。 */
  renewSession(): Promise<OnlineSession>;
  subscribe(listener: () => void): () => void;
  getSnapshot(): MobileOnlineSnapshot;
  dispose(): void;
}

export const MOBILE_SERVER_URL_META_KEY = 'sync.server_url';

const LOCAL_SESSION: OnlineSession = Object.freeze({
  token: 'local',
  user: LOCAL_OWNER_USER,
});

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function isServerCapabilityManifest(value: unknown): value is ServerCapabilityManifest {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.features) || !record.features.every((item) => typeof item === 'string')) {
    return false;
  }
  if (!Array.isArray(record.plan_capabilities)) return false;
  const account = record.account;
  if (!account || typeof account !== 'object') return false;
  const accountRecord = account as Record<string, unknown>;
  return (
    typeof accountRecord.id === 'string' &&
    typeof accountRecord.email === 'string' &&
    typeof accountRecord.display_name === 'string' &&
    (accountRecord.platform_role === 'user' || accountRecord.platform_role === 'super_admin')
  );
}

function parseServerUser(value: unknown): OnlineUser | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.id !== 'string' ||
    typeof record.email !== 'string' ||
    typeof record.display_name !== 'string' ||
    (record.platform_role !== 'user' && record.platform_role !== 'super_admin') ||
    (record.status !== 'active' && record.status !== 'banned') ||
    typeof record.created_at !== 'string'
  ) {
    return null;
  }
  return record as unknown as OnlineUser;
}

function responseError(response: SyncTransportResponse): string {
  const json = response.json as { error?: { message?: unknown; code?: unknown } } | undefined;
  const message = typeof json?.error?.message === 'string' ? json.error.message : null;
  if (message) return `${message}（HTTP ${response.status}）`;
  return `服务器返回 HTTP ${response.status}`;
}

class InvalidRemoteIdentityError extends Error {}

function isAuthFailure(message: string): boolean {
  return /HTTP (401|403)|DEVICE_REVOKED|ACCOUNT_BANNED|SESSION_EXPIRED|FORBIDDEN|设备凭证已撤销|登录.*(过期|失效)/.test(message);
}

interface DeviceIdentity {
  readonly account: SyncConnectionAccountView;
  readonly credentialKey: string;
  readonly locallyBound: boolean;
}

/** 当前能力档案下需要校正的 hash 路由；无需校正时返回 null。 */
export function normalizeCapabilityHash(hash: string, profile: CapabilityProfile): string | null {
  const normalized = hash.replace(/^#/, '');
  const queryIndex = normalized.indexOf('?');
  const path = (queryIndex >= 0 ? normalized.slice(0, queryIndex) : normalized) || '/';
  const query = queryIndex >= 0 ? normalized.slice(queryIndex) : '';
  const accounts = hasFeature(profile, 'accounts');
  if (accounts) return null;
  if (path === '/account' || path.startsWith('/account/')) return `#/settings${query}`;
  if (
    path === '/login'
    || path.startsWith('/join/')
    || path.startsWith('/invite/')
    || path.startsWith('/s/')
    || path === '/admin'
    || path.startsWith('/admin/')
    || /^\/plans\/[^/]+\/conflicts(?:\/|$)/.test(path)
  ) {
    return `#/plans${query}`;
  }
  return null;
}

/** 能力集合的稳定键（用于判断是否需要重建路由）。 */
export function capabilityProfileKey(profile: CapabilityProfile): string {
  return [...profile.features].sort().join('|');
}

/** 串行化完整同步（含共享发现），避免较旧的发现结果覆盖刚拉取的副本。 */
export function serializeMobileSyncPasses(sync: SyncPort): SyncPort {
  let tail = Promise.resolve();
  return {
    ...sync,
    syncNow(input) {
      const pass = tail.then(() => sync.syncNow(input));
      tail = pass.then(() => undefined, () => undefined);
      return pass;
    },
  };
}

/** 创建移动端在线运行时。 */
export function createMobileOnlineRuntime(deps: MobileOnlineRuntimeDeps): MobileOnlineRuntime {
  const { sync, operatorBinding, transport, baseCapabilities, meta, log } = deps;
  const listeners = new Set<() => void>();

  let disposed = false;
  let started = false;
  let refreshRunning: Promise<void> | null = null;
  let refreshQueued = false;
  let activeSession: OnlineSession | null = null;
  let activeIdentity: DeviceIdentity | null = null;
  // 账号端点拒绝的设备凭证可能尚未被同步端口标记失效；不得在下次离线刷新时恢复它。
  const rejectedCredentials = new Set<string>();
  let exchangeInFlight: Promise<OnlineSession> | null = null;
  let snapshot: MobileOnlineSnapshot = {
    capabilities: baseCapabilities,
    manifest: null,
    session: LOCAL_SESSION,
    bound: false,
    remoteActive: false,
    error: null,
  };

  function emit(): void {
    for (const listener of listeners) listener();
  }

  function setSnapshot(next: MobileOnlineSnapshot): void {
    if (
      snapshot.capabilities === next.capabilities &&
      snapshot.manifest === next.manifest &&
      snapshot.session === next.session &&
      snapshot.bound === next.bound &&
      snapshot.remoteActive === next.remoteActive &&
      snapshot.error === next.error
    ) {
      return;
    }
    snapshot = next;
    if (!disposed) emit();
  }

  async function persistServerUrl(url: string | null): Promise<void> {
    try {
      if ((await meta.get(MOBILE_SERVER_URL_META_KEY)) === url) return;
      await meta.set(MOBILE_SERVER_URL_META_KEY, url);
    } catch (cause) {
      log?.(`online.serverUrl.persist.failed=${errorMessage(cause)}`);
    }
  }

  function fallbackSnapshot(
    bound: boolean,
    error: string | null,
    account?: SyncConnectionAccountView,
  ): MobileOnlineSnapshot {
    let session = LOCAL_SESSION;
    if (account) {
      const current = snapshot.session;
      const displayName = account.displayName || LOCAL_OWNER_USER.display_name;
      if (current.token === 'local' && current.user.id === account.accountId &&
        current.user.display_name === displayName && current.user.email === account.email) {
        session = current;
      } else {
        session = {
          token: 'local',
          user: { ...LOCAL_OWNER_USER, id: account.accountId, display_name: displayName, email: account.email },
        };
      }
    }
    return {
      capabilities: baseCapabilities,
      manifest: null,
      session,
      bound,
      remoteActive: false,
      error,
    };
  }

  async function readDeviceIdentity(
    connection: SyncConnectionView | null,
    status: SyncStatusView | null,
  ): Promise<DeviceIdentity | null> {
    const account = connection?.account;
    const device = connection?.deviceCredential;
    if (
      !connection || !status || !account?.accountId || account.accountId === LOCAL_OWNER_USER.id ||
      device?.state !== 'active' || connection.requiresRelogin || status.runtime?.state === 'needs_relogin' ||
      (connection.phase !== 'connected_signed_in' && connection.phase !== 'disconnected') ||
      isAuthFailure(connection.failure?.code ?? '') || isAuthFailure(status.failure?.code ?? '')
    ) return null;

    // readConnection 的凭证按账号及空间读取；仍须对照持久绑定，不能使用仅在内存中登录的另一账号。
    try {
      const binding = await operatorBinding();
      if (binding.state !== status.binding || binding.accountId !== account.accountId) return null;
      return {
        account,
        credentialKey: JSON.stringify([connection.instanceId, account.accountId, device.deviceId, device.issuedAt]),
        locallyBound: binding.state === 'bound',
      };
    } catch (cause) {
      log?.(`online.operatorBinding.read.failed=${errorMessage(cause)}`);
      return null;
    }
  }

  async function fetchCapabilities(): Promise<ServerCapabilityManifest> {
    const response = await transport.send({
      method: 'GET',
      path: '/api/capabilities',
      auth: 'device',
    });
    if (response.status !== 200) throw new Error(responseError(response));
    if (!isServerCapabilityManifest(response.json)) throw new Error('服务端能力清单格式无效');
    return response.json;
  }

  async function exchangeSession(): Promise<OnlineSession> {
    if (exchangeInFlight) return exchangeInFlight;
    const pending = (async (): Promise<OnlineSession> => {
      const response = await transport.send({
        method: 'POST',
        path: '/api/auth/device-session',
        auth: 'device',
        json: {},
      });
      if (response.status !== 200) throw new Error(responseError(response));
      const body = response.json as { token?: unknown; user?: unknown } | undefined;
      const token = typeof body?.token === 'string' ? body.token.trim() : '';
      const user = parseServerUser(body?.user);
      if (!token || !user) throw new Error('账号会话响应格式无效');
      return { token, user };
    })();
    exchangeInFlight = pending;
    try {
      return await pending;
    } finally {
      if (exchangeInFlight === pending) exchangeInFlight = null;
    }
  }

  async function renewSession(): Promise<OnlineSession> {
    if (disposed) throw new Error('在线运行时已释放');
    const identity = activeIdentity;
    if (!identity || !snapshot.remoteActive) throw new Error('当前没有在线账号会话');
    try {
      const session = await exchangeSession();
      if (session.user.id !== identity.account.accountId || session.user.status !== 'active') {
        throw new InvalidRemoteIdentityError('服务端账号不匹配或已失效');
      }
      if (!disposed && activeIdentity?.credentialKey === identity.credentialKey && snapshot.remoteActive) {
        activeSession = session;
        setSnapshot({ ...snapshot, session, error: null });
        return session;
      }
      throw new Error('在线账号会话已切换');
    } catch (cause) {
      const message = errorMessage(cause);
      const authFailure = cause instanceof InvalidRemoteIdentityError || isAuthFailure(message);
      if (authFailure) rejectedCredentials.add(identity.credentialKey);
      if (!disposed && activeIdentity?.credentialKey === identity.credentialKey) {
        activeSession = null;
        activeIdentity = null;
        setSnapshot(fallbackSnapshot(snapshot.bound, message, !authFailure && identity.locallyBound ? identity.account : undefined));
      }
      throw cause;
    }
  }

  async function refreshOnce(): Promise<void> {
    let connection: SyncConnectionView | null = null;
    let status: SyncStatusView | null = null;
    try {
      connection = await sync.readConnection();
    } catch (cause) {
      log?.(`online.connection.read.failed=${errorMessage(cause)}`);
    }
    try {
      status = await sync.readStatus();
    } catch (cause) {
      log?.(`online.status.read.failed=${errorMessage(cause)}`);
    }
    void persistServerUrl(connection?.serverUrl ?? null);

    const bound =
      status?.binding === 'bound' || (status?.sharedPlanIds?.length ?? 0) > 0;
    const identity = bound ? await readDeviceIdentity(connection, status) : null;
    const localAccount = (): SyncConnectionAccountView | undefined =>
      identity?.locallyBound && !rejectedCredentials.has(identity.credentialKey)
        ? identity.account
        : undefined;
    const retainedRemoteIdentity =
      identity !== null && identity.credentialKey === activeIdentity?.credentialKey &&
      !rejectedCredentials.has(identity.credentialKey) && snapshot.manifest !== null;
    const serverUrl = connection?.serverUrl;

    if (!identity || !connection || !serverUrl || connection.phase !== 'connected_signed_in' || !connection.clientCompatible) {
      const transientConnection =
        connection !== null &&
        connection.serverUrl !== null &&
        connection.phase === 'connected_signed_in';
      if (retainedRemoteIdentity && transientConnection) {
        setSnapshot({
          ...snapshot,
          bound: true,
          remoteActive: false,
          error: connection?.failure?.message ?? snapshot.error,
        });
        return;
      }
      activeSession = null;
      activeIdentity = null;
      setSnapshot(fallbackSnapshot(bound, null, localAccount()));
      return;
    }

    try {
      if (transport.setBaseUrl && transport.baseUrl !== serverUrl) transport.setBaseUrl(serverUrl);
      const manifest = await fetchCapabilities();
      if (manifest.account.id !== identity.account.accountId) {
        throw new InvalidRemoteIdentityError('服务端账号与本地绑定不匹配');
      }
      const session = identity.credentialKey === activeIdentity?.credentialKey && activeSession
        ? activeSession
        : await exchangeSession();
      if (session.user.id !== identity.account.accountId || session.user.status !== 'active') {
        throw new InvalidRemoteIdentityError('服务端账号不匹配或已失效');
      }
      activeSession = session;
      activeIdentity = identity;
      rejectedCredentials.delete(identity.credentialKey);
      setSnapshot({
        capabilities: withServerCapabilities(baseCapabilities, manifest),
        manifest,
        session,
        bound: true,
        remoteActive: true,
        error: null,
      });
    } catch (cause) {
      const message = errorMessage(cause);
      // 已在线登录且已绑定后遇到网络/服务端临时故障：保留账号会话与服务端能力档案，
      // 仅把数据面降级回本地服务（remoteActive=false），避免离线时账号成员身份丢失变无权限；
      // 真正的登录失效（401/403/设备撤销）仍回退本地会话。
      const authFailure = cause instanceof InvalidRemoteIdentityError || isAuthFailure(message);
      if (authFailure) rejectedCredentials.add(identity.credentialKey);
      if (retainedRemoteIdentity && !authFailure) {
        setSnapshot({ ...snapshot, remoteActive: false, error: message });
      } else {
        activeSession = null;
        activeIdentity = null;
        setSnapshot(fallbackSnapshot(bound, message, localAccount()));
      }
    }
  }

  function refresh(): Promise<void> {
    if (disposed) return Promise.resolve();
    if (refreshRunning) {
      refreshQueued = true;
      return refreshRunning;
    }
    refreshRunning = (async () => {
      do {
        refreshQueued = false;
        if (!disposed) await refreshOnce();
      } while (refreshQueued && !disposed);
    })().finally(() => {
      refreshRunning = null;
    });
    return refreshRunning;
  }

  const unsubscribeSync = sync.subscribe((event) => {
    if (disposed) return;
    if (event.type === 'connection') {
      void persistServerUrl(event.connection.serverUrl);
    }
    if (event.type === 'connection' || event.type === 'status' || event.type === 'binding') {
      void refresh();
    }
  });

  async function start(): Promise<void> {
    if (started || disposed) return;
    started = true;
    let saved: string | null = null;
    try {
      saved = await meta.get(MOBILE_SERVER_URL_META_KEY);
    } catch (cause) {
      log?.(`online.serverUrl.read.failed=${errorMessage(cause)}`);
    }
    if (saved) {
      try {
        const current = await sync.readConnection();
        if (!current.serverUrl) await sync.connect(saved);
      } catch (cause) {
        log?.(`online.serverUrl.restore.failed=${errorMessage(cause)}`);
      }
    }
    await refresh();
  }

  const auth: AuthPort = {
    async restoreSession(): Promise<OnlineSession | null> {
      return snapshot.session;
    },
    async signIn(email: string, password: string): Promise<OnlineSession> {
      await sync.signIn({ email, password });
      await refresh();
      return snapshot.session;
    },
    async signUp(): Promise<OnlineSession> {
      throw new Error('移动端请在同步连接处登录已有账号；账号注册请使用 Web 端');
    },
    async signOut(): Promise<void> {
      await sync.signOut();
      activeSession = null;
      activeIdentity = null;
      await refresh();
    },
  };

  return {
    auth,
    start,
    refresh,
    renewSession,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot(): MobileOnlineSnapshot {
      return snapshot;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      unsubscribeSync();
      listeners.clear();
    },
  };
}

/** 能力特征键（测试/调试用）。 */
export function capabilityFeatureKeys(profile: CapabilityProfile): readonly AppFeature[] {
  return [...profile.features].sort();
}
