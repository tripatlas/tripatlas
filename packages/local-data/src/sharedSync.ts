/**
 * 共享计划本地副本与增量同步。
 *
 * 每个账号可同步的共享计划在本地维护一份完整副本：`sync_shared_copies` 保存基线
 * `MergeState`、库/成员/副本元数据与游标；业务投影仍复用 `plans` 等本地表；
 * 离线写入进入 `sync_shared_outbox`；冲突写入 `sync_shared_conflicts`。
 *
 * 服务端协议见 docs/sync-design.md §13：
 * - 发现 `GET /api/sync/v1/shared/plans`
 * - 快照 `GET /api/sync/v1/shared/plans/:planId/snapshot`
 * - 增量 `GET /api/sync/v1/shared/plans/:planId/ops?since=&limit=`
 * - 推送 `POST /api/sync/v1/shared/plans/:planId/ops`
 */
import type {
  LocalSyncConflictCandidate,
  LocalSyncConflictSummary,
  LocalSyncPlanSummary,
  SyncTransport,
  SyncTransportRequest,
} from '@tripatlas/core';
import { classifySyncFailure } from '@tripatlas/core/sync';
import type { SyncFailureCode } from '@tripatlas/core/sync';
import {
  applyOp,
  authorOp,
  authorResolution,
  hashCanonicalValue,
  isOriginKnown,
  listConflicts,
  projectPlan,
  type Conflict,
  type MergeState,
  type OpOrigin,
  type PlanProjection,
  type SyncOp,
} from '@tripatlas/sync';

import type { SqliteDriver, SqliteExecutor } from './driver.js';
import { BoundSyncError, defaultGenerateReplicaId, dependsOnOrigin, isMaintenanceActive } from './boundSyncState.js';
import { preApplyDedupe } from './remoteApply.js';
import { materializePlanProjection } from './projectionMaterializer.js';
import { assertSnapshotShape, buildHydratedState, type SyncSnapshotWrapper } from './snapshotBootstrap.js';
import { SyncCoordinatorError, readWireError, retryAfterAtFromMs, wireRetryAfterMs } from './syncErrors.js';
import type { BoundOpWrite, BoundResolutionInput } from './boundCommands.js';

type Row = Record<string, unknown>;

const SHARED_PREFIX = '/api/sync/v1/shared';
const SHARED_ENDPOINTS = {
  plans: `${SHARED_PREFIX}/plans`,
  snapshot: (planId: string) => `${SHARED_PREFIX}/plans/${encodeURIComponent(planId)}/snapshot`,
  ops: (planId: string) => `${SHARED_PREFIX}/plans/${encodeURIComponent(planId)}/ops`,
} as const;

const PUSH_BATCH_LIMIT = 100;
const PULL_PAGE_SIZE = 100;
const MAX_PULL_PAGES = 20;
const MAX_PUSH_BATCHES = 10;

export interface SharedCopyRow {
  [key: string]: unknown;
  plan_id: string;
  account_id: string | null;
  library_id: string;
  owner_user_id: string | null;
  epoch: number;
  library_seq: number;
  member_id: string;
  role: string;
  replica_id: string;
  replica_seq: number;
  protocol_version: number;
  merge_rules_version: number;
  purge_watermark: number;
  state_json: string;
  updated_at: string;
}

export interface SharedOutboxRow {
  [key: string]: unknown;
  op_id: string;
  plan_id: string;
  library_id: string;
  replica_id: string;
  replica_seq: number;
  lamport: number;
  envelope_json: string;
  state: string;
  quarantine_code: string | null;
  created_at: string;
}

export interface SharedTxRuntime {
  readonly planId: string;
  readonly libraryId: string;
  readonly replicaId: string;
  readonly memberId: string;
  readonly accountId: string | null;
  readonly now: string;
  getState(): MergeState;
  getLastSeq(): number;
  author(
    writes: readonly BoundOpWrite[],
    resolution?: BoundResolutionInput,
  ): Promise<SyncOp>;
  projection(): PlanProjection;
  getActiveConflicts(): Conflict[];
  materialize(): Promise<PlanProjection>;
  finalize(): Promise<void>;
}

function parseJsonObject<T>(raw: string): T {
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BoundSyncError('REPLICA_STATE_INVALID', '共享副本数据不是有效对象');
  }
  return parsed as T;
}

function restoreSharedState(copy: SharedCopyRow): MergeState {
  let parsed: MergeState;
  try {
    parsed = JSON.parse(copy.state_json) as MergeState;
  } catch {
    throw new BoundSyncError('REPLICA_STATE_INVALID', `共享计划 ${copy.plan_id} 的合并基线已损坏`);
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    parsed.libraryId !== copy.library_id ||
    typeof parsed.maxLamport !== 'number' ||
    (parsed.scopePlanId !== undefined &&
      (typeof parsed.scopePlanId !== 'string' || parsed.scopePlanId.length === 0)) ||
    !parsed.knowledge ||
    !parsed.plans ||
    !parsed.appliedOps ||
    !parsed.origins
  ) {
    throw new BoundSyncError('REPLICA_STATE_INVALID', `共享计划 ${copy.plan_id} 的合并基线与库不匹配`);
  }
  return parsed;
}

function sharedStateInPlanScope(state: MergeState, planId: string): boolean {
  return state.scopePlanId === planId;
}

function sharedCopyInPlanScope(copy: SharedCopyRow, planId: string): boolean {
  try {
    return sharedStateInPlanScope(restoreSharedState(copy), planId);
  } catch {
    return false;
  }
}

export async function readSharedCopy(
  executor: SqliteExecutor,
  planId: string,
): Promise<SharedCopyRow | undefined> {
  const rows = await executor.query<SharedCopyRow>('SELECT * FROM sync_shared_copies WHERE plan_id = ?', [planId]);
  return rows[0];
}

export async function listSharedCopies(executor: SqliteExecutor): Promise<SharedCopyRow[]> {
  return executor.query<SharedCopyRow>('SELECT * FROM sync_shared_copies ORDER BY plan_id ASC');
}

export async function hasSharedCopies(executor: SqliteExecutor): Promise<boolean> {
  const rows = await executor.query<{ total: number }>('SELECT COUNT(*) AS total FROM sync_shared_copies');
  return Number(rows[0]?.total ?? 0) > 0;
}

/** 规范化共享副本的成员→账号链接：忽略空值，并保证当前账号只对应自己在计划内的成员。 */
export function normalizeSharedAccountLinks(
  copy: Pick<SharedCopyRow, 'account_id' | 'member_id'>,
  links?: Readonly<Record<string, string | null | undefined>>,
): Record<string, string> {
  const normalized: Record<string, string> = {};
  if (links) {
    for (const [memberId, accountId] of Object.entries(links)) {
      if (!memberId || typeof accountId !== 'string' || accountId.length === 0) continue;
      normalized[memberId] = accountId;
    }
  }
  const currentAccount = typeof copy.account_id === 'string' && copy.account_id.length > 0 ? copy.account_id : null;
  if (currentAccount && copy.member_id) {
    for (const [memberId, accountId] of Object.entries(normalized)) {
      if (accountId === currentAccount && memberId !== copy.member_id) delete normalized[memberId];
    }
    normalized[copy.member_id] = currentAccount;
  }
  return normalized;
}

