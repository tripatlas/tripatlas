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
 *
 * 绑定读取、基线读写、覆盖层、冲突重算、发件箱、副本序号与 ack 落地由
 * `boundSyncState.ts` 提供，本文件负责命令编排与读模型组装。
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
  listConflicts,
  projectPlan,
  SYNC_MERGE_RULES_VERSION,
  SYNC_PROTOCOL_VERSION,
  type Conflict,
  type MergeState,
  type PlanProjection,
  type SyncOp,
} from '@tripatlas/sync';

import type { SqliteDriver, SqliteExecutor } from './driver.js';
import {
  applyAckInTx,
  applyAcksInTx,
  assertBoundBinding,
  BoundSyncError,
  ensureReplica,
  isMaintenanceActive,
  listOutbox,
  loadBaselineState,
  loadOverlayOn,
  parseOutboxEnvelope,
  readBinding,
  refreshConflicts,
  type BindingRow,
  type SyncAck,
  type SyncAckResult,
} from './boundSyncState.js';
import { materializePlanProjection, ownerAccountLinks } from './projectionMaterializer.js';
import { createSqliteWorkspaceStoreForExecutor } from './workspaceStore.js';

// 公开类型与错误类从共享核重导出，保持既有导入路径不变。
export {
  BoundSyncError,
  type BoundSyncErrorCode,
  type SyncAck,
  type SyncAckOutcome,
  type SyncAckResult,
  type SyncAckStatus,
} from './boundSyncState.js';

type Row = Record<string, unknown>;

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
  generateReplicaId?: () => string;
}

export interface BoundCommandRunner extends LocalSyncReadModelPort {
  run<T>(input: BoundCommandRunInput, work: (ctx: BoundCommandContext) => Promise<T> | T): Promise<T>;
  applyAck(ack: SyncAck): Promise<SyncAckResult>;
  applyAcks(acks: readonly SyncAck[]): Promise<SyncAckResult[]>;
}

/**
 * 在同一事务内打开绑定同步运行时（供自动编著业务写入与显式命令共用）。
 *
 * 未绑定返回 null；已绑定但维护/只读时抛错；调用方负责在事务结束前调用
 * `materialize` 与 `finalize`。
 */
export interface BoundTxRuntime {
  readonly libraryId: string;
  readonly replicaId: string;
  readonly accountId: string | null;
  readonly bindingGeneration: number;
  readonly now: string;
  getState(): MergeState;
  getLastSeq(): number;
  author(
    planId: string,
    actorMemberId: string,
    writes: readonly BoundOpWrite[],
    resolution?: BoundResolutionInput,
  ): Promise<SyncOp>;
  projection(targetPlanId: string): PlanProjection;
  getActiveConflicts(targetPlanId?: string): Conflict[];
  materialize(targetPlanId: string): Promise<PlanProjection>;
  finalize(changedPlanIds: readonly string[]): Promise<void>;
}

