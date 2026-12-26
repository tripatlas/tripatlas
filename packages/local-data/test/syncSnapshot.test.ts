import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256Hex } from '@tripatlas/core/contract';

import { afterEach, describe, expect, it } from 'vitest';
import {
  authorOp,
  authorResolution,
  applyOp,
  createMergeState,
  exportPlanSnapshot,
  exportSnapshot,
  hashCanonicalValue,
  SYNC_MERGE_RULES_VERSION,
  SYNC_PROTOCOL_VERSION,
  type MergeSnapshot,
  type MergeState,
  type SyncOp,
} from '@tripatlas/sync';

import {
  advancePullCursor,
  applyRemotePage,
  assertSnapshotShape,
  buildHydratedState,
  localAheadOfSnapshot,
  preApplyDedupe,
  purgePlanScope,
  snapshotBootstrap,
  type SyncSnapshotWrapper,
} from '../src/index.js';
import { LOCAL_MIGRATIONS, migrate } from '../src/index.js';
import { createNodeSqliteDriver } from '../src/nodeDriver.js';
import type { SqliteDriver } from '../src/driver.js';

const tempDirs: string[] = [];
const drivers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.close().catch(() => undefined);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Row = Record<string, unknown>;

const LIBRARY_ID = 'lib-snap-1';
const EPOCH = 4;
const NOW = '2026-06-01T00:00:00.000Z';
const ACTOR = 'mem-owner';
const GEN = 2;

async function openBoundDriver(): Promise<SqliteDriver> {
  const dir = mkdtempSync(join(tmpdir(), 'tripatlas-snapshot-'));
  tempDirs.push(dir);
  const driver = createNodeSqliteDriver(join(dir, 'workspace.db'));
  drivers.push(driver);
  await driver.open();
  await migrate(driver, LOCAL_MIGRATIONS);
  await driver.execute(
    `INSERT INTO sync_binding (id, state, library_id, account_id, instance_id, epoch, binding_generation,
       replica_id, bound_at, updated_at, read_only)
     VALUES (1, 'bound', ?, 'acct-1', 'inst-1', ?, ?, 'replica-local', ?, ?, 0)`,
    [LIBRARY_ID, EPOCH, GEN, NOW, NOW],
  );
  return driver;
}

function insertPlan(driver: SqliteDriver, id: string, title: string): Promise<unknown> {
  return driver.execute(
    `INSERT INTO plans (id, title, origin, destinations_json, travelers, preferences_json,
       member_roles_json, owner_user_id, revision, created_at, updated_at)
     VALUES (?, ?, '', '[]', 1, '{}', '[]', 'local-owner', 0, ?, ?)`,
    [id, title, NOW, NOW],
  );
}

/** 远端副本作者助手：在给定状态上作者并应用一条操作。 */
function authorRemote(
  state: MergeState,
  input: { planId: string; register: string; value: unknown; replicaId: string; replicaSeq: number; knowledge?: MergeState['knowledge'] },
): SyncOp {
  const op = authorOp({
    protocolVersion: SYNC_PROTOCOL_VERSION,
    mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
    libraryId: LIBRARY_ID,
    planId: input.planId,
    replicaId: input.replicaId,
    replicaSeq: input.replicaSeq,
    actorMemberId: ACTOR,
    writes: [{ register: input.register, value: input.value }],
    knowledge: input.knowledge ?? state.knowledge,
    maxLamport: state.maxLamport,
  });
  const res = applyOp(state, op);
  if (res.status !== 'applied') throw new Error(`authorRemote 应用失败：${res.code ?? res.status}`);
  return op;
}

function buildSnapshot(planIds: string[], purged: string[] = []): { snapshot: MergeSnapshot; ops: SyncOp[] } {
  const state = createMergeState({ libraryId: LIBRARY_ID, purgedPlanIds: purged });
  const ops: SyncOp[] = [];
  let seq = 1;
  for (const planId of planIds) {
    ops.push(authorRemote(state, { planId, register: 'plan/title', value: `标题-${planId}`, replicaId: 'replica-remote', replicaSeq: seq++ }));
    ops.push(authorRemote(state, { planId, register: 'plan/lifecycle', value: { deleted: false, deletedAt: null }, replicaId: 'replica-remote', replicaSeq: seq++ }));
  }
  return { snapshot: exportSnapshot(state), ops };
}

function wrapperFor(snapshot: MergeSnapshot, opts: { librarySeq?: number } = {}): SyncSnapshotWrapper {
  return {
    library_id: LIBRARY_ID,
    epoch: EPOCH,
    library_seq: opts.librarySeq ?? 10,
    purge_watermark: 3,
    protocol_version: SYNC_PROTOCOL_VERSION,
    merge_rules_version: SYNC_MERGE_RULES_VERSION,
    snapshot_id: 'snap-1',
    state_hash: hashCanonicalValue(snapshot),
    snapshot,
  };
}

async function countRows(driver: SqliteDriver, sql: string, params: readonly (string | number | null)[] = []): Promise<number> {
  const rows = await driver.query<Row>(sql, params);
  return Number(rows[0]?.['total'] ?? 0);
}