function sameAccountLinkMap(a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

async function readStoredSharedAccountLinks(
  executor: SqliteExecutor,
  planId: string,
): Promise<Record<string, string>> {
  const rows = await executor.query<{ member_id?: unknown; account_id?: unknown }>(
    'SELECT member_id, account_id FROM sync_member_links WHERE plan_id = ? ORDER BY member_id ASC',
    [planId],
  );
  const links: Record<string, string> = {};
  for (const row of rows) {
    if (typeof row.member_id !== 'string' || row.member_id.length === 0) continue;
    if (typeof row.account_id !== 'string' || row.account_id.length === 0) continue;
    links[row.member_id] = row.account_id;
  }
  return links;
}

/** 写入共享副本的成员账号链接；返回链接映射是否发生变化。 */
async function replaceSharedPlanAccountLinks(
  executor: SqliteExecutor,
  planId: string,
  links: Readonly<Record<string, string>>,
): Promise<boolean> {
  const existing = await readStoredSharedAccountLinks(executor, planId);
  if (sameAccountLinkMap(existing, links)) return false;
  await executor.execute('DELETE FROM sync_member_links WHERE plan_id = ?', [planId]);
  for (const memberId of Object.keys(links).sort()) {
    const accountId = links[memberId];
    if (!accountId) continue;
    await executor.execute(
      'INSERT INTO sync_member_links (plan_id, member_id, account_id) VALUES (?, ?, ?)',
      [planId, memberId, accountId],
    );
  }
  return true;
}

async function sharedAccountLinksFor(
  executor: SqliteExecutor,
  planId: string,
  copy: Pick<SharedCopyRow, 'account_id' | 'member_id'>,
): Promise<Record<string, string>> {
  return normalizeSharedAccountLinks(copy, await readStoredSharedAccountLinks(executor, planId));
}

async function listSharedOutbox(
  executor: SqliteExecutor,
  planId: string,
): Promise<SharedOutboxRow[]> {
  return executor.query<SharedOutboxRow>(
    `SELECT * FROM sync_shared_outbox WHERE plan_id = ?
     ORDER BY replica_seq ASC, created_at ASC, op_id ASC`,
    [planId],
  );
}

async function loadSharedOverlay(
  executor: SqliteExecutor,
  copy: SharedCopyRow,
  baseline: MergeState,
): Promise<{ overlay: MergeState; pendingOps: Set<string> }> {
  const overlay = JSON.parse(JSON.stringify(baseline)) as MergeState;
  const pendingOps = new Set<string>();
  for (const row of await listSharedOutbox(executor, copy.plan_id)) {
    if (row.state !== 'pending') continue;
    let op: SyncOp;
    try {
      op = parseJsonObject<SyncOp>(row.envelope_json);
    } catch {
      continue;
    }
    pendingOps.add(row.op_id);
    if (op.libraryId !== copy.library_id) continue;
    const result = applyOp(overlay, op);
    if (result.status !== 'applied' && result.status !== 'duplicate') {
      // 无法应用的待发操作不参与投影；保留在发件箱等待服务端裁决。
    }
  }
  return { overlay, pendingOps };
}

/** 读取单个共享计划副本的完整投影（基线 + 本地待发操作覆盖层）。 */
export async function readSharedPlanProjection(
  executor: SqliteExecutor,
  planId: string,
): Promise<PlanProjection | null> {
  const copy = await readSharedCopy(executor, planId);
  if (!copy) return null;
  const baseline = restoreSharedState(copy);
  const { overlay } = await loadSharedOverlay(executor, copy, baseline);
  return projectPlan(overlay, planId);
}

export async function refreshSharedConflicts(
  tx: SqliteExecutor,
  planId: string,
  overlay: MergeState,
  now: string,
): Promise<Conflict[]> {
  const conflicts = listConflicts(overlay).filter((conflict) => conflict.planId === planId);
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
      `INSERT INTO sync_shared_conflicts
         (conflict_id, plan_id, register, candidates_json, state, resolution_op_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'open', NULL, ?, ?)
       ON CONFLICT(conflict_id) DO UPDATE SET plan_id = excluded.plan_id, register = excluded.register,
         candidates_json = excluded.candidates_json, state = 'open', resolution_op_id = NULL,
         updated_at = excluded.updated_at`,
      [conflict.conflictId, planId, conflict.register, candidatesJson, now, now],
    );
  }
  const openRows = await tx.query<{ conflict_id: string }>(
    "SELECT conflict_id FROM sync_shared_conflicts WHERE plan_id = ? AND state = 'open'",
    [planId],
  );
  for (const row of openRows) {
    if (!currentIds.has(row.conflict_id)) {
      await tx.execute(
        "UPDATE sync_shared_conflicts SET state = 'resolved', updated_at = ? WHERE conflict_id = ?",
        [now, row.conflict_id],
      );
    }
  }
  return conflicts;
}

async function deleteSharedBusinessRows(tx: SqliteExecutor, planId: string): Promise<string[]> {
  const attachments = await tx.query<{ sha256: string | null }>(
    'SELECT sha256 FROM attachments WHERE plan_id = ? AND sha256 IS NOT NULL',
    [planId],
  );
  const shas = attachments
    .map((row) => row.sha256)
    .filter((value): value is string => typeof value === 'string' && value.length > 0);
  await tx.execute('DELETE FROM expenses WHERE plan_id = ?', [planId]);
  await tx.execute('DELETE FROM attachments WHERE plan_id = ?', [planId]);
  await tx.execute('DELETE FROM itinerary_versions WHERE plan_id = ?', [planId]);
  await tx.execute('DELETE FROM sync_member_links WHERE plan_id = ?', [planId]);
  await tx.execute('DELETE FROM plan_member_accounts WHERE plan_id = ?', [planId]);
  await tx.execute('DELETE FROM plan_members WHERE plan_id = ?', [planId]);
  await tx.execute('DELETE FROM drafts WHERE plan_id = ?', [planId]);
  await tx.execute('DELETE FROM ai_jobs WHERE plan_id = ?', [planId]);
  await tx.execute('DELETE FROM plans WHERE id = ?', [planId]);
  return shas;
}

async function markBlobsMissing(tx: SqliteExecutor, shas: readonly string[], now: string): Promise<void> {
  for (const sha of shas) {
    const stillReferenced = await tx.query<Row>('SELECT 1 AS present FROM attachments WHERE sha256 = ? LIMIT 1', [sha]);
    if (stillReferenced.length > 0) continue;
    await tx.execute("UPDATE sync_blob_cache SET state = 'missing', updated_at = ? WHERE sha256 = ?", [now, sha]);
  }
}

/** 清理共享计划副本（权限收回、成员移除、计划清除或账号切换）。 */
export async function purgeSharedCopyInTx(
  tx: SqliteExecutor,
  planId: string,
  now: string,
): Promise<string[]> {
  const shas = await deleteSharedBusinessRows(tx, planId);
  await tx.execute('DELETE FROM sync_shared_outbox WHERE plan_id = ?', [planId]);
  await tx.execute('DELETE FROM sync_shared_applied_ops WHERE plan_id = ?', [planId]);
  await tx.execute('DELETE FROM sync_shared_conflicts WHERE plan_id = ?', [planId]);
  await tx.execute('DELETE FROM sync_shared_copies WHERE plan_id = ?', [planId]);
  await markBlobsMissing(tx, shas, now);
  return shas;
}

export async function purgeSharedCopy(
  driver: SqliteDriver,
  planId: string,
  now: string,
): Promise<void> {
  await driver.transaction((tx) => purgeSharedCopyInTx(tx, planId, now));
}

