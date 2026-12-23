/**
 * 账号自有计划自动纳入个人同步库。
 *
 * 目标模型：账号自有的活跃计划默认属于该账号的个人计划库（不再有“在线专用”二等公民）。
 * - 首次绑定准备（/bind/begin）时把尚未入库的本人计划基线化入账号库；
 * - 已存在个人库的账号新建计划时立即入库。
 */
import {
  applyOp,
  computeSnapshotForkMerge,
  listConflicts,
  projectPlan,
  SYNC_MERGE_RULES_VERSION,
  SYNC_PROTOCOL_VERSION,
  type MergeState,
  type SyncOp,
} from '@tripatlas/sync';

import type { Config } from '../../config.js';
import type { Database, Row, Tx } from '../../db/driver/types.js';
import { AppError } from '../../lib/errors.js';
import { readQuotaLimits } from './checkpoint.js';
import { assertProjectedEntityLimits } from './entityLimits.js';
import { materializeServerPlanProjection } from './projectionMaterializer.js';
import { exportPlanRegisters } from './planRegisters.js';
import { recordPublishedBindingBlobs, registerProjectionBlobRefs } from './bindingStaging.js';
import { SyncLibraryRepository, type LibraryRow } from './repository.js';

type SqlExecutor = Pick<Database, 'query' | 'exec'>;

export type AutoEnrollConfig = Pick<
  Config,
  | 'syncMaxOpsPerPlan'
  | 'syncMaxMembersPerPlan'
  | 'syncMaxVersionsPerPlan'
  | 'syncMaxExpensesPerPlan'
>;

function emptyState(library: LibraryRow): MergeState {
  return {
    libraryId: library.id,
    protocolVersion: library.protocol_version ?? SYNC_PROTOCOL_VERSION,
    mergeRulesVersion: library.merge_rules_version ?? SYNC_MERGE_RULES_VERSION,
    knowledge: { frontier: {}, sparse: [] },
    maxLamport: 0,
    plans: {},
    appliedOps: {},
    origins: {},
    purgedPlanIds: [],
  };
}

async function loadEnrollState(repo: SyncLibraryRepository, library: LibraryRow): Promise<MergeState> {
  const row = await repo.findState(library.id);
  if (row) return JSON.parse(row.state_json) as MergeState;
  return emptyState(library);
}

interface QuotaUsageRow extends Row {
  storage_bytes: number | string;
  op_count: number | string;
  blob_count: number | string;
}

async function checkAutoEnrollQuota(
  tx: SqlExecutor,
  libraryId: string,
  ops: readonly SyncOp[],
  blobRefs: readonly { sha256: string; byteSize: number }[],
): Promise<void> {
  const limits = await readQuotaLimits(tx, libraryId);
  const usageRows = await tx.query<QuotaUsageRow>(
    'SELECT storage_bytes, op_count, blob_count FROM sync_quota_usage WHERE library_id = ?',
    [libraryId],
  );
  const usage = usageRows.rows[0];
  const usedOps = Number(usage?.op_count ?? 0);
  const usedStorage = Number(usage?.storage_bytes ?? 0);
  const usedBlobs = Number(usage?.blob_count ?? 0);

  let opsBytes = 0;
  for (const op of ops) opsBytes += Buffer.byteLength(JSON.stringify(op), 'utf8');

  let newBlobs = 0;
  let newBlobBytes = 0;
  for (const blob of blobRefs) {
    const existing = await tx.query<{ sha256: string }>('SELECT sha256 FROM sync_blobs WHERE sha256 = ?', [blob.sha256]);
    if (existing.rows.length === 0) {
      newBlobs += 1;
      newBlobBytes += blob.byteSize;
    }
  }

  if (usedOps + ops.length > limits.max_ops) {
    throw new AppError(
      409,
      'SYNC_QUOTA_EXCEEDED',
      { reason: 'op_log_limit_exceeded', op_count: usedOps, incoming: ops.length, max_ops: limits.max_ops },
      '账号计划库操作日志数超过上限',
    );
  }
  if (usedStorage + opsBytes + newBlobBytes > limits.max_storage_bytes) {
    throw new AppError(
      409,
      'SYNC_QUOTA_EXCEEDED',
      { reason: 'storage_quota_exceeded', storage_bytes: usedStorage, max_storage_bytes: limits.max_storage_bytes },
      '账号计划库存储配额不足',
    );
  }
  if (usedBlobs + newBlobs > limits.max_blobs) {
    throw new AppError(
      409,
      'SYNC_QUOTA_EXCEEDED',
      { reason: 'blob_quota_exceeded', blob_count: usedBlobs, max_blobs: limits.max_blobs },
      '账号计划库附件数量超过上限',
    );
  }
}

