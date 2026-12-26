/**
 * 快照包装层 → 本地权威状态的水合、purge 作用域清理与游标/元数据写入。
 *
 * 服务端快照不含逐操作历史。因此用快照活跃候选**水合** `appliedOps`/`origins`
 * （`payloadHash: 'hydrated:<valueHash>'`、`lamport: 所属计划历史 Lamport 上界`、`hydrated: true`），仅存在于本机、永不外发；
 * 引导后清空 `sync_applied_ops`，保留发件箱。所有写库在单事务内完成，事务内不读时钟、不联网。
 */
import {
  createMergeState,
  hashCanonicalValue,
  isOriginKnown,
  normalizeCausalContext,
  originKey,
  projectPlan,
  SYNC_MERGE_RULES_VERSION,
  SYNC_PROTOCOL_VERSION,
  type AppliedOpMeta,
  type Candidate,
  type MergeSnapshot,
  type MergeState,
  type PlanState,
} from '@tripatlas/sync';
import { sha256Hex } from '@tripatlas/core/contract';

import type { SqliteDriver, SqliteExecutor, SqlValue } from './driver.js';
import {
  assertBoundBinding,
  loadOverlayOn,
  persistBaselineState,
  readBinding,
  refreshConflicts,
  refreshSyncMemberLinksInTx,
  type BoundBinding,
} from './boundSyncState.js';
import { materializePlanProjection, ownerAccountLinks } from './projectionMaterializer.js';
import { SyncCoordinatorError } from './syncErrors.js';

type Row = Record<string, unknown>;

/** 服务端 `/snapshot` 响应（包装层 + 内核快照切片）。服务端当前不返回 snapshot_id，故可选。 */
export interface SyncSnapshotWrapper {
  library_id: string;
  epoch: number;
  library_seq: number;
  purge_watermark: number;
  protocol_version: number;
  merge_rules_version: number;
  snapshot_id?: string;
  /** 对 `snapshot` 规范化后的内容摘要（`sha256:<hex>`），水合前强制校验。 */
  state_hash: string;
  snapshot: MergeSnapshot;
}

export interface SnapshotBootstrapInput {
  wrapper: SyncSnapshotWrapper;
  passGeneration: number;
  now: string;
}

export interface SnapshotBootstrapResult {
  hydratedPlans: number;
  purgedPlanIds: string[];
  /** 本次引导物化或清除的计划（排序）；用于数据变更通知。 */
  changedPlanIds: string[];
  cursorLibrarySeq: number;
}

export interface SnapshotAheadResult {
  ahead: boolean;
  reasons: string[];
}

function aggregateWrites(meta: AppliedOpMeta, register: string, valueHash: string): void {
  if (!meta.writes.some((write) => write.register === register)) {
    meta.writes.push({ register, valueHash });
  }
}

/**
 * 由快照活跃候选构建水合后的 `MergeState`（不修改入参）。
 *
 * 每个候选派生一条 `appliedOps` 条目并填满 `origins`；同一 opId 在多寄存器的写入合并进 `writes`。
 */
export function buildHydratedState(wrapper: SyncSnapshotWrapper): MergeState {
  const snapshot = wrapper.snapshot;
  const state = createMergeState({
    libraryId: snapshot.libraryId,
    protocolVersion: snapshot.protocolVersion,
    mergeRulesVersion: snapshot.mergeRulesVersion,
    knowledge: snapshot.knowledge,
    maxLamport: snapshot.maxLamport,
    purgedPlanIds: snapshot.purgedPlanIds,
    ...(snapshot.scopePlanId !== undefined ? { scopePlanId: snapshot.scopePlanId } : {}),
    ...(snapshot.planHistory !== undefined ? { planHistory: snapshot.planHistory } : {}),
  });

  const plans: Record<string, PlanState> = {};
  const appliedOps: Record<string, AppliedOpMeta> = {};
  const origins: Record<string, string> = {};

  for (const planId of Object.keys(snapshot.plans).sort()) {
    const plan = snapshot.plans[planId];
    if (!plan) continue;
    const planHistory =
      snapshot.planHistory && Object.prototype.hasOwnProperty.call(snapshot.planHistory, planId)
        ? snapshot.planHistory[planId]
        : undefined;
    const hydratedLamport = planHistory?.maxLamport ?? snapshot.maxLamport;
    const registers: Record<string, Candidate[]> = {};
    for (const register of Object.keys(plan.registers).sort()) {
      const candidates = [...(plan.registers[register] ?? [])].sort((a, b) =>
        a.opId < b.opId ? -1 : a.opId > b.opId ? 1 : 0,
      );
      registers[register] = candidates.map((candidate) => ({
        opId: candidate.opId,
        origin: { replicaId: candidate.origin.replicaId, replicaSeq: candidate.origin.replicaSeq },
        value: candidate.value,
        valueHash: candidate.valueHash,
      }));
      for (const candidate of candidates) {
        origins[originKey(candidate.origin)] = candidate.opId;
        const meta: AppliedOpMeta =
          appliedOps[candidate.opId] ?? {
            opId: candidate.opId,
            planId,
            origin: { replicaId: candidate.origin.replicaId, replicaSeq: candidate.origin.replicaSeq },
            payloadHash: `hydrated:${candidate.valueHash}`,
            lamport: hydratedLamport,
            writes: [],
            hydrated: true,
          };
        aggregateWrites(meta, register, candidate.valueHash);
        appliedOps[candidate.opId] = meta;
      }
    }
    plans[planId] = { registers };
  }

  state.plans = plans;
  state.appliedOps = appliedOps;
  state.origins = origins;
  return state;
}