/**
 * 在同一事务内打开共享计划命令运行时（供业务写入桥与显式冲突解决使用）。
 * 未找到副本返回 null；维护期抛 MAINTENANCE_ACTIVE。
 */
export async function openSharedTxRuntime(
  tx: SqliteExecutor,
  planId: string,
  now: string,
): Promise<SharedTxRuntime | null> {
  const copy = await readSharedCopy(tx, planId);
  if (!copy) return null;
  const sharedCopy = copy;
  if (await isMaintenanceActive(tx)) {
    throw new BoundSyncError('MAINTENANCE_ACTIVE', '工作空间正在维护（备份/恢复/清空/绑定），暂不可写入');
  }
  const baseline = restoreSharedState(sharedCopy);
  const { overlay } = await loadSharedOverlay(tx, sharedCopy, baseline);
  let lastSeq = Number(sharedCopy.replica_seq ?? 0);

  async function authorBy(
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
        replicaId: sharedCopy.replica_id,
        replicaSeq,
        actorMemberId: sharedCopy.member_id,
        register: resolution.register,
        resolvedCandidateIds: resolution.resolvedCandidateIds,
        ...(hasCandidate ? { chosenCandidateId: resolution.chosenCandidateId } : {}),
        ...(hasValue ? { chosenValue: resolution.chosenValue } : {}),
        knowledge: overlay.knowledge,
        maxLamport: overlay.maxLamport,
      });
    } else {
      op = authorOp({
        protocolVersion: sharedCopy.protocol_version,
        mergeRulesVersion: sharedCopy.merge_rules_version,
        libraryId: sharedCopy.library_id,
        planId,
        replicaId: sharedCopy.replica_id,
        replicaSeq,
        actorMemberId: sharedCopy.member_id,
        writes: writes.map((write) => ({ register: write.register, value: write.value })),
        knowledge: overlay.knowledge,
        maxLamport: overlay.maxLamport,
      });
    }
    const applied = applyOp(overlay, op);
    if (applied.status !== 'applied') {
      throw new BoundSyncError('REPLICA_STATE_INVALID', `新生成的共享操作无法应用到覆盖层：${applied.code ?? applied.status}`);
    }
    await tx.execute(
      `INSERT INTO sync_shared_outbox
         (op_id, plan_id, library_id, replica_id, replica_seq, lamport, envelope_json, state, quarantine_code, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?)`,
      [
        op.opId, planId, op.libraryId, op.replicaId, op.replicaSeq, op.lamport,
        JSON.stringify(op), now,
      ],
    );
    lastSeq = replicaSeq;
    await tx.execute(
      'UPDATE sync_shared_copies SET replica_seq = ?, updated_at = ? WHERE plan_id = ?',
      [lastSeq, now, planId],
    );
    return op;
  }

  return {
    planId,
    libraryId: sharedCopy.library_id,
    replicaId: sharedCopy.replica_id,
    memberId: sharedCopy.member_id,
    accountId: sharedCopy.account_id,
    now,
    getState: () => overlay,
    getLastSeq: () => lastSeq,
    author: authorBy,
    projection: () => projectPlan(overlay, planId),
    getActiveConflicts: () => listConflicts(overlay).filter((conflict) => conflict.planId === planId),
    async materialize(): Promise<PlanProjection> {
      const projection = projectPlan(overlay, planId);
      const accountLinks = await sharedAccountLinksFor(tx, planId, sharedCopy);
      await materializePlanProjection(tx, projection, { now, accountLinks });
      return projection;
    },
    async finalize(): Promise<void> {
      await refreshSharedConflicts(tx, planId, overlay, now);
      await tx.execute('UPDATE sync_shared_copies SET updated_at = ? WHERE plan_id = ?', [now, planId]);
    },
  };
}

export interface BootstrapSharedCopyInput {
  planId: string;
  accountId: string;
  memberId: string;
  role: string;
  libraryId: string;
  epoch: number;
  librarySeq: number;
  snapshot: Record<string, unknown>;
  stateHash?: string;
  now: string;
  replicaId: string;
  accountLinks?: Readonly<Record<string, string | null | undefined>>;
}

function sharedWrapper(input: BootstrapSharedCopyInput): SyncSnapshotWrapper {
  const snapshot = input.snapshot as unknown as SyncSnapshotWrapper['snapshot'];
  const wrapper = {
    library_id: input.libraryId,
    epoch: input.epoch,
    library_seq: input.librarySeq,
    purge_watermark: 0,
    protocol_version: snapshot?.protocolVersion,
    merge_rules_version: snapshot?.mergeRulesVersion,
    state_hash: input.stateHash ?? hashCanonicalValue(snapshot),
    snapshot,
  } as SyncSnapshotWrapper;
  assertSnapshotShape(wrapper);
  if (wrapper.library_id !== input.libraryId) {
    throw new SyncCoordinatorError('SNAPSHOT_INVALID', '共享快照所属库与响应不一致');
  }
  if (wrapper.snapshot.scopePlanId !== input.planId) {
    throw new SyncCoordinatorError('SNAPSHOT_INVALID', '共享快照必须且只能作用于当前请求的计划', {
      expectedPlanId: input.planId,
      actualScopePlanId: wrapper.snapshot.scopePlanId,
    });
  }
  return wrapper;
}

/**
 * 用服务端单计划快照重建/初始化共享副本（清旧业务投影、水合基线、保留未覆盖待发操作）。
 */
export async function bootstrapSharedCopy(
  driver: SqliteDriver,
  input: BootstrapSharedCopyInput,
): Promise<{ changedPlanIds: string[] }> {
  const wrapper = sharedWrapper(input);
  const state = buildHydratedState(wrapper);
  return driver.transaction(async (tx) => {
    if (await isMaintenanceActive(tx)) {
      throw new BoundSyncError('MAINTENANCE_ACTIVE', '工作空间正在维护（备份/恢复/清空/绑定），暂不可引导共享副本');
    }
    const existing = await readSharedCopy(tx, input.planId);
    const sameLibrary = Boolean(existing && existing.library_id === input.libraryId);
    const replicaId = existing && sameLibrary ? existing.replica_id : input.replicaId;
    const replicaSeq = existing && sameLibrary ? Number(existing.replica_seq ?? 0) : 0;

    if (!sameLibrary && existing) {
      await tx.execute('DELETE FROM sync_shared_outbox WHERE plan_id = ?', [input.planId]);
      await tx.execute('DELETE FROM sync_shared_applied_ops WHERE plan_id = ?', [input.planId]);
      await tx.execute('DELETE FROM sync_shared_conflicts WHERE plan_id = ?', [input.planId]);
    }
    const shas = await deleteSharedBusinessRows(tx, input.planId);
    await tx.execute('DELETE FROM sync_shared_applied_ops WHERE plan_id = ?', [input.planId]);

    // 快照知识已覆盖的待发操作：删除（等价于服务端已确认），其余保留参与覆盖层。
    const pendingRows = await tx.query<SharedOutboxRow>(
      "SELECT * FROM sync_shared_outbox WHERE plan_id = ? AND state = 'pending'",
      [input.planId],
    );
    for (const row of pendingRows) {
      if (!isOriginKnown(state.knowledge, { replicaId: row.replica_id, replicaSeq: Number(row.replica_seq) })) continue;
      await tx.execute('DELETE FROM sync_shared_outbox WHERE op_id = ?', [row.op_id]);
    }

    await tx.execute(
      `INSERT INTO sync_shared_copies
         (plan_id, account_id, library_id, owner_user_id, epoch, library_seq, member_id, role, replica_id,
          replica_seq, protocol_version, merge_rules_version, purge_watermark, state_json, updated_at)
       VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(plan_id) DO UPDATE SET account_id = excluded.account_id, library_id = excluded.library_id,
         epoch = excluded.epoch, library_seq = excluded.library_seq, member_id = excluded.member_id,
         role = excluded.role, replica_id = excluded.replica_id, replica_seq = excluded.replica_seq,
         protocol_version = excluded.protocol_version, merge_rules_version = excluded.merge_rules_version,
         purge_watermark = excluded.purge_watermark, state_json = excluded.state_json,
         updated_at = excluded.updated_at`,
      [
        input.planId, input.accountId, input.libraryId, input.epoch, input.librarySeq, input.memberId,
        input.role, replicaId, replicaSeq, wrapper.protocol_version, wrapper.merge_rules_version,
        wrapper.purge_watermark, JSON.stringify(state), input.now,
      ],
    );

    const updatedCopy = (await readSharedCopy(tx, input.planId))!;
    const accountLinks = normalizeSharedAccountLinks(updatedCopy, input.accountLinks);
    await replaceSharedPlanAccountLinks(tx, input.planId, accountLinks);
    const { overlay } = await loadSharedOverlay(tx, updatedCopy, state);
    await materializePlanProjection(tx, projectPlan(overlay, input.planId), { now: input.now, accountLinks });
    await refreshSharedConflicts(tx, input.planId, overlay, input.now);
    await markBlobsMissing(tx, shas, input.now);
    return { changedPlanIds: [input.planId] };
  });
}