async function enrollOnePlan(
  tx: Tx,
  repo: SyncLibraryRepository,
  library: LibraryRow,
  state: MergeState,
  userId: string,
  planId: string,
  now: string,
  config?: AutoEnrollConfig,
): Promise<boolean> {
  if (state.plans[planId]) return false;
  const exported = await exportPlanRegisters(tx, planId);
  const fork = computeSnapshotForkMerge({
    libraryId: library.id,
    protocolVersion: library.protocol_version ?? SYNC_PROTOCOL_VERSION,
    mergeRulesVersion: library.merge_rules_version ?? SYNC_MERGE_RULES_VERSION,
    bindingSessionId: `enroll_${planId}`,
    localPlans: { [planId]: exported.registers },
    remotePlans: {},
  });
  await checkAutoEnrollQuota(tx, library.id, fork.ops, exported.blobRefs);

  let lastSeq = 0;
  for (const op of fork.ops) {
    const applied = applyOp(state, op);
    if (applied.status !== 'applied') {
      throw new AppError(
        409,
        'CONFLICT',
        { reason: 'enroll_baseline_conflict', plan_id: planId, op_id: op.opId, code: applied.code ?? applied.status },
        '计划基线应用失败',
      );
    }
    const seqInfo = await repo.allocateLibrarySeq(library.id, now);
    lastSeq = seqInfo.librarySeq;
    await repo.insertOp({
      libraryId: library.id,
      librarySeq: seqInfo.librarySeq,
      opId: op.opId,
      planId: op.planId,
      replicaId: op.replicaId,
      replicaSeq: op.replicaSeq,
      lamport: op.lamport,
      actorMemberId: op.actorMemberId,
      actorUserId: userId,
      deviceId: null,
      opType: 'baseline',
      payloadHash: op.payloadHash,
      payloadJson: JSON.stringify(op),
      createdAt: now,
    });
    await repo.bumpQuotaUsage(library.id, Buffer.byteLength(JSON.stringify(op), 'utf8'), now);
  }

  if (exported.blobRefs.length > 0) {
    await recordPublishedBindingBlobs(tx, {
      libraryId: library.id,
      userId,
      blobs: exported.blobRefs,
      now,
    });
  }

  const projection = projectPlan(state, planId);
  if (config) assertProjectedEntityLimits(projection, config);
  await materializeServerPlanProjection(tx, projection, {
    now,
    fallbackOwnerUserId: userId,
    libraryId: library.id,
  });
  const conflicts = listConflicts(state).filter((conflict) => conflict.planId === planId);
  await repo.replaceConflicts(
    library.id,
    planId,
    conflicts.map((conflict) => ({
      conflictId: conflict.conflictId,
      register: conflict.register,
      candidates: conflict.candidates,
    })),
    now,
  );
  await registerProjectionBlobRefs(tx, {
    libraryId: library.id,
    planId,
    projection,
    now,
  });

  await tx.exec(
    `INSERT INTO plan_library_bindings
       (plan_id, library_id, owner_user_id, binding_session_id, bound_by_device_id, baseline_seq,
        bound_at, created_at, updated_at)
     VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, ?)
     ON CONFLICT (plan_id) DO UPDATE SET
       library_id = excluded.library_id,
       owner_user_id = excluded.owner_user_id,
       baseline_seq = excluded.baseline_seq,
       updated_at = excluded.updated_at`,
    [planId, library.id, userId, lastSeq, now, now, now],
  );
  return true;
}

/**
 * 把账号尚未入库的自有活跃计划全部基线化进个人库。
 *
 * @returns 新入库的计划数。
 */
export async function enrollExistingAccountPlans(
  tx: Tx,
  repo: SyncLibraryRepository,
  library: LibraryRow,
  userId: string,
  now: string,
  config?: AutoEnrollConfig,
): Promise<number> {
  const rows = await tx.query<{ id: string }>(
    `SELECT p.id AS id
       FROM plans p
       LEFT JOIN plan_library_bindings b ON b.plan_id = p.id
      WHERE p.owner_user_id = ?
        AND p.deleted_at IS NULL
        AND b.plan_id IS NULL
      ORDER BY p.id ASC`,
    [userId],
  );
  if (rows.rows.length === 0) return 0;
  const state = await loadEnrollState(repo, library);
  let enrolled = 0;
  let lastSeq = library.library_seq;
  for (const row of rows.rows) {
    const changed = await enrollOnePlan(tx, repo, library, state, userId, row.id, now, config);
    if (changed) enrolled += 1;
  }
  if (enrolled > 0) {
    const latest = await repo.lockLibrary(library.id);
    lastSeq = latest?.library_seq ?? lastSeq;
    await repo.upsertState({
      libraryId: library.id,
      epoch: library.epoch,
      librarySeq: lastSeq,
      stateJson: JSON.stringify(state),
      now,
    });
  }
  return enrolled;
}

/**
 * 新建计划时自动入库：仅当账号已经存在个人同步库。
 */
export async function enrollNewPlanIfAccountLibrary(
  tx: Tx,
  userId: string,
  planId: string,
  now: string,
  config?: AutoEnrollConfig,
): Promise<boolean> {
  const libraryRows = await tx.query<LibraryRow>(
    'SELECT * FROM plan_libraries WHERE account_user_id = ?',
    [userId],
  );
  const existing = libraryRows.rows[0];
  if (!existing) return false;
  const repo = new SyncLibraryRepository(tx);
  const library = await repo.lockLibrary(existing.id);
  if (!library) return false;
  const binding = await repo.findBindingByPlan(planId);
  if (binding) return false;
  const state = await loadEnrollState(repo, library);
  const changed = await enrollOnePlan(tx, repo, library, state, userId, planId, now, config);
  if (changed) {
    const latest = await repo.lockLibrary(library.id);
    await repo.upsertState({
      libraryId: library.id,
      epoch: library.epoch,
      librarySeq: latest?.library_seq ?? library.library_seq,
      stateJson: JSON.stringify(state),
      now,
    });
  }
  return changed;
}