describe('applyRemotePage 单事务', () => {
  it('注入第 N 条 deferred → 整页回滚，游标/合并状态/已应用记录均未变', async () => {
    const driver = await openBoundDriver();
    const valid = authorRemote(createMergeState({ libraryId: LIBRARY_ID }), {
      planId: 'plan-a', register: 'plan/title', value: '有效标题', replicaId: 'replica-r1', replicaSeq: 1,
    });
    // 依赖一个不存在的来源点 → applyOp 返回 deferred。
    const deferred = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: LIBRARY_ID,
      planId: 'plan-a',
      replicaId: 'replica-r2',
      replicaSeq: 1,
      actorMemberId: ACTOR,
      writes: [{ register: 'plan/notes', value: '依赖幽灵' }],
      knowledge: { frontier: { ghost: 5 }, sparse: [] },
      maxLamport: 9,
    });

    await expect(
      applyRemotePage(driver, {
        passGeneration: GEN,
        now: NOW,
        page: {
          epoch: EPOCH,
          library_seq: 2,
          ops: [
            { library_seq: 1, op: valid },
            { library_seq: 2, op: deferred },
          ],
          next_cursor: 2,
          has_more: false,
        },
      }),
    ).rejects.toMatchObject({ code: 'ACK_APPLY_DEFERRED' });

    expect(await countRows(driver, 'SELECT COUNT(*) AS total FROM sync_merge_state')).toBe(0);
    expect(await countRows(driver, 'SELECT COUNT(*) AS total FROM sync_applied_ops')).toBe(0);
    expect(await countRows(driver, 'SELECT COUNT(*) AS total FROM sync_cursor')).toBe(0);
    expect(await countRows(driver, 'SELECT COUNT(*) AS total FROM plans')).toBe(0);
  });

  it('invalid/orphaned 计为 skipped 但仍推进游标', async () => {
    const driver = await openBoundDriver();
    // 手工构造一条非法信封（payloadHash 非法）→ applyOp 返回 invalid。
    const invalid = {
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: LIBRARY_ID,
      planId: 'plan-a',
      opId: 'op-invalid-1',
      replicaId: 'replica-r1',
      replicaSeq: 1,
      causalContext: { frontier: {}, sparse: [] },
      lamport: 1,
      actorMemberId: ACTOR,
      writes: [{ register: 'plan/title', value: '非法' }],
      payloadHash: 'not-a-valid-hash',
    } as unknown as SyncOp;
    const result = await applyRemotePage(driver, {
      passGeneration: GEN,
      now: NOW,
      page: { epoch: EPOCH, library_seq: 1, ops: [{ library_seq: 1, op: invalid }], next_cursor: 5, has_more: false },
    });
    expect(result.skipped).toBe(1);
    expect(result.applied).toBe(0);
    expect(result.cursorLibrarySeq).toBe(5);
    expect(await countRows(driver, 'SELECT COUNT(*) AS total FROM sync_cursor WHERE library_seq = 5')).toBe(1);
  });
});