export interface ApplySharedRemotePageInput {
  planId: string;
  epoch: number;
  ops: ReadonlyArray<{ library_seq: number; op: SyncOp }>;
  nextCursor: number;
  now: string;
}

export interface ApplySharedRemotePageResult {
  applied: number;
  duplicate: number;
  skipped: number;
  librarySeq: number;
}

export async function applySharedRemotePage(
  driver: SqliteDriver,
  input: ApplySharedRemotePageInput,
): Promise<ApplySharedRemotePageResult> {
  return driver.transaction(async (tx) => {
    if (await isMaintenanceActive(tx)) {
      throw new BoundSyncError('MAINTENANCE_ACTIVE', '工作空间正在维护，暂不可落地共享增量');
    }
    const copy = await readSharedCopy(tx, input.planId);
    if (!copy) throw new SyncCoordinatorError('NOT_BOUND', `共享计划 ${input.planId} 本地副本不存在`);
    if (Number(copy.epoch) !== input.epoch) {
      throw new SyncCoordinatorError('LIBRARY_EPOCH_CHANGED', '共享副本 epoch 已变化，丢弃本次增量页', {
        expected: copy.epoch,
        actual: input.epoch,
      });
    }
    const state = restoreSharedState(copy);
    let applied = 0;
    let duplicate = 0;
    let skipped = 0;
    const sorted = [...input.ops].sort((a, b) => a.library_seq - b.library_seq);
    for (const entry of sorted) {
      const op = entry.op;
      if (op.libraryId !== copy.library_id || op.planId !== input.planId) {
        skipped += 1;
        continue;
      }
      const dedupe = preApplyDedupe(state, op);
      if (dedupe === 'duplicate') {
        duplicate += 1;
        await writeSharedAppliedOp(tx, {
          opId: op.opId, planId: input.planId, libraryId: copy.library_id,
          librarySeq: entry.library_seq, payloadHash: op.payloadHash, now: input.now,
        });
        await tx.execute('DELETE FROM sync_shared_outbox WHERE op_id = ?', [op.opId]);
        continue;
      }
      const result = applyOp(state, op);
      if (result.status === 'deferred') {
        throw new SyncCoordinatorError('ACK_APPLY_DEFERRED', `共享远端操作 ${op.opId} 缺少依赖，整页回滚`, {
          opId: op.opId,
        });
      }
      if (result.status === 'invalid' || result.status === 'orphaned') {
        skipped += 1;
        continue;
      }
      applied += 1;
      await writeSharedAppliedOp(tx, {
        opId: op.opId, planId: input.planId, libraryId: copy.library_id,
        librarySeq: entry.library_seq, payloadHash: op.payloadHash, now: input.now,
      });
      await tx.execute('DELETE FROM sync_shared_outbox WHERE op_id = ?', [op.opId]);
    }

    const nextLibrarySeq = Number.isSafeInteger(input.nextCursor) && input.nextCursor >= 0
      ? Math.max(Number(copy.library_seq ?? 0), input.nextCursor)
      : Number(copy.library_seq ?? 0);
    await tx.execute(
      `UPDATE sync_shared_copies SET library_seq = ?, state_json = ?, updated_at = ? WHERE plan_id = ?`,
      [nextLibrarySeq, JSON.stringify(state), input.now, input.planId],
    );
    const updatedCopy = (await readSharedCopy(tx, input.planId))!;
    const { overlay } = await loadSharedOverlay(tx, updatedCopy, state);
    const accountLinks = await sharedAccountLinksFor(tx, input.planId, updatedCopy);
    await materializePlanProjection(tx, projectPlan(overlay, input.planId), { now: input.now, accountLinks });
    await refreshSharedConflicts(tx, input.planId, overlay, input.now);
    return { applied, duplicate, skipped, librarySeq: nextLibrarySeq };
  });
}

async function writeSharedAppliedOp(
  tx: SqliteExecutor,
  input: { opId: string; planId: string; libraryId: string; librarySeq: number; payloadHash: string; now: string },
): Promise<void> {
  await tx.execute(
    `INSERT INTO sync_shared_applied_ops (op_id, plan_id, library_id, library_seq, payload_hash, applied_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(op_id) DO UPDATE SET plan_id = excluded.plan_id, library_id = excluded.library_id,
       library_seq = excluded.library_seq, payload_hash = excluded.payload_hash, applied_at = excluded.applied_at`,
    [input.opId, input.planId, input.libraryId, input.librarySeq, input.payloadHash, input.now],
  );
}

export interface ResolveSharedConflictInput {
  planId: string;
  register: string;
  resolvedCandidateIds: readonly string[];
  chosen: { candidateId: string } | { value: unknown };
  now: string;
}

/** 在共享副本上生成并落地冲突解决操作（写入共享发件箱，等待共享 pass 推送）。 */
export async function resolveSharedConflict(
  driver: SqliteDriver,
  input: ResolveSharedConflictInput,
): Promise<{ opId: string }> {
  return driver.transaction(async (tx) => {
    const runtime = await openSharedTxRuntime(tx, input.planId, input.now);
    if (!runtime) {
      throw new SyncCoordinatorError('NOT_BOUND', `共享计划 ${input.planId} 本地副本不存在`);
    }
    const resolution: BoundResolutionInput =
      'candidateId' in input.chosen
        ? {
            register: input.register,
            resolvedCandidateIds: input.resolvedCandidateIds,
            chosenCandidateId: input.chosen.candidateId,
          }
        : {
            register: input.register,
            resolvedCandidateIds: input.resolvedCandidateIds,
            chosenValue: input.chosen.value,
          };
    const op = await runtime.author(
      [{ register: input.register, value: 'value' in input.chosen ? input.chosen.value : undefined }],
      resolution,
    );
    await runtime.materialize();
    await runtime.finalize();
    return { opId: op.opId };
  });
}

