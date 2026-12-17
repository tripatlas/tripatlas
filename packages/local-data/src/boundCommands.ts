/**
 * 绑定空间命令执行器与本地同步读模型。
 *
 * 写入路径（同一 SQLite 事务）：
 *   命令校验（绑定/只读/维护/绑定代数）→ 生成操作（共享合并内核 authorOp/authorResolution）
 *   → 合并引擎覆盖层物化（待发操作参与投影与冲突推导）→ 写发件箱 → 物化旧业务表。
 *
 * 读模型：`sync_binding` + 服务端已应用基线（`sync_merge_state`）+ 待发操作覆盖层。
 * 收到 ack：接受/重复 → 推进基线、写已应用记录与回执、移出发件箱；
 * 永久拒绝/孤儿/非法 → 操作进入隔离区，因果依赖它的待发操作一并隔离，不阻塞其他待发操作。
 */
import type {
  LocalSyncConflictCandidate,
  LocalSyncConflictSummary,
  LocalSyncPlanSummary,
  LocalSyncReadModel,
  LocalSyncReadModelPort,
  LocalSyncStatus,
  WorkspaceStore,
} from '@tripatlas/core';
import {
  applyOp,
  authorOp,
  authorResolution,
  createMergeState,
  isOriginCoveredByContext,
  listConflicts,
  projectPlan,
  SYNC_MERGE_RULES_VERSION,
  SYNC_PROTOCOL_VERSION,
  type Conflict,
  type MergeState,
  type OpOrigin,
  type PlanProjection,
  type SyncOp,
} from '@tripatlas/sync';

import type { SqliteDriver, SqliteExecutor } from './driver.js';
import { materializePlanProjection } from './projectionMaterializer.js';
import { createSqliteWorkspaceStoreForExecutor } from './workspaceStore.js';

type Row = Record<string, unknown>;

export type BoundSyncErrorCode =
  | 'NOT_BOUND'
  | 'READ_ONLY'
  | 'MAINTENANCE_ACTIVE'
  | 'BINDING_GENERATION_MISMATCH'
  | 'REPLICA_STATE_INVALID'
  | 'ACK_NOT_FOUND'
  | 'ACK_APPLY_DEFERRED'
  | 'ACK_INVALID';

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
}

export type SyncAckOutcome = 'applied' | 'duplicate' | 'quarantined' | 'retry' | 'already_recorded';

export interface SyncAckResult {
  opId: string;
  outcome: SyncAckOutcome;
  quarantinedDependents: string[];
  librarySeq?: number;
}

export interface BoundOpWrite {
  register: string;
  value: unknown;
}

export interface BoundResolutionInput {
  register: string;
  resolvedCandidateIds: readonly string[];
  chosenCandidateId?: string;
  chosenValue?: unknown;
}

export interface BoundCommandContext {
  readonly planId: string;
  readonly libraryId: string;
  readonly replicaId: string;
  readonly actorMemberId: string;
  readonly bindingGeneration: number;
  readonly now: string;
  /** 当前事务内的业务仓储（与发件箱/基线同一事务）。 */
  readonly store: WorkspaceStore;
  /** 合并状态覆盖层（基线 + 待发操作）；可直接用于投影/读取冲突。 */
  getState(): MergeState;
  getLastSeq(): number;
  /** 写入一批寄存器并生成操作、推进覆盖层与发件箱。 */
  author(writes: readonly BoundOpWrite[]): Promise<SyncOp>;
  /** 解决当前活跃冲突并生成解决操作。 */
  resolve(input: BoundResolutionInput): Promise<SyncOp>;
  projection(targetPlanId?: string): PlanProjection;
  getActiveConflicts(targetPlanId?: string): Conflict[];
  /** 把当前覆盖层的计划投影物化回旧业务表。 */
  materialize(targetPlanId?: string): Promise<PlanProjection>;
}

export interface BoundCommandRunInput {
  planId: string;
  actorMemberId: string;
  expectedBindingGeneration?: number;
  now?: string;
}

export interface BoundCommandRunnerOptions {
  now?: () => string;
  owner?: string;
}