describe('purge 作用域与快照水合', () => {
  it('purgedPlanIds 只清该计划（业务子表/冲突/发件箱隔离），其它计划与发件箱不变', async () => {
    const driver = await openBoundDriver();
    await insertPlan(driver, 'plan-a', '将清除');
    await insertPlan(driver, 'plan-b', '保留');
    await driver.execute(
      "INSERT INTO expenses (plan_id, id, occurred_on, category, payment_method, payer_id, amount, amount_cny, unit_basis, split_mode, created_at, updated_at) VALUES ('plan-a','e1','2026-01-01','餐饮','x','m',1,1,'per_item','equal',?, ?)",
      [NOW, NOW],
    );
    await driver.execute("INSERT INTO sync_conflicts (conflict_id, plan_id, register, candidates_json, state, created_at, updated_at) VALUES ('cf-a','plan-a','plan/title','[]','open',?,?)", [NOW, NOW]);

    // 两个计划的待发操作。
    const opA = authorRemote(createMergeState({ libraryId: LIBRARY_ID }), { planId: 'plan-a', register: 'plan/title', value: 'A', replicaId: 'replica-local-a', replicaSeq: 1 });
    const opB = authorRemote(createMergeState({ libraryId: LIBRARY_ID }), { planId: 'plan-b', register: 'plan/title', value: 'B', replicaId: 'replica-local-b', replicaSeq: 1 });
    for (const op of [opA, opB]) {
      await driver.execute(
        `INSERT INTO sync_outbox (op_id, library_id, plan_id, replica_id, replica_seq, lamport, envelope_json, state, depends_on_json, quarantine_code, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?)`,
        [op.opId, LIBRARY_ID, op.planId, op.replicaId, op.replicaSeq, op.lamport, JSON.stringify(op), NOW],
      );
    }

    const { snapshot } = buildSnapshot(['plan-b'], ['plan-a']);
    await snapshotBootstrap(driver, { wrapper: wrapperFor(snapshot), passGeneration: GEN, now: NOW });

    expect(await countRows(driver, "SELECT COUNT(*) AS total FROM plans WHERE id = 'plan-a'")).toBe(0);
    expect(await countRows(driver, "SELECT COUNT(*) AS total FROM plans WHERE id = 'plan-b'")).toBe(1);
    expect(await countRows(driver, "SELECT COUNT(*) AS total FROM expenses WHERE plan_id = 'plan-a'")).toBe(0);
    expect(await countRows(driver, "SELECT COUNT(*) AS total FROM sync_conflicts WHERE plan_id = 'plan-a'")).toBe(0);

    const outboxA = await driver.query<Row>('SELECT state, quarantine_code FROM sync_outbox WHERE plan_id = ?', ['plan-a']);
    expect(outboxA[0]?.['state']).toBe('quarantined');
    expect(outboxA[0]?.['quarantine_code']).toBe('ORPHANED_BY_PURGE');
    const receiptA = await driver.query<Row>('SELECT status, result_json FROM sync_ack_receipts WHERE plan_id = ?', ['plan-a']);
    expect(receiptA[0]?.['status']).toBe('orphaned');
    expect(String(receiptA[0]?.['result_json'])).toContain('ORPHANED_BY_PURGE');
    // 其它计划的发件箱保留 pending。
    const outboxB = await driver.query<Row>('SELECT state FROM sync_outbox WHERE plan_id = ?', ['plan-b']);
    expect(outboxB[0]?.['state']).toBe('pending');
  });

  it('水合后 appliedOps 含 hydrated 候选、origins 填满、applied_ops 清空、snapshot_meta 字段齐全', async () => {
    const driver = await openBoundDriver();
    const { snapshot, ops } = buildSnapshot(['plan-b']);
    await snapshotBootstrap(driver, { wrapper: wrapperFor(snapshot), passGeneration: GEN, now: NOW });

    const stateRows = await driver.query<Row>('SELECT state_json FROM sync_merge_state WHERE id = 1');
    const state = JSON.parse(String(stateRows[0]?.['state_json'])) as MergeState;
    const opIds = ops.map((op) => op.opId);
    for (const opId of opIds) {
      const meta = state.appliedOps[opId] as unknown as { hydrated?: boolean; payloadHash?: string };
      expect(meta).toBeTruthy();
      expect(meta.hydrated).toBe(true);
      expect(String(meta.payloadHash).startsWith('hydrated:')).toBe(true);
    }
    expect(Object.keys(state.origins).length).toBeGreaterThanOrEqual(opIds.length);
    expect(await countRows(driver, 'SELECT COUNT(*) AS total FROM sync_applied_ops')).toBe(0);

    const meta = await driver.query<Row>('SELECT * FROM sync_snapshot_meta WHERE id = 1');
    expect(meta[0]?.['epoch']).toBe(EPOCH);
    expect(Number(meta[0]?.['library_seq'])).toBe(10);
    expect(Number(meta[0]?.['purge_watermark'])).toBe(3);
    expect(meta[0]?.['protocol_version']).toBe(SYNC_PROTOCOL_VERSION);
    expect(meta[0]?.['merge_rules_version']).toBe(SYNC_MERGE_RULES_VERSION);
    expect(typeof meta[0]?.['state_hash']).toBe('string');
    expect(String(meta[0]?.['state_hash']).length).toBe(64);
  });

  it('水合后重放同一 op 走 preApplyDedupe 返回 duplicate，不触发内核 OP_ID_REUSE/ORIGIN_EQUIVOCATION', async () => {
    const driver = await openBoundDriver();
    const { snapshot, ops } = buildSnapshot(['plan-b']);
    await snapshotBootstrap(driver, { wrapper: wrapperFor(snapshot), passGeneration: GEN, now: NOW });

    const stateRows = await driver.query<Row>('SELECT state_json FROM sync_merge_state WHERE id = 1');
    const state = JSON.parse(String(stateRows[0]?.['state_json'])) as MergeState;
    const replay = ops[0]!;
    expect(preApplyDedupe(state, replay)).toBe('duplicate');

    const result = await applyRemotePage(driver, {
      passGeneration: GEN,
      now: NOW,
      page: { epoch: EPOCH, library_seq: 1, ops: [{ library_seq: 1, op: replay }], next_cursor: 11, has_more: false },
    });
    expect(result.duplicate).toBe(1);
    expect(result.applied).toBe(0);
  });

  it('快照引导更新绑定 epoch，并把已被快照知识覆盖的待发操作收敛为 duplicate 回执（先于覆盖层物化）', async () => {
    const driver = await openBoundDriver();
    // 绑定当前 epoch=2，快照 epoch=5（服务端 epoch 已推进）。
    await driver.execute('UPDATE sync_binding SET epoch = 2 WHERE id = 1');
    const { snapshot, ops } = buildSnapshot(['plan-b']);
    const covered = ops[0]!;
    // 待发发件箱行与快照知识中的来源点一致（origin 已被覆盖）。
    await driver.execute(
      `INSERT INTO sync_outbox (op_id, library_id, plan_id, replica_id, replica_seq, lamport, envelope_json, state, depends_on_json, quarantine_code, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?)`,
      [covered.opId, LIBRARY_ID, covered.planId, covered.replicaId, covered.replicaSeq, covered.lamport, JSON.stringify(covered), NOW],
    );
    const wrapper = wrapperFor(snapshot);
    wrapper.epoch = 5;
    const result = await snapshotBootstrap(driver, { wrapper, passGeneration: GEN, now: NOW });

    const binding = await driver.query<Row>('SELECT epoch FROM sync_binding WHERE id = 1');
    expect(Number(binding[0]?.['epoch'])).toBe(5);
    const cursor = await driver.query<Row>('SELECT epoch, library_seq FROM sync_cursor WHERE id = 1');
    expect(Number(cursor[0]?.['epoch'])).toBe(5);
    expect(await countRows(driver, 'SELECT COUNT(*) AS total FROM sync_outbox')).toBe(0);
    const receipt = await driver.query<Row>(
      'SELECT status, epoch, replica_id, replica_seq, result_json FROM sync_ack_receipts WHERE op_id = ?',
      [covered.opId],
    );
    expect(receipt[0]?.['status']).toBe('duplicate');
    expect(Number(receipt[0]?.['epoch'])).toBe(5);
    expect(receipt[0]?.['replica_id']).toBe(covered.replicaId);
    expect(String(receipt[0]?.['result_json'])).toContain('bootstrap_covered');
    expect(result.changedPlanIds).toContain('plan-b');
  });

  it('拒绝 epoch 早于当前绑定或同 epoch library_seq 早于本地游标的旧快照，且不修改本地状态', async () => {
    const driver = await openBoundDriver();
    const { snapshot } = buildSnapshot(['plan-b']);

    // 当前绑定 epoch=4 且无游标：epoch=3 的旧快照直接拒绝。
    const staleBeforeCursor = wrapperFor(snapshot, { librarySeq: 20 });
    staleBeforeCursor.epoch = EPOCH - 1;
    await expect(
      snapshotBootstrap(driver, { wrapper: staleBeforeCursor, passGeneration: GEN, now: NOW }),
    ).rejects.toMatchObject({ code: 'SNAPSHOT_INVALID' });
    expect(await countRows(driver, 'SELECT COUNT(*) AS total FROM sync_cursor')).toBe(0);
    expect(await countRows(driver, 'SELECT COUNT(*) AS total FROM sync_snapshot_meta')).toBe(0);
    expect(await countRows(driver, 'SELECT COUNT(*) AS total FROM plans')).toBe(0);

    // 正常引导到 epoch=4、library_seq=10。
    await snapshotBootstrap(driver, { wrapper: wrapperFor(snapshot, { librarySeq: 10 }), passGeneration: GEN, now: NOW });
    const stateBefore = await driver.query<Row>('SELECT state_json FROM sync_merge_state WHERE id = 1');

    // 旧 epoch 拒绝。
    await expect(
      snapshotBootstrap(driver, { wrapper: staleBeforeCursor, passGeneration: GEN, now: NOW }),
    ).rejects.toMatchObject({ code: 'SNAPSHOT_INVALID' });
    // 同 epoch 但 library_seq 回退拒绝。
    await expect(
      snapshotBootstrap(driver, { wrapper: wrapperFor(snapshot, { librarySeq: 9 }), passGeneration: GEN, now: NOW }),
    ).rejects.toMatchObject({ code: 'SNAPSHOT_INVALID' });

    const binding = await driver.query<Row>('SELECT epoch FROM sync_binding WHERE id = 1');
    expect(Number(binding[0]?.['epoch'])).toBe(EPOCH);
    const cursor = await driver.query<Row>('SELECT epoch, library_seq FROM sync_cursor WHERE id = 1');
    expect(Number(cursor[0]?.['epoch'])).toBe(EPOCH);
    expect(Number(cursor[0]?.['library_seq'])).toBe(10);
    const meta = await driver.query<Row>('SELECT epoch, library_seq FROM sync_snapshot_meta WHERE id = 1');
    expect(Number(meta[0]?.['epoch'])).toBe(EPOCH);
    expect(Number(meta[0]?.['library_seq'])).toBe(10);
    const stateAfter = await driver.query<Row>('SELECT state_json FROM sync_merge_state WHERE id = 1');
    expect(stateAfter[0]?.['state_json']).toBe(stateBefore[0]?.['state_json']);

    // 同 epoch 更新游标可正常引导。
    await snapshotBootstrap(driver, { wrapper: wrapperFor(snapshot, { librarySeq: 11 }), passGeneration: GEN, now: NOW });
    const advanced = await driver.query<Row>('SELECT library_seq FROM sync_cursor WHERE id = 1');
    expect(Number(advanced[0]?.['library_seq'])).toBe(11);
  });

  it('快照包装层与主体库 ID 不一致或协议版本不兼容 → SNAPSHOT_INVALID', async () => {
    const driver = await openBoundDriver();
    const { snapshot } = buildSnapshot(['plan-b']);
    const wrongLibrary = wrapperFor(snapshot);
    wrongLibrary.library_id = 'lib-other';
    await expect(
      snapshotBootstrap(driver, { wrapper: wrongLibrary, passGeneration: GEN, now: NOW }),
    ).rejects.toMatchObject({ code: 'SNAPSHOT_INVALID' });

    const wrongProtocol = wrapperFor(snapshot);
    wrongProtocol.protocol_version = 99;
    await expect(
      snapshotBootstrap(driver, { wrapper: wrongProtocol, passGeneration: GEN, now: NOW }),
    ).rejects.toMatchObject({ code: 'SNAPSHOT_INVALID' });
  });

  it('pull 挽回本机发件箱时，accepted 回执记录 library_seq 与来源副本信息', async () => {
    const driver = await openBoundDriver();
    const second = buildSnapshot(['plan-c']).ops[0]!;
    // 先构造一个本地发件箱操作，与远端同一 op。
    await driver.execute(
      `INSERT INTO sync_outbox (op_id, library_id, plan_id, replica_id, replica_seq, lamport, envelope_json, state, depends_on_json, quarantine_code, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?)`,
      [second.opId, LIBRARY_ID, second.planId, second.replicaId, second.replicaSeq, second.lamport, JSON.stringify(second), NOW],
    );
    const result = await applyRemotePage(driver, {
      passGeneration: GEN,
      now: NOW,
      page: { epoch: EPOCH, library_seq: 10, ops: [{ library_seq: 10, op: second }], next_cursor: 10, has_more: false },
    });
    expect(result.applied).toBe(1);
    expect(await countRows(driver, 'SELECT COUNT(*) AS total FROM sync_outbox')).toBe(0);
    const receipt = await driver.query<Row>(
      'SELECT status, library_seq, replica_id, replica_seq FROM sync_ack_receipts WHERE op_id = ?',
      [second.opId],
    );
    expect(receipt[0]?.['status']).toBe('accepted');
    expect(Number(receipt[0]?.['library_seq'])).toBe(10);
    expect(receipt[0]?.['replica_id']).toBe(second.replicaId);
    expect(Number(receipt[0]?.['replica_seq'])).toBe(second.replicaSeq);
  });

  it('对快照水合候选发起解决操作通过内核校验（不出现 UNKNOWN_RESOLVED_CANDIDATE）', async () => {
    const driver = await openBoundDriver();
    const { snapshot, ops } = buildSnapshot(['plan-b']);
    await snapshotBootstrap(driver, { wrapper: wrapperFor(snapshot), passGeneration: GEN, now: NOW });

    const stateRows = await driver.query<Row>('SELECT state_json FROM sync_merge_state WHERE id = 1');
    const state = JSON.parse(String(stateRows[0]?.['state_json'])) as MergeState;
    const candidate = ops.find((op) => op.planId === 'plan-b' && op.writes[0]?.register === 'plan/title');
    expect(candidate).toBeTruthy();

    const resolution = authorResolution(state, {
      planId: 'plan-b',
      replicaId: 'replica-resolver',
      replicaSeq: 1,
      actorMemberId: ACTOR,
      register: 'plan/title',
      resolvedCandidateIds: [candidate!.opId],
      chosenCandidateId: candidate!.opId,
    });
    const applied = applyOp(state, resolution);
    expect(applied.status).toBe('applied');
  });
});

