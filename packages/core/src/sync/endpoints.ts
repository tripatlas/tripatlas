/**
 * 同步端点常量与默认限额（纯数据）。
 *
 * 供协调器与端侧传输适配器共享路径、默认超时与响应上限；不导入 `@tripatlas/sync`，
 * 也不依赖 Node / DOM / React / MUI。
 */

/** 同步 API 版本前缀。 */
export const SYNC_API_PREFIX = '/api/sync/v1';

/** 同步相关端点（路径相对服务端根）。 */
export const SYNC_ENDPOINTS = {
  protocol: `${SYNC_API_PREFIX}/protocol`,
  push: `${SYNC_API_PREFIX}/push`,
  pull: `${SYNC_API_PREFIX}/pull`,
  snapshot: `${SYNC_API_PREFIX}/snapshot`,
  conflicts: `${SYNC_API_PREFIX}/conflicts`,
  bindBegin: `${SYNC_API_PREFIX}/bind/begin`,
  bindPreview: `${SYNC_API_PREFIX}/bind/preview`,
  bindConfirm: `${SYNC_API_PREFIX}/bind/confirm`,
  bindCancel: `${SYNC_API_PREFIX}/bind/cancel`,
  /** 绑定会话内的 blob 暂存端点。 */
  bindBlobs: (sessionId: string): string =>
    `${SYNC_API_PREFIX}/bind/${encodeURIComponent(sessionId)}/blobs`,
  /** 账号私有草稿（仅作者本人可见）推送与增量拉取。 */
  privateDraftsPush: `${SYNC_API_PREFIX}/private-drafts/push`,
  privateDraftsPull: `${SYNC_API_PREFIX}/private-drafts/pull`,
  blobs: `${SYNC_API_PREFIX}/blobs`,
  blobBySha: (sha256: string): string => `${SYNC_API_PREFIX}/blobs/${encodeURIComponent(sha256)}`,
  authLogin: '/api/auth/login',
  authLogout: '/api/auth/logout',
  authDeviceSession: '/api/auth/device-session',
  authDeviceLogout: '/api/auth/device-logout',
  deviceCredentials: '/api/auth/device-credentials',
  meDeviceCredentials: '/api/me/device-credentials',
  meDeviceCredential: (credentialId: string): string =>
    `/api/me/device-credentials/${encodeURIComponent(credentialId)}`,
} as const;

/** 默认超时与响应上限（实现侧可覆盖，但不得超过上限）。 */
export const SYNC_DEFAULTS = {
  /** 普通同步请求默认超时。 */
  requestTimeoutMs: 30_000,
  /** 快照拉取默认超时（体量更大）。 */
  snapshotTimeoutMs: 120_000,
  /** 普通响应体上限（字节）。 */
  maxResponseBytes: 8 * 1024 * 1024,
  /** 单页 pull 条数。 */
  pullPageSize: 50,
  /** 单次 pass 的最大页数。 */
  maxPagesPerPass: 20,
  /** 单次 pass 的最大操作条数。 */
  maxOpsPerPass: 1_000,
} as const;
