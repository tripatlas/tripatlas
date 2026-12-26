/**
 * 绑定空间同步状态共享核。
 *
 * 绑定空间同步状态共享核：绑定读取、基线 `MergeState` 读写、覆盖层构建、
 * 冲突重算、发件箱查询、副本序号分配与 ack 落地。供 `boundCommands` 与协调器共用，
 * 保证「基线 + 待发覆盖层」的冲突推导与 `conflict_id` 在两端天然一致。
 *
 * 约定：本模块函数只在调用方提供的事务/执行器上工作；**不读时钟**、不做任何网络 IO。
 */
import {
  applyOp,
  createMergeState,
  isOriginCoveredByContext,
  listConflicts,
  projectPlan,
  type Conflict,
  type MergeState,
  type OpOrigin,
  type SyncOp,
} from '@tripatlas/sync';

import type { SqliteExecutor } from './driver.js';
import { materializePlanProjection, ownerAccountLinks } from './projectionMaterializer.js';

type Row = Record<string, unknown>;

export type BoundSyncErrorCode =
  | 'NOT_BOUND'
  | 'READ_ONLY'
  | 'MAINTENANCE_ACTIVE'
  | 'BINDING_GENERATION_MISMATCH'
  | 'REPLICA_STATE_INVALID'
  | 'ACK_NOT_FOUND'
  | 'ACK_APPLY_DEFERRED'
  | 'ACK_INVALID'
  | 'ACTOR_NOT_MAPPED';

export class BoundSyncError extends Error {
  constructor(
    readonly code: BoundSyncErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'BoundSyncError';
  }
}

export type SyncAckStatus =
  | 'accepted'
  | 'duplicate'
  | 'rejected_retryable'
  | 'rejected_permanent'
  | 'blocked'
  | 'orphaned'
  | 'invalid';

export interface SyncAck {
  opId: string;
  status: SyncAckStatus;
  librarySeq?: number;
  code?: string;
  result?: unknown;
  receivedAt?: string;
  /** 响应所属的库代次；缺省时按当前绑定 epoch 处理。 */
  epoch?: number;
}

export type SyncAckOutcome =
  | 'applied'
  | 'duplicate'
  | 'quarantined'
  | 'retry'
  | 'already_recorded'
  /** 已存回执 epoch 更旧：重新判定并覆盖回执。 */
  | 're-evaluated'
  /** 传入 ack 的 epoch 更旧：丢弃迟到响应。 */
  | 'stale_ignored';

export interface SyncAckResult {
  opId: string;
  outcome: SyncAckOutcome;
  quarantinedDependents: string[];
  librarySeq?: number;
}

/** `sync_binding` 单行（可能未绑定）。 */
export type BindingRow = {
  state: string;
  library_id: string | null;
  account_id: string | null;
  instance_id: string | null;
  epoch: number | null;
  binding_generation: number;
  replica_id: string | null;
  read_only: number;
  bound_at: string | null;
  updated_at: string;
};

/** 已绑定且字段完整的 `sync_binding` 行。 */
export type BoundBinding = BindingRow & {
  state: 'bound';
  library_id: string;
  replica_id: string;
};

export type PendingOutboxRow = {
  op_id: string;
  library_id: string;
  plan_id: string;
  replica_id: string;
  replica_seq: number;
  lamport: number;
  envelope_json: string;
  state: string;
  depends_on_json: string | null;
  quarantine_code: string | null;
  created_at: string;
};

// 终态隔离：rejected_permanent / orphaned / invalid / blocked 均置为隔离区；rejected_retryable 保留待重试。
const STATUS_FINAL_REJECTIONS = new Set<SyncAckStatus>(['rejected_permanent', 'orphaned', 'invalid', 'blocked']);

function parseJsonObject<T>(raw: string): T {
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JSON 值不是对象');
  }
  return parsed as T;
}

