/**
 * 同步协议与共享内核错误码。
 *
 * 这里的错误码是客户端、服务端与后续文档文案映射的唯一来源；
 * 新增错误码时同时补充本常量对象，保持 `SyncErrorCode` 联合类型自动收敛。
 */

export const SYNC_ERROR_CODES = {
  /** 绑定预览基线在确认前发生变化，需要重新预览并换用新的绑定会话。 */
  PREVIEW_STALE: 'PREVIEW_STALE',
  /** 已绑定计划的在线写入缺少基线令牌。 */
  BASELINE_REQUIRED: 'BASELINE_REQUIRED',
  /** 在线命令或同步投影遇到并发冲突，需要显式解决。 */
  CONFLICT: 'CONFLICT',
  /** 拉取游标超出服务端已分配位置。 */
  CURSOR_AHEAD: 'CURSOR_AHEAD',
  /** 拉取游标早于服务端已压缩的检查点，需要按快照引导。 */
  SNAPSHOT_REQUIRED: 'SNAPSHOT_REQUIRED',
  /** 设备凭证已被撤销，停止同步但保留本地副本。 */
  DEVICE_REVOKED: 'DEVICE_REVOKED',
  /** 账号已被封禁，停止同步但保留本地副本。 */
  ACCOUNT_BANNED: 'ACCOUNT_BANNED',
  /** 目标计划已被彻底清除。 */
  PLAN_PURGED: 'PLAN_PURGED',
  /** 整个账号计划库已被清除。 */
  LIBRARY_PURGED: 'LIBRARY_PURGED',
  /** 库级 epoch 已变化，需要重新评估快照或 fork。 */
  LIBRARY_EPOCH_CHANGED: 'LIBRARY_EPOCH_CHANGED',
  /** 操作指向已彻底清除实体的旧操作，不得复活。 */
  ORPHANED_BY_PURGE: 'ORPHANED_BY_PURGE',
  /** 已绑定计划只接受命令层写入，旧路由必须拒绝。 */
  PLAN_BOUND_COMMAND_ONLY: 'PLAN_BOUND_COMMAND_ONLY',
  /** 操作信封协议版本不受支持。 */
  UNSUPPORTED_PROTOCOL_VERSION: 'UNSUPPORTED_PROTOCOL_VERSION',
  /** 操作信封合并规则版本不受支持。 */
  UNSUPPORTED_MERGE_RULES_VERSION: 'UNSUPPORTED_MERGE_RULES_VERSION',
  /** 客户端版本低于同步要求的最低版本。 */
  CLIENT_VERSION_TOO_OLD: 'CLIENT_VERSION_TOO_OLD',
  /** 操作信封结构、字段或规范化校验失败。 */
  INVALID_OP: 'INVALID_OP',
  /** 寄存器路径不符合语法或不在规范分类中。 */
  INVALID_REGISTER_PATH: 'INVALID_REGISTER_PATH',
  /** 寄存器值不符合规范值规则或该寄存器 schema。 */
  INVALID_REGISTER_VALUE: 'INVALID_REGISTER_VALUE',
  /** 同一操作内重复写入同一寄存器。 */
  DUPLICATE_WRITE: 'DUPLICATE_WRITE',
  /** 操作内写入未按寄存器路径字节序严格排序。 */
  UNSORTED_WRITES: 'UNSORTED_WRITES',
  /** 操作载荷哈希与信封内容不一致。 */
  PAYLOAD_HASH_MISMATCH: 'PAYLOAD_HASH_MISMATCH',
  /** 副本序号不连续或因果上下文不满足作者自身前缀连续约束。 */
  NON_SEQUENTIAL_REPLICA_SEQ: 'NON_SEQUENTIAL_REPLICA_SEQ',
  /** Lamport 深度未大于因果上下文依赖的最大深度。 */
  LAMPORT_NOT_MONOTONIC: 'LAMPORT_NOT_MONOTONIC',
  /** 同一副本序号被用于不同的操作（或同一操作出现不同内容）。 */
  ORIGIN_EQUIVOCATION: 'ORIGIN_EQUIVOCATION',
  /** 同一操作 ID 被复用为不同来源或不同载荷。 */
  OP_ID_REUSE: 'OP_ID_REUSE',
  /** 解决操作形状不合法。 */
  INVALID_RESOLUTION: 'INVALID_RESOLUTION',
  /** 解决操作引用了未知的候选写入。 */
  UNKNOWN_RESOLVED_CANDIDATE: 'UNKNOWN_RESOLVED_CANDIDATE',
  /** 解决操作引用的候选写入未被其因果上下文覆盖。 */
  RESOLUTION_NOT_COVERED: 'RESOLUTION_NOT_COVERED',
  /** 解决操作选定候选或显式选值与实际写入值不一致。 */
  CHOSEN_VALUE_MISMATCH: 'CHOSEN_VALUE_MISMATCH',
  /** fork 合并时本地与服务端 owner 成员 ID 重映射发生冲突。 */
  OWNER_MEMBER_ID_COLLISION: 'OWNER_MEMBER_ID_COLLISION',
  /** 本地计划缺少 active 的唯一 owner 成员。 */
  MISSING_LOCAL_OWNER: 'MISSING_LOCAL_OWNER',
  /** 本地计划存在多个 active owner 成员。 */
  MULTIPLE_LOCAL_OWNERS: 'MULTIPLE_LOCAL_OWNERS',
  /** 同 ID 计划在服务端缺少 owner 成员 ID。 */
  MISSING_REMOTE_OWNER: 'MISSING_REMOTE_OWNER',
  /** 因果上下文结构不合法（副本 ID、序号、前沿或稀疏集）。 */
  INVALID_CAUSAL_CONTEXT: 'INVALID_CAUSAL_CONTEXT',
} as const;

export type SyncErrorCode = (typeof SYNC_ERROR_CODES)[keyof typeof SYNC_ERROR_CODES];

/** 操作应用结果状态。 */
export type ApplyStatus = 'applied' | 'duplicate' | 'deferred' | 'orphaned' | 'invalid';

/** 同步内核统一异常：携带稳定错误码与可序列化细节。 */
export class SyncKernelError extends Error {
  readonly code: SyncErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: SyncErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'SyncKernelError';
    this.code = code;
    this.details = details;
  }
}

/** 判断任意字符串是否为已知同步错误码。 */
export function isSyncErrorCode(value: unknown): value is SyncErrorCode {
  return (
    typeof value === 'string' &&
    (Object.prototype.hasOwnProperty.call(SYNC_ERROR_CODES, value) as boolean)
  );
}
