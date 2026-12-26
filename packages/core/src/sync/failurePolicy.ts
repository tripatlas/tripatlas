/**
 * 同步失败分类（纯函数，两端共享，不依赖 React / MUI）。
 *
 * 把 HTTP 状态码、服务端错误码、网络失败与本地 abort 映射到客户端应采取的恢复动作。
 * 硬规则：**只有** `PLAN_PURGED` / `LIBRARY_PURGED` / 显式解绑 / 显式移除本机副本 允许
 * `preserveLocalData = false`；其余任何失败路径都不得删除本地业务数据、绑定、游标、发件箱与冲突。
 */
import { resolveSyncFailureCopy, type SyncFailureCode } from './errorCopy.js';

/** 失败后协调器应采取的动作。 */
export type SyncFailureAction =
  | 'retry_backoff' // 普通 403 / 410 / 429 / 5xx / 网络 / 超时：退避后重试
  | 'pause_needs_relogin' // 401 / 403 DEVICE_REVOKED：暂停，等待同账号重新登录
  | 'blocked' // 403 ACCOUNT_BANNED / 配额 / 协议不兼容：阻塞，需用户或升级处理
  | 'purge_plan_scope' // 410 PLAN_PURGED：仅清该计划作用域
  | 'purge_library_scope' // 410 LIBRARY_PURGED：仅清本库同步元数据（业务数据保留）
  | 'snapshot_repair' // 409 CURSOR_AHEAD / SNAPSHOT_REQUIRED / LIBRARY_EPOCH_CHANGED：按快照引导修复
  | 'refresh_preview' // 409 PREVIEW_STALE：重新预览绑定合并（唯一要求重绑）
  | 'conflict_repair' // 409 CONFLICT：转入冲突修复路径
  | 'cancelled' // 本地 abort（维护抢占）：不算失败，不写表
  | 'idle'; // 无需处置（例如仅隔离单条孤儿操作）

export interface SyncFailureClassificationInput {
  /** HTTP 状态码（若服务端已响应）。 */
  readonly status?: number | null;
  /** 服务端或同步内核返回的错误码。 */
  readonly code?: string | null;
  /** 是否因网络层失败而未拿到响应。 */
  readonly network?: boolean;
  /** 是否被本地 abort（维护抢占）。 */
  readonly aborted?: boolean;
  /** 服务端 Retry-After 提示（毫秒，原样透传，夹取交给退避策略）。 */
  readonly retryAfterMs?: number | null;
}

export interface SyncFailureClassification {
  readonly action: SyncFailureAction;
  /** 归一化后的失败码（用于文案与日志，取 `resolveSyncFailureCopy` 的结果）。 */
  readonly code: SyncFailureCode;
  readonly preserveLocalData: boolean;
  /** 是否把尝试次数归零（成功/终止/取消时归零；纯退避时保留并自增）。 */
  readonly resetAttempts: boolean;
  readonly requiresRelogin: boolean;
  readonly requiresRebind: boolean;
  /** 仅在服务端给出 Retry-After 时存在。 */
  readonly retryAfterMs?: number;
}

interface BranchOptions {
  readonly action: SyncFailureAction;
  readonly code: SyncFailureCode;
  readonly preserveLocalData: boolean;
  readonly resetAttempts: boolean;
  readonly requiresRelogin?: boolean;
  readonly requiresRebind?: boolean;
  readonly retryAfterMs?: number;
}

function branch(options: BranchOptions): SyncFailureClassification {
  const result: {
    action: SyncFailureAction;
    code: SyncFailureCode;
    preserveLocalData: boolean;
    resetAttempts: boolean;
    requiresRelogin: boolean;
    requiresRebind: boolean;
    retryAfterMs?: number;
  } = {
    action: options.action,
    code: options.code,
    preserveLocalData: options.preserveLocalData,
    resetAttempts: options.resetAttempts,
    requiresRelogin: options.requiresRelogin ?? false,
    requiresRebind: options.requiresRebind ?? false,
  };
  if (options.retryAfterMs !== undefined) {
    result.retryAfterMs = options.retryAfterMs;
  }
  return result;
}

function resolveCode(input: SyncFailureClassificationInput): SyncFailureCode {
  return resolveSyncFailureCopy({
    status: input.status ?? null,
    code: input.code ?? null,
    network: input.network === true,
  }).code;
}

/**
 * 把一次失败输入映射为动作分类。
 *
 * 错误码优先于 HTTP 状态码（例如 `403 DEVICE_REVOKED` 不应退化为普通 `FORBIDDEN`）。
 */
