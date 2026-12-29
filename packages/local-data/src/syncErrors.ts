/**
 * 本地同步端口、协调器的错误类型与同步线级错误响应解析。
 *
 * 与 `@tripatlas/core` 的 `classifySyncFailure` / `SyncFailureCode` 对齐：
 * 这里只定义本地同步内部抛出的**结构性**错误码，不重复定义任何用户文案；
 * 面向用户的描述统一走 `describeSyncError` / `resolveSyncFailureCopy`。
 */
import type { SyncTransportResponse } from '@tripatlas/core';

export type SyncPortErrorCode =
  | 'NOT_CONNECTED'
  | 'NOT_SIGNED_IN'
  | 'PREVIEW_STALE'
  | 'BIND_SESSION_NOT_FOUND'
  | 'PROTOCOL_INCOMPATIBLE'
  | 'DEGRADED_FORK'
  | 'INVALID_STATE'
  | 'CONFIRM_REQUIRED'
  | 'ACTOR_MEMBER_UNRESOLVED'
  | 'BLOB_BYTES_MISSING'
  | 'BLOB_INTEGRITY_MISMATCH'
  | 'ACCOUNT_SWITCH_BLOCKED'
  | 'ACCOUNT_BOUND_IN_OTHER_SPACE'
  | 'CONFLICT_NOT_RESOLVABLE';

export class SyncPortError extends Error {
  constructor(
    readonly code: SyncPortErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'SyncPortError';
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export interface WireErrorInfo {
  readonly code: string | null;
  readonly reason: string | null;
  readonly details: Record<string, unknown>;
}

/**
 * 读取服务端错误体：优先 `{error:{code,details}}`，缺失时回退顶层 `code`/`details`。
 */
export function readWireError(json: unknown): WireErrorInfo {
  const root = asRecord(json);
  if (!root) return { code: null, reason: null, details: {} };
  const nested = asRecord(root['error']);
  const details = nested ? asRecord(nested['details']) ?? {} : asRecord(root['details']) ?? {};
  const rawCode = nested?.['code'] ?? root['code'];
  const code = typeof rawCode === 'string' ? rawCode : null;
  const rawReason = details['reason'] ?? root['reason'];
  const reason = typeof rawReason === 'string' ? rawReason : null;
  return { code, reason, details };
}

export function wireErrorCode(json: unknown): string | null {
  return readWireError(json).code;
}

export function wireErrorReason(json: unknown): string | null {
  return readWireError(json).reason;
}

export function wireErrorPlanId(json: unknown): string | null {
  const info = readWireError(json);
  const nestedPlan = info.details['plan_id'] ?? info.details['planId'];
  if (typeof nestedPlan === 'string' && nestedPlan.length > 0) return nestedPlan;
  const root = asRecord(json);
  const top = root?.['plan_id'];
  return typeof top === 'string' && top.length > 0 ? top : null;
}

/** 读取服务端 Retry-After 提示（毫秒）：优先错误详情 `retry_after_ms`，其次响应头秒数。 */
export function wireRetryAfterMs(response: Pick<SyncTransportResponse, 'json' | 'headers'>): number | undefined {
  const info = readWireError(response.json);
  const bodyMs = info.details['retry_after_ms'] ?? asRecord(response.json)?.['retry_after_ms'];
  if (typeof bodyMs === 'number' && Number.isFinite(bodyMs)) return bodyMs;
  const headers = response.headers;
  if (!headers) return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== 'retry-after') continue;
    const seconds = Number(value.trim());
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
  }
  return undefined;
}

/** 将错误携带或响应头给出的 retryAfterMs 换算为绝对时间，保留给同步调度与退避状态。 */
export function retryAfterAtFromMs(retryAfterMs: unknown, nowIso: string): string | null {
  if (typeof retryAfterMs !== 'number' || !Number.isFinite(retryAfterMs) || retryAfterMs < 0) return null;
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) return null;
  return new Date(nowMs + retryAfterMs).toISOString();
}

export type SyncCoordinatorErrorCode =
  | 'NOT_BOUND'
  | 'MAINTENANCE_ACTIVE'
  | 'BINDING_GENERATION_MISMATCH'
  | 'LIBRARY_EPOCH_CHANGED'
  | 'CREDENTIAL_MISSING'
  | 'TRANSPORT_FAILED'
  | 'HTTP_ERROR'
  | 'PROTOCOL_INCOMPATIBLE'
  | 'PULL_CURSOR_AHEAD'
  | 'SNAPSHOT_INVALID'
  | 'SNAPSHOT_HASH_MISMATCH'
  | 'ACK_APPLY_DEFERRED'
  | 'ACK_INVALID'
  | 'MISSING_ORIGIN';

/**
 * 协调器错误（风格对齐 `BoundSyncError`）。
 *
 * `code` 用于程序分支与日志；`cause` 保留原始错误（例如 `SyncTransportError`）以便诊断。
 */
export class SyncCoordinatorError extends Error {
  constructor(
    readonly code: SyncCoordinatorErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'SyncCoordinatorError';
  }
}