describe('localAheadOfSnapshot 四判据', () => {
  it('基线无领先 → ahead=false（四判据均反例）', async () => {
    const driver = await openBoundDriver();
    const { snapshot } = buildSnapshot(['plan-b']);
    const result = await localAheadOfSnapshot(driver, wrapperFor(snapshot));
    expect(result.ahead).toBe(false);
    expect(result.reasons).toEqual([]);
  });

  it('判据1：存在待发发件箱 → pending_outbox', async () => {
    const driver = await openBoundDriver();
    const { snapshot } = buildSnapshot(['plan-b']);
    const op = authorRemote(createMergeState({ libraryId: LIBRARY_ID }), { planId: 'plan-b', register: 'plan/title', value: 'x', replicaId: 'replica-local', replicaSeq: 1 });
    await driver.execute(
      `INSERT INTO sync_outbox (op_id, library_id, plan_id, replica_id, replica_seq, lamport, envelope_json, state, depends_on_json, quarantine_code, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?)`,
      [op.opId, LIBRARY_ID, op.planId, op.replicaId, op.replicaSeq, op.lamport, JSON.stringify(op), NOW],
    );
    expect((await localAheadOfSnapshot(driver, wrapperFor(snapshot))).reasons).toContain('pending_outbox');
  });

  it('判据2a：已应用记录 library_seq 超过快照 → applied_ops_ahead', async () => {
    const driver = await openBoundDriver();
    const { snapshot } = buildSnapshot(['plan-b']);
    await driver.execute(
      "INSERT INTO sync_applied_ops (op_id, library_id, plan_id, library_seq, payload_hash, applied_at) VALUES ('op-x', ?, 'plan-b', 99, 'p', ?)",
      [LIBRARY_ID, NOW],
    );
    expect((await localAheadOfSnapshot(driver, wrapperFor(snapshot))).reasons).toContain('applied_ops_ahead');
  });

  it('判据2b：已应用记录来源点不在快照知识 → applied_ops_unknown', async () => {
    const driver = await openBoundDriver();
    const { snapshot } = buildSnapshot(['plan-b']);
    await driver.execute(
      "INSERT INTO sync_applied_ops (op_id, library_id, plan_id, library_seq, payload_hash, replica_id, replica_seq, applied_at) VALUES ('op-y', ?, 'plan-b', 1, 'p', 'replica-ghost', 99, ?)",
      [LIBRARY_ID, NOW],
    );
    expect((await localAheadOfSnapshot(driver, wrapperFor(snapshot))).reasons).toContain('applied_ops_unknown');
  });

  it('判据3：本地存在快照中没有的计划 → local_only_plan', async () => {
    const driver = await openBoundDriver();
    const { snapshot } = buildSnapshot(['plan-b']);
    await insertPlan(driver, 'plan-local-only', '本地独有');
    expect((await localAheadOfSnapshot(driver, wrapperFor(snapshot))).reasons).toContain('local_only_plan');
  });

  it('判据4：open 冲突含快照候选集之外的候选 → conflict_candidate_missing', async () => {
    const driver = await openBoundDriver();
    const { snapshot } = buildSnapshot(['plan-b']);
    await driver.execute(
      "INSERT INTO sync_conflicts (conflict_id, plan_id, register, candidates_json, state, created_at, updated_at) VALUES ('cf-x','plan-b','plan/title', ?, 'open', ?, ?)",
      [JSON.stringify([{ opId: 'op-not-in-snapshot' }]), NOW, NOW],
    );
    expect((await localAheadOfSnapshot(driver, wrapperFor(snapshot))).reasons).toContain('conflict_candidate_missing');
  });
});