export interface SharedSyncFailure {
  code: SyncFailureCode;
  retryAfterAt: string | null;
}

export type SharedPlanRemovalReason = 'membership_removed' | 'plan_unavailable' | 'account_changed';

export interface SharedPlanRemoval {
  planId: string;
  reason: SharedPlanRemovalReason;
}

export interface SharedRoleChange {
  planId: string;
  previousRole: string;
  role: string;
}

export interface SharedSyncPassResult {
  outcome: 'idle' | 'pushed' | 'pulled' | 'paused' | 'cancelled' | 'blocked' | 'backoff' | 'needs_relogin' | 'repairing';
  pushedOps: number;
  acceptedAcks: number;
  pulledOps: number;
  changedPlanIds: string[];
  removedPlanIds: string[];
  /** 被清理共享副本的原因分类（成员移除/解绑、计划不可用、账号切换）。 */
  removedPlans: SharedPlanRemoval[];
  /** 服务端成员角色变化（用于提示与权限刷新）。 */
  roleChanges: SharedRoleChange[];
  failure: SharedSyncFailure | null;
}

export interface SharedSyncPassDeps {
  driver: SqliteDriver;
  transport: SyncTransport;
  clock: { nowIso(): string };
  accountId: string;
  generateReplicaId: () => string;
}

interface DiscoveryPlan {
  planId: string;
  libraryId: string;
  epoch: number;
  librarySeq: number;
  role: string;
  memberId: string;
  accountLinks: Record<string, string | null>;
}

function parseAccountLinks(value: unknown): Record<string, string | null> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const links: Record<string, string | null> = {};
  for (const [memberId, accountId] of Object.entries(value as Row)) {
    if (!memberId) continue;
    if (accountId === null) {
      links[memberId] = null;
      continue;
    }
    if (typeof accountId === 'string' && accountId.length > 0) links[memberId] = accountId;
  }
  return links;
}

function parseDiscovery(json: unknown): DiscoveryPlan[] {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return [];
  const list = (json as Row)['plans'];
  if (!Array.isArray(list)) return [];
  const plans: DiscoveryPlan[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const row = item as Row;
    if (
      typeof row['plan_id'] !== 'string' ||
      typeof row['library_id'] !== 'string' ||
      typeof row['member_id'] !== 'string' ||
      typeof row['role'] !== 'string' ||
      typeof row['epoch'] !== 'number' ||
      typeof row['library_seq'] !== 'number'
    ) {
      continue;
    }
    plans.push({
      planId: row['plan_id'],
      libraryId: row['library_id'],
      epoch: row['epoch'],
      librarySeq: row['library_seq'],
      role: row['role'],
      memberId: row['member_id'],
      accountLinks: parseAccountLinks(row['account_links']),
    });
  }
  return plans;
}

/** 成员账号链接变化后，用现有副本状态重新物化本地业务表。 */
async function rematerializeSharedCopy(
  driver: SqliteDriver,
  planId: string,
  now: string,
): Promise<void> {
  await driver.transaction(async (tx) => {
    const copy = await readSharedCopy(tx, planId);
    if (!copy) return;
    const state = restoreSharedState(copy);
    const { overlay } = await loadSharedOverlay(tx, copy, state);
    const accountLinks = await sharedAccountLinksFor(tx, planId, copy);
    await materializePlanProjection(tx, projectPlan(overlay, planId), { now, accountLinks });
    await refreshSharedConflicts(tx, planId, overlay, now);
  });
}

function classifyThrownFailure(error: unknown, nowIso: string): SharedSyncFailure {
  const record = error as { status?: unknown; code?: unknown; retryAfterMs?: unknown } | null;
  const status = typeof record?.status === 'number' ? record.status : null;
  const code = typeof record?.code === 'string' ? record.code : null;
  const network = code === 'NETWORK_UNAVAILABLE' || (status === null && (code === null || code === 'UNKNOWN'));
  const retryAfterMs = typeof record?.retryAfterMs === 'number' ? record.retryAfterMs : undefined;
  const classification = classifySyncFailure({
    status,
    code,
    network,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  });
  return {
    code: classification.code,
    retryAfterAt: retryAfterAtFromMs(classification.retryAfterMs, nowIso),
  };
}

function outcomeForFailure(failure: SharedSyncFailure): SharedSyncPassResult['outcome'] {
  switch (failure.code) {
    case 'SESSION_EXPIRED':
    case 'DEVICE_REVOKED':
      return 'needs_relogin';
    case 'ACCOUNT_BANNED':
    case 'UNSUPPORTED_PROTOCOL_VERSION':
    case 'UNSUPPORTED_MERGE_RULES_VERSION':
    case 'CLIENT_VERSION_TOO_OLD':
      return 'blocked';
    case 'RATE_LIMITED':
      return 'backoff';
    default:
      return 'backoff';
  }
}

/**
 * 共享计划同步 pass：发现可同步计划 → 清理失权副本 → 快照引导/增量拉取/推送离线修改。
 * 任何网络/服务端失败都保留本地副本与待发操作（仅权限收回/计划消失才清理副本）。
 */