export function classifySyncFailure(input: SyncFailureClassificationInput): SyncFailureClassification {
  const code = resolveCode(input);
  const codeText = typeof input.code === 'string' ? input.code : null;

  // 本地 abort：维护抢占，不算失败、不写任何表。
  if (input.aborted === true) {
    return branch({ action: 'cancelled', code, preserveLocalData: true, resetAttempts: true });
  }

  // 已知的传输/协议错误码优先；其余按状态码与网络失败分类。
  switch (codeText) {
    case 'SESSION_EXPIRED':
      return branch({
        action: 'pause_needs_relogin',
        code,
        preserveLocalData: true,
        resetAttempts: true,
        requiresRelogin: true,
      });
    case 'DEVICE_REVOKED':
      return branch({
        action: 'pause_needs_relogin',
        code,
        preserveLocalData: true,
        resetAttempts: true,
        requiresRelogin: true,
      });
    case 'ACCOUNT_BANNED':
      return branch({ action: 'blocked', code, preserveLocalData: true, resetAttempts: true });
    case 'PLAN_PURGED':
      // 仅清该计划作用域：其它计划与本地数据保留，故此处 preserveLocalData=false 仅针对该作用域。
      return branch({ action: 'purge_plan_scope', code, preserveLocalData: false, resetAttempts: true });
    case 'LIBRARY_PURGED':
      // 只清本库同步元数据，业务数据保留。
      return branch({ action: 'purge_library_scope', code, preserveLocalData: true, resetAttempts: true });
    case 'CURSOR_AHEAD':
    case 'SNAPSHOT_REQUIRED':
    case 'LIBRARY_EPOCH_CHANGED':
      return branch({
        action: 'snapshot_repair',
        code,
        preserveLocalData: true,
        resetAttempts: true,
      });
    case 'PREVIEW_STALE':
      return branch({
        action: 'refresh_preview',
        code,
        preserveLocalData: true,
        resetAttempts: true,
        requiresRebind: true,
      });
    case 'UNSUPPORTED_PROTOCOL_VERSION':
    case 'UNSUPPORTED_MERGE_RULES_VERSION':
    case 'CLIENT_VERSION_TOO_OLD':
      return branch({ action: 'blocked', code, preserveLocalData: true, resetAttempts: true });
    case 'SYNC_QUOTA_EXCEEDED':
      return branch({ action: 'blocked', code, preserveLocalData: true, resetAttempts: true });
    case 'ORPHANED_BY_PURGE':
      // 仅把该操作移入隔离区，不影响其它同步。
      return branch({ action: 'idle', code, preserveLocalData: true, resetAttempts: true });
    case 'RATE_LIMITED': {
      const retryAfterMs = typeof input.retryAfterMs === 'number' ? input.retryAfterMs : undefined;
      return branch({
        action: 'retry_backoff',
        code,
        preserveLocalData: true,
        resetAttempts: false,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      });
    }
    case 'CONFLICT':
      return branch({
        action: 'conflict_repair',
        code,
        preserveLocalData: true,
        resetAttempts: true,
      });
    case 'INVALID_SERVER_URL':
    case 'REDIRECT_BLOCKED':
      return branch({ action: 'blocked', code, preserveLocalData: true, resetAttempts: true });
    default:
      break;
  }

  // 网络层失败（未拿到响应）。
  if (input.network === true) {
    const retryAfterMs = typeof input.retryAfterMs === 'number' ? input.retryAfterMs : undefined;
    return branch({
      action: 'retry_backoff',
      code,
      preserveLocalData: true,
      resetAttempts: false,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    });
  }

  const status = input.status ?? null;
  if (status === 401) {
    return branch({
      action: 'pause_needs_relogin',
      code,
      preserveLocalData: true,
      resetAttempts: true,
      requiresRelogin: true,
    });
  }
  if (status === 403) {
    // 普通 403（非 DEVICE_REVOKED / ACCOUNT_BANNED）：退避重试。
    return branch({ action: 'retry_backoff', code, preserveLocalData: true, resetAttempts: false });
  }
  if (status === 410) {
    // 普通 410 GONE（未带具体 code）：退避后重试，不删数据。
    return branch({ action: 'retry_backoff', code, preserveLocalData: true, resetAttempts: false });
  }
  if (status === 409) {
    return branch({
      action: 'conflict_repair',
      code,
      preserveLocalData: true,
      resetAttempts: true,
    });
  }
  if (status === 413) {
    return branch({ action: 'blocked', code, preserveLocalData: true, resetAttempts: true });
  }
  if (status === 429) {
    const retryAfterMs = typeof input.retryAfterMs === 'number' ? input.retryAfterMs : undefined;
    return branch({
      action: 'retry_backoff',
      code,
      preserveLocalData: true,
      resetAttempts: false,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    });
  }
  if (typeof status === 'number' && status >= 500) {
    return branch({ action: 'retry_backoff', code, preserveLocalData: true, resetAttempts: false });
  }

  // 未知失败：保守退避，绝不动数据。
  return branch({ action: 'retry_backoff', code, preserveLocalData: true, resetAttempts: false });
}
