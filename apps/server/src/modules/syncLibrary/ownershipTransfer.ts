/**
 * 跨账号所有权转移时的同步计划库迁移。
 *
 * 仅由 `plans/service.ts` 的 `transferOwnership` 在同一事务内调用：
 * - 将计划当前合并态寄存器迁移到目标账号的计划库，并生成目标库基线操作；
 * - 把目标库基线日志、快照、投影、冲突、blob 引用与配额迁移到目标账号；
 * - 从源账号库移除该计划的状态、日志、快照与冲突，并提升双方库代次；
 * - 任何校验失败都抛错回滚整个转移事务。
 */
import {
  applyOp,
  computeSnapshotForkMerge,
  createMergeState,
  listConflicts,
  memberRegisterPath,
  projectPlan,
  purgePlan,
  SYNC_MERGE_RULES_VERSION,
  SYNC_PROTOCOL_VERSION,
  type MergeState,
} from '@tripatlas/sync';

import type { Tx } from '../../db/driver/types.js';
import { AppError } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { insertUploadRegistration } from './blobOwnership.js';
import { registerProjectionBlobRefs } from './bindingStaging.js';
import { createCheckpoint, readQuotaLimits } from './checkpoint.js';
import { materializeServerPlanProjection } from './projectionMaterializer.js';
import {
  SyncLibraryRepository,
  type LibraryRow,
  type SqlExecutor,
} from './repository.js';

/** 构造同步计划库迁移错误。 */
function conflict(reason: string, message: string, details: Record<string, unknown> = {}): AppError {
  return AppError.conflict({ reason, ...details }, message);
}

/** 读取账号库合并态；缺失时返回空状态，损坏或不匹配时拒绝迁移。 */
async function readMergeState(repo: SyncLibraryRepository, library: LibraryRow): Promise<MergeState> {
  const row = await repo.findState(library.id);
  if (!row) {
    return createMergeState({
      libraryId: library.id,
      protocolVersion: library.protocol_version ?? SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: library.merge_rules_version ?? SYNC_MERGE_RULES_VERSION,
    });
  }
  let parsed: MergeState;
  try {
    parsed = JSON.parse(row.state_json) as MergeState;
  } catch {
    throw conflict('library_state_corrupt', '同步库状态损坏', { library_id: library.id });
  }
  if (!parsed || typeof parsed !== 'object' || parsed.libraryId !== library.id) {
    throw conflict('library_state_mismatch', '同步库状态与账号库不一致', { library_id: library.id });
  }
  return parsed;
}

/** 读取账号库当前全部 blob 引用 sha 集合。 */
async function distinctBlobShas(executor: SqlExecutor, libraryId: string): Promise<Set<string>> {
  const result = await executor.query<{ sha256: string }>(
    'SELECT DISTINCT sha256 FROM sync_blob_refs WHERE library_id = ?',
    [libraryId],
  );
  return new Set(result.rows.map((row) => row.sha256));
}

/** 查询 sync_blobs 中每个 sha 的字节数。 */
async function blobByteSize(executor: SqlExecutor, sha256: string): Promise<number> {
  const result = await executor.query<{ byte_size: number }>(
    'SELECT byte_size FROM sync_blobs WHERE sha256 = ?',
    [sha256],
  );
  return Number(result.rows[0]?.byte_size ?? 0);
}

/** 调整指定账号库的 blob 配额（夹取到 >= 0）。 */
async function adjustBlobQuota(
  executor: SqlExecutor,
  libraryId: string,
  deltaBytes: number,
  deltaBlobs: number,
  now: string,
): Promise<void> {
  if (deltaBytes === 0 && deltaBlobs === 0) return;
  const result = await executor.query<{ storage_bytes: number; blob_count: number }>(
    'SELECT storage_bytes, blob_count FROM sync_quota_usage WHERE library_id = ?',
    [libraryId],
  );
  const row = result.rows[0];
  if (row) {
    const nextStorage = Math.max(0, Number(row.storage_bytes ?? 0) + deltaBytes);
    const nextBlobs = Math.max(0, Number(row.blob_count ?? 0) + deltaBlobs);
    await executor.exec(
      'UPDATE sync_quota_usage SET storage_bytes = ?, blob_count = ?, updated_at = ? WHERE library_id = ?',
      [nextStorage, nextBlobs, now, libraryId],
    );
    return;
  }
  if (deltaBytes > 0 || deltaBlobs > 0) {
    await executor.exec(
      `INSERT INTO sync_quota_usage (library_id, storage_bytes, op_count, snapshot_bytes, blob_count, updated_at)
       VALUES (?, ?, 0, 0, ?, ?)`,
      [libraryId, Math.max(0, deltaBytes), Math.max(0, deltaBlobs), now],
    );
  }
}