/** 读取 `sync_binding` 单行（可能未初始化）。 */
export async function readBinding(tx: SqliteExecutor): Promise<BindingRow | undefined> {
  const rows = await tx.query<BindingRow>('SELECT * FROM sync_binding WHERE id = 1');
  return rows[0];
}

/**
 * 按当前本地投影成员重建某账号的计划→成员映射。
 *
 * 首版账号库只包含本人自有单人计划：每个计划的唯一 active owner 即该账号
 * 在计划内的成员；绑定/快照引导/远端拉取物化后调用，供操作者上下文与
 * 本地写入桥定位 actorMemberId。
 */
export async function refreshSyncMemberLinksInTx(
  tx: SqliteExecutor,
  accountId: string | null | undefined,
): Promise<void> {
  if (typeof accountId !== 'string' || accountId.length === 0) return;
  await tx.execute(
    `DELETE FROM sync_member_links
      WHERE account_id = ? AND plan_id NOT IN (SELECT plan_id FROM sync_shared_copies)`,
    [accountId],
  );
  const owners = await tx.query<{ plan_id?: unknown; member_id?: unknown }>(
    `SELECT pm.plan_id AS plan_id, pm.member_id AS member_id
       FROM plan_members pm
      WHERE pm.role = 'owner' AND pm.status = 'active'
        AND pm.plan_id NOT IN (SELECT plan_id FROM sync_shared_copies)
      ORDER BY pm.plan_id ASC`,
  );
  for (const owner of owners) {
    if (typeof owner.plan_id !== 'string' || owner.plan_id.length === 0) continue;
    if (typeof owner.member_id !== 'string' || owner.member_id.length === 0) continue;
    await tx.execute(
      `INSERT INTO sync_member_links (plan_id, member_id, account_id) VALUES (?, ?, ?)
       ON CONFLICT(plan_id, account_id) DO UPDATE SET member_id = excluded.member_id`,
      [owner.plan_id, owner.member_id, accountId],
    );
  }
}

/** 维护闸门是否处于激活态。 */
export async function isMaintenanceActive(tx: SqliteExecutor): Promise<boolean> {
  const rows = await tx.query<{ active?: unknown }>('SELECT active FROM sync_maintenance WHERE id = 1');
  return Number(rows[0]?.active ?? 0) === 1;
}

/** 断言当前为已绑定状态，返回字段完整的绑定行。 */
export function assertBoundBinding(binding: BindingRow | undefined): BoundBinding {
  if (
    !binding ||
    binding.state !== 'bound' ||
    typeof binding.library_id !== 'string' ||
    binding.library_id.length === 0 ||
    typeof binding.replica_id !== 'string' ||
    binding.replica_id.length === 0
  ) {
    throw new BoundSyncError('NOT_BOUND', '当前空间尚未绑定同步库，不能生成同步操作');
  }
  return binding as BoundBinding;
}

/** 从 JSON 还原并校验合并基线。 */
export function restoreMergeState(raw: string, expectedLibraryId: string): MergeState {
  let parsed: MergeState;
  try {
    parsed = JSON.parse(raw) as MergeState;
  } catch {
    throw new BoundSyncError('REPLICA_STATE_INVALID', '同步合并基线已损坏，无法读取');
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    parsed.libraryId !== expectedLibraryId ||
    typeof parsed.maxLamport !== 'number' ||
    !parsed.knowledge ||
    !parsed.plans ||
    !parsed.appliedOps ||
    !parsed.origins
  ) {
    throw new BoundSyncError('REPLICA_STATE_INVALID', '同步合并基线与当前库不匹配或字段缺失');
  }
  return parsed;
}

/** 读取基线合并状态；不存在时返回空基线。 */
export async function loadBaselineState(tx: SqliteExecutor, libraryId: string): Promise<MergeState> {
  const rows = await tx.query<Row>('SELECT library_id, state_json FROM sync_merge_state WHERE id = 1');
  const row = rows[0];
  if (!row) {
    return createMergeState({ libraryId });
  }
  if (row['library_id'] !== libraryId) {
    throw new BoundSyncError('REPLICA_STATE_INVALID', '同步合并基线所属库与当前绑定不一致');
  }
  return restoreMergeState(String(row['state_json']), libraryId);
}