describe('buildHydratedState / purgePlanScope 直接调用', () => {
  it('buildHydratedState 不修改输入快照并为每个候选建 appliedOps', () => {
    const { snapshot } = buildSnapshot(['plan-b']);
    const hydrated = buildHydratedState(wrapperFor(snapshot));
    expect(Object.keys(hydrated.appliedOps).length).toBeGreaterThan(0);
    expect(Object.keys(hydrated.plans)).toContain('plan-b');
    // 入参快照未被修改。
    expect(Object.keys(snapshot.plans)).toContain('plan-b');
  });

  it('水合候选按快照 maxLamport 约束后续操作 Lamport 深度', () => {
    const { snapshot } = buildSnapshot(['plan-b']);
    const hydrated = buildHydratedState(wrapperFor(snapshot));
    expect(hydrated.maxLamport).toBe(2);

    const low = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: LIBRARY_ID,
      planId: 'plan-b',
      replicaId: 'replica-local',
      replicaSeq: 1,
      actorMemberId: ACTOR,
      writes: [{ register: 'plan/notes', value: 'low' }],
      knowledge: hydrated.knowledge,
      maxLamport: 0,
    });
    expect(low.lamport).toBe(1);
    const rejected = applyOp(hydrated, low);
    expect(rejected.status).toBe('invalid');
    expect(rejected.code).toBe('LAMPORT_NOT_MONOTONIC');

    const high = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: LIBRARY_ID,
      planId: 'plan-b',
      replicaId: 'replica-local',
      replicaSeq: 1,
      actorMemberId: ACTOR,
      writes: [{ register: 'plan/notes', value: 'high' }],
      knowledge: hydrated.knowledge,
      maxLamport: hydrated.maxLamport,
    });
    expect(high.lamport).toBe(3);
    expect(applyOp(hydrated, high).status).toBe('applied');
  });

  it('purgePlanScope 仅删除指定计划业务行', async () => {
    const driver = await openBoundDriver();
    await insertPlan(driver, 'plan-a', 'A');
    await insertPlan(driver, 'plan-b', 'B');
    await driver.transaction((tx) => purgePlanScope(tx, { planId: 'plan-a', libraryId: LIBRARY_ID, epoch: EPOCH, now: NOW }));
    expect(await countRows(driver, "SELECT COUNT(*) AS total FROM plans WHERE id = 'plan-a'")).toBe(0);
    expect(await countRows(driver, "SELECT COUNT(*) AS total FROM plans WHERE id = 'plan-b'")).toBe(1);
  });

  it('purgePlanScope 清理同步关联，且共享 blob 缓存只在无其他引用时标记 missing', async () => {
    const driver = await openBoundDriver();
    await insertPlan(driver, 'plan-a', 'A');
    await insertPlan(driver, 'plan-b', 'B');
    const sha = sha256Hex('shared-blob');
    for (const planId of ['plan-a', 'plan-b']) {
      await driver.execute(
        `INSERT INTO attachments (id, plan_id, expense_id, file_name, mime_type, byte_size, sha256, created_at, deleted_at)
         VALUES (?, ?, NULL, 'x.txt', 'text/plain', 3, ?, ?, NULL)`,
        [`att-${planId}`, planId, sha, NOW],
      );
      await driver.execute(
        'INSERT INTO sync_member_links (plan_id, member_id, account_id) VALUES (?, ?, ?)',
        [planId, `m-${planId}`, 'acct-1'],
      );
      await driver.execute(
        `INSERT INTO sync_applied_ops (op_id, library_id, plan_id, library_seq, payload_hash, applied_at)
         VALUES (?, ?, ?, 1, 'p', ?)`,
        [`op-${planId}`, LIBRARY_ID, planId, NOW],
      );
    }
    await driver.execute(
      `INSERT INTO sync_blob_cache (sha256, byte_size, state, updated_at) VALUES (?, 3, 'ready', ?)`,
      [sha, NOW],
    );

    await driver.transaction((tx) => purgePlanScope(tx, { planId: 'plan-a', libraryId: LIBRARY_ID, epoch: EPOCH, now: NOW }));
    expect(await countRows(driver, "SELECT COUNT(*) AS total FROM sync_member_links WHERE plan_id = 'plan-a'")).toBe(0);
    expect(await countRows(driver, "SELECT COUNT(*) AS total FROM sync_member_links WHERE plan_id = 'plan-b'")).toBe(1);
    expect(await countRows(driver, "SELECT COUNT(*) AS total FROM sync_applied_ops WHERE plan_id = 'plan-a'")).toBe(0);
    const shared = await driver.query<Row>('SELECT state FROM sync_blob_cache WHERE sha256 = ?', [sha]);
    expect(shared[0]?.['state']).toBe('ready');

    await driver.transaction((tx) => purgePlanScope(tx, { planId: 'plan-b', libraryId: LIBRARY_ID, epoch: EPOCH, now: NOW }));
    const gone = await driver.query<Row>('SELECT state FROM sync_blob_cache WHERE sha256 = ?', [sha]);
    expect(gone[0]?.['state']).toBe('missing');
  });
});