async function quarantinePlanOutbox(
  tx: SqliteExecutor,
  input: { planId: string; libraryId: string; epoch: number; now: string },
): Promise<void> {
  const rows = await tx.query<Row>(
    "SELECT op_id, replica_id, replica_seq FROM sync_outbox WHERE plan_id = ? AND state = 'pending'",
    [input.planId],
  );
  for (const row of rows) {
    const opId = String(row['op_id']);
    await tx.execute(
      "UPDATE sync_outbox SET state = 'quarantined', quarantine_code = 'ORPHANED_BY_PURGE', depends_on_json = '[]' WHERE op_id = ?",
      [opId],
    );
    await tx.execute(
      `INSERT INTO sync_ack_receipts (op_id, library_id, plan_id, library_seq, status, result_json, received_at, epoch,
         replica_id, replica_seq)
       VALUES (?, ?, ?, NULL, 'orphaned', ?, ?, ?, ?, ?)
       ON CONFLICT(op_id) DO UPDATE SET library_id = excluded.library_id, plan_id = excluded.plan_id,
         library_seq = NULL, status = excluded.status, result_json = excluded.result_json,
         received_at = excluded.received_at, epoch = excluded.epoch,
         replica_id = excluded.replica_id, replica_seq = excluded.replica_seq`,
      [
        opId, input.libraryId, input.planId,
        JSON.stringify({ code: 'ORPHANED_BY_PURGE', result: null, status: 'orphaned' }),
        input.now, input.epoch, (row['replica_id'] as SqlValue | undefined) ?? null, (row['replica_seq'] as SqlValue | undefined) ?? null,
      ],
    );
  }
}

/**
 * 清理单个计划的**全部**本地作用域：业务行、子表、冲突、发件箱隔离、blob 缓存标记。
 *
 * 只清该 `planId`，其它计划与发件箱不受影响；不回退到「删本地全部数据」。
 */