/** 整份覆盖写入基线合并状态。 */
export async function persistBaselineState(tx: SqliteExecutor, state: MergeState, now: string): Promise<void> {
  await tx.execute(
    `INSERT INTO sync_merge_state (id, library_id, state_json, updated_at) VALUES (1, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET library_id = excluded.library_id,
       state_json = excluded.state_json, updated_at = excluded.updated_at`,
    [state.libraryId, JSON.stringify(state), now],
  );
}

/** 解析发件箱行内的操作信封；损坏即抛 `REPLICA_STATE_INVALID`。 */
export function parseOutboxEnvelope(row: PendingOutboxRow): SyncOp {
  try {
    return parseJsonObject<SyncOp>(row.envelope_json);
  } catch {
    throw new BoundSyncError('REPLICA_STATE_INVALID', `发件箱操作 ${row.op_id} 的信封已损坏`);
  }
}

/** 按副本序号 + 创建时间 + opId 排序读取发件箱（可限定计划）。 */
export async function listOutbox(tx: SqliteExecutor, planId?: string): Promise<PendingOutboxRow[]> {
  if (planId !== undefined) {
    return tx.query<PendingOutboxRow>(
      `SELECT * FROM sync_outbox WHERE plan_id = ?
       ORDER BY replica_seq ASC, created_at ASC, op_id ASC`,
      [planId],
    );
  }
  return tx.query<PendingOutboxRow>(
    'SELECT * FROM sync_outbox ORDER BY replica_seq ASC, created_at ASC, op_id ASC',
  );
}

export interface OverlayResult {
  overlay: MergeState;
  pendingOps: Map<string, SyncOp>;
  pendingRows: PendingOutboxRow[];
}

/**
 * 在基线上叠加全部待发操作，构建覆盖层。
 *
 * 冲突推导与投影都必须基于 `overlay`（而非裸基线），否则「基线更新后待发候选消失」会静默吞掉用户未确认的修改。
 */
export async function loadOverlayOn(
  tx: SqliteExecutor,
  binding: BoundBinding,
  baseline: MergeState,
): Promise<OverlayResult> {
  const overlay = JSON.parse(JSON.stringify(baseline)) as MergeState;
  const pendingOps = new Map<string, SyncOp>();
  const pendingRows = (await listOutbox(tx)).filter((row) => row.state === 'pending');
  for (const row of pendingRows) {
    const op = parseOutboxEnvelope(row);
    pendingOps.set(row.op_id, op);
    if (op.libraryId !== binding.library_id) {
      throw new BoundSyncError('REPLICA_STATE_INVALID', `待发操作 ${row.op_id} 所属同步库与当前绑定不一致`);
    }
    const result = applyOp(overlay, op);
    if (result.status !== 'applied' && result.status !== 'duplicate') {
      throw new BoundSyncError('REPLICA_STATE_INVALID', `待发操作 ${row.op_id} 无法应用到覆盖层：${result.code ?? result.status}`);
    }
  }
  return { overlay, pendingOps, pendingRows };
}

