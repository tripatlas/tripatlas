import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import { resolvePlanOperatorForBinding, type MemberView, type OperatorBindingProvider } from '@tripatlas/core';
import {
  applyOp,
  authorOp,
  createMergeState,
  exportPlanSnapshot,
  hashCanonicalValue,
  SYNC_MERGE_RULES_VERSION,
  SYNC_PROTOCOL_VERSION,
  type MergeState,
  type SyncOp,
} from '@tripatlas/sync';

import {
  applySharedRemotePage,
  bootstrapSharedCopy,
  createDefaultBoundCommands,
  createMemoryAttachmentFileStore,
  createSqliteMaintenanceCoordinator,
  createSqliteOperatorBindingForExecutor,
  createSqliteSyncedWorkspaceStore,
  createSqliteWorkspaceStore,
  createSyncCoordinator,
  createSyncPort,
  listSharedCopies,
  LOCAL_MIGRATIONS,
  migrate,
  readSharedSyncSummary,
  resolveSharedConflict,
  runSharedSyncPass,
  type SharedSyncPassResult,
} from '../src/index.js';
import type { SqliteDriver } from '../src/driver.js';
import { createNodeSqliteDriver } from '../src/nodeDriver.js';
import { FakeSyncServerTransport, InMemorySyncCredentialStore } from './support/syncDoubles.js';

type Row = Record<string, unknown>;

const tempDirs: string[] = [];
const drivers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.close().catch(() => undefined);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const NOW = '2026-01-01T00:00:00.000Z';

interface SeededPlan {
  state: MergeState;
  snapshot: Record<string, unknown>;
  ops: SyncOp[];
}

async function openDriver(): Promise<SqliteDriver> {
  const dir = mkdtempSync(join(tmpdir(), 'tripatlas-shared-sync-'));
  tempDirs.push(dir);
  const driver = createNodeSqliteDriver(join(dir, 'workspace.db'));
  drivers.push(driver);
  await driver.open();
  await migrate(driver, LOCAL_MIGRATIONS);
  return driver;
}

function baseRegisters(planId: string, title: string, actorMemberId: string): Array<{ register: string; value: unknown }> {
  const owner = `owner-${planId}`;
  return [
    { register: 'plan/title', value: title },
    { register: 'plan/origin', value: '上海' },
    { register: 'plan/destinations', value: ['杭州'] },
    { register: 'plan/travelers', value: 2 },
    { register: 'plan/preferences', value: {} },
    { register: 'plan/memberRoles', value: [] },
    { register: 'plan/lifecycle', value: { deleted: false, deletedAt: null } },
    { register: `member/${owner}/profile`, value: { displayName: '所有者', seq: 1 } },
    { register: `member/${owner}/role`, value: 'owner' },
    { register: `member/${owner}/lifecycle`, value: { status: 'active' } },
    { register: `member/${actorMemberId}/profile`, value: { displayName: '参与者', seq: 2 } },
    { register: `member/${actorMemberId}/role`, value: 'participant' },
    { register: `member/${actorMemberId}/lifecycle`, value: { status: 'active' } },
  ];
}

function seedPlanState(
  planId: string,
  libraryId: string,
  title: string,
  actorMemberId = `part-${planId}`,
): SeededPlan {
  const state = createMergeState({
    libraryId,
    protocolVersion: SYNC_PROTOCOL_VERSION,
    mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
  });
  const ops: SyncOp[] = [];
  let replicaSeq = 0;
  for (const write of baseRegisters(planId, title, actorMemberId)) {
    replicaSeq += 1;
    const op = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId,
      planId,
      replicaId: `seed:${planId}`,
      replicaSeq,
      actorMemberId,
      writes: [write],
      knowledge: state.knowledge,
      maxLamport: state.maxLamport,
    });
    const applied = applyOp(state, op);
    if (applied.status !== 'applied') throw new Error(`seed failed: ${applied.status}`);
    ops.push(op);
  }
  const snapshot = exportPlanSnapshot(state, planId) as unknown as Record<string, unknown>;
  return { state, snapshot, ops };
}

function remoteTitleOp(seeded: SeededPlan, planId: string, title: string, replicaId = 'remote-replica'): SyncOp {
  return authorOp({
    protocolVersion: SYNC_PROTOCOL_VERSION,
    mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
    libraryId: seeded.state.libraryId,
    planId,
    replicaId,
    replicaSeq: 1,
    actorMemberId: 'part-' + planId,
    writes: [{ register: 'plan/title', value: title }],
    knowledge: seeded.state.knowledge,
    maxLamport: seeded.state.maxLamport,
  });
}

function snapshotResponse(planId: string, libraryId: string, epoch: number, seq: number, plan: SeededPlan) {
  return {
    status: 200,
    json: {
      plan_id: planId,
      library_id: libraryId,
      epoch,
      library_seq: seq,
      state_hash: hashCanonicalValue(plan.snapshot),
      snapshot: plan.snapshot,
    },
  };
}

function deps(driver: SqliteDriver, transport: FakeSyncServerTransport, accountId = 'acct-1') {
  let counter = 0;
  return {
    driver,
    transport,
    accountId,
    clock: { nowIso: () => NOW },
    generateReplicaId: () => `shared-replica-${++counter}`,
  };
}