export async function purgePlanScope(
  tx: SqliteExecutor,
  input: { planId: string; libraryId: string; epoch: number; now: string },
): Promise<void> {
  const { planId } = input;
  // 记录该计划附件的 sha256，用于标记 blob 缓存。
  const attachmentRows = await tx.query<{ sha256: string | null }>(
    'SELECT sha256 FROM attachments WHERE plan_id = ? AND sha256 IS NOT NULL',
    [planId],
  );
  const sha256List = attachmentRows
    .map((row) => row.sha256)
    .filter((value): value is string => typeof value === 'string' && value.length > 0);

  // 发件箱隔离 + 回执（先于删除业务行，语义为「这些离线修改随计划清除失效」）。
  await quarantinePlanOutbox(tx, input);

  // 业务行与子表。
  await tx.execute('DELETE FROM expenses WHERE plan_id = ?', [planId]);
  await tx.execute('DELETE FROM attachments WHERE plan_id = ?', [planId]);
  await tx.execute('DELETE FROM itinerary_versions WHERE plan_id = ?', [planId]);
  await tx.execute('DELETE FROM plan_member_accounts WHERE plan_id = ?', [planId]);
  await tx.execute('DELETE FROM plan_members WHERE plan_id = ?', [planId]);
  await tx.execute('DELETE FROM drafts WHERE plan_id = ?', [planId]);
  await tx.execute('DELETE FROM ai_jobs WHERE plan_id = ?', [planId]);
  await tx.execute('DELETE FROM plans WHERE id = ?', [planId]);

  // 同步元数据中的作用域记录。
  await tx.execute('DELETE FROM sync_conflicts WHERE plan_id = ?', [planId]);
  await tx.execute('DELETE FROM sync_member_links WHERE plan_id = ?', [planId]);
  await tx.execute('DELETE FROM sync_applied_ops WHERE plan_id = ?', [planId]);

  // 无其他计划引用同一 hash 的 blob 缓存标记为待 GC；共享 blob 保持原状态。
  for (const sha256 of sha256List) {
    const stillReferenced = await tx.query<Row>(
      'SELECT 1 AS present FROM attachments WHERE sha256 = ? LIMIT 1',
      [sha256],
    );
    if (stillReferenced.length > 0) continue;
    await tx.execute(
      "UPDATE sync_blob_cache SET state = 'missing', updated_at = ? WHERE sha256 = ?",
      [input.now, sha256],
    );
  }
}

async function writeSnapshotMeta(
  tx: SqliteExecutor,
  input: { wrapper: SyncSnapshotWrapper; stateHash: string; now: string },
): Promise<void> {
  const { wrapper } = input;
  await tx.execute(
    `INSERT INTO sync_snapshot_meta (id, snapshot_id, library_id, epoch, library_seq, generated_at, applied_at, updated_at,
       purge_watermark, protocol_version, merge_rules_version, state_hash)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET snapshot_id = excluded.snapshot_id, library_id = excluded.library_id,
       epoch = excluded.epoch, library_seq = excluded.library_seq, generated_at = excluded.generated_at,
       applied_at = excluded.applied_at, updated_at = excluded.updated_at,
       purge_watermark = excluded.purge_watermark,
       protocol_version = excluded.protocol_version, merge_rules_version = excluded.merge_rules_version,
       state_hash = excluded.state_hash`,
    [
      wrapper.snapshot_id ?? null, wrapper.library_id, wrapper.epoch, wrapper.library_seq,
      input.now, input.now, input.now, wrapper.purge_watermark,
      wrapper.protocol_version, wrapper.merge_rules_version, input.stateHash,
    ],
  );
}