export async function runSharedSyncPass(deps: SharedSyncPassDeps): Promise<SharedSyncPassResult> {
  const { driver, transport, clock, accountId } = deps;
  const empty = (): SharedSyncPassResult => ({
    outcome: 'idle',
    pushedOps: 0,
    acceptedAcks: 0,
    pulledOps: 0,
    changedPlanIds: [],
    removedPlanIds: [],
    removedPlans: [],
    roleChanges: [],
    failure: null,
  });
  const result = empty();
  const changed = new Set<string>();
  const removed = new Set<string>();
  const removedPlans: SharedPlanRemoval[] = [];
  const roleChanges: SharedRoleChange[] = [];

  function markRemoved(planId: string, reason: SharedPlanRemovalReason): void {
    if (removed.has(planId)) return;
    removed.add(planId);
    removedPlans.push({ planId, reason });
  }

  function removalReasonFromResponse(
    status: number,
    json: unknown,
  ): SharedPlanRemovalReason | null {
    const wire = readWireError(json);
    if (wire.reason === 'shared_plan_not_member') return 'membership_removed';
    if (status === 404) return 'plan_unavailable';
    if (wire.reason === 'plan_purged' || wire.reason === 'plan_deleted') return 'plan_unavailable';
    return null;
  }

  const existsCopies = await hasSharedCopies(driver);
  if (await isMaintenanceActive(driver)) {
    return { ...empty(), outcome: 'paused' };
  }

  async function send(
    request: Omit<SyncTransportRequest, 'auth'> & { auth?: SyncTransportRequest['auth'] },
  ) {
    return transport.send({ auth: 'device', ...request });
  }

  function failFromResponse(response: { status: number; json?: unknown; headers?: Readonly<Record<string, string>> }): SharedSyncPassResult {
    const wire = readWireError(response.json);
    const retryAfterMs = wireRetryAfterMs({ json: response.json, headers: response.headers });
    const classification = classifySyncFailure({
      status: response.status,
      code: wire.code,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    });
    const failure: SharedSyncFailure = {
      code: classification.code,
      retryAfterAt: retryAfterAtFromMs(classification.retryAfterMs, clock.nowIso()),
    };
    return {
      ...result,
      outcome: outcomeForFailure(failure),
      changedPlanIds: [...changed].sort(),
      removedPlanIds: [...removed].sort(),
      removedPlans: [...removedPlans],
      roleChanges: [...roleChanges],
      failure,
    };
  }

  try {
    const discoveryResp = await send({ method: 'GET', path: SHARED_ENDPOINTS.plans, timeoutMs: 30_000 });
    if (discoveryResp.status >= 400) {
      if (discoveryResp.status === 401 || discoveryResp.status === 403) {
        return failFromResponse(discoveryResp);
      }
      if (!existsCopies) return empty();
      return failFromResponse(discoveryResp);
    }
    const discovered = parseDiscovery(discoveryResp.json);
    const now0 = clock.nowIso();

    // 清理：失权（不再发现）、账号归属不同或计划被清除的本地副本。
    const visible = new Map(discovered.map((plan) => [plan.planId, plan]));
    for (const copy of await listSharedCopies(driver)) {
      const stillVisible = visible.get(copy.plan_id);
      if (stillVisible && (copy.account_id === null || copy.account_id === accountId)) continue;
      const reason: SharedPlanRemovalReason =
        copy.account_id !== null && copy.account_id !== accountId
          ? 'account_changed'
          : 'membership_removed';
      await purgeSharedCopy(driver, copy.plan_id, now0);
      markRemoved(copy.plan_id, reason);
    }

    for (const plan of [...discovered].sort((a, b) => a.planId.localeCompare(b.planId))) {
      if (await isMaintenanceActive(driver)) break;
      const now = clock.nowIso();
      let copy = await readSharedCopy(driver, plan.planId);
      const needsBootstrap =
        !copy ||
        copy.library_id !== plan.libraryId ||
        Number(copy.epoch) !== plan.epoch ||
        copy.account_id !== accountId ||
        !sharedCopyInPlanScope(copy, plan.planId);

      if (needsBootstrap) {
        const snapshotResp = await send({
          method: 'GET',
          path: SHARED_ENDPOINTS.snapshot(plan.planId),
          timeoutMs: 120_000,
        });
        if (snapshotResp.status === 403 || snapshotResp.status === 404) {
          const removalReason = removalReasonFromResponse(snapshotResp.status, snapshotResp.json);
          if (!removalReason) return failFromResponse(snapshotResp);
          if (copy) {
            await purgeSharedCopy(driver, plan.planId, now);
            markRemoved(plan.planId, removalReason);
          }
          continue;
        }
        if (snapshotResp.status >= 400) return failFromResponse(snapshotResp);
        const body = snapshotResp.json as Row | undefined;
        if (
          !body ||
          typeof body !== 'object' ||
          body['plan_id'] !== plan.planId ||
          body['library_id'] !== plan.libraryId ||
          typeof body['epoch'] !== 'number' ||
          typeof body['library_seq'] !== 'number' ||
          !body['snapshot'] ||
          typeof body['snapshot'] !== 'object' ||
          typeof body['state_hash'] !== 'string' ||
          body['state_hash'].length === 0
        ) {
          return {
            ...result,
            outcome: 'blocked',
            changedPlanIds: [...changed].sort(),
            removedPlanIds: [...removed].sort(),
            removedPlans: [...removedPlans],
            roleChanges: [...roleChanges],
            failure: { code: 'SERVER_ERROR', retryAfterAt: null },
          };
        }
        await bootstrapSharedCopy(driver, {
          planId: plan.planId,
          accountId,
          memberId: plan.memberId,
          role: plan.role,
          libraryId: plan.libraryId,
          epoch: Number(body['epoch']),
          librarySeq: Number(body['library_seq']),
          snapshot: body['snapshot'] as Record<string, unknown>,
          stateHash: body['state_hash'],
          now,
          replicaId: copy?.library_id === plan.libraryId ? copy.replica_id : deps.generateReplicaId(),
          accountLinks: { ...parseAccountLinks(body['account_links']), ...plan.accountLinks },
        });
        copy = await readSharedCopy(driver, plan.planId);
        changed.add(plan.planId);
        result.pulledOps += 1;
        continue;
      }

      if (!copy) continue;

      // 成员身份/角色刷新（同一计划、同库；成员移除会导致下一轮发现不再返回并清理副本）。
      let identityChanged = false;
      if (
        copy.member_id !== plan.memberId ||
        copy.role !== plan.role ||
        copy.account_id !== accountId
      ) {
        identityChanged = true;
        if (copy.role !== plan.role) {
          roleChanges.push({ planId: plan.planId, previousRole: copy.role, role: plan.role });
        }
        await driver.execute(
          `UPDATE sync_shared_copies SET account_id = ?, member_id = ?, role = ?, updated_at = ? WHERE plan_id = ?`,
          [accountId, plan.memberId, plan.role, now, plan.planId],
        );
        copy = (await readSharedCopy(driver, plan.planId))!;
      }
      if (!copy) continue;
      const desiredAccountLinks = normalizeSharedAccountLinks(copy, plan.accountLinks);
      const accountLinksChanged = await replaceSharedPlanAccountLinks(driver, plan.planId, desiredAccountLinks);
      if (identityChanged || accountLinksChanged) {
        await rematerializeSharedCopy(driver, plan.planId, now);
        changed.add(plan.planId);
      }
      const activeCopy = copy;
      let replicaRotated = false;

      // 推送待发操作（循环批量直到清空或遇到重试类）。
      for (let batch = 0; batch < MAX_PUSH_BATCHES; batch += 1) {
        const pending = (await listSharedOutbox(driver, plan.planId)).filter((row) => row.state === 'pending').slice(0, PUSH_BATCH_LIMIT);
        if (pending.length === 0) break;
        const ops: SyncOp[] = [];
        for (const row of pending) {
          try {
            ops.push(parseJsonObject<SyncOp>(row.envelope_json));
          } catch {
            // 损坏信封隔离；若属于本副本，终止旧副本序号并换用新副本继续本地写入。
            await driver.execute(
              "UPDATE sync_shared_outbox SET state = 'quarantined', quarantine_code = 'INVALID_ENVELOPE' WHERE op_id = ?",
              [row.op_id],
            );
            if (!replicaRotated) {
              const currentCopy = await readSharedCopy(driver, plan.planId);
              if (currentCopy && row.replica_id === currentCopy.replica_id) {
                let nextReplicaId = deps.generateReplicaId();
                if (!nextReplicaId || nextReplicaId === currentCopy.replica_id) {
                  nextReplicaId = defaultGenerateReplicaId();
                }
                await driver.execute(
                  'UPDATE sync_shared_copies SET replica_id = ?, replica_seq = 0, updated_at = ? WHERE plan_id = ?',
                  [nextReplicaId, clock.nowIso(), plan.planId],
                );
                copy = await readSharedCopy(driver, plan.planId);
                replicaRotated = true;
              }
            }
          }
        }
        if (ops.length === 0) continue;
        const pushResp = await send({
          method: 'POST',
          path: SHARED_ENDPOINTS.ops(plan.planId),
          json: { ops },
        });
        if (pushResp.status === 403 || pushResp.status === 404) {
          const removalReason = removalReasonFromResponse(pushResp.status, pushResp.json);
          if (!removalReason) return failFromResponse(pushResp);
          await purgeSharedCopy(driver, plan.planId, clock.nowIso());
          markRemoved(plan.planId, removalReason);
          copy = undefined;
          break;
        }
        if (pushResp.status === 409) {
          const wire = readWireError(pushResp.json);
          if (wire.code === 'CURSOR_AHEAD' || wire.code === 'SNAPSHOT_REQUIRED' || wire.reason === 'epoch_changed') {
            // epoch 变化：下一轮快照修复。
            await driver.execute(
              'UPDATE sync_shared_copies SET epoch = -1, updated_at = ? WHERE plan_id = ?',
              [clock.nowIso(), plan.planId],
            );
            break;
          }
        }
        if (pushResp.status >= 400) return failFromResponse(pushResp);

        const pushJson = pushResp.json as Row | undefined;
        if (!pushJson || !Array.isArray(pushJson['results'])) {
          return {
            ...result,
            outcome: 'blocked',
            removedPlanIds: [...removed].sort(),
            removedPlans: [...removedPlans],
            roleChanges: [...roleChanges],
            failure: { code: 'SERVER_ERROR', retryAfterAt: null },
          };
        }
        const bodyEpoch = typeof pushJson['epoch'] === 'number' ? pushJson['epoch'] : activeCopy.epoch;
        if (bodyEpoch !== activeCopy.epoch) {
          await driver.execute('UPDATE sync_shared_copies SET epoch = -1, updated_at = ? WHERE plan_id = ?', [clock.nowIso(), plan.planId]);
          break;
        }
        const results = pushJson['results'] as Array<Record<string, unknown>>;
        const byOpId = new Map<string, SyncOp>();
        for (const op of ops) byOpId.set(op.opId, op);
        const pushNow = clock.nowIso();
        await applySharedPushResults(driver, {
          planId: plan.planId,
          results,
          opsByOpId: byOpId,
          now: pushNow,
          generateReplicaId: deps.generateReplicaId,
        });
        result.pushedOps += ops.length;
        result.acceptedAcks += results.filter((item) => item['status'] === 'accepted' || item['status'] === 'duplicate').length;
        const remainingPending = (await listSharedOutbox(driver, plan.planId)).filter((row) => row.state === 'pending');
        if (remainingPending.length === 0) break;
        // 如果有 rejected_retryable 条目（非依赖延迟）避免无限重试；下一轮 pull 后再重试。
        if (results.some((item) => item['status'] === 'rejected_retryable')) break;
        copy = (await readSharedCopy(driver, plan.planId))!;
      }
      if (!copy) continue;

      // 拉取增量页。
      let pullCursor = Number(copy.library_seq ?? 0);
      for (let pageIndex = 0; pageIndex < MAX_PULL_PAGES; pageIndex += 1) {
        const pullResp = await send({
          method: 'GET',
          path: SHARED_ENDPOINTS.ops(plan.planId),
          query: { since: String(pullCursor), limit: String(PULL_PAGE_SIZE) },
        });
        if (pullResp.status === 403 || pullResp.status === 404) {
          const removalReason = removalReasonFromResponse(pullResp.status, pullResp.json);
          if (!removalReason) return failFromResponse(pullResp);
          await purgeSharedCopy(driver, plan.planId, clock.nowIso());
          markRemoved(plan.planId, removalReason);
          copy = undefined;
          break;
        }
        if (pullResp.status === 409) {
          const wire = readWireError(pullResp.json);
          if (wire.code === 'CURSOR_AHEAD' || wire.code === 'SNAPSHOT_REQUIRED' || wire.reason === 'epoch_changed') {
            await driver.execute(
              'UPDATE sync_shared_copies SET epoch = -1, updated_at = ? WHERE plan_id = ?',
              [clock.nowIso(), plan.planId],
            );
            break;
          }
        }
        if (pullResp.status >= 400) return failFromResponse(pullResp);
        const body = pullResp.json as Row | undefined;
        if (
          !body ||
          typeof body['epoch'] !== 'number' ||
          !Array.isArray(body['ops']) ||
          typeof body['next_cursor'] !== 'number' ||
          typeof body['has_more'] !== 'boolean'
        ) {
          return {
            ...result,
            outcome: 'blocked',
            removedPlanIds: [...removed].sort(),
            removedPlans: [...removedPlans],
            roleChanges: [...roleChanges],
            failure: { code: 'SERVER_ERROR', retryAfterAt: null },
          };
        }
        if (body['epoch'] !== copy.epoch) {
          await driver.execute(
            'UPDATE sync_shared_copies SET epoch = -1, updated_at = ? WHERE plan_id = ?',
            [clock.nowIso(), plan.planId],
          );
          break;
        }
        const pageOps: Array<{ library_seq: number; op: SyncOp }> = [];
        for (const rawEntry of body['ops'] as unknown[]) {
          if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
          const entry = rawEntry as Row;
          if (typeof entry['library_seq'] !== 'number' || !entry['op'] || typeof entry['op'] !== 'object') continue;
          pageOps.push({ library_seq: entry['library_seq'], op: entry['op'] as SyncOp });
        }
        const nextCursor = Number(body['next_cursor']);
        const applied = await applySharedRemotePage(driver, {
          planId: plan.planId,
          epoch: copy.epoch,
          ops: pageOps,
          nextCursor,
          now: clock.nowIso(),
        });
        result.pulledOps += applied.applied + applied.duplicate;
        if (pageOps.length > 0) changed.add(plan.planId);
        pullCursor = applied.librarySeq;
        if (!body['has_more']) break;
      }
    }

    result.changedPlanIds = [...changed].sort();
    result.removedPlanIds = [...removed].sort();
    result.removedPlans = [...removedPlans];
    result.roleChanges = [...roleChanges];
    result.outcome =
      result.pulledOps > 0 ? 'pulled' : result.pushedOps > 0 ? 'pushed' : 'idle';
    if (result.outcome === 'idle' && result.removedPlanIds.length > 0) result.outcome = 'pulled';
    return result;
  } catch (error) {
    if (error instanceof BoundSyncError && error.code === 'MAINTENANCE_ACTIVE') {
      return { ...empty(), outcome: 'paused' };
    }
    if (error instanceof SyncCoordinatorError) {
      if (error.code === 'LIBRARY_EPOCH_CHANGED') {
        return {
          ...result,
          outcome: 'idle',
          removedPlanIds: [...removed].sort(),
          removedPlans: [...removedPlans],
          roleChanges: [...roleChanges],
        };
      }
    }
    const failure = classifyThrownFailure(error, clock.nowIso());
    return {
      ...result,
      outcome: outcomeForFailure(failure),
      changedPlanIds: [...changed].sort(),
      removedPlanIds: [...removed].sort(),
      removedPlans: [...removedPlans],
      roleChanges: [...roleChanges],
      failure,
    };
  }
}