describe('共享计划本地副本同步', () => {
  it('发现多个共享计划并拉取快照物化；增量拉取推进每个计划游标', async () => {
    const driver = await openDriver();
    const planA = seedPlanState('plan-a', 'lib-a', '计划A');
    const planB = seedPlanState('plan-b', 'lib-b', '计划B', 'part-plan-b');
    const transport = new FakeSyncServerTransport();
    const plans = [
      { plan_id: 'plan-a', library_id: 'lib-a', epoch: 1, library_seq: planA.ops.length, role: 'owner', member_id: 'part-plan-a' },
      { plan_id: 'plan-b', library_id: 'lib-b', epoch: 3, library_seq: planB.ops.length, role: 'participant', member_id: 'part-plan-b' },
    ];
    transport.onGet('/api/sync/v1/shared/plans', () => ({ status: 200, json: { plans } }));
    transport.onGet('/api/sync/v1/shared/plans/plan-a/snapshot', () =>
      snapshotResponse('plan-a', 'lib-a', 1, planA.ops.length, planA),
    );
    transport.onGet('/api/sync/v1/shared/plans/plan-b/snapshot', () =>
      snapshotResponse('plan-b', 'lib-b', 3, planB.ops.length, planB),
    );
    const extraOps: Record<string, Array<{ library_seq: number; op: SyncOp }>> = { 'plan-a': [], 'plan-b': [] };
    for (const planId of ['plan-a', 'plan-b']) {
      transport.onGet(`/api/sync/v1/shared/plans/${planId}/ops`, (req) => {
        const since = Number(req.query?.['since'] ?? 0);
        const all = extraOps[planId] ?? [];
        const page = all.filter((item) => item.library_seq > since);
        const next = page.length > 0 ? page[page.length - 1]!.library_seq : since;
        return {
          status: 200,
          json: {
            plan_id: planId,
            library_id: planId === 'plan-a' ? 'lib-a' : 'lib-b',
            epoch: planId === 'plan-a' ? 1 : 3,
            library_seq: Math.max(next, planId === 'plan-a' ? planA.ops.length : planB.ops.length),
            ops: page.map((item) => ({ ...item, plan_id: planId })),
            next_cursor: next,
            has_more: false,
          },
        };
      });
    }

    const first: SharedSyncPassResult = await runSharedSyncPass(deps(driver, transport));
    expect(first.outcome).toBe('pulled');
    expect(first.changedPlanIds).toEqual(['plan-a', 'plan-b']);
    expect(first.failure).toBeNull();

    const copies = await listSharedCopies(driver);
    expect(copies.map((copy) => copy.plan_id)).toEqual(['plan-a', 'plan-b']);
    expect(copies.map((copy) => copy.account_id)).toEqual(['acct-1', 'acct-1']);
    const plansRows = await driver.query<Row>('SELECT id, title FROM plans ORDER BY id');
    expect(plansRows).toEqual([
      { id: 'plan-a', title: '计划A' },
      { id: 'plan-b', title: '计划B' },
    ]);
    const members = await driver.query<Row>('SELECT member_id, role FROM plan_members WHERE plan_id = ? ORDER BY member_id', ['plan-b']);
    expect(members).toEqual([
      { member_id: 'owner-plan-b', role: 'owner' },
      { member_id: 'part-plan-b', role: 'participant' },
    ]);

    // 增量操作：远端修改标题后再次 pass。
    const updateOp = remoteTitleOp(planA, 'plan-a', '计划A-远端更新');
    extraOps['plan-a']!.push({ library_seq: planA.ops.length + 1, op: updateOp });
    const second = await runSharedSyncPass(deps(driver, transport));
    expect(second.pulledOps).toBeGreaterThan(0);
    expect(second.changedPlanIds).toContain('plan-a');
    const row = await driver.query<Row>('SELECT title FROM plans WHERE id = ?', ['plan-a']);
    expect(row[0]?.['title']).toBe('计划A-远端更新');
    const copyA = (await listSharedCopies(driver)).find((copy) => copy.plan_id === 'plan-a');
    expect(copyA?.library_seq).toBe(planA.ops.length + 1);
    expect(copyA?.epoch).toBe(1);
    const appliedOps = await driver.query<Row>('SELECT op_id FROM sync_shared_applied_ops WHERE plan_id = ?', ['plan-a']);
    expect(appliedOps.map((item) => item['op_id'])).toContain(updateOp.opId);
  });

  it('共享快照 state_hash 与内容不一致或缺失时阻塞同步且不写副本', async () => {
    const driver = await openDriver();
    const plan = seedPlanState('plan-hash', 'lib-hash', '哈希校验');
    const transport = new FakeSyncServerTransport();
    transport.onGet('/api/sync/v1/shared/plans', () => ({
      status: 200,
      json: {
        plans: [
          {
            plan_id: 'plan-hash',
            library_id: 'lib-hash',
            epoch: 1,
            library_seq: plan.ops.length,
            role: 'owner',
            member_id: 'part-plan-hash',
          },
        ],
      },
    }));
    let stateHash = 'sha256:wrong';
    transport.onGet('/api/sync/v1/shared/plans/plan-hash/snapshot', () => {
      const response = snapshotResponse('plan-hash', 'lib-hash', 1, plan.ops.length, plan);
      (response.json as Row)['state_hash'] = stateHash;
      return response;
    });

    const mismatch = await runSharedSyncPass(deps(driver, transport));
    expect(mismatch.outcome).toBe('backoff');
    expect(mismatch.failure).not.toBeNull();
    expect(await listSharedCopies(driver)).toEqual([]);
    expect(await driver.query<Row>("SELECT id FROM plans WHERE id = 'plan-hash'")).toEqual([]);

    stateHash = '';
    const missing = await runSharedSyncPass(deps(driver, transport));
    expect(missing.outcome).toBe('blocked');
    expect(missing.failure).toEqual({ code: 'SERVER_ERROR', retryAfterAt: null });
    expect(await listSharedCopies(driver)).toEqual([]);
  });

  it('离线业务写入进入共享发件箱并推送成功；拒绝可重试保留、永久拒绝隔离', async () => {
    const driver = await openDriver();
    const plan = seedPlanState('plan-b', 'lib-b', '计划B共享');
    await bootstrapSharedCopy(driver, {
      planId: 'plan-b',
      accountId: 'acct-1',
      memberId: 'part-plan-b',
      role: 'participant',
      libraryId: 'lib-b',
      epoch: 2,
      librarySeq: 10,
      snapshot: plan.snapshot,
      now: NOW,
      replicaId: 'shared-replica-seed',
    });

    const store = createSqliteSyncedWorkspaceStore(driver, { now: () => NOW });
    const current = await store.plans.findById('plan-b');
    expect(current).toBeTruthy();
    await store.plans.update({ ...current!, title: '计划B-离线改名' });
    const outbox = await driver.query<Row>('SELECT op_id, envelope_json, state FROM sync_shared_outbox WHERE plan_id = ?', ['plan-b']);
    expect(outbox).toHaveLength(1);
    expect(outbox[0]?.['state']).toBe('pending');
    const envelope = JSON.parse(String(outbox[0]?.['envelope_json'])) as SyncOp;
    expect(envelope.actorMemberId).toBe('part-plan-b');
    expect(envelope.libraryId).toBe('lib-b');
    expect(envelope.planId).toBe('plan-b');
    expect(envelope.writes[0]?.register).toBe('plan/title');

    const transport = new FakeSyncServerTransport();
    transport.onGet('/api/sync/v1/shared/plans', () => ({
      status: 200,
      json: {
        plans: [
          {
            plan_id: 'plan-b',
            library_id: 'lib-b',
            epoch: 2,
            library_seq: 11,
            role: 'participant',
            member_id: 'part-plan-b',
          },
        ],
      },
    }));
    const pushedOps: SyncOp[] = [];
    transport.onPost('/api/sync/v1/shared/plans/plan-b/ops', (req) => {
      const ops = (req.json as { ops: SyncOp[] }).ops;
      pushedOps.push(...ops);
      return {
        status: 200,
        json: {
          results: ops.map((op) => ({
            op_id: op.opId,
            plan_id: 'plan-b',
            status: 'accepted',
            library_seq: 11,
            epoch: 2,
          })),
          library_seq: 11,
          epoch: 2,
        },
      };
    });
    transport.onGet('/api/sync/v1/shared/plans/plan-b/ops', (req) => {
      const since = Number(req.query?.['since'] ?? 0);
      const ops = since < 11 ? pushedOps.map((op, index) => ({ library_seq: 11 + index, op })) : [];
      const next = ops.length > 0 ? ops[ops.length - 1]!.library_seq : since;
      return {
        status: 200,
        json: {
          plan_id: 'plan-b',
          library_id: 'lib-b',
          epoch: 2,
          library_seq: 11,
          ops: ops.map((item) => ({ ...item, plan_id: 'plan-b' })),
          next_cursor: next,
          has_more: false,
        },
      };
    });

    const pass = await runSharedSyncPass(deps(driver, transport));
    expect(['pushed', 'pulled']).toContain(pass.outcome);
    expect(pass.pushedOps).toBe(1);
    expect(pass.acceptedAcks).toBe(1);
    expect(pushRespOk(transport)).toBe(true);
    expect(await driver.query<Row>('SELECT op_id FROM sync_shared_outbox WHERE plan_id = ?', ['plan-b'])).toHaveLength(0);
    const copy = (await listSharedCopies(driver))[0]!;
    expect(copy.library_seq).toBe(11);
    const updated = await driver.query<Row>('SELECT title FROM plans WHERE id = ?', ['plan-b']);
    expect(updated[0]?.['title']).toBe('计划B-离线改名');

    // 永久拒绝隔离到 quarantined。
    const store2 = createSqliteSyncedWorkspaceStore(driver, { now: () => NOW });
    const current2 = await store2.plans.findById('plan-b');
    await store2.plans.update({ ...current2!, title: '计划B-将被拒绝' });
    transport.onPost('/api/sync/v1/shared/plans/plan-b/ops', (req) => {
      const ops = (req.json as { ops: SyncOp[] }).ops;
      return {
        status: 200,
        json: {
          results: ops.map((op) => ({
            op_id: op.opId,
            plan_id: 'plan-b',
            status: 'rejected_permanent',
            code: 'FORBIDDEN',
          })),
          library_seq: 12,
          epoch: 2,
        },
      };
    });
    await runSharedSyncPass(deps(driver, transport));
    const quarantined = await driver.query<Row>(
      "SELECT state, quarantine_code FROM sync_shared_outbox WHERE plan_id = 'plan-b'",
    );
    expect(quarantined).toEqual([{ state: 'quarantined', quarantine_code: 'FORBIDDEN' }]);
    const summary = await readSharedSyncSummary(driver, NOW);
    expect(summary.quarantinedCount).toBe(1);

    const rotated = (await listSharedCopies(driver)).find((item) => item.plan_id === 'plan-b')!;
    expect(rotated.replica_id).not.toBe('shared-replica-seed');
    expect(rotated.replica_seq).toBe(0);
    const store3 = createSqliteSyncedWorkspaceStore(driver, { now: () => NOW });
    const current3 = await store3.plans.findById('plan-b');
    expect(current3).toBeTruthy();
    await store3.plans.update({ ...current3!, title: '计划B-隔离后继续修改' });
    const resumed = await driver.query<Row>(
      "SELECT replica_id, replica_seq, state FROM sync_shared_outbox WHERE plan_id = 'plan-b' AND state = 'pending'",
    );
    expect(resumed).toEqual([{ replica_id: rotated.replica_id, replica_seq: 1, state: 'pending' }]);
  });

  it('损坏信封隔离后轮换共享副本并允许继续本地写入', async () => {
    const driver = await openDriver();
    const plan = seedPlanState('plan-c', 'lib-c', '计划C');
    await bootstrapSharedCopy(driver, {
      planId: 'plan-c',
      accountId: 'acct-1',
      memberId: 'part-plan-c',
      role: 'participant',
      libraryId: 'lib-c',
      epoch: 2,
      librarySeq: plan.ops.length,
      snapshot: plan.snapshot,
      now: NOW,
      replicaId: 'shared-replica-broken',
    });
    await driver.execute(
      `INSERT INTO sync_shared_outbox (op_id, plan_id, library_id, replica_id, replica_seq, lamport,
         envelope_json, state, quarantine_code, created_at)
       VALUES ('broken-op', 'plan-c', 'lib-c', 'shared-replica-broken', 1, 1, '{broken', 'pending', NULL, ?)`,
      [NOW],
    );
    const transport = new FakeSyncServerTransport();
    transport.onGet('/api/sync/v1/shared/plans', () => ({
      status: 200,
      json: {
        plans: [
          {
            plan_id: 'plan-c',
            library_id: 'lib-c',
            epoch: 2,
            library_seq: plan.ops.length,
            role: 'participant',
            member_id: 'part-plan-c',
          },
        ],
      },
    }));
    transport.onGet('/api/sync/v1/shared/plans/plan-c/ops', (req) => {
      const since = Number(req.query?.['since'] ?? 0);
      return {
        status: 200,
        json: {
          plan_id: 'plan-c',
          library_id: 'lib-c',
          epoch: 2,
          library_seq: plan.ops.length,
          ops: [],
          next_cursor: since,
          has_more: false,
        },
      };
    });

    const pass = await runSharedSyncPass(deps(driver, transport));
    expect(pass.failure).toBeNull();
    const outbox = await driver.query<Row>(
      "SELECT state, quarantine_code FROM sync_shared_outbox WHERE op_id = 'broken-op'",
    );
    expect(outbox).toEqual([{ state: 'quarantined', quarantine_code: 'INVALID_ENVELOPE' }]);
    const copy = (await listSharedCopies(driver)).find((item) => item.plan_id === 'plan-c')!;
    expect(copy.replica_id).not.toBe('shared-replica-broken');
    expect(copy.replica_seq).toBe(0);

    const store = createSqliteSyncedWorkspaceStore(driver, { now: () => NOW });
    const current = await store.plans.findById('plan-c');
    expect(current).toBeTruthy();
    await store.plans.update({ ...current!, title: '损坏隔离后继续修改' });
    const resumed = await driver.query<Row>(
      "SELECT replica_id, replica_seq, state FROM sync_shared_outbox WHERE plan_id = 'plan-c' AND state = 'pending'",
    );
    expect(resumed).toEqual([{ replica_id: copy.replica_id, replica_seq: 1, state: 'pending' }]);
  });

  it('推送 accepted 且携带计划作用域外的未知因果点：共享副本忽略外部依赖并正常落地', async () => {
    const driver = await openDriver();
    const plan = seedPlanState('plan-def', 'lib-def', '计划Def');
    await bootstrapSharedCopy(driver, {
      planId: 'plan-def',
      accountId: 'acct-1',
      memberId: 'part-plan-def',
      role: 'participant',
      libraryId: 'lib-def',
      epoch: 2,
      librarySeq: plan.ops.length,
      snapshot: plan.snapshot,
      now: NOW,
      replicaId: 'shared-replica-def',
    });
    // 模拟全库作者写入的因果上下文：携带其他计划的未知来源点，共享计划副本不应因此阻塞。
    const scopedOp = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: 'lib-def',
      planId: 'plan-def',
      replicaId: 'shared-local-def',
      replicaSeq: 1,
      actorMemberId: 'part-plan-def',
      writes: [{ register: 'plan/title', value: '携带外部因果上下文的本地修改' }],
      knowledge: { frontier: { ...plan.state.knowledge.frontier, ghost: 5 }, sparse: [] },
      maxLamport: plan.state.maxLamport + 50,
    });
    await driver.execute(
      `INSERT INTO sync_shared_outbox
         (op_id, plan_id, library_id, replica_id, replica_seq, lamport, envelope_json, state, quarantine_code, created_at)
       VALUES (?, 'plan-def', 'lib-def', ?, ?, ?, ?, 'pending', NULL, ?)`,
      [scopedOp.opId, scopedOp.replicaId, scopedOp.replicaSeq, scopedOp.lamport, JSON.stringify(scopedOp), NOW],
    );

    const transport = new FakeSyncServerTransport();
    transport.onGet('/api/sync/v1/shared/plans', () => ({
      status: 200,
      json: {
        plans: [
          { plan_id: 'plan-def', library_id: 'lib-def', epoch: 2, library_seq: plan.ops.length, role: 'participant', member_id: 'part-plan-def' },
        ],
      },
    }));
    transport.onPost('/api/sync/v1/shared/plans/plan-def/ops', (req) => {
      const ops = (req.json as { ops: SyncOp[] }).ops;
      return {
        status: 200,
        json: {
          results: ops.map((op) => ({ op_id: op.opId, plan_id: 'plan-def', status: 'accepted', library_seq: plan.ops.length + 1, epoch: 2 })),
          library_seq: plan.ops.length + 1,
          epoch: 2,
        },
      };
    });
    transport.onGet('/api/sync/v1/shared/plans/plan-def/ops', () => ({
      status: 200,
      json: {
        plan_id: 'plan-def',
        library_id: 'lib-def',
        epoch: 2,
        library_seq: plan.ops.length + 1,
        ops: [],
        next_cursor: plan.ops.length + 1,
        has_more: false,
      },
    }));

    const pass = await runSharedSyncPass(deps(driver, transport));
    expect(pass.failure).toBeNull();
    expect(pass.pushedOps).toBe(1);
    expect(await driver.query<Row>("SELECT state FROM sync_shared_outbox WHERE plan_id = 'plan-def'")).toEqual([]);
    const copyAfter = (await driver.query<Row>("SELECT * FROM sync_shared_copies WHERE plan_id = 'plan-def'"))[0]!;
    expect(Number(copyAfter['library_seq'])).toBe(plan.ops.length + 1);
    expect(await driver.query<Row>("SELECT op_id FROM sync_shared_applied_ops WHERE plan_id = 'plan-def' AND op_id = ?", [scopedOp.opId])).toHaveLength(1);
    const title = await driver.query<Row>("SELECT title FROM plans WHERE id = 'plan-def'");
    expect(title[0]?.['title']).toBe('携带外部因果上下文的本地修改');
  });

  it('推送 accepted 但本地应用 invalid：隔离并保留信封，不删除发件箱也不推进状态', async () => {
    const driver = await openDriver();
    const plan = seedPlanState('plan-inv', 'lib-inv', '计划Inv');
    await bootstrapSharedCopy(driver, {
      planId: 'plan-inv',
      accountId: 'acct-1',
      memberId: 'part-plan-inv',
      role: 'participant',
      libraryId: 'lib-inv',
      epoch: 2,
      librarySeq: plan.ops.length,
      snapshot: plan.snapshot,
      now: NOW,
      replicaId: 'shared-replica-inv',
    });
    const validOp = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: 'lib-inv',
      planId: 'plan-inv',
      replicaId: 'shared-local-inv',
      replicaSeq: 1,
      actorMemberId: 'part-plan-inv',
      writes: [{ register: 'plan/title', value: '非法载荷的本地修改' }],
      knowledge: plan.state.knowledge,
      maxLamport: plan.state.maxLamport,
    });
    const invalidOp = { ...validOp, payloadHash: 'not-a-valid-hash' } as unknown as SyncOp;
    const envelope = JSON.stringify(invalidOp);
    await driver.execute(
      `INSERT INTO sync_shared_outbox
         (op_id, plan_id, library_id, replica_id, replica_seq, lamport, envelope_json, state, quarantine_code, created_at)
       VALUES (?, 'plan-inv', 'lib-inv', ?, ?, ?, ?, 'pending', NULL, ?)`,
      [validOp.opId, validOp.replicaId, validOp.replicaSeq, validOp.lamport, envelope, NOW],
    );
    const copyBefore = (await driver.query<Row>("SELECT * FROM sync_shared_copies WHERE plan_id = 'plan-inv'"))[0]!;

    const transport = new FakeSyncServerTransport();
    transport.onGet('/api/sync/v1/shared/plans', () => ({
      status: 200,
      json: {
        plans: [
          { plan_id: 'plan-inv', library_id: 'lib-inv', epoch: 2, library_seq: plan.ops.length, role: 'participant', member_id: 'part-plan-inv' },
        ],
      },
    }));
    transport.onPost('/api/sync/v1/shared/plans/plan-inv/ops', (req) => {
      const ops = (req.json as { ops: SyncOp[] }).ops;
      return {
        status: 200,
        json: {
          results: ops.map((op) => ({ op_id: op.opId, plan_id: 'plan-inv', status: 'accepted', library_seq: plan.ops.length + 1, epoch: 2 })),
          library_seq: plan.ops.length + 1,
          epoch: 2,
        },
      };
    });
    transport.onGet('/api/sync/v1/shared/plans/plan-inv/ops', (req) => {
      const since = Number(req.query?.['since'] ?? 0);
      return {
        status: 200,
        json: {
          plan_id: 'plan-inv',
          library_id: 'lib-inv',
          epoch: 2,
          library_seq: plan.ops.length,
          ops: [],
          next_cursor: since,
          has_more: false,
        },
      };
    });

    await runSharedSyncPass(deps(driver, transport));
    const outbox = await driver.query<Row>(
      "SELECT state, quarantine_code, envelope_json FROM sync_shared_outbox WHERE plan_id = 'plan-inv'",
    );
    expect(outbox).toHaveLength(1);
    expect(outbox[0]?.['state']).toBe('quarantined');
    expect(outbox[0]?.['quarantine_code']).toBe('PAYLOAD_HASH_MISMATCH');
    expect(outbox[0]?.['envelope_json']).toBe(envelope);
    const copyAfter = (await driver.query<Row>("SELECT * FROM sync_shared_copies WHERE plan_id = 'plan-inv'"))[0]!;
    expect(copyAfter['state_json']).toBe(copyBefore['state_json']);
    expect(Number(copyAfter['library_seq'])).toBe(Number(copyBefore['library_seq']));
    expect(await driver.query<Row>("SELECT op_id FROM sync_shared_applied_ops WHERE plan_id = 'plan-inv'")).toHaveLength(0);
    const title = await driver.query<Row>("SELECT title FROM plans WHERE id = 'plan-inv'");
    expect(title[0]?.['title']).toBe('计划Inv');
    const summary = await readSharedSyncSummary(driver, NOW);
    expect(summary.quarantinedCount).toBe(1);
  });

  it('远端并发修改与本地待发操作形成冲突，读模型展示并可解决', async () => {
    const driver = await openDriver();
    const plan = seedPlanState('plan-c', 'lib-c', '计划C');
    await bootstrapSharedCopy(driver, {
      planId: 'plan-c',
      accountId: 'acct-1',
      memberId: 'part-plan-c',
      role: 'participant',
      libraryId: 'lib-c',
      epoch: 1,
      librarySeq: 10,
      snapshot: plan.snapshot,
      now: NOW,
      replicaId: 'shared-replica-c',
    });
    const store = createSqliteSyncedWorkspaceStore(driver, { now: () => NOW });
    const current = await store.plans.findById('plan-c');
    await store.plans.update({ ...current!, title: '计划C-本地修改' });
    const localOutbox = await driver.query<Row>("SELECT op_id FROM sync_shared_outbox WHERE plan_id = 'plan-c' AND state = 'pending'");
    const localOpId = String(localOutbox[0]?.['op_id']);
    const remote = remoteTitleOp(plan, 'plan-c', '计划C-远端并发');
    await applySharedRemotePage(driver, {
      planId: 'plan-c',
      epoch: 1,
      ops: [{ library_seq: 11, op: remote }],
      nextCursor: 11,
      now: NOW,
    });
    const summary = await readSharedSyncSummary(driver, NOW);
    expect(summary.conflicts).toHaveLength(1);
    const conflict = summary.conflicts[0]!;
    expect(conflict.planId).toBe('plan-c');
    expect(conflict.register).toBe('plan/title');
    expect(conflict.candidates).toHaveLength(2);
    expect(conflict.candidates.find((candidate) => candidate.opId === localOpId)?.pending).toBe(true);
    expect(summary.plans[0]?.openConflictCount).toBe(1);

    const resolved = await resolveSharedConflict(driver, {
      planId: 'plan-c',
      register: conflict.register,
      resolvedCandidateIds: conflict.candidates.map((candidate) => candidate.opId),
      chosen: { candidateId: localOpId },
      now: NOW,
    });
    expect(resolved.opId).toBeTruthy();
    const after = await readSharedSyncSummary(driver, NOW);
    expect(after.conflicts).toHaveLength(0);
    const outboxAfter = await driver.query<Row>("SELECT envelope_json FROM sync_shared_outbox WHERE plan_id = 'plan-c' ORDER BY replica_seq");
    const resolution = JSON.parse(String(outboxAfter[outboxAfter.length - 1]?.['envelope_json'])) as SyncOp;
    expect(resolution.resolution?.register).toBe('plan/title');
    expect(resolution.resolution?.chosen).toEqual({ candidateId: localOpId });
    const title = await driver.query<Row>("SELECT title FROM plans WHERE id = 'plan-c'");
    expect(title[0]?.['title']).toBe('计划C-本地修改');
  });

  it('权限收回/计划消失清理本地业务行与共享同步表；共享成员映射按账号角色解析', async () => {
    const driver = await openDriver();
    const plan = seedPlanState('plan-d', 'lib-d', '计划D');
    await bootstrapSharedCopy(driver, {
      planId: 'plan-d',
      accountId: 'acct-1',
      memberId: 'part-plan-d',
      role: 'participant',
      libraryId: 'lib-d',
      epoch: 1,
      librarySeq: 5,
      snapshot: plan.snapshot,
      now: NOW,
      replicaId: 'shared-replica-d',
    });
    // 添加附件与冲突，验证清理。
    await driver.execute(
      `INSERT INTO attachments (id, plan_id, expense_id, file_name, mime_type, byte_size, sha256, created_at, deleted_at)
       VALUES ('att-shared', 'plan-d', NULL, 'a.txt', 'text/plain', 3, ?, ?, NULL)`,
      ['a'.repeat(64), NOW],
    );
    await driver.execute(
      "INSERT INTO sync_blob_cache (sha256, state, local_key, byte_size, updated_at) VALUES (?, 'ready', 'p', 3, ?)",
      ['a'.repeat(64), NOW],
    );

    const provider = createSqliteOperatorBindingForExecutor(driver);
    const binding = await provider();
    expect(binding.sharedMemberIdByPlan?.['plan-d']).toBe('part-plan-d');
    const members: MemberView[] = [
      {
        id: 'owner-plan-d', planId: 'plan-d', role: 'owner', displayName: '所有者',
        contactType: 'none', joinedAt: NOW, seq: 1, status: 'active',
      },
      {
        id: 'part-plan-d', planId: 'plan-d', userId: 'acct-1', role: 'participant', displayName: '参与者',
        contactType: 'none', joinedAt: NOW, seq: 2, status: 'active',
      },
    ];
    const access = resolvePlanOperatorForBinding('plan-d', members, binding as Parameters<typeof resolvePlanOperatorForBinding>[2]);
    expect(access.bindingState).toBe('bound');
    expect(access.role).toBe('participant');
    expect(access.source).toBe('bound-account');
    expect(access.actions).toContain('expense:create');
    expect(access.actions).not.toContain('plan:transfer');
    expect(access.actions).not.toContain('share:manage');

    const transport = new FakeSyncServerTransport();
    transport.onGet('/api/sync/v1/shared/plans', () => ({
      status: 200,
      json: {
        plans: [
          { plan_id: 'plan-d', library_id: 'lib-d', epoch: 1, library_seq: 5, role: 'participant', member_id: 'part-plan-d' },
        ],
      },
    }));
    transport.onGet('/api/sync/v1/shared/plans/plan-d/ops', () => ({
      status: 200,
      json: { plan_id: 'plan-d', library_id: 'lib-d', epoch: 1, library_seq: 5, ops: [], next_cursor: 5, has_more: false },
    }));
    await runSharedSyncPass(deps(driver, transport));
    expect(await driver.query<Row>("SELECT id FROM plans WHERE id = 'plan-d'")).toHaveLength(1);

    // 权限收回：发现列表不再包含该计划。
    transport.onGet('/api/sync/v1/shared/plans', () => ({ status: 200, json: { plans: [] } }));
    const removed = await runSharedSyncPass(deps(driver, transport));
    expect(removed.removedPlanIds).toEqual(['plan-d']);
    expect(removed.changedPlanIds).toEqual([]);
    for (const table of ['sync_shared_copies', 'sync_shared_outbox', 'sync_shared_conflicts', 'sync_shared_applied_ops']) {
      const rows = await driver.query<Row>(`SELECT COUNT(*) AS total FROM ${table}`);
      expect(Number(rows[0]?.['total'] ?? 0)).toBe(0);
    }
    expect(await driver.query<Row>("SELECT id FROM plans WHERE id = 'plan-d'")).toHaveLength(0);
    expect(await driver.query<Row>("SELECT member_id FROM plan_members WHERE plan_id = 'plan-d'")).toHaveLength(0);
    expect(await driver.query<Row>("SELECT id FROM attachments WHERE plan_id = 'plan-d'")).toHaveLength(0);
    const cache = await driver.query<Row>('SELECT state FROM sync_blob_cache WHERE sha256 = ?', ['a'.repeat(64)]);
    expect(cache[0]?.['state']).toBe('missing');
    expect(removed.removedPlans).toEqual([{ planId: 'plan-d', reason: 'membership_removed' }]);
    void ({} as OperatorBindingProvider);
  });

  it('角色变更记录 roleChanges；账号切换与计划不可用清理带原因分类', async () => {
    const driver = await openDriver();
    const plan = seedPlanState('plan-e', 'lib-e', '计划E');
    await bootstrapSharedCopy(driver, {
      planId: 'plan-e',
      accountId: 'acct-old',
      memberId: 'part-plan-e',
      role: 'participant',
      libraryId: 'lib-e',
      epoch: 1,
      librarySeq: plan.ops.length,
      snapshot: plan.snapshot,
      now: NOW,
      replicaId: 'shared-replica-e',
    });
    const transport = new FakeSyncServerTransport();
    transport.onGet('/api/sync/v1/shared/plans', () => ({
      status: 200,
      json: {
        plans: [
          {
            plan_id: 'plan-e',
            library_id: 'lib-e',
            epoch: 1,
            library_seq: plan.ops.length,
            role: 'admin',
            member_id: 'part-plan-e',
          },
        ],
      },
    }));
    transport.onGet('/api/sync/v1/shared/plans/plan-e/ops', (req) => {
      const since = Number(req.query?.['since'] ?? 0);
      return {
        status: 200,
        json: {
          plan_id: 'plan-e',
          library_id: 'lib-e',
          epoch: 1,
          library_seq: plan.ops.length,
          ops: [],
          next_cursor: since,
          has_more: false,
        },
      };
    });
    const sameAccount = await runSharedSyncPass(deps(driver, transport, 'acct-old'));
    expect(sameAccount.roleChanges).toEqual([
      { planId: 'plan-e', previousRole: 'participant', role: 'admin' },
    ]);
    expect(sameAccount.removedPlans).toEqual([]);

    // 切换账号：旧账号的共享副本被清理并标记 account_changed。
    const switched = await runSharedSyncPass(deps(driver, transport, 'acct-new'));
    expect(switched.removedPlans).toEqual([{ planId: 'plan-e', reason: 'account_changed' }]);
    expect(switched.removedPlanIds).toEqual(['plan-e']);
  });

  it('快照阶段返回设备撤销时保留共享副本并按需重新登录', async () => {
    const driver = await openDriver();
    const plan = seedPlanState('plan-auth', 'lib-auth', '计划Auth');
    await bootstrapSharedCopy(driver, {
      planId: 'plan-auth',
      accountId: 'acct-1',
      memberId: 'part-plan-auth',
      role: 'participant',
      libraryId: 'lib-auth',
      epoch: 1,
      librarySeq: plan.ops.length,
      snapshot: plan.snapshot,
      now: NOW,
      replicaId: 'shared-replica-auth',
    });
    const transport = new FakeSyncServerTransport();
    transport.onGet('/api/sync/v1/shared/plans', () => ({
      status: 200,
      json: {
        plans: [
          {
            plan_id: 'plan-auth',
            library_id: 'lib-auth',
            epoch: 2,
            library_seq: plan.ops.length,
            role: 'participant',
            member_id: 'part-plan-auth',
          },
        ],
      },
    }));
    transport.onGet('/api/sync/v1/shared/plans/plan-auth/snapshot', () => ({
      status: 403,
      json: { error: { code: 'DEVICE_REVOKED', message: '设备凭证已撤销', details: { reason: 'device_revoked' } } },
    }));

    const result = await runSharedSyncPass(deps(driver, transport));
    expect(result.outcome).toBe('needs_relogin');
    expect(result.failure).toEqual({ code: 'DEVICE_REVOKED', retryAfterAt: null });
    expect(result.removedPlanIds).toEqual([]);
    expect(result.removedPlans).toEqual([]);
    expect((await listSharedCopies(driver)).map((copy) => copy.plan_id)).toEqual(['plan-auth']);
    expect(await driver.query<Row>("SELECT id FROM plans WHERE id = 'plan-auth'")).toHaveLength(1);
  });

  it('快照阶段返回 429 时保留共享副本并回传 retryAfterAt', async () => {
    const driver = await openDriver();
    const plan = seedPlanState('plan-rate', 'lib-rate', '计划限流');
    await bootstrapSharedCopy(driver, {
      planId: 'plan-rate',
      accountId: 'acct-1',
      memberId: 'part-plan-rate',
      role: 'participant',
      libraryId: 'lib-rate',
      epoch: 1,
      librarySeq: plan.ops.length,
      snapshot: plan.snapshot,
      now: NOW,
      replicaId: 'shared-replica-rate',
    });
    const transport = new FakeSyncServerTransport();
    transport.onGet('/api/sync/v1/shared/plans', () => ({
      status: 200,
      json: {
        plans: [
          {
            plan_id: 'plan-rate',
            library_id: 'lib-rate',
            epoch: 2,
            library_seq: plan.ops.length,
            role: 'participant',
            member_id: 'part-plan-rate',
          },
        ],
      },
    }));
    transport.onGet('/api/sync/v1/shared/plans/plan-rate/snapshot', () => ({
      status: 429,
      headers: { 'Retry-After': '2' },
      json: { error: { code: 'RATE_LIMITED', message: '请求过于频繁，请稍后重试' } },
    }));

    const result = await runSharedSyncPass(deps(driver, transport));
    expect(result.outcome).toBe('backoff');
    expect(result.failure).toEqual({ code: 'RATE_LIMITED', retryAfterAt: '2026-01-01T00:00:02.000Z' });
    expect(result.removedPlanIds).toEqual([]);
    expect(result.removedPlans).toEqual([]);
    expect((await listSharedCopies(driver)).map((copy) => copy.plan_id)).toEqual(['plan-rate']);
    expect(await driver.query<Row>("SELECT id FROM plans WHERE id = 'plan-rate'")).toHaveLength(1);
  });

  it('推送返回设备撤销或封禁时保留待发操作、共享副本与本地数据', async () => {
    for (const scenario of [
      { code: 'DEVICE_REVOKED', reason: 'device_revoked', outcome: 'needs_relogin' },
      { code: 'ACCOUNT_BANNED', reason: 'account_banned', outcome: 'blocked' },
    ] as const) {
      const driver = await openDriver();
      const plan = seedPlanState('plan-push', 'lib-push', '计划Push');
      await bootstrapSharedCopy(driver, {
        planId: 'plan-push',
        accountId: 'acct-1',
        memberId: 'part-plan-push',
        role: 'participant',
        libraryId: 'lib-push',
        epoch: 1,
        librarySeq: plan.ops.length,
        snapshot: plan.snapshot,
        now: NOW,
        replicaId: 'shared-replica-push',
      });
      const store = createSqliteSyncedWorkspaceStore(driver, { now: () => NOW });
      const current = await store.plans.findById('plan-push');
      await store.plans.update({ ...current!, title: '计划Push-本地待发' });

      const transport = new FakeSyncServerTransport();
      transport.onGet('/api/sync/v1/shared/plans', () => ({
        status: 200,
        json: {
          plans: [
            {
              plan_id: 'plan-push',
              library_id: 'lib-push',
              epoch: 1,
              library_seq: plan.ops.length,
              role: 'participant',
              member_id: 'part-plan-push',
            },
          ],
        },
      }));
      transport.onPost('/api/sync/v1/shared/plans/plan-push/ops', () => ({
        status: 403,
        json: { error: { code: scenario.code, message: scenario.code, details: { reason: scenario.reason } } },
      }));

      const result = await runSharedSyncPass(deps(driver, transport));
      expect(result.outcome).toBe(scenario.outcome);
      expect(result.failure?.code).toBe(scenario.code);
      expect(result.removedPlanIds).toEqual([]);
      expect(result.removedPlans).toEqual([]);
      expect((await listSharedCopies(driver)).map((copy) => copy.plan_id)).toEqual(['plan-push']);
      const outbox = await driver.query<Row>(
        "SELECT state FROM sync_shared_outbox WHERE plan_id = 'plan-push'",
      );
      expect(outbox.map((row) => row['state'])).toEqual(['pending']);
      const stored = await store.plans.findById('plan-push');
      expect(stored?.title).toBe('计划Push-本地待发');
    }
  });

  it('拉取返回封禁类 403 保留副本，成员移除类 403 仍清理副本', async () => {
    const driver = await openDriver();
    const plan = seedPlanState('plan-pull', 'lib-pull', '计划Pull');
    await bootstrapSharedCopy(driver, {
      planId: 'plan-pull',
      accountId: 'acct-1',
      memberId: 'part-plan-pull',
      role: 'participant',
      libraryId: 'lib-pull',
      epoch: 1,
      librarySeq: plan.ops.length,
      snapshot: plan.snapshot,
      now: NOW,
      replicaId: 'shared-replica-pull',
    });
    const transport = new FakeSyncServerTransport();
    transport.onGet('/api/sync/v1/shared/plans', () => ({
      status: 200,
      json: {
        plans: [
          {
            plan_id: 'plan-pull',
            library_id: 'lib-pull',
            epoch: 1,
            library_seq: plan.ops.length,
            role: 'participant',
            member_id: 'part-plan-pull',
          },
        ],
      },
    }));
    transport.onGet('/api/sync/v1/shared/plans/plan-pull/ops', () => ({
      status: 403,
      json: { error: { code: 'ACCOUNT_BANNED', message: '账号已被封禁', details: { reason: 'account_banned' } } },
    }));

    const banned = await runSharedSyncPass(deps(driver, transport));
    expect(banned.outcome).toBe('blocked');
    expect(banned.failure?.code).toBe('ACCOUNT_BANNED');
    expect(banned.removedPlanIds).toEqual([]);
    expect(banned.removedPlans).toEqual([]);
    expect((await listSharedCopies(driver)).map((copy) => copy.plan_id)).toEqual(['plan-pull']);
    expect(await driver.query<Row>("SELECT id FROM plans WHERE id = 'plan-pull'")).toHaveLength(1);

    transport.onGet('/api/sync/v1/shared/plans/plan-pull/ops', () => ({
      status: 403,
      json: {
        error: {
          code: 'FORBIDDEN',
          message: '你不是该计划的有效成员',
          details: { reason: 'shared_plan_not_member', plan_id: 'plan-pull' },
        },
      },
    }));
    const removed = await runSharedSyncPass(deps(driver, transport));
    expect(removed.removedPlanIds).toEqual(['plan-pull']);
    expect(removed.removedPlans).toEqual([{ planId: 'plan-pull', reason: 'membership_removed' }]);
    expect(await listSharedCopies(driver)).toEqual([]);
    expect(await driver.query<Row>("SELECT id FROM plans WHERE id = 'plan-pull'")).toHaveLength(0);
  });
});

