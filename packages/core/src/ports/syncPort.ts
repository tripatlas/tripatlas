/**
 * 同步端口（UI 唯一依赖的同步门面）。
 *
 * 只定义接口与只读视图模型；实现放在 `@tripatlas/local-data`（需读本地读模型）。
 * 不依赖 Node / DOM / React / MUI，也不导入 `@tripatlas/sync`。
 */
import type { SyncErrorRetryPolicy, SyncFailureCode } from '../sync/errorCopy.js';
import type { SyncConflictView } from '../sync/conflictViewModel.js';

/** 连接状态。 */
export type SyncConnectionPhase =
  | 'disconnected' // 未配置服务端地址
  | 'connected_signed_out' // 已连接，未登录
  | 'connected_signed_in' // 已登录并持有设备凭证
  | 'connected_paused'; // 登录态失效 / 设备被撤销 / 账号被封禁

export interface SyncConnectionAccountView {
  readonly accountId: string;
  readonly displayName: string;
  readonly email: string;
}

export interface SyncConnectionDeviceView {
  readonly deviceId: string;
  readonly label: string;
  readonly issuedAt: string;
  readonly state: 'active' | 'revoked' | 'missing';
}

export interface SyncVersionIssueView {
  readonly clientVersion?: string | null;
  readonly minClientVersion?: string | null;
  readonly recommendedClientVersion?: string | null;
  readonly serverVersion?: string | null;
  readonly protocolVersion?: number | null;
  readonly mergeRulesVersion?: number | null;
}

export interface SyncConnectionFailureView extends SyncVersionIssueView {
  readonly code: SyncFailureCode;
  readonly message: string;
  readonly retry: SyncErrorRetryPolicy;
}

export interface SyncConnectionView {
  readonly phase: SyncConnectionPhase;
  readonly serverUrl: string | null;
  readonly instanceId: string | null;
  readonly protocolVersion: number | null;
  readonly mergeRulesVersion: number | null;
  readonly minClientVersion: string | null;
  readonly recommendedClientVersion?: string | null;
  readonly serverVersion?: string | null;
  readonly clientVersion?: string;
  readonly clientCompatible: boolean;
  readonly account: SyncConnectionAccountView | null;
  readonly deviceCredential: SyncConnectionDeviceView | null;
  readonly requiresRelogin: boolean;
  readonly failure: SyncConnectionFailureView | null;
}

export interface SyncRuntimeView {
  readonly state: 'idle' | 'syncing' | 'backoff' | 'needs_relogin' | 'blocked' | 'repairing' | 'unbound';
  readonly reasonCode: string | null;
  readonly attemptCount: number;
  readonly retryAfterAt: string | null;
  readonly lastSuccessAt: string | null;
  readonly lastErrorCode: string | null;
}

export interface SyncStatusFailureView extends SyncVersionIssueView {
  readonly code: SyncFailureCode;
  readonly message: string;
}

export interface SyncStatusView {
  readonly binding: 'unbound' | 'bound';
  readonly libraryId: string | null;
  readonly epoch: number | null;
  readonly cursorLibrarySeq: number;
  readonly runtime: SyncRuntimeView | null;
  readonly pendingCount: number;
  readonly quarantinedCount: number;
  readonly openConflictCount: number;
  readonly maintenance: { readonly active: boolean; readonly reason: string | null };
  readonly readOnly: boolean;
  readonly canSync: boolean;
  readonly failure: SyncStatusFailureView | null;
  /** 本机存在共享计划离线副本的计划 id（账号成员发现后建立；自有绑定可为空）。 */
  readonly sharedPlanIds?: readonly string[];
}

export interface SyncBindPreviewStatsView {
  readonly localPlans: number;
  readonly remoteOnlyPlans: number;
  readonly localOnlyPlans: number;
  readonly sameIdPlans: number;
  readonly baselineOps: number;
  readonly equalRegisters: number;
  readonly localOnlyRegisters: number;
  readonly concurrentRegisters: number;
}

export interface SyncBindConfirmationView {
  readonly title: string;
  readonly points: readonly string[];
}

