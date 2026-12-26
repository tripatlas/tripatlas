/**
 * 账号计划库检查点：持久化包装快照并压缩已覆盖的操作日志。
 *
 * 检查点保存压缩前沿、合并内核快照（活跃候选、因果知识与 purgedPlanIds）、
 * 冲突、purge 墓碑、副本向量与协议/合并规则版本；生成成功后才删除
 * `library_seq <= 压缩前沿` 的旧操作日志并扣减配额占用。
 */
import {
  exportSnapshot,
  hashCanonicalValue,
  listConflicts,
  type MergeState,
  type MergeSnapshot,
} from '@tripatlas/sync';

import type { Database, Row } from '../../db/driver/types.js';
import { AppError } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import type { LibraryRow } from './repository.js';

type QueryExecutor = Pick<Database, 'query' | 'exec'>;

export const DEFAULT_QUOTA = {
  max_storage_bytes: 512 * 1024 * 1024,
  max_ops: 200_000,
  max_snapshot_bytes: 64 * 1024 * 1024,
  max_blobs: 10_000,
};

export interface QuotaLimits {
  max_storage_bytes: number;
  max_ops: number;
  max_snapshot_bytes: number;
  max_blobs: number;
}

export interface PurgeTombstoneEntry {
  plan_id: string;
  library_epoch: number;
  purge_seq: number;
  purged_at: string;
}

export interface SyncSnapshotPayload {
  snapshot_id?: string;
  library_id: string;
  epoch: number;
  library_seq: number;
  purge_watermark: number;
  protocol_version: number;
  merge_rules_version: number;
  compacted_until?: number;
  replica_ids?: string[];
  conflicts?: unknown[];
  purge_tombstones?: PurgeTombstoneEntry[];
  /** 对 `snapshot` 规范化后的内容摘要（`sha256:<hex>`），用于客户端校验快照完整性。 */
  state_hash: string;
  snapshot: MergeSnapshot;
}

export interface LatestSnapshot {
  id: string;
  libraryId: string;
  epoch: number;
  librarySeq: number;
  purgeWatermark: number;
  createdAt: string;
  payload: SyncSnapshotPayload;
}

/** 读取账号计划库生效的配额上限（库级覆盖行优先，否则使用默认值）。 */
export async function readQuotaLimits(executor: Pick<Database, 'query'>, libraryId: string): Promise<QuotaLimits> {
  const result = await executor.query<Row>('SELECT * FROM sync_quota_limits WHERE library_id = ?', [libraryId]);
  const row = result.rows[0];
  if (!row) return { ...DEFAULT_QUOTA };
  return {
    max_storage_bytes: Number(row['max_storage_bytes'] ?? DEFAULT_QUOTA.max_storage_bytes),
    max_ops: Number(row['max_ops'] ?? DEFAULT_QUOTA.max_ops),
    max_snapshot_bytes: Number(row['max_snapshot_bytes'] ?? DEFAULT_QUOTA.max_snapshot_bytes),
    max_blobs: Number(row['max_blobs'] ?? DEFAULT_QUOTA.max_blobs),
  };
}

async function readPurgeTombstones(executor: Pick<Database, 'query'>, libraryId: string): Promise<PurgeTombstoneEntry[]> {
  const result = await executor.query<Row>(
    `SELECT plan_id, library_epoch, purge_seq, purged_at
       FROM plan_purge_tombstones
      WHERE library_id = ?
      ORDER BY purge_seq ASC, plan_id ASC`,
    [libraryId],
  );
  return result.rows.map((row) => ({
    plan_id: String(row['plan_id']),
    library_epoch: Number(row['library_epoch']),
    purge_seq: Number(row['purge_seq']),
    purged_at: String(row['purged_at']),
  }));
}

/** 组装包装层快照；`compacted_until` 仅在检查点持久化时写入。 */
export async function buildSnapshotPayload(
  executor: Pick<Database, 'query'>,
  input: {
    library: LibraryRow;
    state: MergeState;
    librarySeq: number;
    snapshotId?: string;
    compactedUntil?: number;
  },
): Promise<SyncSnapshotPayload> {
  const snapshot = exportSnapshot(input.state);
  const replicaIds = new Set<string>([
    ...Object.keys(snapshot.knowledge.frontier),
    ...snapshot.knowledge.sparse.map((origin) => origin.replicaId),
  ]);
  const payload: SyncSnapshotPayload = {
    library_id: input.library.id,
    epoch: input.library.epoch,
    library_seq: input.librarySeq,
    purge_watermark: input.library.purge_watermark,
    protocol_version: snapshot.protocolVersion,
    merge_rules_version: snapshot.mergeRulesVersion,
    replica_ids: [...replicaIds].sort(),
    conflicts: listConflicts(input.state).map((conflict) => ({
      plan_id: conflict.planId,
      register: conflict.register,
      conflict_id: conflict.conflictId,
      candidates: conflict.candidates,
    })),
    purge_tombstones: await readPurgeTombstones(executor, input.library.id),
    state_hash: hashCanonicalValue(snapshot),
    snapshot,
  };
  if (input.snapshotId !== undefined) payload.snapshot_id = input.snapshotId;
  if (input.compactedUntil !== undefined) payload.compacted_until = input.compactedUntil;
  return payload;
}