export async function openBoundTxRuntime(
  tx: SqliteExecutor,
  now: string,
): Promise<BoundTxRuntime | null> {
  const rawBinding = await readBinding(tx);
  if (!rawBinding || rawBinding.state !== 'bound') return null;
  const binding = assertBoundBinding(rawBinding);
  if (await isMaintenanceActive(tx)) {
    throw new BoundSyncError('MAINTENANCE_ACTIVE', '工作空间正在维护（备份/恢复/清空/绑定），暂不可写入');
  }
  if (Number(binding.read_only ?? 0) === 1) {
    throw new BoundSyncError('READ_ONLY', '当前绑定空间处于只读状态，暂不可写入');
  }
  const baseline = await loadBaselineState(tx, binding.library_id);
  const { overlay } = await loadOverlayOn(tx, binding, baseline);
  let lastSeq = await ensureReplica(tx, binding.replica_id, now);

  async function authorBy(
    planId: string,
    actorMemberId: string,
    writes: readonly BoundOpWrite[],
    resolution?: BoundResolutionInput,
  ): Promise<SyncOp> {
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
        planId,
        replicaId: binding.replica_id,
        replicaSeq,
        actorMemberId,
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
        planId,
        replicaId: binding.replica_id,
        replicaSeq,
        actorMemberId,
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
  }

  return {
    libraryId: binding.library_id,
    replicaId: binding.replica_id,
    accountId: typeof binding.account_id === 'string' && binding.account_id.length > 0 ? binding.account_id : null,
    bindingGeneration: Number(binding.binding_generation ?? 0),
    now,
    getState: () => overlay,
    getLastSeq: () => lastSeq,
    author: authorBy,
    projection: (targetPlanId) => projectPlan(overlay, targetPlanId),
    getActiveConflicts: (targetPlanId) =>
      listConflicts(overlay).filter((conflict) => targetPlanId === undefined || conflict.planId === targetPlanId),
    async materialize(targetPlanId: string): Promise<PlanProjection> {
      const projection = projectPlan(overlay, targetPlanId);
      await materializePlanProjection(tx, projection, {
        now,
        accountLinks: ownerAccountLinks(
          projection,
          typeof binding.account_id === 'string' ? binding.account_id : undefined,
        ),
      });
      return projection;
    },
    async finalize(_changedPlanIds: readonly string[]): Promise<void> {
      await refreshConflicts(tx, overlay, now);
      await tx.execute('UPDATE sync_binding SET updated_at = ? WHERE id = 1', [now]);
    },
  };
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
      const now = input.now ?? clock();
      const runtime = await openBoundTxRuntime(tx, now);
      if (!runtime) {
        throw new BoundSyncError('NOT_BOUND', '当前空间尚未绑定同步库，不能生成同步操作');
      }
      if (
        input.expectedBindingGeneration !== undefined &&
        input.expectedBindingGeneration !== runtime.bindingGeneration
      ) {
        throw new BoundSyncError('BINDING_GENERATION_MISMATCH', '绑定代数已变化，请以最新绑定状态重试', {
          expected: input.expectedBindingGeneration,
          actual: runtime.bindingGeneration,
        });
      }
      const store = createSqliteWorkspaceStoreForExecutor(tx);
      const ctx: BoundCommandContext = {
        planId: input.planId,
        libraryId: runtime.libraryId,
        replicaId: runtime.replicaId,
        actorMemberId: input.actorMemberId,
        bindingGeneration: runtime.bindingGeneration,
        now,
        store,
        getState: () => runtime.getState(),
        getLastSeq: () => runtime.getLastSeq(),
        author: (writes) => runtime.author(input.planId, input.actorMemberId, writes),
        resolve: (resolution) =>
          runtime.author(
            input.planId,
            input.actorMemberId,
            [
              {
                register: resolution.register,
                value: resolution.chosenValue,
              },
            ],
            resolution,
          ),
        projection: (targetPlanId = input.planId) => runtime.projection(targetPlanId),
        getActiveConflicts: (targetPlanId = input.planId) => runtime.getActiveConflicts(targetPlanId),
        materialize: (targetPlanId = input.planId) => runtime.materialize(targetPlanId),
      };

      const result = await work(ctx);
      await runtime.materialize(input.planId);
      await runtime.finalize([input.planId]);
      return result;
    });
  }

  async function applyAck(ack: SyncAck): Promise<SyncAckResult> {
    const now = clock();
    return driver.transaction((tx) => applyAckInTx(tx, ack, now, options.generateReplicaId));
  }

  async function applyAcks(acks: readonly SyncAck[]): Promise<SyncAckResult[]> {
    if (acks.length === 0) return [];
    const now = clock();
    // 单事务批量：任一条抛错整批回滚。
    return driver.transaction((tx) => applyAcksInTx(tx, acks, now, options.generateReplicaId));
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
    applyAcks,
    read: readModel,
  };
}