async function applySharedPushResults(
  driver: SqliteDriver,
  input: {
    planId: string;
    results: Array<Record<string, unknown>>;
    opsByOpId: Map<string, SyncOp>;
    now: string;
    generateReplicaId: () => string;
  },
): Promise<void> {
  await driver.transaction(async (tx) => {
    const copy = await readSharedCopy(tx, input.planId);
    if (!copy) return;
    const state = restoreSharedState(copy);
    const pendingRows = await listSharedOutbox(tx, input.planId);
    const pendingByOpId = new Map(pendingRows.map((row) => [row.op_id, row]));
    const blockers: Array<{ opId: string; origin: OpOrigin }> = [];
    const quarantinedReplicaIds = new Set<string>();

    for (const item of input.results) {
      const opId = typeof item['op_id'] === 'string' ? item['op_id'] : '';
      const status = typeof item['status'] === 'string' ? item['status'] : '';
      const row = pendingByOpId.get(opId);
      if (!opId || !row) continue;
      const op = input.opsByOpId.get(opId);
      if (!op) continue;
      if (status === 'accepted' || status === 'duplicate') {
        const result = applyOp(state, op);
        if (result.status === 'deferred') {
          // 依赖尚未包含在基线中：整批回滚，保留发件箱待下一轮拉取补齐依赖后重试。
          throw new SyncCoordinatorError('ACK_APPLY_DEFERRED', `共享操作 ${opId} 仍缺少依赖，保留发件箱并回滚`, {
            opId,
          });
        }
        if (result.status !== 'applied' && result.status !== 'duplicate') {
          // 服务端已接受但本地无法应用：隔离并保留信封以便恢复/排查，不静默丢弃。
          const code = typeof result.code === 'string' && result.code.length > 0 ? result.code : result.status;
          await tx.execute(
            "UPDATE sync_shared_outbox SET state = 'quarantined', quarantine_code = ? WHERE op_id = ?",
            [code, opId],
          );
          blockers.push({ opId, origin: { replicaId: op.replicaId, replicaSeq: op.replicaSeq } });
          quarantinedReplicaIds.add(op.replicaId);
          continue;
        }
        const seq = typeof item['library_seq'] === 'number' ? item['library_seq'] : 0;
        await writeSharedAppliedOp(tx, {
          opId,
          planId: input.planId,
          libraryId: copy.library_id,
          librarySeq: seq,
          payloadHash: op.payloadHash,
          now: input.now,
        });
        await tx.execute('DELETE FROM sync_shared_outbox WHERE op_id = ?', [opId]);
      } else if (status === 'rejected_permanent' || status === 'invalid' || status === 'orphaned' || status === 'blocked') {
        const code = typeof item['code'] === 'string' ? item['code'] : status;
        await tx.execute(
          "UPDATE sync_shared_outbox SET state = 'quarantined', quarantine_code = ? WHERE op_id = ?",
          [code, opId],
        );
        blockers.push({ opId, origin: { replicaId: op.replicaId, replicaSeq: op.replicaSeq } });
        quarantinedReplicaIds.add(op.replicaId);
      } else if (status === 'rejected_retryable') {
        // 保留 pending 等待下一次推送。
      }
    }

    // 因果依赖被永久拒绝的操作一并隔离。
    let changed = true;
    while (changed && blockers.length > 0) {
      changed = false;
      const others = (await listSharedOutbox(tx, input.planId)).filter((row) => row.state === 'pending');
      for (const row of others) {
        let op = input.opsByOpId.get(row.op_id);
        if (!op) {
          try {
            op = parseJsonObject<SyncOp>(row.envelope_json);
          } catch {
            continue;
          }
        }
        const hit = blockers.filter((blocker) => dependsOnOrigin(op, blocker.origin));
        if (hit.length === 0) continue;
        await tx.execute(
          "UPDATE sync_shared_outbox SET state = 'quarantined', quarantine_code = 'DEPENDENCY_QUARANTINED' WHERE op_id = ?",
          [row.op_id],
        );
        blockers.push({
          opId: row.op_id,
          origin: { replicaId: row.replica_id, replicaSeq: Number(row.replica_seq) },
        });
        quarantinedReplicaIds.add(row.replica_id);
        changed = true;
      }
    }

    const rotateReplica = quarantinedReplicaIds.has(copy.replica_id);
    if (rotateReplica) {
      let nextReplicaId = input.generateReplicaId();
      if (!nextReplicaId || nextReplicaId === copy.replica_id) nextReplicaId = defaultGenerateReplicaId();
      // 本副本被隔离后旧序号链已无法满足因果覆盖：换新副本并从 1 重新编号。
      await tx.execute(
        'UPDATE sync_shared_copies SET state_json = ?, replica_id = ?, replica_seq = 0, updated_at = ? WHERE plan_id = ?',
        [JSON.stringify(state), nextReplicaId, input.now, input.planId],
      );
    } else {
      await tx.execute(
        'UPDATE sync_shared_copies SET state_json = ?, updated_at = ? WHERE plan_id = ?',
        [JSON.stringify(state), input.now, input.planId],
      );
    }
    const updatedCopy = (await readSharedCopy(tx, input.planId))!;
    const { overlay } = await loadSharedOverlay(tx, updatedCopy, state);
    const accountLinks = await sharedAccountLinksFor(tx, input.planId, updatedCopy);
    await materializePlanProjection(tx, projectPlan(overlay, input.planId), { now: input.now, accountLinks });
    await refreshSharedConflicts(tx, input.planId, overlay, input.now);
  });
}