export interface BoundCommandRunner extends LocalSyncReadModelPort {
  run<T>(input: BoundCommandRunInput, work: (ctx: BoundCommandContext) => Promise<T> | T): Promise<T>;
  applyAck(ack: SyncAck): Promise<SyncAckResult>;
  applyAcks(acks: readonly SyncAck[]): Promise<SyncAckResult[]>;
}

type BindingRow = {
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

type PendingOutboxRow = {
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

const STATUS_FINAL_REJECTIONS = new Set<SyncAckStatus>(['rejected_permanent', 'orphaned', 'invalid']);

function parseJsonObject<T>(raw: string): T {
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JSON 值不是对象');
  }
  return parsed as T;
}

async function readBinding(tx: SqliteExecutor): Promise<BindingRow | undefined> {
  const rows = await tx.query<BindingRow>('SELECT * FROM sync_binding WHERE id = 1');
  return rows[0];
}

async function isMaintenanceActive(tx: SqliteExecutor): Promise<boolean> {
  const rows = await tx.query<{ active?: unknown }>('SELECT active FROM sync_maintenance WHERE id = 1');
  return Number(rows[0]?.active ?? 0) === 1;
}

function assertBoundBinding(binding: BindingRow | undefined): BindingRow & {
  state: 'bound';
  library_id: string;
  replica_id: string;
  binding_generation: number;
} {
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
  return binding as BindingRow & {
    state: 'bound';
    library_id: string;
    replica_id: string;
    binding_generation: number;
  };
}

function restoreMergeState(raw: string, expectedLibraryId: string): MergeState {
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

async function loadBaselineState(tx: SqliteExecutor, libraryId: string): Promise<MergeState> {
  const rows = await tx.query<Row>('SELECT library_id, state_json FROM sync_merge_state WHERE id = 1');
  const row = rows[0];
  if (!row) return createMergeState({ libraryId });
  if (row['library_id'] !== libraryId) {
    throw new BoundSyncError('REPLICA_STATE_INVALID', '同步合并基线所属库与当前绑定不一致');
  }
  return restoreMergeState(String(row['state_json']), libraryId);
}

async function persistBaselineState(tx: SqliteExecutor, state: MergeState, now: string): Promise<void> {
  await tx.execute(
    `INSERT INTO sync_merge_state (id, library_id, state_json, updated_at) VALUES (1, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET library_id = excluded.library_id,
       state_json = excluded.state_json, updated_at = excluded.updated_at`,
    [state.libraryId, JSON.stringify(state), now],
  );
}

function parseOutboxEnvelope(row: PendingOutboxRow): SyncOp {
  try {
    return parseJsonObject<SyncOp>(row.envelope_json);
  } catch {
    throw new BoundSyncError('REPLICA_STATE_INVALID', `发件箱操作 ${row.op_id} 的信封已损坏`);
  }
}

async function listOutbox(tx: SqliteExecutor, planId?: string): Promise<PendingOutboxRow[]> {
  if (planId !== undefined) {
    return tx.query<PendingOutboxRow>(
      `SELECT * FROM sync_outbox WHERE plan_id = ?
       ORDER BY replica_seq ASC, created_at ASC, op_id ASC`,
      [planId],
    );
  }
  return tx.query<PendingOutboxRow>(
    'SELECT * FROM sync_outbox ORDER BY plan_id ASC, replica_seq ASC, created_at ASC, op_id ASC',
  );
}

async function loadOverlayOn(
  tx: SqliteExecutor,
  binding: BindingRow & { state: 'bound'; library_id: string; replica_id: string },
  baseline: MergeState,
): Promise<{ overlay: MergeState; pendingOps: Map<string, SyncOp>; pendingRows: PendingOutboxRow[] }> {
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

async function refreshConflicts(tx: SqliteExecutor, overlay: MergeState, now: string): Promise<Conflict[]> {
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
function dependsOnOrigin(op: SyncOp, origin: OpOrigin): boolean {
  return isOriginCoveredByContext(op.causalContext, origin);
}

async function ensureReplica(tx: SqliteExecutor, replicaId: string, now: string): Promise<number> {
  const rows = await tx.query<Row>('SELECT last_seq FROM sync_replica WHERE replica_id = ?', [replicaId]);
  if (rows[0]) return Number(rows[0]['last_seq'] ?? 0);
  await tx.execute('INSERT INTO sync_replica (replica_id, created_at, last_seq) VALUES (?, ?, 0)', [
    replicaId,
    now,
  ]);
  return 0;
}

export function createSqliteBoundCommandRunner(
  driver: SqliteDriver,
  options: BoundCommandRunnerOptions = {},
): BoundCommandRunner {
  const clock = options.now ?? (() => new Date().toISOString());

  async function run<T>(
    input: BoundCommandRunInput,
    work: (ctx: BoundCommandContext) => Promise<T> | T,
  ): Promise<T> {
    return driver.transaction(async (tx) => {
      const binding = assertBoundBinding(await readBinding(tx));
      if (await isMaintenanceActive(tx)) {
        throw new BoundSyncError('MAINTENANCE_ACTIVE', '工作空间正在维护（备份/恢复/清空/绑定），暂不可写入');
      }
      if (Number(binding.read_only ?? 0) === 1) {
        throw new BoundSyncError('READ_ONLY', '当前绑定空间处于只读状态，暂不可写入');
      }
      if (
        input.expectedBindingGeneration !== undefined &&
        input.expectedBindingGeneration !== Number(binding.binding_generation ?? 0)
      ) {
        throw new BoundSyncError('BINDING_GENERATION_MISMATCH', '绑定代数已变化，请以最新绑定状态重试', {
          expected: input.expectedBindingGeneration,
          actual: Number(binding.binding_generation ?? 0),
        });
      }

      const now = input.now ?? clock();
      const baseline = await loadBaselineState(tx, binding.library_id);
      const { overlay } = await loadOverlayOn(tx, binding, baseline);
      let lastSeq = await ensureReplica(tx, binding.replica_id, now);
      const store = createSqliteWorkspaceStoreForExecutor(tx);

      const authorInternal = async (writes: readonly BoundOpWrite[], resolution?: BoundResolutionInput): Promise<SyncOp> => {
        const replicaSeq = lastSeq + 1;
        let op: SyncOp;
        if (resolution) {
          if (writes.length !== 1) {
            throw new BoundSyncError('ACK_INVALID', '解决操作必须且只能写入声明的一个寄存器');
          }
          const hasCandidate = resolution.chosenCandidateId !== undefined;
          const hasValue = resolution.chosenValue !== undefined;
          if (hasCandidate === hasValue) {
            throw new BoundSyncError('ACK_INVALID', '解决操作必须且只能提供 chosenCandidateId 或 chosenValue 之一');
          }
          op = authorResolution(overlay, {
            planId: input.planId,
            replicaId: binding.replica_id,
            replicaSeq,
            actorMemberId: input.actorMemberId,
            register: resolution.register,
            resolvedCandidateIds: resolution.resolvedCandidateIds,
            ...(hasCandidate ? { chosenCandidateId: resolution.chosenCandidateId } : {}),
            ...(hasValue ? { chosenValue: resolution.chosenValue } : {}),
            knowledge: overlay.knowledge,
            maxLamport: overlay.maxLamport,
          });
        } else {
          op = authorOp({
            protocolVersion: SYNC_PROTOCOL_VERSION,
            mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
            libraryId: binding.library_id,
            planId: input.planId,
            replicaId: binding.replica_id,
            replicaSeq,
            actorMemberId: input.actorMemberId,
            writes: writes.map((write) => ({ register: write.register, value: write.value })),
            knowledge: overlay.knowledge,
            maxLamport: overlay.maxLamport,
          });
        }
        const applied = applyOp(overlay, op);
        if (applied.status !== 'applied') {
          throw new BoundSyncError('REPLICA_STATE_INVALID', `新生成的操作无法应用到覆盖层：${applied.code ?? applied.status}`);
        }
        await tx.execute(
          `INSERT INTO sync_outbox (op_id, library_id, plan_id, replica_id, replica_seq, lamport,
            envelope_json, state, depends_on_json, quarantine_code, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?)`,
          [
            op.opId, op.libraryId, op.planId, op.replicaId, op.replicaSeq, op.lamport,
            JSON.stringify(op), now,
          ],
        );
        lastSeq = replicaSeq;
        await tx.execute('UPDATE sync_replica SET last_seq = ? WHERE replica_id = ?', [lastSeq, binding.replica_id]);
        return op;
      };

      const materialize = async (targetPlanId = input.planId): Promise<PlanProjection> => {
        const projection = projectPlan(overlay, targetPlanId);
        await materializePlanProjection(tx, projection, { now });
        return projection;
      };

      const ctx: BoundCommandContext = {
        planId: input.planId,
        libraryId: binding.library_id,
        replicaId: binding.replica_id,
        actorMemberId: input.actorMemberId,
        bindingGeneration: Number(binding.binding_generation ?? 0),
        now,
        store,
        getState: () => overlay,
        getLastSeq: () => lastSeq,
        author: (writes) => authorInternal(writes),
        resolve: (resolution) =>
          authorInternal(
            [
              {
                register: resolution.register,
                value: resolution.chosenValue,
              },
            ],
            resolution,
          ),
        projection: (targetPlanId = input.planId) => projectPlan(overlay, targetPlanId),
        getActiveConflicts: (targetPlanId = input.planId) =>
          listConflicts(overlay).filter((conflict) => targetPlanId === undefined || conflict.planId === targetPlanId),
        materialize,
      };

      const result = await work(ctx);
      await materialize(input.planId);
      await refreshConflicts(tx, overlay, now);
      await tx.execute('UPDATE sync_binding SET updated_at = ? WHERE id = 1', [now]);
      return result;
    });
  }

  async function applyAck(ack: SyncAck): Promise<SyncAckResult> {
    return driver.transaction(async (tx) => {
      const existingReceipt = await tx.query<Row>('SELECT op_id FROM sync_ack_receipts WHERE op_id = ?', [ack.opId]);
      if (existingReceipt[0]) {
        return { opId: ack.opId, outcome: 'already_recorded', quarantinedDependents: [] };
      }

      const binding = assertBoundBinding(await readBinding(tx));
      const rows = await tx.query<PendingOutboxRow>('SELECT * FROM sync_outbox WHERE op_id = ?', [ack.opId]);
      const outboxRow = rows[0];
      if (!outboxRow) {
        throw new BoundSyncError('ACK_NOT_FOUND', `发件箱中不存在操作 ${ack.opId}`, { opId: ack.opId });
      }
      const op = parseOutboxEnvelope(outboxRow);
      const now = ack.receivedAt ?? clock();
      const baseline = await loadBaselineState(tx, binding.library_id);

      const writeReceipt = async (finalStatus: SyncAckStatus): Promise<void> => {
        await tx.execute(
          `INSERT INTO sync_ack_receipts (op_id, library_id, plan_id, library_seq, status, result_json, received_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            ack.opId, binding.library_id, outboxRow.plan_id, ack.librarySeq ?? null, finalStatus,
            JSON.stringify({
              code: ack.code ?? null,
              result: ack.result ?? null,
              status: ack.status,
              receivedAt: now,
            }),
            now,
          ],
        );
      };

      let outcome: SyncAckOutcome;
      let quarantinedDependents: string[] = [];

      if (ack.status === 'accepted' || ack.status === 'duplicate') {
        const appliedResult = applyOp(baseline, op);
        if (appliedResult.status === 'deferred') {
          throw new BoundSyncError('ACK_APPLY_DEFERRED', `操作 ${ack.opId} 仍缺少依赖，无法推进基线`);
        }
        if (appliedResult.status === 'invalid' || appliedResult.status === 'orphaned') {
          throw new BoundSyncError('ACK_INVALID', `操作 ${ack.opId} 无法推进基线：${appliedResult.code ?? appliedResult.status}`);
        }
        await persistBaselineState(tx, baseline, now);
        const librarySeq = ack.librarySeq ?? 0;
        await tx.execute(
          `INSERT INTO sync_applied_ops (op_id, library_id, plan_id, library_seq, payload_hash, applied_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(op_id) DO UPDATE SET library_seq = excluded.library_seq, applied_at = excluded.applied_at`,
          [ack.opId, binding.library_id, outboxRow.plan_id, librarySeq, op.payloadHash, now],
        );
        await tx.execute('DELETE FROM sync_outbox WHERE op_id = ?', [ack.opId]);
        await writeReceipt(ack.status);
        // 推进游标：只前进不回退。
        const cursorRows = await tx.query<Row>('SELECT library_seq FROM sync_cursor WHERE id = 1');
        const currentSeq = Number(cursorRows[0]?.['library_seq'] ?? 0);
        await tx.execute(
          `INSERT INTO sync_cursor (id, library_id, epoch, library_seq, updated_at) VALUES (1, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET library_id = excluded.library_id, epoch = excluded.epoch,
             library_seq = MAX(sync_cursor.library_seq, excluded.library_seq), updated_at = excluded.updated_at`,
          [binding.library_id, binding.epoch ?? null, Math.max(currentSeq, librarySeq), now],
        );
        outcome = appliedResult.status === 'duplicate' || ack.status === 'duplicate' ? 'duplicate' : 'applied';
      } else if (STATUS_FINAL_REJECTIONS.has(ack.status)) {
        await tx.execute(
          `UPDATE sync_outbox SET state = 'quarantined', quarantine_code = ?, depends_on_json = '[]'
           WHERE op_id = ?`,
          [ack.code ?? ack.status, ack.opId],
        );
        await writeReceipt(ack.status);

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
      } else {
        // rejected_retryable / blocked：保留在发件箱等待重试，不写终态回执（仅返回重试结果）。
        outcome = 'retry';
        return { opId: ack.opId, outcome, quarantinedDependents, ...(ack.librarySeq !== undefined ? { librarySeq: ack.librarySeq } : {}) };
      }

      const { overlay } = await loadOverlayOn(tx, binding, baseline);
      await refreshConflicts(tx, overlay, now);
      await tx.execute('UPDATE sync_binding SET updated_at = ? WHERE id = 1', [now]);
      return {
        opId: ack.opId,
        outcome,
        quarantinedDependents,
        ...(ack.librarySeq !== undefined ? { librarySeq: ack.librarySeq } : {}),
      };
    });
  }

  async function readModel(): Promise<LocalSyncReadModel> {
    const now = clock();
    const bindingRows = await driver.query<BindingRow>('SELECT * FROM sync_binding WHERE id = 1');
    const bindingRow = bindingRows[0];
    const maintenanceRows = await driver.query<Row>('SELECT active, reason FROM sync_maintenance WHERE id = 1');
    const maintenanceActive = Number(maintenanceRows[0]?.['active'] ?? 0) === 1;
    const maintenanceReason =
      typeof maintenanceRows[0]?.['reason'] === 'string' ? (maintenanceRows[0]['reason'] as string) : null;
    const cursorRows = await driver.query<Row>('SELECT library_seq, updated_at FROM sync_cursor WHERE id = 1');

    const bound = Boolean(bindingRow && bindingRow.state === 'bound');
    const readOnly = maintenanceActive || (bound && Number(bindingRow?.read_only ?? 0) === 1);
    const bindingSnapshot = {
      state: (bound ? 'bound' : 'unbound') as 'bound' | 'unbound',
      libraryId: bound ? (bindingRow?.library_id ?? null) : null,
      accountId: bound ? (bindingRow?.account_id ?? null) : null,
      instanceId: bound ? (bindingRow?.instance_id ?? null) : null,
      epoch: bound && bindingRow?.epoch !== null && bindingRow?.epoch !== undefined ? Number(bindingRow.epoch) : null,
      replicaId: bound ? (bindingRow?.replica_id ?? null) : null,
      bindingGeneration: Number(bindingRow?.binding_generation ?? 0),
      readOnly,
      boundAt: bound ? (bindingRow?.bound_at ?? null) : null,
    };
    const maintenance = { active: maintenanceActive, reason: maintenanceReason };
    const cursor = {
      librarySeq: Number(cursorRows[0]?.['library_seq'] ?? 0),
      updatedAt: typeof cursorRows[0]?.['updated_at'] === 'string' ? (cursorRows[0]['updated_at'] as string) : null,
    };

    if (!bound || !bindingRow) {
      return {
        binding: bindingSnapshot,
        maintenance,
        cursor,
        readOnly: maintenanceActive,
        status: 'unbound',
        pendingCount: 0,
        quarantinedCount: 0,
        conflicts: [],
        plans: [],
        generatedAt: now,
      };
    }

    const validBinding = bindingRow as BindingRow & { state: 'bound'; library_id: string; replica_id: string };
    let baseline: MergeState;
    try {
      baseline = await loadBaselineState(driver, validBinding.library_id);
    } catch {
      baseline = createMergeState({ libraryId: validBinding.library_id });
    }
    const outboxRows = await listOutbox(driver);
    const pendingRows = outboxRows.filter((row) => row.state === 'pending');
    const quarantinedRows = outboxRows.filter((row) => row.state === 'quarantined');
    const overlay = JSON.parse(JSON.stringify(baseline)) as MergeState;
    const pendingOpIds = new Set<string>();
    for (const row of pendingRows) {
      pendingOpIds.add(row.op_id);
      try {
        const op = parseOutboxEnvelope(row);
        if (op.libraryId !== validBinding.library_id) continue;
        const result = applyOp(overlay, op);
        if (result.status !== 'applied' && result.status !== 'duplicate') {
          // 覆盖层无法应用的待发操作不参与投影；保持其 pending 等待服务端裁决。
        }
      } catch {
        // 损坏信封不参与投影。
      }
    }

    const rawConflicts = listConflicts(overlay);
    const conflicts: LocalSyncConflictSummary[] = rawConflicts.map((conflict) => {
      const candidates: LocalSyncConflictCandidate[] = conflict.candidates.map((candidate) => ({
        opId: candidate.opId,
        replicaId: candidate.origin.replicaId,
        replicaSeq: candidate.origin.replicaSeq,
        value: candidate.value,
        valueHash: candidate.valueHash,
        pending: pendingOpIds.has(candidate.opId),
      }));
      return {
        conflictId: conflict.conflictId,
        planId: conflict.planId,
        register: conflict.register,
        candidates,
        includesPending: candidates.some((candidate) => candidate.pending),
      };
    });

    const purged = new Set(overlay.purgedPlanIds);
    const planIds = new Set<string>([
      ...Object.keys(baseline.plans),
      ...Object.keys(overlay.plans),
      ...outboxRows.map((row) => row.plan_id),
    ]);
    const plans: LocalSyncPlanSummary[] = [];
    for (const planId of [...planIds].sort()) {
      if (purged.has(planId)) continue;
      const projection = projectPlan(overlay, planId);
      plans.push({
        planId,
        pendingCount: pendingRows.filter((row) => row.plan_id === planId).length,
        quarantinedCount: quarantinedRows.filter((row) => row.plan_id === planId).length,
        openConflictCount: conflicts.filter((conflict) => conflict.planId === planId).length,
        lifecycle: projection.lifecycle,
        deleted: projection.deleted,
        activeVersionId: projection.activeVersionId,
        activeVersionStatus: projection.activeVersionStatus,
      });
    }

    const pendingCount = pendingRows.length;
    const quarantinedCount = quarantinedRows.length;
    const status: LocalSyncStatus = readOnly
      ? 'read_only'
      : conflicts.length > 0
        ? 'conflict'
        : pendingCount > 0
          ? 'pending'
          : quarantinedCount > 0
            ? 'quarantined'
            : 'idle';

    return {
      binding: bindingSnapshot,
      maintenance,
      cursor,
      readOnly,
      status,
      pendingCount,
      quarantinedCount,
      conflicts,
      plans,
      generatedAt: now,
    };
  }

  return {
    run,
    applyAck,
    async applyAcks(acks) {
      const results: SyncAckResult[] = [];
      for (const ack of acks) results.push(await applyAck(ack));
      return results;
    },
    read: readModel,
  };
}
