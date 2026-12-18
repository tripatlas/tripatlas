/**
 * 统一错误类型与错误码。
 *
 * 错误码 → HTTP 的映射严格对齐服务端错误码与 HTTP 映射。
 */

/** 服务端错误码与 HTTP 映射 的错误码全集。 */
export const ERROR_CODES = [
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'PLAN_DELETED',
  'CONFLICT',
  'VALIDATION_FAILED',
  'LINK_EXPIRED',
  'DRAFT_EXPIRED',
  'LINK_REVOKED',
  'LINK_NOT_FOUND',
  'PASSWORD_REQUIRED',
  'PASSWORD_LOCKED',
  'RATE_LIMITED',
  'SPLIT_SUM_MISMATCH',
  'SPLIT_NO_PARTICIPANTS',
  'SETTLEMENT_NET_NOT_ZERO',
  'IMPORT_NOT_PARSED',
  'PAGINATION_REQUIRED',
  'PAGE_SIZE_EXCEEDED',
  'INVALID_SORT_FIELD',
  'INVALID_FILTER',
  'METHOD_NOT_ALLOWED',
  'SUPER_ADMIN_FORBIDDEN_AMOUNT_MUTATION',
  'SUPER_ADMIN_FORBIDDEN_PAYMENT_ACT',
  'SUPER_ADMIN_FORBIDDEN_SHARE_DELETE',
  'SELF_ELEVATION_FORBIDDEN',
  'LAST_SUPER_ADMIN_PROTECTED',
  'MEMBER_UNSETTLED_BALANCE',
  'AI_CONFIG_INVALID',
  'AI_KEY_MISSING',
  'AI_KEY_UNREADABLE',
  'AI_ENDPOINT_BLOCKED',
  'AI_UNREACHABLE',
  'AI_TIMEOUT',
  'AI_CANCELLED',
  'AI_REDIRECT_BLOCKED',
  'AI_AUTH_FAILED',
  'AI_MODEL_NOT_FOUND',
  'AI_RATE_LIMITED',
  'AI_REQUEST_REJECTED',
  'AI_UPSTREAM_ERROR',
  'AI_BAD_RESPONSE',
  'AI_NOT_CONFIGURED',
  'AI_QUOTA_EXCEEDED',
  'AI_BUSY',
  'AI_OUTPUT_INVALID',
  'AI_JOB_FINISHED',
  'AI_INTERRUPTED',
  'PLAN_INFO_INCOMPLETE',
  'INSTANCE_LOCK_LOST',
  'MAINTENANCE_WINDOW',
  'MAINTENANCE_WINDOW_REQUIRED',
  'HTTPS_REQUIRED',
  'DEVICE_REVOKED',
  'ACCOUNT_BANNED',
  'DEVICE_LIMIT_REACHED',
  'PLAN_BOUND_COMMAND_ONLY',
  'BASELINE_REQUIRED',
  'PREVIEW_STALE',
  'CONFLICT_CANDIDATES',
  'CURSOR_AHEAD',
  'LEGACY_SYNC_RETIRED',
  'SNAPSHOT_REQUIRED',
  'PLAN_PURGED',
  'LIBRARY_PURGED',
  'LIBRARY_EPOCH_CHANGED',
  'ORPHANED_BY_PURGE',
  'UNSUPPORTED_PROTOCOL_VERSION',
  'UNSUPPORTED_MERGE_RULES_VERSION',
  'CLIENT_VERSION_TOO_OLD',
  'SYNC_INVALID_OP',
  'SYNC_QUOTA_EXCEEDED',
  'INVALID_OP',
  'INVALID_REGISTER_PATH',
  'INVALID_REGISTER_VALUE',
  'DUPLICATE_WRITE',
  'UNSORTED_WRITES',
  'PAYLOAD_HASH_MISMATCH',
  'NON_SEQUENTIAL_REPLICA_SEQ',
  'LAMPORT_NOT_MONOTONIC',
  'ORIGIN_EQUIVOCATION',
  'OP_ID_REUSE',
  'INVALID_RESOLUTION',
  'UNKNOWN_RESOLVED_CANDIDATE',
  'RESOLUTION_NOT_COVERED',
  'CHOSEN_VALUE_MISMATCH',
  'OWNER_MEMBER_ID_COLLISION',
  'MISSING_LOCAL_OWNER',
  'MULTIPLE_LOCAL_OWNERS',
  'MISSING_REMOTE_OWNER',
  'INVALID_CAUSAL_CONTEXT',
  'INTERNAL_ERROR',
] as const;

/** 错误码字面量联合。 */
export type ErrorCode = (typeof ERROR_CODES)[number];

/** 业务异常：携带 HTTP 状态码、错误码与结构化补充信息。 */
export class AppError extends Error {
  /** HTTP 状态码。 */
  readonly status: number;
  /** 业务错误码。 */
  readonly code: ErrorCode;
  /** 附加信息（字段级校验错误、所需角色等）。 */
  readonly details: Record<string, unknown>;

  constructor(status: number, code: ErrorCode, details: Record<string, unknown> = {}, message?: string) {
    super(message ?? code);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }

  /** 403 权限不足。 */
  static forbidden(details: Record<string, unknown> = {}, message?: string): AppError {
    return new AppError(403, 'FORBIDDEN', details, message);
  }

  /** 401 未登录。 */
  static unauthorized(message = '未登录或登录态已过期'): AppError {
    return new AppError(401, 'UNAUTHORIZED', {}, message);
  }

  /** 404 资源不存在。 */
  static notFound(message = '资源不存在'): AppError {
    return new AppError(404, 'NOT_FOUND', {}, message);
  }

  /** 409 冲突。 */
  static conflict(details: Record<string, unknown> = {}, message = '资源版本冲突'): AppError {
    return new AppError(409, 'CONFLICT', details, message);
  }

  /** 400 校验失败。 */
  static validation(fields: Record<string, unknown>, message = '参数校验失败'): AppError {
    return new AppError(400, 'VALIDATION_FAILED', { fields }, message);
  }

  /**
   * 410 资源已过期 —— 保留它的**写**语义：读取仍返回 200（带 `expired: true`），
   * 只有「已过期就不能再写」的动作（如采纳 / 打回过期草稿）才用它。
   *
   * @param code 具体错误码（如 `DRAFT_EXPIRED`）。
   * @param details 附加信息。
   * @param message 中文提示（直接展示给用户）。
   */
  static gone(code: ErrorCode, details: Record<string, unknown> = {}, message?: string): AppError {
    return new AppError(410, code, details, message);
  }
}