export interface SharedSyncReadSummary {
  conflicts: LocalSyncConflictSummary[];
  plans: LocalSyncPlanSummary[];
  pendingCount: number;
  quarantinedCount: number;
}

/** 聚合所有共享副本的读模型摘要（供 SyncPort 与本地只读模型合并）。 */
export async function readSharedSyncSummary(
  executor: SqliteExecutor,
  now: string,
): Promise<SharedSyncReadSummary> {
  const copies = await listSharedCopies(executor);
  const conflicts: LocalSyncConflictSummary[] = [];
  const plans: LocalSyncPlanSummary[] = [];
  let pendingCount = 0;
  let quarantinedCount = 0;
  for (const copy of copies) {
    let baseline: MergeState;
    try {
      baseline = restoreSharedState(copy);
    } catch {
      continue;
    }
    const rows = await listSharedOutbox(executor, copy.plan_id);
    const pendingRows = rows.filter((row) => row.state === 'pending');
    const quarantinedRows = rows.filter((row) => row.state === 'quarantined');
    pendingCount += pendingRows.length;
    quarantinedCount += quarantinedRows.length;
    const overlay = JSON.parse(JSON.stringify(baseline)) as MergeState;
    const pendingOpIds = new Set<string>();
    for (const row of pendingRows) {
      pendingOpIds.add(row.op_id);
      try {
        const op = parseJsonObject<SyncOp>(row.envelope_json);
        const result = applyOp(overlay, op);
        if (result.status !== 'applied' && result.status !== 'duplicate') {
          // 不参与投影。
        }
      } catch {
        // 损坏信封不参与投影。
      }
    }
    const planConflicts = listConflicts(overlay).filter((conflict) => conflict.planId === copy.plan_id);
    for (const conflict of planConflicts) {
      const candidates: LocalSyncConflictCandidate[] = conflict.candidates.map((candidate) => ({
        opId: candidate.opId,
        replicaId: candidate.origin.replicaId,
        replicaSeq: candidate.origin.replicaSeq,
        value: candidate.value,
        valueHash: candidate.valueHash,
        pending: pendingOpIds.has(candidate.opId),
      }));
      conflicts.push({
        conflictId: conflict.conflictId,
        planId: conflict.planId,
        register: conflict.register,
        candidates,
        includesPending: candidates.some((candidate) => candidate.pending),
      });
    }
    const projection = projectPlan(overlay, copy.plan_id);
    plans.push({
      planId: copy.plan_id,
      pendingCount: pendingRows.length,
      quarantinedCount: quarantinedRows.length,
      openConflictCount: planConflicts.length,
      lifecycle: projection.lifecycle,
      deleted: projection.deleted,
      activeVersionId: projection.activeVersionId,
      activeVersionStatus: projection.activeVersionStatus,
    });
  }
  void now;
  return { conflicts, plans, pendingCount, quarantinedCount };
}
