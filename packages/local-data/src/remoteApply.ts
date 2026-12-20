/**
 * 一页远端操作的落地事务。
 *
 * 一次 pull 的一页在**单个 SQLite 事务**内完成：绑定复核 → 逐条 `preApplyDedupe` →
 * 合并内核应用 → 受影响计划物化（永不传 accountLinks）→ 写 `sync_applied_ops` →
 * 发件箱收敛与回执 → 冲突重算 → 游标推进（只用服务端 `next_cursor`）。
 * 事务内不读时钟、不联网；`now` 由调用方在事务外取得并传入。
 */
import {
  applyOp,
  hashCanonicalValue,
  isOriginKnown,
  originKey,
  projectPlan,
  type AppliedOpMeta,
  type MergeState,
  type SyncOp,
} from '@tripatlas/sync';

import type { SqliteDriver, SqliteExecutor } from './driver.js';
import {
  assertBoundBinding,
  loadBaselineState,
  loadOverlayOn,
  persistBaselineState,
  readBinding,
  refreshConflicts,
  refreshSyncMemberLinksInTx,
} from './boundSyncState.js';
import { materializePlanProjection, ownerAccountLinks } from './projectionMaterializer.js';
import { SyncCoordinatorError } from './syncErrors.js';

type Row = Record<string, unknown>;

/** 一页内的一条远端操作（`library_seq` 升序）。 */
export interface RemoteOpEntry {
  library_seq: number;
  op: SyncOp;
}

/** 服务端 `/pull` 响应（不含 library_id：库 ID 一律取本地绑定行）。 */
export interface RemotePullPage {
  epoch: number;
  library_seq: number;
  ops: RemoteOpEntry[];
  next_cursor: number;
  has_more: boolean;
}

export interface ApplyRemotePageInput {
  page: RemotePullPage;
  /** 本次 pass 开始时读到的绑定代次（落地前复核）。 */
  passGeneration: number;
  /** 事务外取得的时间戳。 */
  now: string;
}

export interface ApplyRemotePageResult {
  applied: number;
  duplicate: number;
  skipped: number;
  changedPlanIds: string[];
  cursorLibrarySeq: number;
}

export type PreApplyDedupeResult = 'apply' | 'duplicate' | 'defer-to-kernel';

interface HydratedAppliedOpMeta extends AppliedOpMeta {
  hydrated?: boolean;
}

function hydrateMeta(state: MergeState, opId: string): HydratedAppliedOpMeta | undefined {
  const meta = state.appliedOps[opId];
  return meta ? (meta as HydratedAppliedOpMeta) : undefined;
}

function writesEqual(meta: AppliedOpMeta, op: SyncOp): boolean {
  if (meta.writes.length !== op.writes.length) return false;
  const byRegister = new Map(meta.writes.map((write) => [write.register, write.valueHash]));
  return op.writes.every((write) => byRegister.get(write.register) === hashCanonicalValue(write.value));
}

/**
 * 幂等去重（`preApplyDedupe`）：先判来源点是否已在本机，再判知识前沿。
 *
 * - 来源点已在 `origins` 且 opId 相同：水合项比对写集哈希、普通项比对 payloadHash，相等即 duplicate；
 * - 来源点已在 `knowledge`：视为已包含（duplicate）；
 * - 其余交给内核 applyOp（含 `defer-to-kernel` 让内核判 ORIGIN_EQUIVOCATION）。
 */
export function preApplyDedupe(state: MergeState, op: SyncOp): PreApplyDedupeResult {
  const key = originKey({ replicaId: op.replicaId, replicaSeq: op.replicaSeq });
  const knownOpId = state.origins[key];
  if (knownOpId !== undefined) {
    if (knownOpId !== op.opId) return 'defer-to-kernel';
    const meta = hydrateMeta(state, op.opId);
    if (!meta) return 'duplicate';
    if (meta.hydrated === true) return writesEqual(meta, op) ? 'duplicate' : 'defer-to-kernel';
    return meta.payloadHash === op.payloadHash ? 'duplicate' : 'defer-to-kernel';
  }
  if (isOriginKnown(state.knowledge, { replicaId: op.replicaId, replicaSeq: op.replicaSeq })) {
    return 'duplicate';
  }
  return 'apply';
}