export interface SyncBindPreviewView {
  readonly bindingSessionId: string;
  readonly previewToken: string;
  readonly previewHash: string;
  readonly manifestHash: string;
  readonly localPlanCount: number;
  readonly stats: SyncBindPreviewStatsView;
  readonly conflictsIntroduced: number;
  readonly quota: { readonly maxStorageBytes: number; readonly maxBlobs: number };
  readonly estimatedUploadBytes: number;
  readonly stagedBlobCount: number;
  readonly expiresAt: string;
  /** 复用 core/sync/userCopy 的确认文案（含明文、无 E2EE、同名不同 ID 保留两份等要点）。 */
  readonly confirmation: SyncBindConfirmationView;
}

export interface SyncBindResultView {
  readonly libraryId: string;
  readonly epoch: number;
  readonly librarySeq: number;
  readonly boundPlanIds: readonly string[];
  readonly baselineOps: number;
  readonly openConflictCount: number;
  readonly idempotent: boolean;
}

export type SyncPassOutcome =
  | 'idle'
  | 'pushed'
  | 'pulled'
  | 'paused'
  | 'needs_relogin'
  | 'blocked'
  | 'backoff'
  | 'repairing'
  | 'cancelled'
  | 'unbound';

export interface SyncPassFailureView extends SyncVersionIssueView {
  readonly code: SyncFailureCode;
  readonly message: string;
  readonly retryAfterAt: string | null;
}

export interface SyncPassResultView {
  readonly outcome: SyncPassOutcome;
  readonly pushedOps: number;
  readonly acceptedAcks: number;
  readonly pulledOps: number;
  readonly cursorLibrarySeq: number;
  readonly changedPlanIds: readonly string[];
  readonly failure: SyncPassFailureView | null;
  /** `repairing` 且服务端拒绝已绑定库 fork 预览时降级为快照引导，标记 true（不静默覆盖）。 */
  readonly degraded?: boolean;
  readonly degradedReason?: string | null;
  /** 本轮同步产生的权限变更/本地清理提示（角色降级、失去共享计划访问等）。 */
  readonly notices?: readonly string[];
}

export interface SyncDeviceView {
  readonly credentialId: string;
  readonly label: string;
  readonly tokenHint: string;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
  readonly revokedAt: string | null;
  readonly isThisDevice: boolean;
}

export interface SyncResolveResultView {
  readonly planId: string;
  readonly register: string;
  readonly conflictId: string;
  readonly opId: string;
  readonly pushed: boolean;
}

export interface SyncUnbindResultView {
  readonly mode: 'online' | 'offline_clear_pending';
  /** 该模式下会清理（或离线时提示将清理）的待发操作数量。 */
  readonly clearedPendingOps: number;
  readonly localDataRetained: true;
  readonly remoteLibraryRetained: true;
  /** 离线模式下返回给用户的未发送操作去向说明；在线解绑为 null。 */
  readonly note: string | null;
}

export type SyncChangeEvent =
  | { readonly type: 'connection'; readonly connection: SyncConnectionView }
  | { readonly type: 'status'; readonly status: SyncStatusView }
  | { readonly type: 'maintenance'; readonly active: boolean; readonly reason: string | null }
  | {
      readonly type: 'data-changed';
      readonly planIds: readonly string[];
      readonly reason: 'pull' | 'bootstrap' | 'purge' | 'unbind';
      /** 因成员移除/解绑或计划不可用而被清理的共享计划 id。 */
      readonly removedPlanIds?: readonly string[];
    }
  | { readonly type: 'binding'; readonly state: 'unbound' | 'bound'; readonly libraryId: string | null }
  | { readonly type: 'conflict'; readonly openCount: number };

export type SyncNowReason = 'manual' | 'foreground' | 'network' | 'local-change' | 'interval' | 'bind' | 'unbind';

export interface SyncResolveConflictInput {
  readonly planId: string;
  readonly register: string;
  readonly conflictId: string;
  readonly resolvedCandidateIds: readonly string[];
  readonly chosen: { candidateId: string } | { value: unknown };
}