describe('远端落地与快照校验守卫', () => {
  function expectSnapshotInvalid(value: unknown): void {
    let code: string | undefined;
    try {
      assertSnapshotShape(value);
    } catch (error) {
      code = (error as { code?: string }).code;
    }
    expect(code).toBe('SNAPSHOT_INVALID');
  }

  it('applyRemotePage 与 advancePullCursor 拒绝 epoch 不匹配或非整数游标且不写游标', async () => {
    const driver = await openBoundDriver();
    await expect(
      applyRemotePage(driver, {
        passGeneration: GEN,
        now: NOW,
        page: { epoch: EPOCH + 1, library_seq: 1, ops: [], next_cursor: 1, has_more: false },
      }),
    ).rejects.toMatchObject({ code: 'LIBRARY_EPOCH_CHANGED' });
    await expect(
      advancePullCursor(driver, { passGeneration: GEN, now: NOW, epoch: EPOCH + 1, nextCursor: 1 }),
    ).rejects.toMatchObject({ code: 'LIBRARY_EPOCH_CHANGED' });
    await expect(
      advancePullCursor(driver, { passGeneration: GEN, now: NOW, epoch: EPOCH, nextCursor: 1.5 }),
    ).rejects.toMatchObject({ code: 'SNAPSHOT_INVALID' });
    expect(await countRows(driver, 'SELECT COUNT(*) AS total FROM sync_cursor')).toBe(0);

    await expect(
      advancePullCursor(driver, { passGeneration: GEN, now: NOW, epoch: EPOCH, nextCursor: 3 }),
    ).resolves.toBe(3);
    expect(await countRows(driver, 'SELECT COUNT(*) AS total FROM sync_cursor WHERE epoch = ? AND library_seq = 3', [EPOCH])).toBe(1);
  });

  it('assertSnapshotShape 拒绝快照摘要、候选内容哈希或候选 valueHash 不匹配', () => {
    const { snapshot } = buildSnapshot(['plan-b']);
    const valid = wrapperFor(snapshot);
    function expectHashMismatch(value: unknown): void {
      let code: string | undefined;
      try {
        assertSnapshotShape(value);
      } catch (error) {
        code = (error as { code?: string }).code;
      }
      expect(code).toBe('SNAPSHOT_HASH_MISMATCH');
    }

    expectHashMismatch({ ...valid, state_hash: 'sha256:wrong' });

    const tamperedValue = JSON.parse(JSON.stringify(valid)) as {
      snapshot: { plans: Record<string, { registers: Record<string, Array<Record<string, unknown>>> }> };
    };
    tamperedValue.snapshot.plans['plan-b']!.registers['plan/title']![0]!['value'] = '被篡改标题';
    expectHashMismatch(tamperedValue);

    const wrongValueHash = JSON.parse(JSON.stringify(valid)) as {
      snapshot: { plans: Record<string, { registers: Record<string, Array<Record<string, unknown>>> }> };
    };
    wrongValueHash.snapshot.plans['plan-b']!.registers['plan/title']![0]!['valueHash'] = 'sha256:wrong';
    expectHashMismatch(wrongValueHash);

    expectSnapshotInvalid({ ...valid, state_hash: '' });
    const missingHash = JSON.parse(JSON.stringify(valid)) as Record<string, unknown>;
    delete missingHash['state_hash'];
    expectSnapshotInvalid(missingHash);
  });

  it('assertSnapshotShape 接受合法包装层并拒绝畸形字段与候选', () => {
    const { snapshot } = buildSnapshot(['plan-b']);
    const valid = wrapperFor(snapshot);
    expect(() => assertSnapshotShape(valid)).not.toThrow();

    const cloned = JSON.parse(JSON.stringify(valid)) as {
      snapshot: { plans: Record<string, { registers: Record<string, Array<Record<string, unknown>>> }> };
    };
    delete cloned.snapshot.plans['plan-b']!.registers['plan/title']![0]!['value'];
    expectSnapshotInvalid({ ...valid, purge_watermark: -1 });
    expectSnapshotInvalid({ ...valid, snapshot: { ...snapshot, knowledge: null } });
    expectSnapshotInvalid({ ...valid, snapshot: { ...snapshot, purgedPlanIds: ['plan-b'] } });
    expectSnapshotInvalid(cloned);
  });
});