describe('SyncPort 共享计划集成', () => {
  it('syncNow 发现共享计划并展示/解决冲突，离线修改随解决操作推送收敛', async () => {
    const driver = await openDriver();
    const plan = seedPlanState('plan-s', 'lib-s', '共享集成');
    const transport = new FakeSyncServerTransport();
    const plansPayload = [
      { plan_id: 'plan-s', library_id: 'lib-s', epoch: 1, library_seq: 10, role: 'owner', member_id: 'part-plan-s' },
    ];
    transport.onGet('/api/sync/v1/shared/plans', () => ({ status: 200, json: { plans: plansPayload } }));
    transport.onGet('/api/sync/v1/shared/plans/plan-s/snapshot', () =>
      snapshotResponse('plan-s', 'lib-s', 1, 10, plan),
    );
    let serverSeq = 10;
    transport.onGet('/api/sync/v1/shared/plans/plan-s/ops', (req) => {
      const since = Number(req.query?.['since'] ?? 0);
      return {
        status: 200,
        json: {
          plan_id: 'plan-s',
          library_id: 'lib-s',
          epoch: 1,
          library_seq: serverSeq,
          ops: [],
          next_cursor: since < serverSeq ? serverSeq : since,
          has_more: false,
        },
      };
    });
    transport.onPost('/api/sync/v1/shared/plans/plan-s/ops', (req) => {
      const ops = (req.json as { ops: SyncOp[] }).ops;
      const results = ops.map((op) => {
        serverSeq += 1;
        return { op_id: op.opId, plan_id: 'plan-s', status: 'accepted', library_seq: serverSeq, epoch: 1 };
      });
      return { status: 200, json: { results, library_seq: serverSeq, epoch: 1 } };
    });
    const credentials = new InMemorySyncCredentialStore();
    transport.onGet('/api/sync/v1/protocol', () => ({
      status: 200,
      json: {
        instance_id: 'inst-1',
        protocolVersion: SYNC_PROTOCOL_VERSION,
        mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
        minClientVersion: '0.2.0',
      },
    }));
    transport.onPost('/api/auth/login', () => ({
      status: 200,
      json: { token: 'sess-token', user: { id: 'acct-1', displayName: '测试用户', email: 'u@example.com' } },
    }));
    transport.onPost('/api/auth/device-credentials', () => ({
      status: 200,
      json: { credential: { id: 'dev-1', label: '本机' }, token: 'dev-token' },
    }));
    const maintenance = createSqliteMaintenanceCoordinator(driver, { now: () => NOW });
    const boundCommands = createDefaultBoundCommands(driver, () => NOW);
    const coordinator = createSyncCoordinator({
      driver,
      maintenance,
      transport,
      boundCommands,
      clock: { nowIso: () => NOW },
      clientVersion: '0.2.0',
    });
    const port = createSyncPort({
      driver,
      coordinator,
      boundCommands,
      transport,
      credentials,
      maintenance,
      attachmentFiles: createMemoryAttachmentFileStore(),
      store: createSqliteWorkspaceStore(driver),
      operatorBinding: createSqliteOperatorBindingForExecutor(driver),
      clock: { nowIso: () => NOW },
      instanceId: 'inst-1',
      clientVersion: '0.2.0',
      random: () => 0.5,
    });
    await port.connect('https://sync.test');
    await port.signIn({ email: 'u@example.com', password: 'p' });

    const pass = await port.syncNow({ reason: 'manual' });
    expect(pass.outcome).toBe('pulled');
    expect(pass.changedPlanIds).toEqual(['plan-s']);
    expect(pass.failure).toBeNull();
    expect((await listSharedCopies(driver)).map((copy) => copy.plan_id)).toEqual(['plan-s']);

    const store = createSqliteSyncedWorkspaceStore(driver, { now: () => NOW });
    const current = await store.plans.findById('plan-s');
    await store.plans.update({ ...current!, title: '集成-本地离线' });
    const localOutbox = await driver.query<Row>("SELECT op_id FROM sync_shared_outbox WHERE plan_id = 'plan-s' AND state = 'pending'");
    const localOpId = String(localOutbox[0]?.['op_id']);
    const remote = remoteTitleOp(plan, 'plan-s', '集成-远端并发');
    await applySharedRemotePage(driver, {
      planId: 'plan-s',
      epoch: 1,
      ops: [{ library_seq: 11, op: remote }],
      nextCursor: 11,
      now: NOW,
    });
    const conflicts = await port.listConflicts();
    expect(conflicts).toHaveLength(1);
    const conflict = conflicts[0]!;
    expect(conflict.candidates.some((candidate) => candidate.opId === localOpId)).toBe(true);
    const resolved = await port.resolveConflict({
      planId: 'plan-s',
      register: conflict.register,
      conflictId: conflict.conflictId,
      resolvedCandidateIds: conflict.candidates.map((candidate) => candidate.opId),
      chosen: { candidateId: localOpId },
    });
    expect(resolved.pushed).toBe(true);
    expect(await port.listConflicts()).toHaveLength(0);
    const title = await driver.query<Row>("SELECT title FROM plans WHERE id = 'plan-s'");
    expect(title[0]?.['title']).toBe('集成-本地离线');
    const status = await port.readStatus();
    expect(status.openConflictCount).toBe(0);
    expect(status.canSync).toBe(true);
  });

  it('共享快照缺失或不匹配计划作用域时拒绝引导且不写本地副本', async () => {
    const driver = await openDriver();
    const plan = seedPlanState('plan-scope', 'lib-scope', '作用域校验');
    const baseInput = {
      planId: 'plan-scope',
      accountId: 'acct-1',
      memberId: 'part-plan-scope',
      role: 'participant',
      libraryId: 'lib-scope',
      epoch: 1,
      librarySeq: plan.ops.length,
      now: NOW,
      replicaId: 'shared-replica-scope',
    };
    const missingScope = { ...plan.snapshot };
    delete missingScope['scopePlanId'];
    await expect(
      bootstrapSharedCopy(driver, { ...baseInput, snapshot: missingScope }),
    ).rejects.toMatchObject({ code: 'SNAPSHOT_INVALID' });
    await expect(
      bootstrapSharedCopy(driver, {
        ...baseInput,
        snapshot: exportPlanSnapshot(plan.state, 'plan-other') as unknown as Record<string, unknown>,
      }),
    ).rejects.toMatchObject({ code: 'SNAPSHOT_INVALID' });
    expect(await listSharedCopies(driver)).toEqual([]);
  });

  it('旧无作用域本地共享副本会自动重拉计划快照，并保留未覆盖的待发操作', async () => {
    const driver = await openDriver();
    const plan = seedPlanState('plan-rebootstrap', 'lib-rebootstrap', '计划重引导');
    await bootstrapSharedCopy(driver, {
      planId: 'plan-rebootstrap',
      accountId: 'acct-1',
      memberId: 'part-plan-rebootstrap',
      role: 'participant',
      libraryId: 'lib-rebootstrap',
      epoch: 1,
      librarySeq: plan.ops.length,
      snapshot: plan.snapshot,
      now: NOW,
      replicaId: 'shared-replica-legacy',
    });
    const copyRows = await driver.query<Row>(
      "SELECT state_json FROM sync_shared_copies WHERE plan_id = 'plan-rebootstrap'",
    );
    const legacyState = JSON.parse(String(copyRows[0]?.['state_json'])) as MergeState;
    delete legacyState.scopePlanId;
    await driver.execute(
      "UPDATE sync_shared_copies SET state_json = ? WHERE plan_id = 'plan-rebootstrap'",
      [JSON.stringify(legacyState)],
    );

    const pendingOp = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: 'lib-rebootstrap',
      planId: 'plan-rebootstrap',
      replicaId: 'shared-replica-legacy',
      replicaSeq: 1,
      actorMemberId: 'part-plan-rebootstrap',
      writes: [{ register: 'plan/notes', value: '遗留待发' }],
      knowledge: legacyState.knowledge,
      maxLamport: legacyState.maxLamport,
    });
    await driver.execute(
      `INSERT INTO sync_shared_outbox
         (op_id, plan_id, library_id, replica_id, replica_seq, lamport, envelope_json, state, quarantine_code, created_at)
       VALUES (?, 'plan-rebootstrap', 'lib-rebootstrap', ?, ?, ?, ?, 'pending', NULL, ?)`,
      [
        pendingOp.opId,
        pendingOp.replicaId,
        pendingOp.replicaSeq,
        pendingOp.lamport,
        JSON.stringify(pendingOp),
        NOW,
      ],
    );

    const transport = new FakeSyncServerTransport();
    transport.onGet('/api/sync/v1/shared/plans', () => ({
      status: 200,
      json: {
        plans: [
          {
            plan_id: 'plan-rebootstrap',
            library_id: 'lib-rebootstrap',
            epoch: 1,
            library_seq: plan.ops.length,
            role: 'participant',
            member_id: 'part-plan-rebootstrap',
          },
        ],
      },
    }));
    transport.onGet('/api/sync/v1/shared/plans/plan-rebootstrap/snapshot', () =>
      snapshotResponse('plan-rebootstrap', 'lib-rebootstrap', 1, plan.ops.length, plan),
    );
    transport.onPost('/api/sync/v1/shared/plans/plan-rebootstrap/ops', (req) => {
      const ops = (req.json as { ops: SyncOp[] }).ops;
      return {
        status: 200,
        json: {
          results: ops.map((op) => ({
            op_id: op.opId,
            plan_id: 'plan-rebootstrap',
            status: 'rejected_retryable',
            code: 'DEPENDENCY_DEFERRED',
            library_seq: plan.ops.length,
            epoch: 1,
          })),
          library_seq: plan.ops.length,
          epoch: 1,
        },
      };
    });
    transport.onGet('/api/sync/v1/shared/plans/plan-rebootstrap/ops', () => ({
      status: 200,
      json: {
        plan_id: 'plan-rebootstrap',
        library_id: 'lib-rebootstrap',
        epoch: 1,
        library_seq: plan.ops.length,
        ops: [],
        next_cursor: plan.ops.length,
        has_more: false,
      },
    }));

    const pass = await runSharedSyncPass(deps(driver, transport));
    expect(pass.failure).toBeNull();
    expect(
      transport.count('GET', '/api/sync/v1/shared/plans/plan-rebootstrap/snapshot'),
    ).toBe(1);
    const restoredRows = await driver.query<Row>(
      "SELECT state_json, replica_id FROM sync_shared_copies WHERE plan_id = 'plan-rebootstrap'",
    );
    const restored = JSON.parse(String(restoredRows[0]?.['state_json'])) as MergeState;
    expect(restored.scopePlanId).toBe('plan-rebootstrap');
    expect(restoredRows[0]?.['replica_id']).toBe('shared-replica-legacy');
    const outbox = await driver.query<Row>(
      "SELECT state FROM sync_shared_outbox WHERE op_id = ?",
      [pendingOp.opId],
    );
    expect(outbox).toEqual([{ state: 'pending' }]);
  });
});

function pushRespOk(transport: FakeSyncServerTransport): boolean {
  return transport.count('POST', '/api/sync/v1/shared/plans/plan-b/ops') > 0;
}