/** 已绑定计划所有权转移输入。 */
export interface BoundPlanOwnershipTransferInput {
  planId: string;
  /** 当前 owner 账号。 */
  fromUserId: string;
  /** 当前 owner 对应的计划成员 id。 */
  fromMemberId: string;
  /** 目标成员关联账号。 */
  toUserId: string;
  /** 目标成员 id。 */
  toMemberId: string;
  /** 仅运营单计划迁移且目标账号尚未加入计划时提供：在目标库基线与投影中创建新 owner 成员。 */
  targetMember?: {
    memberId: string;
    displayName: string;
    seq: number;
  };
  now: string;
}

/** 已绑定计划所有权转移迁移结果。 */
export interface BoundPlanOwnershipTransferResult {
  source_library_id: string;
  target_library_id: string;
  source_epoch: number;
  target_epoch: number;
  source_library_seq: number;
  target_library_seq: number;
  baseline_ops: number;
  migrated_blobs: number;
}

/**
 * 在调用方事务内迁移已绑定计划的同步库；未绑定时返回 null（走未绑定转移路径）。
 */
export async function transferBoundPlanOwnership(
  executor: Tx,
  input: BoundPlanOwnershipTransferInput,
): Promise<BoundPlanOwnershipTransferResult | null> {
  const repo = new SyncLibraryRepository(executor);
  const binding = await repo.findBindingByPlan(input.planId);
  if (!binding) return null;
  if (binding.owner_user_id !== input.fromUserId) {
    throw conflict('binding_owner_mismatch', '计划绑定归属与当前所有者不一致', { plan_id: input.planId });
  }
  let sourceLibrary = await repo.findLibraryById(binding.library_id);
  if (!sourceLibrary) throw conflict('library_missing', '同步计划库不存在', { library_id: binding.library_id });
  if (sourceLibrary.account_user_id !== input.fromUserId) {
    throw conflict('library_owner_mismatch', '同步计划库归属与当前所有者不一致', { library_id: sourceLibrary.id });
  }
  let targetLibrary = await repo.findLibraryByAccount(input.toUserId);
  if (!targetLibrary) {
    targetLibrary = await repo.ensureLibrary(input.toUserId, () => newId('lib'), input.now);
  }
  if (!targetLibrary) throw conflict('target_library_missing', '无法创建目标账号同步库');
  if (targetLibrary.id === sourceLibrary.id) {
    throw conflict('same_library', '目标账号已拥有同一同步计划库');
  }

  // 按库 id 排序加锁，避免双向转移互相死锁。
  const lockOrder = [sourceLibrary.id, targetLibrary.id].sort();
  for (const libraryId of lockOrder) {
    await repo.lockLibrary(libraryId);
  }
  const lockedSource = await repo.findLibraryById(sourceLibrary.id);
  const lockedTarget = await repo.findLibraryById(targetLibrary.id);
  if (!lockedSource || !lockedTarget) throw conflict('library_missing', '同步计划库不存在');
  sourceLibrary = lockedSource;
  targetLibrary = lockedTarget;

  const lockedBinding = await repo.findBindingByPlan(input.planId);
  if (
    !lockedBinding ||
    lockedBinding.library_id !== sourceLibrary.id ||
    lockedBinding.owner_user_id !== input.fromUserId
  ) {
    throw conflict('binding_changed', '计划绑定已变化，请重试');
  }

  const sourceState = await readMergeState(repo, sourceLibrary);
  if (!sourceState.plans[input.planId]) {
    throw conflict('plan_state_missing', '同步库状态缺少该计划', { plan_id: input.planId });
  }
  const openConflicts = listConflicts(sourceState).filter((item) => item.planId === input.planId);
  if (openConflicts.length > 0) {
    throw conflict('sync_conflicts_open', '计划存在未解决的同步冲突，请先解决冲突后再转移所有权', {
      conflict_count: openConflicts.length,
    });
  }
  const targetState = await readMergeState(repo, targetLibrary);
  if (targetState.purgedPlanIds.includes(input.planId)) {
    throw conflict('plan_purged_in_target_library', '目标同步库已清除该计划');
  }
  if (targetState.plans[input.planId]) {
    throw conflict('plan_already_in_target_library', '目标同步库已存在该计划');
  }

  // 从源库当前合并态提取全部已解析寄存器，并交换 owner/admin 角色。
  const sourceProjection = projectPlan(sourceState, input.planId);
  const registers: Record<string, unknown> = {};
  for (const [registerPath, projected] of Object.entries(sourceProjection.registers)) {
    if (projected.status === 'conflict') {
      throw conflict('sync_conflicts_open', '计划存在未解决的同步冲突，请先解决冲突后再转移所有权', {
        register: registerPath,
      });
    }
    if (projected.status === 'resolved') {
      registers[registerPath] = projected.value;
    }
  }
  if (input.targetMember) {
    const targetMember = input.targetMember;
    if (!targetMember.memberId || targetMember.memberId === input.fromMemberId) {
      throw conflict('target_member_invalid', '目标成员不合法');
    }
    registers[memberRegisterPath(targetMember.memberId, 'profile')] = {
      displayName: targetMember.displayName,
      seq: targetMember.seq,
    };
    registers[memberRegisterPath(targetMember.memberId, 'lifecycle')] = { status: 'active' };
  }
  registers[memberRegisterPath(input.fromMemberId, 'role')] = 'admin';
  registers[memberRegisterPath(input.toMemberId, 'role')] = 'owner';

  const bindingSessionId = newId('bind');
  let baselineOps: ReturnType<typeof computeSnapshotForkMerge>['ops'];
  try {
    const fork = computeSnapshotForkMerge({
      libraryId: targetLibrary.id,
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      bindingSessionId,
      localPlans: { [input.planId]: registers },
      remotePlans: {},
    });
    baselineOps = fork.ops;
  } catch (error) {
    throw conflict(
      'transfer_registers_invalid',
      `无法生成目标同步库基线：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (baselineOps.length === 0) {
    throw conflict('transfer_registers_empty', '计划没有可迁移的同步数据');
  }
  for (const op of baselineOps) {
    const applied = applyOp(targetState, op);
    if (applied.status !== 'applied') {
      throw conflict('transfer_baseline_conflict', '无法将计划迁移到目标同步库', {
        status: applied.status,
      });
    }
  }
  const targetProjection = projectPlan(targetState, input.planId);
  const planConflicts = listConflicts(targetState).filter((item) => item.planId === input.planId);

  // 计算迁移前后的 blob 引用变化与目标库配额是否足够。
  const targetShasBefore = await distinctBlobShas(executor, targetLibrary.id);
  const sourceShasBefore = await distinctBlobShas(executor, sourceLibrary.id);
  const movedRefs = await executor.query<{ sha256: string }>(
    'SELECT DISTINCT sha256 FROM sync_blob_refs WHERE library_id = ? AND plan_id = ?',
    [sourceLibrary.id, input.planId],
  );
  const movedShas = movedRefs.rows.map((row) => row.sha256);
  let addedBlobCount = 0;
  let addedBlobBytes = 0;
  for (const sha256 of new Set(movedShas)) {
    if (targetShasBefore.has(sha256)) continue;
    addedBlobCount += 1;
    addedBlobBytes += await blobByteSize(executor, sha256);
  }

  const baselinePayloads = baselineOps.map((op) => ({ op, payloadJson: JSON.stringify(op) }));
  let baselineBytes = 0;
  for (const item of baselinePayloads) {
    baselineBytes += Buffer.byteLength(item.payloadJson, 'utf8');
  }
  const limits = await readQuotaLimits(executor, targetLibrary.id);
  const targetUsageRows = await executor.query<{
    storage_bytes: number;
    op_count: number;
    blob_count: number;
  }>(
    'SELECT storage_bytes, op_count, blob_count FROM sync_quota_usage WHERE library_id = ?',
    [targetLibrary.id],
  );
  const targetUsage = targetUsageRows.rows[0];
  const usedOps = Number(targetUsage?.op_count ?? 0);
  const usedStorage = Number(targetUsage?.storage_bytes ?? 0);
  const usedBlobs = Number(targetUsage?.blob_count ?? 0);
  if (usedOps + baselineOps.length > limits.max_ops) {
    throw new AppError(
      413,
      'SYNC_QUOTA_EXCEEDED',
      {
        reason: 'ops_limit',
        library_id: targetLibrary.id,
        used: usedOps,
        required: baselineOps.length,
        limit: limits.max_ops,
      },
      '目标账号同步空间操作数配额不足',
    );
  }
  if (usedStorage + baselineBytes + addedBlobBytes > limits.max_storage_bytes) {
    throw new AppError(
      413,
      'SYNC_QUOTA_EXCEEDED',
      {
        reason: 'storage_limit',
        library_id: targetLibrary.id,
        used: usedStorage,
        required: baselineBytes + addedBlobBytes,
        limit: limits.max_storage_bytes,
      },
      '目标账号同步空间存储配额不足',
    );
  }
  if (usedBlobs + addedBlobCount > limits.max_blobs) {
    throw new AppError(
      413,
      'SYNC_QUOTA_EXCEEDED',
      {
        reason: 'blobs_limit',
        library_id: targetLibrary.id,
        used: usedBlobs,
        required: addedBlobCount,
        limit: limits.max_blobs,
      },
      '目标账号同步空间附件配额不足',
    );
  }

  // 写入目标库基线操作日志与配额。
  let lastSeq = targetLibrary.library_seq;
  for (const { op, payloadJson } of baselinePayloads) {
    const allocated = await repo.allocateLibrarySeq(targetLibrary.id, input.now);
    lastSeq = allocated.librarySeq;
    await repo.insertOp({
      libraryId: targetLibrary.id,
      librarySeq: allocated.librarySeq,
      opId: op.opId,
      planId: input.planId,
      replicaId: op.replicaId,
      replicaSeq: op.replicaSeq,
      lamport: op.lamport,
      actorMemberId: op.actorMemberId,
      actorUserId: input.toUserId,
      deviceId: null,
      opType: 'baseline',
      payloadHash: op.payloadHash,
      payloadJson,
      createdAt: input.now,
    });
    await repo.bumpQuotaUsage(targetLibrary.id, Buffer.byteLength(payloadJson, 'utf8'), input.now);
  }

  // 目标库投影与冲突：先切换绑定归属，再以目标库新状态重新物化计划与成员角色。
  const linkRows = await executor.query<{ member_id: string; user_id: string | null }>(
    'SELECT member_id, user_id FROM plan_member_accounts WHERE plan_id = ?',
    [input.planId],
  );
  const accountLinks: Record<string, string> = {};
  for (const row of linkRows.rows) {
    if (row.user_id) accountLinks[row.member_id] = row.user_id;
  }
  if (input.targetMember) {
    accountLinks[input.targetMember.memberId] = input.toUserId;
  }
  await executor.exec(
    `UPDATE plan_library_bindings
        SET library_id = ?, owner_user_id = ?, binding_session_id = ?, bound_by_device_id = NULL,
            baseline_seq = ?, bound_at = ?, updated_at = ?
      WHERE plan_id = ?`,
    [targetLibrary.id, input.toUserId, bindingSessionId, lastSeq, input.now, input.now, input.planId],
  );
  await materializeServerPlanProjection(executor, targetProjection, {
    now: input.now,
    accountLinks,
    fallbackOwnerUserId: input.toUserId,
    libraryId: targetLibrary.id,
    allowOwnerChange: true,
  });
  await repo.replaceConflicts(
    targetLibrary.id,
    input.planId,
    planConflicts.map((item) => ({
      conflictId: item.conflictId,
      register: item.register,
      candidates: item.candidates,
    })),
    input.now,
  );

  // 迁移计划 blob 引用到目标库（先迁移再补齐，避免 ref_id 主键冲突保留源库）。
  const movedRefShas = await executor.query<{ sha256: string }>(
    'SELECT DISTINCT sha256 FROM sync_blob_refs WHERE library_id = ? AND plan_id = ?',
    [sourceLibrary.id, input.planId],
  );
  await executor.exec(
    'UPDATE sync_blob_refs SET library_id = ? WHERE library_id = ? AND plan_id = ?',
    [targetLibrary.id, sourceLibrary.id, input.planId],
  );
  for (const row of movedRefShas.rows) {
    await insertUploadRegistration(executor, {
      libraryId: targetLibrary.id,
      sha256: row.sha256,
      userId: input.toUserId,
      now: input.now,
    });
  }
  await registerProjectionBlobRefs(executor, {
    libraryId: targetLibrary.id,
    planId: input.planId,
    projection: targetProjection,
    now: input.now,
  });

  // 源库清理：移除计划状态、冲突、命令回执与资格记录，提升代次并重建干净快照。
  // 操作日志由 createCheckpoint 统一压缩并同步扣减配额，避免手工删除导致配额失真。
  const nextSourceState = purgePlan(sourceState, input.planId);
  await executor.exec('DELETE FROM sync_op_receipts WHERE library_id = ? AND plan_id = ?', [
    sourceLibrary.id,
    input.planId,
  ]);
  await executor.exec('DELETE FROM sync_command_receipts WHERE library_id = ? AND plan_id = ?', [
    sourceLibrary.id,
    input.planId,
  ]);
  await executor.exec('DELETE FROM sync_conflicts WHERE library_id = ? AND plan_id = ?', [
    sourceLibrary.id,
    input.planId,
  ]);
  await executor.exec('DELETE FROM plan_sync_eligibility WHERE plan_id = ?', [input.planId]);
  await executor.exec('UPDATE plan_libraries SET epoch = epoch + 1, updated_at = ? WHERE id = ?', [
    input.now,
    sourceLibrary.id,
  ]);
  const sourceAfter = await repo.findLibraryById(sourceLibrary.id);
  if (!sourceAfter) throw conflict('library_missing', '同步计划库不存在');
  await repo.upsertState({
    libraryId: sourceAfter.id,
    epoch: sourceAfter.epoch,
    librarySeq: sourceAfter.library_seq,
    stateJson: JSON.stringify(nextSourceState),
    now: input.now,
  });
  await createCheckpoint(executor, {
    library: sourceAfter,
    librarySeq: sourceAfter.library_seq,
    state: nextSourceState,
    now: input.now,
  });

  // 目标库提升代次并写入保留操作日志的新快照。
  await executor.exec('UPDATE plan_libraries SET epoch = epoch + 1, updated_at = ? WHERE id = ?', [
    input.now,
    targetLibrary.id,
  ]);
  const targetAfter = await repo.findLibraryById(targetLibrary.id);
  if (!targetAfter) throw conflict('target_library_missing', '目标同步计划库不存在');
  await repo.upsertState({
    libraryId: targetAfter.id,
    epoch: targetAfter.epoch,
    librarySeq: targetAfter.library_seq,
    stateJson: JSON.stringify(targetState),
    now: input.now,
  });
  await createCheckpoint(executor, {
    library: targetAfter,
    librarySeq: targetAfter.library_seq,
    state: targetState,
    now: input.now,
    keepOps: true,
  });

  // 按引用集合变化调整双方 blob 配额（避免重复占用/释放共享 blob）。
  const targetShasAfter = await distinctBlobShas(executor, targetLibrary.id);
  const sourceShasAfter = await distinctBlobShas(executor, sourceLibrary.id);
  const addedTargetShas = [...targetShasAfter].filter((sha) => !targetShasBefore.has(sha));
  const removedSourceShas = [...sourceShasBefore].filter((sha) => !sourceShasAfter.has(sha));
  let targetBlobBytes = 0;
  for (const sha of addedTargetShas) targetBlobBytes += await blobByteSize(executor, sha);
  let sourceBlobBytes = 0;
  for (const sha of removedSourceShas) sourceBlobBytes += await blobByteSize(executor, sha);
  await adjustBlobQuota(executor, targetLibrary.id, targetBlobBytes, addedTargetShas.length, input.now);
  await adjustBlobQuota(executor, sourceLibrary.id, -sourceBlobBytes, -removedSourceShas.length, input.now);

  return {
    source_library_id: sourceAfter.id,
    target_library_id: targetAfter.id,
    source_epoch: sourceAfter.epoch,
    target_epoch: targetAfter.epoch,
    source_library_seq: sourceAfter.library_seq,
    target_library_seq: targetAfter.library_seq,
    baseline_ops: baselineOps.length,
    migrated_blobs: addedTargetShas.length,
  };
}