describe('计划作用域快照与水合', () => {
  function buildTwoPlanState(): MergeState {
    const state = createMergeState({ libraryId: LIBRARY_ID });
    authorRemote(state, {
      planId: 'plan-a', register: 'plan/title', value: 'A1', replicaId: 'replica-a', replicaSeq: 1,
    });
    authorRemote(state, {
      planId: 'plan-a', register: 'plan/title', value: 'A2', replicaId: 'replica-a', replicaSeq: 2,
    });
    authorRemote(state, {
      planId: 'plan-b', register: 'plan/title', value: 'B1', replicaId: 'replica-b', replicaSeq: 1,
    });
    authorRemote(state, {
      planId: 'plan-b', register: 'plan/title', value: 'B2', replicaId: 'replica-b', replicaSeq: 2,
    });
    return state;
  }

  it('全库水合按计划历史设置 Lamport 上界，计划快照只水合目标计划', () => {
    const state = buildTwoPlanState();
    const full = exportSnapshot(state);
    expect(full.planHistory).toEqual({
      'plan-a': { knowledge: { frontier: { 'replica-a': 2 }, sparse: [] }, maxLamport: 2 },
      'plan-b': { knowledge: { frontier: { 'replica-b': 2 }, sparse: [] }, maxLamport: 4 },
    });
    const hydrated = buildHydratedState(wrapperFor(full));
    const lamportsOf = (merge: MergeState, planId: string): number[] =>
      Object.values(merge.appliedOps)
        .filter((meta) => meta.planId === planId)
        .map((meta) => meta.lamport);
    expect(lamportsOf(hydrated, 'plan-a')).toEqual([2]);
    expect(lamportsOf(hydrated, 'plan-b')).toEqual([4]);

    const scoped = exportPlanSnapshot(state, 'plan-a');
    expect(scoped.scopePlanId).toBe('plan-a');
    expect(scoped.planHistory).toBeUndefined();
    expect(Object.keys(scoped.plans)).toEqual(['plan-a']);
    expect(scoped.purgedPlanIds).toEqual([]);
    expect(scoped.knowledge).toEqual({ frontier: { 'replica-a': 2 }, sparse: [] });
    expect(scoped.maxLamport).toBe(2);
    const serialized = JSON.stringify(scoped);
    expect(serialized).not.toContain('plan-b');
    expect(serialized).not.toContain('replica-b');

    const scopedHydrated = buildHydratedState(wrapperFor(scoped));
    expect(scopedHydrated.scopePlanId).toBe('plan-a');
    expect(Object.keys(scopedHydrated.plans)).toEqual(['plan-a']);
    expect(lamportsOf(scopedHydrated, 'plan-a')).toEqual([2]);
  });

  it('全库水合状态应用共享计划低 Lamport 操作不因其他计划历史被误拒', () => {
    const state = buildTwoPlanState();
    const fullHydrated = buildHydratedState(wrapperFor(exportSnapshot(state)));
    const scopedHydrated = buildHydratedState(wrapperFor(exportPlanSnapshot(state, 'plan-a')));
    const sharedOp = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: LIBRARY_ID,
      planId: 'plan-a',
      replicaId: 'replica-shared',
      replicaSeq: 1,
      actorMemberId: ACTOR,
      writes: [{ register: 'plan/notes', value: '共享编辑' }],
      knowledge: scopedHydrated.knowledge,
      maxLamport: scopedHydrated.maxLamport,
    });
    expect(sharedOp.lamport).toBe(3);
    expect(sharedOp.causalContext.frontier).toEqual({ 'replica-a': 2 });
    expect(applyOp(fullHydrated, sharedOp)).toEqual({ status: 'applied' });
  });

  it('assertSnapshotShape 校验作用域标记、计划范围与计划历史', () => {
    const state = buildTwoPlanState();
    const scoped = exportPlanSnapshot(state, 'plan-a');
    expect(() => assertSnapshotShape(wrapperFor(scoped))).not.toThrow();

    function expectInvalid(snapshot: MergeSnapshot): void {
      let code: string | undefined;
      try {
        assertSnapshotShape(wrapperFor(snapshot));
      } catch (error) {
        code = (error as { code?: string }).code;
      }
      expect(code).toBe('SNAPSHOT_INVALID');
    }

    expectInvalid({ ...scoped, scopePlanId: '' });
    expectInvalid({ ...scoped, plans: exportSnapshot(state).plans });
    expectInvalid({ ...scoped, purgedPlanIds: ['plan-b'] });
    expectInvalid({
      ...scoped,
      planHistory: {
        'plan-b': { knowledge: { frontier: {}, sparse: [] }, maxLamport: 0 },
      },
    });
    expectInvalid({
      ...scoped,
      planHistory: {
        'plan-a': { knowledge: { frontier: {}, sparse: [] }, maxLamport: -1 },
      },
    });
  });
});