async function writeAppliedOp(
  tx: SqliteExecutor,
  input: { op: SyncOp; libraryId: string; librarySeq: number; now: string },
): Promise<void> {
  await tx.execute(
    `INSERT INTO sync_applied_ops (op_id, library_id, plan_id, library_seq, payload_hash, replica_id, replica_seq, applied_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(op_id) DO UPDATE SET library_id = excluded.library_id, plan_id = excluded.plan_id,
       library_seq = excluded.library_seq, payload_hash = excluded.payload_hash,
       replica_id = excluded.replica_id, replica_seq = excluded.replica_seq, applied_at = excluded.applied_at`,
    [
      input.op.opId, input.libraryId, input.op.planId, input.librarySeq, input.op.payloadHash,
      input.op.replicaId, input.op.replicaSeq, input.now,
    ],
  );
}

async function reconcileOutbox(
  tx: SqliteExecutor,
  input: { op: SyncOp; libraryId: string; planId: string; librarySeq: number; epoch: number; now: string },
): Promise<boolean> {
  const rows = await tx.query<Row>('SELECT op_id FROM sync_outbox WHERE op_id = ?', [input.op.opId]);
  if (!rows[0]) return false;
  await tx.execute('DELETE FROM sync_outbox WHERE op_id = ?', [input.op.opId]);
  await tx.execute(
    `INSERT INTO sync_ack_receipts (op_id, library_id, plan_id, library_seq, status, result_json, received_at, epoch,
       replica_id, replica_seq)
     VALUES (?, ?, ?, ?, 'accepted', ?, ?, ?, ?, ?)
     ON CONFLICT(op_id) DO UPDATE SET library_id = excluded.library_id, plan_id = excluded.plan_id,
       library_seq = excluded.library_seq, status = excluded.status, result_json = excluded.result_json,
       received_at = excluded.received_at, epoch = excluded.epoch,
       replica_id = excluded.replica_id, replica_seq = excluded.replica_seq`,
    [
      input.op.opId, input.libraryId, input.planId, input.librarySeq,
      JSON.stringify({ code: null, result: null, status: 'accepted', reason: 'pull_reconciled' }),
      input.now, input.epoch, input.op.replicaId, input.op.replicaSeq,
    ],
  );
  return true;
}

async function advanceCursor(
  tx: SqliteExecutor,
  input: { libraryId: string; epoch: number; nextCursor: number; now: string },
): Promise<number> {
  const rows = await tx.query<Row>('SELECT library_seq FROM sync_cursor WHERE id = 1');
  const current = Number(rows[0]?.['library_seq'] ?? 0);
  // 游标只用服务端 next_cursor；只前进不回退（回退走 repair 路径）。
  const next = Math.max(current, input.nextCursor);
  await tx.execute(
    `INSERT INTO sync_cursor (id, library_id, epoch, library_seq, updated_at) VALUES (1, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET library_id = excluded.library_id, epoch = excluded.epoch,
       library_seq = MAX(sync_cursor.library_seq, excluded.library_seq), updated_at = excluded.updated_at`,
    [input.libraryId, input.epoch, next, input.now],
  );
  return next;
}

export interface AdvancePullCursorInput {
  readonly passGeneration: number;
  readonly epoch: number;
  readonly nextCursor: number;
  readonly now: string;
}

/**
 * 仅推进 pull 游标（空可见操作页 / 纯不可见条目页），仍校验绑定状态与代次。
 */
export async function advancePullCursor(
  driver: SqliteDriver,
  input: AdvancePullCursorInput,
): Promise<number> {
  if (!Number.isInteger(input.nextCursor) || input.nextCursor < 0) {
    throw new SyncCoordinatorError('SNAPSHOT_INVALID', '拉取游标必须是非负整数', { nextCursor: input.nextCursor });
  }
  return driver.transaction(async (tx) => {
    const binding = assertBoundBinding(await readBinding(tx));
    if (binding.binding_generation !== input.passGeneration) {
      throw new SyncCoordinatorError('BINDING_GENERATION_MISMATCH', '绑定代次已变化，丢弃本次游标推进', {
        expected: input.passGeneration,
        actual: binding.binding_generation,
      });
    }
    if (typeof binding.epoch !== 'number' || !Number.isFinite(binding.epoch) || binding.epoch !== input.epoch) {
      throw new SyncCoordinatorError('LIBRARY_EPOCH_CHANGED', '绑定 epoch 已变化，丢弃本次游标推进', {
        bindingEpoch: binding.epoch,
        pageEpoch: input.epoch,
      });
    }
    return advanceCursor(tx, {
      libraryId: binding.library_id,
      epoch: input.epoch,
      nextCursor: input.nextCursor,
      now: input.now,
    });
  });
}

