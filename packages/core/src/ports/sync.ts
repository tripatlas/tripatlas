/**
 * 本地同步只读模型端口。
 *
 * 面向 SyncPort 与 UI 暴露「服务端已应用基线 + 待发操作覆盖层」推导后的同步状态、
 * 冲突、计划级汇总与维护只读标记；UI 只消费这里的结果，不自行推导同步资格或冲突。
 */

/** 本地空间的同步绑定状态（只读视图）。 */
export interface LocalSyncBindingSnapshot {
  state: 'unbound' | 'bound';
  libraryId: string | null;
  accountId: string | null;
  instanceId: string | null;
  epoch: number | null;
  replicaId: string | null;
  bindingGeneration: number;
  readOnly: boolean;
  boundAt: string | null;
}

/** 维护闸门只读视图。 */
export interface LocalSyncMaintenanceSnapshot {
  active: boolean;
  reason: string | null;
}

/** 人工/同步游标只读视图。 */
export interface LocalSyncCursorSnapshot {
  librarySeq: number;
  updatedAt: string | null;
}

/** 冲突候选项（可能是服务端基线，也可能来自尚未确认的待发操作）。 */
export interface LocalSyncConflictCandidate {
  opId: string;
  replicaId: string;
  replicaSeq: number;
  value: unknown;
  valueHash: string;
  pending: boolean;
}

/** 一个寄存器上的并发冲突。 */
export interface LocalSyncConflictSummary {
  conflictId: string;
  planId: string;
  register: string;
  candidates: LocalSyncConflictCandidate[];
  /** 候选集中是否包含本机尚未被服务端确认的待发操作。 */
  includesPending: boolean;
}

/** 计划级同步状态汇总。 */
export interface LocalSyncPlanSummary {
  planId: string;
  pendingCount: number;
  quarantinedCount: number;
  openConflictCount: number;
  lifecycle: 'alive' | 'deleted' | 'conflict' | 'absent';
  deleted: boolean;
  activeVersionId: string | null;
  activeVersionStatus: 'active' | 'none' | 'conflict' | 'tombstoned' | 'missing' | 'content_conflict';
}

/** 读模型整体状态（供 UI/SyncPort 直接消费的单一状态字段）。 */
export type LocalSyncStatus =
  | 'unbound'
  | 'read_only'
  | 'conflict'
  | 'pending'
  | 'quarantined'
  | 'idle';

/**
 * 同步运行时状态只读快照（暂停原因、退避、尝试次数等）。
 *
 * 独立于 `LocalSyncStatus`：暂停/退避信息由协调器写入 `sync_runtime_state` 后通过本结构暴露，
 * 不改变既有 `LocalSyncStatus` 联合，避免破坏已有消费者。
 */
export interface LocalSyncRuntimeSnapshot {
  state: 'idle' | 'syncing' | 'backoff' | 'needs_relogin' | 'blocked' | 'repairing' | 'unbound';
  reasonCode: string | null;
  attemptCount: number;
  retryAfterAt: string | null;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastErrorCode: string | null;
  lastErrorAt: string | null;
  updatedAt: string | null;
}

/** 本地同步读模型：基线 + 待发覆盖层的完整推导结果。 */
export interface LocalSyncReadModel {
  binding: LocalSyncBindingSnapshot;
  maintenance: LocalSyncMaintenanceSnapshot;
  cursor: LocalSyncCursorSnapshot;
  /** 存在只读标记（绑定只读或维护闸门）时为 true。 */
  readOnly: boolean;
  status: LocalSyncStatus;
  /** 同步运行时状态（可选，尚未接入协调器时为 undefined）。 */
  runtime?: LocalSyncRuntimeSnapshot;
  pendingCount: number;
  quarantinedCount: number;
  conflicts: LocalSyncConflictSummary[];
  plans: LocalSyncPlanSummary[];
  generatedAt: string;
}

/** 读模型端口：由本地数据层实现，UI/SyncPort 只调用它。 */
export interface LocalSyncReadModelPort {
  read(): Promise<LocalSyncReadModel>;
}