/**
 * 同步端口：连接、绑定、状态、设备、冲突、维护与生命周期。
 *
 * 所有方法都不改变本地业务数据，除非显式调用 `unbind` / `removeLocalCopy`。
 */
export interface SyncPort {
  /* ── 连接与登录（不改变本地空间） ───────────────────── */
  connect(serverUrl: string): Promise<SyncConnectionView>;
  negotiate(): Promise<SyncConnectionView>;
  signIn(input: { email: string; password: string; deviceLabel?: string }): Promise<SyncConnectionView>;
  /** 接收由 Web 一次性移交码兑换得到的设备凭证并建立连接；不绕过已有绑定账号保护。 */
  adoptDeviceCredential(input: {
    serverUrl: string;
    deviceId: string;
    token: string;
    label?: string;
    issuedAt?: string;
    account: { accountId: string; displayName: string; email: string };
  }): Promise<SyncConnectionView>;
  /** 只撤销并删除本机设备凭证与会话；保留绑定、游标、冲突与发件箱。 */
  signOut(): Promise<SyncConnectionView>;
  /** 同账号重新登录后换取新设备凭证并恢复同步。 */
  relogin(input: { email: string; password: string }): Promise<SyncConnectionView>;
  /** 断开当前同步服务器：清服务端地址、协议状态、会话缓存与设备凭证；保留本地计划、绑定、游标、冲突与发件箱，供更换服务器使用。 */
  disconnect(): Promise<SyncConnectionView>;
  readConnection(): Promise<SyncConnectionView>;

  /* ── 绑定：只有 confirmBind 才建立同步关系 ───────────── */
  /** 内部：导出本地寄存器 → bind/begin → bind/preview → 返回预览令牌与合并统计。 */
  beginBind(): Promise<SyncBindPreviewView>;
  /** 校验基线 → 上传暂存 blob → bind/confirm → 建立绑定 → 首次同步。 */
  confirmBind(input: { bindingSessionId: string; previewHash: string }): Promise<SyncBindResultView>;
  cancelBind(input: { bindingSessionId: string }): Promise<void>;

  /* ── 同步状态与手动触发 ───────────────────────────── */
  readStatus(): Promise<SyncStatusView>;
  syncNow(input?: { reason?: SyncNowReason }): Promise<SyncPassResultView>;

  /* ── 设备（会话态，用于撤销其它设备） ──────────────── */
  listDevices(): Promise<SyncDeviceView[]>;
  revokeDevice(input: { credentialId: string }): Promise<void>;

  /* ── 冲突：本地读模型为权威，解决走本地命令 + 推送 ── */
  listConflicts(): Promise<SyncConflictView[]>;
  resolveConflict(input: SyncResolveConflictInput): Promise<SyncResolveResultView>;

  /* ── 维护只读与数据变更订阅 ───────────────────────── */
  readMaintenance(): Promise<{ active: boolean; reason: string | null; readOnly: boolean }>;
  subscribe(listener: (event: SyncChangeEvent) => void): () => void;

  /* ── 生命周期 ─────────────────────────────────────── */
  /** 解绑：清游标/快照/冲突/发件箱与同步表，保留本地数据与远端库。 */
  unbind(input: { mode: 'online' | 'offline_clear_pending' }): Promise<SyncUnbindResultView>;
  /**
   * @deprecated 本地清空和恢复由持久化收尾端口负责；本兼容方法最早在 2.0.0 移除。
   * 在清空/恢复本地数据前捕获当前空间的同步凭证清理动作。
   * 业务清空或恢复成功后调用返回的函数：尽力撤销服务端设备/会话并清除当前空间同步凭证；
   * 清空/恢复失败时不得调用。无凭证时返回空操作。
   */
  prepareSyncCredentialCleanup(): Promise<() => Promise<void>>;
  /** “移除本机副本”：清业务数据 + 同步表 + 同步凭证（单独确认）。 */
  removeLocalCopy(input: { confirmed: boolean }): Promise<void>;
}