/** 按覆盖层重算冲突并写入 `sync_conflicts`（open/resolved）。 */
export async function refreshConflicts(tx: SqliteExecutor, overlay: MergeState, now: string): Promise<Conflict[]> {
  const conflicts = listConflicts(overlay);
  const currentIds = new Set<string>();
  for (const conflict of conflicts) {
    currentIds.add(conflict.conflictId);
    const candidatesJson = JSON.stringify(
      conflict.candidates.map((candidate) => ({
        opId: candidate.opId,
        replicaId: candidate.origin.replicaId,
        replicaSeq: candidate.origin.replicaSeq,
        value: candidate.value,
        valueHash: candidate.valueHash,
      })),
    );
    await tx.execute(
      `INSERT INTO sync_conflicts (conflict_id, plan_id, register, candidates_json, state, resolution_op_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'open', NULL, ?, ?)
       ON CONFLICT(conflict_id) DO UPDATE SET candidates_json = excluded.candidates_json,
         state = 'open', resolution_op_id = NULL, updated_at = excluded.updated_at`,
      [conflict.conflictId, conflict.planId, conflict.register, candidatesJson, now, now],
    );
  }
  const openRows = await tx.query<{ conflict_id: string }>(
    "SELECT conflict_id FROM sync_conflicts WHERE state = 'open'",
  );
  for (const row of openRows) {
    if (!currentIds.has(row.conflict_id)) {
      await tx.execute("UPDATE sync_conflicts SET state = 'resolved', updated_at = ? WHERE conflict_id = ?", [
        now,
        row.conflict_id,
      ]);
    }
  }
  return conflicts;
}

/** 某个待发操作是否因果依赖指定来源点。 */
export function dependsOnOrigin(op: SyncOp, origin: OpOrigin): boolean {
  return isOriginCoveredByContext(op.causalContext, origin);
}

/** 确保副本行存在并返回其最后序号。 */
export async function ensureReplica(tx: SqliteExecutor, replicaId: string, now: string): Promise<number> {
  const rows = await tx.query<Row>('SELECT last_seq FROM sync_replica WHERE replica_id = ?', [replicaId]);
  if (rows[0]) return Number(rows[0]['last_seq'] ?? 0);
  await tx.execute('INSERT INTO sync_replica (replica_id, created_at, last_seq) VALUES (?, ?, 0)', [replicaId, now]);
  return 0;
}

export function defaultGenerateReplicaId(): string {
  const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  const random =
    cryptoApi && typeof cryptoApi.randomUUID === 'function'
      ? cryptoApi.randomUUID()
      : `${Math.random().toString(36).slice(2, 12)}-${Date.now().toString(36)}`;
  return `replica-${random}`;
}