/** 读取最新持久化快照；没有或内容损坏时返回 null。 */
export async function findLatestSnapshot(
  executor: Pick<Database, 'query'>,
  libraryId: string,
): Promise<LatestSnapshot | null> {
  const result = await executor.query<Row>(
    `SELECT id, library_id, epoch, library_seq, purge_watermark, snapshot_json, created_at
       FROM sync_snapshots
      WHERE library_id = ?
      ORDER BY library_seq DESC, created_at DESC
      LIMIT 1`,
    [libraryId],
  );
  const row = result.rows[0];
  if (!row) return null;
  let payload: SyncSnapshotPayload;
  try {
    payload = JSON.parse(String(row['snapshot_json'])) as SyncSnapshotPayload;
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object' || !payload.snapshot) return null;
  if (typeof payload.state_hash !== 'string' || payload.state_hash.length === 0) {
    try {
      payload.state_hash = hashCanonicalValue(payload.snapshot);
    } catch {
      return null;
    }
  }
  return {
    id: String(row['id']),
    libraryId: String(row['library_id']),
    epoch: Number(row['epoch']),
    librarySeq: Number(row['library_seq']),
    purgeWatermark: Number(row['purge_watermark']),
    createdAt: String(row['created_at']),
    payload,
  };
}

export interface CreateCheckpointInput {
  library: LibraryRow;
  librarySeq: number;
  state: MergeState;
  now: string;
  snapshotId?: string;
  /** 仅替换快照，不压缩 <= librarySeq 的操作日志（用于跨账号计划迁移后保留目标库日志）。 */
  keepOps?: boolean;
}

export interface CreateCheckpointResult {
  snapshotId: string;
  snapshotBytes: number;
  compactedOps: number;
  deletedOpBytes: number;
}

/**
 * 持久化检查点并删除已被覆盖的操作日志（必须在库行锁事务内调用）。
 * 快照超过 `max_snapshot_bytes` 时抛出 `SYNC_QUOTA_EXCEEDED`，由调用方事务回滚。
 */
export async function createCheckpoint(
  tx: QueryExecutor,
  input: CreateCheckpointInput,
): Promise<CreateCheckpointResult> {
  const limits = await readQuotaLimits(tx, input.library.id);
  const snapshotId = input.snapshotId ?? newId('snap');
  const payload = await buildSnapshotPayload(tx, {
    library: input.library,
    state: input.state,
    librarySeq: input.librarySeq,
    snapshotId,
    compactedUntil: input.librarySeq,
  });
  const snapshotJson = JSON.stringify(payload);
  const snapshotBytes = Buffer.byteLength(snapshotJson, 'utf8');
  if (snapshotBytes > limits.max_snapshot_bytes) {
    throw new AppError(
      409,
      'SYNC_QUOTA_EXCEEDED',
      {
        reason: 'snapshot_too_large',
        snapshot_bytes: snapshotBytes,
        max_snapshot_bytes: limits.max_snapshot_bytes,
      },
      '同步快照超过大小上限',
    );
  }

  const existingSnapshots = await tx.query<{ snapshot_json: string }>(
    'SELECT snapshot_json FROM sync_snapshots WHERE library_id = ?',
    [input.library.id],
  );
  let previousSnapshotBytes = 0;
  for (const row of existingSnapshots.rows) {
    previousSnapshotBytes += Buffer.byteLength(String(row.snapshot_json), 'utf8');
  }
  await tx.exec('DELETE FROM sync_snapshots WHERE library_id = ?', [input.library.id]);
  await tx.exec(
    `INSERT INTO sync_snapshots
       (id, library_id, epoch, library_seq, purge_watermark, snapshot_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      snapshotId,
      input.library.id,
      input.library.epoch,
      input.librarySeq,
      input.library.purge_watermark,
      snapshotJson,
      input.now,
    ],
  );

  let deletedOpBytes = 0;
  let compactedOps = 0;
  if (!input.keepOps) {
    const compactedRows = await tx.query<{ payload_json: string }>(
      'SELECT payload_json FROM sync_ops WHERE library_id = ? AND library_seq <= ?',
      [input.library.id, input.librarySeq],
    );
    for (const row of compactedRows.rows) {
      deletedOpBytes += Buffer.byteLength(String(row.payload_json), 'utf8');
    }
    compactedOps = compactedRows.rows.length;
    if (compactedOps > 0) {
      await tx.exec('DELETE FROM sync_ops WHERE library_id = ? AND library_seq <= ?', [
        input.library.id,
        input.librarySeq,
      ]);
    }
  }

  const usageRows = await tx.query<Row>(
    'SELECT storage_bytes, op_count, snapshot_bytes FROM sync_quota_usage WHERE library_id = ?',
    [input.library.id],
  );
  const usage = usageRows.rows[0];
  if (usage) {
    const nextStorage = Math.max(
      0,
      Number(usage['storage_bytes'] ?? 0) - previousSnapshotBytes + snapshotBytes - deletedOpBytes,
    );
    const nextOpCount = input.keepOps
      ? Number(usage['op_count'] ?? 0)
      : Math.max(0, Number(usage['op_count'] ?? 0) - compactedOps);
    await tx.exec(
      'UPDATE sync_quota_usage SET storage_bytes = ?, op_count = ?, snapshot_bytes = ?, updated_at = ? WHERE library_id = ?',
      [nextStorage, nextOpCount, snapshotBytes, input.now, input.library.id],
    );
  } else {
    await tx.exec(
      `INSERT INTO sync_quota_usage (library_id, storage_bytes, op_count, snapshot_bytes, blob_count, updated_at)
       VALUES (?, ?, 0, ?, 0, ?)`,
      [input.library.id, snapshotBytes, snapshotBytes, input.now],
    );
  }

  return { snapshotId, snapshotBytes, compactedOps, deletedOpBytes };
}