/**
 * 把一页远端操作落地到本地（单事务）。
 *
 * `deferred` → 抛错，整页回滚且不推进游标（转 repair）；`invalid`/`orphaned` → 记为 skipped，
 * 游标仍按 `next_cursor` 推进。
 */
export async function applyRemotePage(
  driver: SqliteDriver,
  input: ApplyRemotePageInput,
): Promise<ApplyRemotePageResult> {
  const { page, passGeneration, now } = input;
  if (!Number.isInteger(page.next_cursor) || page.next_cursor < 0) {
    throw new SyncCoordinatorError('SNAPSHOT_INVALID', '拉取游标必须是非负整数', { nextCursor: page.next_cursor });
  }
  return driver.transaction(async (tx) => {
    const binding = assertBoundBinding(await readBinding(tx));
    if (binding.binding_generation !== passGeneration) {
      throw new SyncCoordinatorError('BINDING_GENERATION_MISMATCH', '绑定代次已变化，丢弃本次远端落地', {
        expected: passGeneration,
        actual: binding.binding_generation,
      });
    }
    if (typeof binding.epoch !== 'number' || !Number.isFinite(binding.epoch) || binding.epoch !== page.epoch) {
      throw new SyncCoordinatorError('LIBRARY_EPOCH_CHANGED', '绑定 epoch 与分页 epoch 不一致，丢弃本次远端落地', {
        bindingEpoch: binding.epoch,
        pageEpoch: page.epoch,
      });
    }
    // 库 ID 以本地绑定行为准（pull 响应不含 library_id）；epoch 已在落地前与绑定行比对。

    const state = await loadBaselineState(tx, binding.library_id);
    let applied = 0;
    let duplicate = 0;
    let skipped = 0;
    const affected = new Set<string>();

    const sorted = [...page.ops].sort((a, b) => a.library_seq - b.library_seq);
    for (const entry of sorted) {
      const op = entry.op;
      const dedupe = preApplyDedupe(state, op);
      let reconciled = false;

      if (dedupe === 'duplicate') {
        duplicate += 1;
        await writeAppliedOp(tx, { op, libraryId: binding.library_id, librarySeq: entry.library_seq, now });
        reconciled = true;
      } else {
        const result = applyOp(state, op);
        if (result.status === 'deferred') {
          throw new SyncCoordinatorError('ACK_APPLY_DEFERRED', `远端操作 ${op.opId} 缺少依赖，整页回滚`, {
            opId: op.opId,
          });
        }
        if (result.status === 'invalid' || result.status === 'orphaned') {
          // 记为 skipped：不阻塞游标推进（服务端已过滤 purged，但本地基线可能落后）。
          skipped += 1;
        } else {
          applied += 1;
          affected.add(op.planId);
          await writeAppliedOp(tx, { op, libraryId: binding.library_id, librarySeq: entry.library_seq, now });
          reconciled = true;
        }
      }

      // 响应丢失的补救：远端已接受/重复的 op 若仍命中本机发件箱，删除并补写 accepted 回执。
      if (reconciled) {
        await reconcileOutbox(tx, {
          op,
          libraryId: binding.library_id,
          planId: op.planId,
          librarySeq: entry.library_seq,
          epoch: page.epoch,
          now,
        });
      }
    }

    // 合并状态整份写回（每个事务一次）。
    await persistBaselineState(tx, state, now);

    // 冲突与物化都基于 overlay（基线 + 待发）。
    const { overlay } = await loadOverlayOn(tx, binding, state);
    for (const planId of affected) {
      const projection = projectPlan(overlay, planId);
      await materializePlanProjection(tx, projection, {
        now,
        accountLinks: ownerAccountLinks(projection, binding.account_id),
      });
    }
    await refreshConflicts(tx, overlay, now);
    await refreshSyncMemberLinksInTx(tx, binding.account_id);

    const cursorLibrarySeq = await advanceCursor(tx, {
      libraryId: binding.library_id,
      epoch: page.epoch,
      nextCursor: page.next_cursor,
      now,
    });

    return { applied, duplicate, skipped, changedPlanIds: [...affected].sort(), cursorLibrarySeq };
  });
}