async function reconcileCoveredOutbox(
  tx: SqliteExecutor,
  input: { state: MergeState; libraryId: string; epoch: number; now: string },
): Promise<void> {
  const rows = await tx.query<Row>("SELECT op_id, plan_id, replica_id, replica_seq FROM sync_outbox WHERE state = 'pending'");
  for (const row of rows) {
    const replicaId = typeof row['replica_id'] === 'string' ? row['replica_id'] : '';
    const replicaSeq = Number(row['replica_seq'] ?? 0);
    if (!replicaId) continue;
    if (!isOriginKnown(input.state.knowledge, { replicaId, replicaSeq })) continue;
    const opId = String(row['op_id']);
    await tx.execute('DELETE FROM sync_outbox WHERE op_id = ?', [opId]);
    await tx.execute(
      `INSERT INTO sync_ack_receipts (op_id, library_id, plan_id, library_seq, status, result_json, received_at, epoch,
         replica_id, replica_seq)
       VALUES (?, ?, ?, NULL, 'duplicate', ?, ?, ?, ?, ?)
       ON CONFLICT(op_id) DO UPDATE SET library_id = excluded.library_id, plan_id = excluded.plan_id,
         library_seq = NULL, status = excluded.status, result_json = excluded.result_json,
         received_at = excluded.received_at, epoch = excluded.epoch,
         replica_id = excluded.replica_id, replica_seq = excluded.replica_seq`,
      [
        opId, input.libraryId, (row['plan_id'] as SqlValue | undefined) ?? null,
        JSON.stringify({ code: null, result: null, status: 'duplicate', reason: 'bootstrap_covered' }),
        input.now, input.epoch, replicaId, replicaSeq,
      ],
    );
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** 校验 `/snapshot` 包装层与快照主体结构；畸形即抛 `SNAPSHOT_INVALID`（不修改数据）。 */
export function assertSnapshotShape(wrapper: unknown): asserts wrapper is SyncSnapshotWrapper {
  if (!isPlainRecord(wrapper)) {
    throw new SyncCoordinatorError('SNAPSHOT_INVALID', '同步快照响应缺少快照主体');
  }
  if (!isNonEmptyString(wrapper['library_id'])) {
    throw new SyncCoordinatorError('SNAPSHOT_INVALID', '同步快照响应缺少有效的库 ID');
  }
  if (!isNonEmptyString(wrapper['state_hash'])) {
    throw new SyncCoordinatorError('SNAPSHOT_INVALID', '同步快照响应缺少有效的 state_hash');
  }
  const snapshot = wrapper['snapshot'];
  if (!isPlainRecord(snapshot)) {
    throw new SyncCoordinatorError('SNAPSHOT_INVALID', '同步快照响应缺少快照主体');
  }
  if (snapshot['libraryId'] !== wrapper['library_id']) {
    throw new SyncCoordinatorError('SNAPSHOT_INVALID', '快照主体所属库与包装层不一致', {
      wrapperLibraryId: wrapper['library_id'],
      snapshotLibraryId: snapshot['libraryId'],
    });
  }
  if (
    wrapper['protocol_version'] !== SYNC_PROTOCOL_VERSION ||
    wrapper['merge_rules_version'] !== SYNC_MERGE_RULES_VERSION ||
    snapshot['protocolVersion'] !== wrapper['protocol_version'] ||
    snapshot['mergeRulesVersion'] !== wrapper['merge_rules_version']
  ) {
    throw new SyncCoordinatorError('SNAPSHOT_INVALID', '快照协议或合并规则版本与客户端不兼容', {
      protocolVersion: wrapper['protocol_version'],
      mergeRulesVersion: wrapper['merge_rules_version'],
      snapshotProtocolVersion: snapshot['protocolVersion'],
      snapshotMergeRulesVersion: snapshot['mergeRulesVersion'],
    });
  }
  if (
    !isNonNegativeInteger(wrapper['epoch']) ||
    !isNonNegativeInteger(wrapper['library_seq']) ||
    !isNonNegativeInteger(wrapper['purge_watermark'])
  ) {
    throw new SyncCoordinatorError('SNAPSHOT_INVALID', '快照包装层缺少有效的 epoch、library_seq 或 purge_watermark');
  }
  if (wrapper['snapshot_id'] !== undefined && typeof wrapper['snapshot_id'] !== 'string') {
    throw new SyncCoordinatorError('SNAPSHOT_INVALID', '快照 snapshot_id 不是字符串');
  }
  if (!isNonNegativeInteger(snapshot['maxLamport'])) {
    throw new SyncCoordinatorError('SNAPSHOT_INVALID', '快照 maxLamport 无效');
  }
  try {
    normalizeCausalContext(snapshot['knowledge'] as MergeState['knowledge']);
  } catch {
    throw new SyncCoordinatorError('SNAPSHOT_INVALID', '快照知识上下文结构无效');
  }
  const plans = snapshot['plans'];
  if (!isPlainRecord(plans)) {
    throw new SyncCoordinatorError('SNAPSHOT_INVALID', '快照计划集合结构无效');
  }
  for (const [planId, plan] of Object.entries(plans)) {
    if (!isPlainRecord(plan) || !isPlainRecord(plan['registers'])) {
      throw new SyncCoordinatorError('SNAPSHOT_INVALID', `快照计划 ${planId} 的寄存器结构无效`);
    }
    for (const [register, candidates] of Object.entries(plan['registers'])) {
      if (!Array.isArray(candidates)) {
        throw new SyncCoordinatorError('SNAPSHOT_INVALID', `快照计划 ${planId} 的寄存器 ${register} 候选列表无效`);
      }
      for (const candidate of candidates) {
        if (!isPlainRecord(candidate) || !isPlainRecord(candidate['origin'])) {
          throw new SyncCoordinatorError('SNAPSHOT_INVALID', `快照计划 ${planId} 的寄存器 ${register} 包含无效候选`);
        }
        const origin = candidate['origin'];
        if (
          !isNonEmptyString(candidate['opId']) ||
          !isNonEmptyString(origin['replicaId']) ||
          !Number.isSafeInteger(origin['replicaSeq']) ||
          (origin['replicaSeq'] as number) < 1 ||
          typeof candidate['valueHash'] !== 'string' ||
          !Object.prototype.hasOwnProperty.call(candidate, 'value')
        ) {
          throw new SyncCoordinatorError('SNAPSHOT_INVALID', `快照计划 ${planId} 的寄存器 ${register} 候选字段不完整`);
        }
        const actualValueHash = hashCanonicalValue(candidate['value']);
        if (candidate['valueHash'] !== actualValueHash) {
          throw new SyncCoordinatorError('SNAPSHOT_HASH_MISMATCH', '快照候选值哈希与内容不一致', {
            planId,
            register,
            opId: candidate['opId'],
            expected: candidate['valueHash'],
            actual: actualValueHash,
          });
        }
      }
    }
  }
  const purgedPlanIds = snapshot['purgedPlanIds'];
  if (!Array.isArray(purgedPlanIds)) {
    throw new SyncCoordinatorError('SNAPSHOT_INVALID', '快照已清除计划列表无效');
  }
  const scopePlanId = snapshot['scopePlanId'];
  if (scopePlanId !== undefined && !isNonEmptyString(scopePlanId)) {
    throw new SyncCoordinatorError('SNAPSHOT_INVALID', '快照 scopePlanId 必须是非空字符串');
  }
  if (scopePlanId !== undefined) {
    for (const planId of Object.keys(plans)) {
      if (planId !== scopePlanId) {
        throw new SyncCoordinatorError('SNAPSHOT_INVALID', '计划作用域快照包含范围外计划', {
          scopePlanId,
          planId,
        });
      }
    }
    if (purgedPlanIds.length > 0) {
      throw new SyncCoordinatorError('SNAPSHOT_INVALID', '计划作用域快照不能携带 purgedPlanIds');
    }
  }
  const seenPurged = new Set<string>();
  for (const planId of purgedPlanIds) {
    if (!isNonEmptyString(planId) || seenPurged.has(planId) || Object.prototype.hasOwnProperty.call(plans, planId)) {
      throw new SyncCoordinatorError('SNAPSHOT_INVALID', '快照已清除计划列表含无效、重复或仍存活的计划 ID');
    }
    seenPurged.add(planId);
  }
  const planHistory = snapshot['planHistory'];
  if (planHistory !== undefined) {
    if (!isPlainRecord(planHistory)) {
      throw new SyncCoordinatorError('SNAPSHOT_INVALID', '快照计划历史结构无效');
    }
    for (const [planId, rawHistory] of Object.entries(planHistory)) {
      if (!isNonEmptyString(planId)) {
        throw new SyncCoordinatorError('SNAPSHOT_INVALID', '快照计划历史包含无效计划 ID');
      }
      if (scopePlanId !== undefined && planId !== scopePlanId) {
        throw new SyncCoordinatorError('SNAPSHOT_INVALID', '计划作用域快照历史包含范围外计划', {
          scopePlanId,
          planId,
        });
      }
      if (!isPlainRecord(rawHistory)) {
        throw new SyncCoordinatorError('SNAPSHOT_INVALID', `快照计划 ${planId} 的历史结构无效`);
      }
      if (!isNonNegativeInteger(rawHistory['maxLamport'])) {
        throw new SyncCoordinatorError('SNAPSHOT_INVALID', `快照计划 ${planId} 的历史 maxLamport 无效`);
      }
      try {
        normalizeCausalContext(rawHistory['knowledge'] as MergeState['knowledge']);
      } catch {
        throw new SyncCoordinatorError('SNAPSHOT_INVALID', `快照计划 ${planId} 的历史因果上下文无效`);
      }
    }
  }
  const actualStateHash = hashCanonicalValue(snapshot);
  if (wrapper['state_hash'] !== actualStateHash) {
    throw new SyncCoordinatorError('SNAPSHOT_HASH_MISMATCH', '同步快照摘要校验失败', {
      expected: wrapper['state_hash'],
      actual: actualStateHash,
    });
  }
}

function assertSnapshotWrapper(wrapper: SyncSnapshotWrapper, binding: BoundBinding): void {
  assertSnapshotShape(wrapper);
  if (binding.library_id !== wrapper.library_id) {
    throw new SyncCoordinatorError('NOT_BOUND', '快照所属库与当前绑定不一致', {
      expected: binding.library_id,
      actual: wrapper.library_id,
    });
  }
}

function assertSnapshotMonotonic(
  wrapper: SyncSnapshotWrapper,
  binding: BoundBinding,
  cursor: Row | undefined,
): void {
  const bindingEpoch = typeof binding.epoch === 'number' && Number.isFinite(binding.epoch) ? binding.epoch : null;
  if (bindingEpoch !== null && wrapper.epoch < bindingEpoch) {
    throw new SyncCoordinatorError('SNAPSHOT_INVALID', '快照 epoch 早于当前绑定 epoch，拒绝回退', {
      bindingEpoch,
      snapshotEpoch: wrapper.epoch,
    });
  }
  if (!cursor) return;
  const cursorLibrary = typeof cursor['library_id'] === 'string' ? (cursor['library_id'] as string) : null;
  if (cursorLibrary !== null && cursorLibrary !== wrapper.library_id) return;
  const rawEpoch = cursor['epoch'];
  const cursorEpoch =
    typeof rawEpoch === 'number' && Number.isFinite(rawEpoch)
      ? rawEpoch
      : rawEpoch === null || rawEpoch === undefined
        ? null
        : Number.isFinite(Number(rawEpoch))
          ? Number(rawEpoch)
          : null;
  const cursorSeq = Number(cursor['library_seq'] ?? 0);
  if (cursorEpoch !== null) {
    if (wrapper.epoch < cursorEpoch) {
      throw new SyncCoordinatorError('SNAPSHOT_INVALID', '快照 epoch 早于本地游标 epoch，拒绝回退', {
        cursorEpoch,
        snapshotEpoch: wrapper.epoch,
      });
    }
    if (wrapper.epoch === cursorEpoch && wrapper.library_seq < cursorSeq) {
      throw new SyncCoordinatorError('SNAPSHOT_INVALID', '快照 library_seq 早于本地同 epoch 游标，拒绝回退', {
        cursorEpoch,
        cursorLibrarySeq: cursorSeq,
        snapshotEpoch: wrapper.epoch,
        snapshotLibrarySeq: wrapper.library_seq,
      });
    }
  }
}

/**
 * 快照引导：用快照水合权威状态，清 `sync_applied_ops`，执行 purge 作用域，写快照元数据，
 * 物化全部（非 purged）计划，更新绑定 epoch，推进游标到 `snapshot.library_seq`，保留发件箱。
 */
export async function snapshotBootstrapInTx(
  tx: SqliteExecutor,
  input: SnapshotBootstrapInput,
): Promise<SnapshotBootstrapResult> {
  const { wrapper, passGeneration, now } = input;
  const binding = assertBoundBinding(await readBinding(tx));
  if (binding.binding_generation !== passGeneration) {
    throw new SyncCoordinatorError('BINDING_GENERATION_MISMATCH', '绑定代次已变化，丢弃本次快照引导', {
      expected: passGeneration,
      actual: binding.binding_generation,
    });
  }
  assertSnapshotWrapper(wrapper, binding);
  const cursorRows = await tx.query<Row>('SELECT library_id, epoch, library_seq FROM sync_cursor WHERE id = 1');
  assertSnapshotMonotonic(wrapper, binding, cursorRows[0]);

  const state = buildHydratedState(wrapper);
  await persistBaselineState(tx, state, now);

  // 水合取代逐行已应用记录；保留会让本地领先判据永远为真。
  await tx.execute('DELETE FROM sync_applied_ops');

  const purgedPlanIds = [...wrapper.snapshot.purgedPlanIds].sort();
  for (const planId of purgedPlanIds) {
    await purgePlanScope(tx, { planId, libraryId: binding.library_id, epoch: wrapper.epoch, now });
  }

  // 先清理已被快照知识覆盖的待发操作，再构建覆盖层，避免已覆盖条目参与投影或触发来源冲突。
  await reconcileCoveredOutbox(tx, { state, libraryId: binding.library_id, epoch: wrapper.epoch, now });

  await writeSnapshotMeta(tx, { wrapper, stateHash: sha256Hex(JSON.stringify(state)), now });
  await tx.execute('UPDATE sync_binding SET epoch = ?, updated_at = ? WHERE id = 1', [wrapper.epoch, now]);

  const { overlay } = await loadOverlayOn(tx, binding, state);
  const purged = new Set(purgedPlanIds);
  const planIds = new Set<string>([...Object.keys(state.plans), ...Object.keys(overlay.plans)]);
  const materializedPlanIds: string[] = [];
  for (const planId of [...planIds].sort()) {
    if (purged.has(planId)) continue;
    const projection = projectPlan(overlay, planId);
    await materializePlanProjection(tx, projection, {
      now,
      accountLinks: ownerAccountLinks(projection, binding.account_id),
    });
    materializedPlanIds.push(planId);
  }

  await refreshConflicts(tx, overlay, now);
  await refreshSyncMemberLinksInTx(tx, binding.account_id);

  await tx.execute(
    `INSERT INTO sync_cursor (id, library_id, epoch, library_seq, updated_at) VALUES (1, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET library_id = excluded.library_id, epoch = excluded.epoch,
       library_seq = excluded.library_seq, updated_at = excluded.updated_at`,
    [binding.library_id, wrapper.epoch, wrapper.library_seq, now],
  );

  const changedPlanIds = [...new Set([...materializedPlanIds, ...purgedPlanIds])].sort();
  return {
    hydratedPlans: materializedPlanIds.length,
    purgedPlanIds,
    changedPlanIds,
    cursorLibrarySeq: wrapper.library_seq,
  };
}

export async function snapshotBootstrap(
  driver: SqliteDriver,
  input: SnapshotBootstrapInput,
): Promise<SnapshotBootstrapResult> {
  return driver.transaction((tx) => snapshotBootstrapInTx(tx, input));
}

/**
 * 判定本地是否领先快照（四判据，任一为真即领先）。只读，不修改任何表。
 */
export async function localAheadOfSnapshot(
  driver: SqliteDriver,
  wrapper: SyncSnapshotWrapper,
): Promise<SnapshotAheadResult> {
  const reasons: string[] = [];
  const snapshotPlanIds = new Set(Object.keys(wrapper.snapshot.plans));
  const snapshotCandidateOpIds = new Set<string>();
  for (const plan of Object.values(wrapper.snapshot.plans)) {
    for (const candidates of Object.values(plan.registers)) {
      for (const candidate of candidates) snapshotCandidateOpIds.add(candidate.opId);
    }
  }

  // 判据 1：存在待发发件箱（libraryId 匹配）。
  const pendingRows = await driver.query<Row>("SELECT op_id, envelope_json FROM sync_outbox WHERE state = 'pending'");
  const pendingForLibrary = pendingRows.filter((row) => {
    try {
      const envelope = JSON.parse(String(row['envelope_json'])) as { libraryId?: unknown };
      return envelope.libraryId === wrapper.library_id;
    } catch {
      return false;
    }
  });
  if (pendingForLibrary.length > 0) reasons.push('pending_outbox');

  // 判据 2：已确认操作不在快照知识内。
  const appliedRows = await driver.query<Row>('SELECT op_id, library_seq, replica_id, replica_seq FROM sync_applied_ops');
  for (const row of appliedRows) {
    const seq = Number(row['library_seq'] ?? 0);
    if (seq > wrapper.library_seq) {
      reasons.push('applied_ops_ahead');
      break;
    }
    const replicaId = typeof row['replica_id'] === 'string' ? row['replica_id'] : '';
    const replicaSeq = Number(row['replica_seq'] ?? 0);
    if (replicaId && !isOriginKnown(wrapper.snapshot.knowledge, { replicaId, replicaSeq })) {
      reasons.push('applied_ops_unknown');
      break;
    }
  }

  // 判据 3：本地存在快照中没有的计划。
  const localPlans = await driver.query<{ id: string }>('SELECT id FROM plans');
  if (localPlans.some((plan) => !snapshotPlanIds.has(plan.id))) {
    reasons.push('local_only_plan');
  }

  // 判据 4：open 冲突含快照候选集之外的候选。
  const conflictRows = await driver.query<Row>("SELECT candidates_json FROM sync_conflicts WHERE state = 'open'");
  for (const row of conflictRows) {
    let candidates: Array<{ opId?: unknown }> = [];
    try {
      candidates = JSON.parse(String(row['candidates_json'])) as Array<{ opId?: unknown }>;
    } catch {
      candidates = [];
    }
    if (candidates.some((candidate) => typeof candidate.opId === 'string' && !snapshotCandidateOpIds.has(candidate.opId))) {
      reasons.push('conflict_candidate_missing');
      break;
    }
  }

  return { ahead: reasons.length > 0, reasons };
}