function readEpoch(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

/**
 * 在已打开的事务内落地单条 ack（幂等、epoch 感知）。
 *
 * - 未携带 epoch 的调用：已存回执 → `already_recorded`；
 * - 携带 epoch：回执 epoch 与传入相同 → `already_recorded`；
 * - 回执 epoch 更旧 → 重新判定并覆盖回执（`re-evaluated`）；
 * - 传入 ack epoch 更旧 → 丢弃迟到响应（`stale_ignored`）。
 *
 * `now` 由调用方在事务外取得（事务内不读时钟）。
 */
export async function applyAckInTx(
  tx: SqliteExecutor,
  ack: SyncAck,
  now: string,
  generateReplicaId: () => string = defaultGenerateReplicaId,
): Promise<SyncAckResult> {
  const existingReceipt = await tx.query<Row>('SELECT op_id, epoch FROM sync_ack_receipts WHERE op_id = ?', [ack.opId]);
  let reEval = false;
  if (existingReceipt[0]) {
    if (ack.epoch === undefined) {
      // 未携带 epoch：已存回执即按已记录短路。
      return { opId: ack.opId, outcome: 'already_recorded', quarantinedDependents: [] };
    }
    const storedEpoch = readEpoch(existingReceipt[0]['epoch']);
    if (storedEpoch !== null && ack.epoch < storedEpoch) {
      return { opId: ack.opId, outcome: 'stale_ignored', quarantinedDependents: [] };
    }
    if (storedEpoch !== null && ack.epoch === storedEpoch) {
      return { opId: ack.opId, outcome: 'already_recorded', quarantinedDependents: [] };
    }
    // 回执 epoch 更旧（或旧回执无 epoch）：重新判定并覆盖。
    reEval = true;
  }

  const binding = assertBoundBinding(await readBinding(tx));
  const rows = await tx.query<PendingOutboxRow>('SELECT * FROM sync_outbox WHERE op_id = ?', [ack.opId]);
  const outboxRow = rows[0];
  if (!outboxRow) {
    throw new BoundSyncError('ACK_NOT_FOUND', `发件箱中不存在操作 ${ack.opId}`, { opId: ack.opId });
  }
  const op = parseOutboxEnvelope(outboxRow);
  const receivedAt = ack.receivedAt ?? now;
  const baseline = await loadBaselineState(tx, binding.library_id);
  const receiptEpoch = ack.epoch ?? (binding.epoch ?? null);

  const writeReceipt = async (finalStatus: SyncAckStatus): Promise<void> => {
    await tx.execute(
      `INSERT INTO sync_ack_receipts (op_id, library_id, plan_id, library_seq, status, result_json, received_at, epoch,
         replica_id, replica_seq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(op_id) DO UPDATE SET library_id = excluded.library_id, plan_id = excluded.plan_id,
         library_seq = excluded.library_seq, status = excluded.status, result_json = excluded.result_json,
         received_at = excluded.received_at, epoch = excluded.epoch,
         replica_id = excluded.replica_id, replica_seq = excluded.replica_seq`,
      [
        ack.opId, binding.library_id, outboxRow.plan_id, ack.librarySeq ?? null, finalStatus,
        JSON.stringify({
          code: ack.code ?? null,
          result: ack.result ?? null,
          status: ack.status,
          receivedAt,
        }),
        receivedAt,
        receiptEpoch,
        op.replicaId,
        op.replicaSeq,
      ],
    );
  };

  let outcome: SyncAckOutcome;
  let quarantinedDependents: string[] = [];
  const affectedPlanIds = new Set<string>();
  const quarantinedReplicaIds = new Set<string>();

  if (ack.status === 'accepted' || ack.status === 'duplicate') {
    const appliedResult = applyOp(baseline, op);
    if (appliedResult.status === 'deferred') {
      throw new BoundSyncError('ACK_APPLY_DEFERRED', `操作 ${ack.opId} 仍缺少依赖，无法推进基线`);
    }
    if (appliedResult.status === 'invalid' || appliedResult.status === 'orphaned') {
      throw new BoundSyncError('ACK_INVALID', `操作 ${ack.opId} 无法推进基线：${appliedResult.code ?? appliedResult.status}`);
    }
    await persistBaselineState(tx, baseline, receivedAt);
    const librarySeq = ack.librarySeq ?? 0;
    await tx.execute(
      `INSERT INTO sync_applied_ops (op_id, library_id, plan_id, library_seq, payload_hash, replica_id, replica_seq, applied_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(op_id) DO UPDATE SET library_id = excluded.library_id, plan_id = excluded.plan_id,
         library_seq = excluded.library_seq, payload_hash = excluded.payload_hash,
         replica_id = excluded.replica_id, replica_seq = excluded.replica_seq, applied_at = excluded.applied_at`,
      [ack.opId, binding.library_id, outboxRow.plan_id, librarySeq, op.payloadHash, op.replicaId, op.replicaSeq, receivedAt],
    );
    await tx.execute('DELETE FROM sync_outbox WHERE op_id = ?', [ack.opId]);
    await writeReceipt(ack.status);
    affectedPlanIds.add(outboxRow.plan_id);
    outcome = appliedResult.status === 'duplicate' || ack.status === 'duplicate' ? 'duplicate' : 'applied';
  } else if (STATUS_FINAL_REJECTIONS.has(ack.status)) {
    await tx.execute(
      `UPDATE sync_outbox SET state = 'quarantined', quarantine_code = ?, depends_on_json = '[]'
       WHERE op_id = ?`,
      [ack.code ?? ack.status, ack.opId],
    );
    await writeReceipt(ack.status);
    affectedPlanIds.add(outboxRow.plan_id);
    quarantinedReplicaIds.add(op.replicaId);

    // 因果依赖被拒绝/隔离操作的待发操作一并隔离（传递闭包），不影响其他操作。
    const blockers: Array<{ opId: string; origin: OpOrigin }> = [
      { opId: op.opId, origin: { replicaId: op.replicaId, replicaSeq: op.replicaSeq } },
    ];
    const quarantined: string[] = [];
    let changed = true;
    while (changed) {
      changed = false;
      const others = (await listOutbox(tx)).filter((row) => row.state === 'pending');
      for (const row of others) {
        let otherOp: SyncOp;
        try {
          otherOp = parseOutboxEnvelope(row);
        } catch {
          continue;
        }
        const hit = blockers.filter((blocker) => dependsOnOrigin(otherOp, blocker.origin));
        if (hit.length === 0) continue;
        await tx.execute(
          `UPDATE sync_outbox SET state = 'quarantined', quarantine_code = 'DEPENDENCY_QUARANTINED',
             depends_on_json = ? WHERE op_id = ?`,
          [JSON.stringify([...new Set(hit.map((item) => item.opId))].sort()), row.op_id],
        );
        quarantined.push(row.op_id);
        affectedPlanIds.add(row.plan_id);
        quarantinedReplicaIds.add(otherOp.replicaId);
        blockers.push({
          opId: otherOp.opId,
          origin: { replicaId: otherOp.replicaId, replicaSeq: otherOp.replicaSeq },
        });
        changed = true;
      }
    }
    quarantined.sort();
    quarantinedDependents = quarantined;
    outcome = 'quarantined';

    // 被隔离的操作已进入终态且不再参与基线，继续沿用原副本序号会让后续写入
    // 缺少本地因果覆盖而被拒；轮换副本标识并从 1 重新开始分配序号。
    if (quarantinedReplicaIds.has(binding.replica_id)) {
      let nextReplicaId = generateReplicaId();
      if (!nextReplicaId || nextReplicaId === binding.replica_id) nextReplicaId = defaultGenerateReplicaId();
      await tx.execute('UPDATE sync_binding SET replica_id = ?, updated_at = ? WHERE id = 1', [
        nextReplicaId,
        receivedAt,
      ]);
      await ensureReplica(tx, nextReplicaId, receivedAt);
      binding.replica_id = nextReplicaId;
    }
  } else {
    // rejected_retryable：保留在发件箱等待重试，不写终态回执（仅返回重试结果）。
    return {
      opId: ack.opId,
      outcome: 'retry',
      quarantinedDependents,
      ...(ack.librarySeq !== undefined ? { librarySeq: ack.librarySeq } : {}),
    };
  }

  const { overlay } = await loadOverlayOn(tx, binding, baseline);
  await refreshConflicts(tx, overlay, receivedAt);
  for (const planId of [...affectedPlanIds].filter((id) => id.length > 0).sort()) {
    const projection = projectPlan(overlay, planId);
    await materializePlanProjection(tx, projection, {
      now: receivedAt,
      accountLinks: ownerAccountLinks(projection, binding.account_id),
    });
  }
  await tx.execute('UPDATE sync_binding SET updated_at = ? WHERE id = 1', [receivedAt]);
  const finalOutcome: SyncAckOutcome = reEval ? 're-evaluated' : outcome;
  return {
    opId: ack.opId,
    outcome: finalOutcome,
    quarantinedDependents,
    ...(ack.librarySeq !== undefined ? { librarySeq: ack.librarySeq } : {}),
  };
}

/** 在**同一事务**内批量落地 ack：任一条抛错则整批回滚。 */
export async function applyAcksInTx(
  tx: SqliteExecutor,
  acks: readonly SyncAck[],
  now: string,
  generateReplicaId: () => string = defaultGenerateReplicaId,
): Promise<SyncAckResult[]> {
  const results: SyncAckResult[] = [];
  for (const ack of acks) {
    results.push(await applyAckInTx(tx, ack, now, generateReplicaId));
  }
  return results;
}
