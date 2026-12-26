import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import {
  createWorkspaceApp,
  type AiTransport,
  type SecretStore,
} from '@tripatlas/core';
import {
  authorOp,
  createMergeState,
  expenseRegisterPath,
  SYNC_MERGE_RULES_VERSION,
  SYNC_PROTOCOL_VERSION,
} from '@tripatlas/sync';

import {
  BoundSyncError,
  createMemoryAttachmentFileStore,
  createSqliteBackupPort,
  createSqliteBoundCommandRunner,
  createSqliteWorkspaceStore,
  LOCAL_MIGRATIONS,
  migrate,
} from '../src/index.js';
import { createNodeSqliteDriver } from '../src/nodeDriver.js';

const tempDirs: string[] = [];
const drivers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.close().catch(() => undefined);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function memorySecrets(): SecretStore {
  const values = new Map<string, string>();
  return {
    async get(key) { return values.get(key) ?? null; },
    async set(key, value) { values.set(key, value); },
    async remove(key) { values.delete(key); },
  };
}

const LIBRARY_ID = 'lib-bound-1';
const REPLICA_ID = 'replica-local-a';
const NOW = '2026-06-01T00:00:00.000Z';

type Row = Record<string, unknown>;

async function setup(options: { generateReplicaId?: () => string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tripatlas-bound-'));
  tempDirs.push(dir);
  const driver = createNodeSqliteDriver(join(dir, 'workspace.db'));
  drivers.push(driver);
  await driver.open();
  await migrate(driver, LOCAL_MIGRATIONS);
  const store = createSqliteWorkspaceStore(driver);
  const files = createMemoryAttachmentFileStore();
  let seq = 0;
  const clock = { nowIso: () => new Date(2026, 0, 1, 0, 0, seq).toISOString() };
  const ids = { newId: () => `id-${(seq += 1)}` };
  const transport: AiTransport = {
    async send() { return { status: 200, bodyText: '{}' }; },
  };
  const app = createWorkspaceApp({
    store,
    clock,
    ids,
    secrets: memorySecrets(),
    transport,
    backup: createSqliteBackupPort(driver, clock.nowIso, files),
    files,
  });
  const plan = await app.plans.create({
    title: '绑定前标题',
    origin: '上海',
    destinations: ['杭州'],
    date_from: '2026-05-01',
    date_to: '2026-05-02',
    travelers: 1,
    preferences: {},
  });
  const bind = async (options: { readOnly?: boolean; state?: string; generation?: number } = {}) => {
    await driver.execute(
      `INSERT INTO sync_binding (id, state, library_id, account_id, instance_id, epoch, binding_generation,
         replica_id, bound_at, updated_at, read_only)
       VALUES (1, ?, ?, 'acct-1', 'inst-1', 3, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET state = excluded.state, library_id = excluded.library_id,
         account_id = excluded.account_id, instance_id = excluded.instance_id, epoch = excluded.epoch,
         binding_generation = excluded.binding_generation, replica_id = excluded.replica_id,
         bound_at = excluded.bound_at, updated_at = excluded.updated_at, read_only = excluded.read_only`,
      [
        options.state ?? 'bound',
        LIBRARY_ID,
        options.generation ?? 2,
        REPLICA_ID,
        NOW,
        NOW,
        options.readOnly ? 1 : 0,
      ],
    );
  };
  await bind();
  const runner = createSqliteBoundCommandRunner(driver, {
    now: () => NOW,
    ...(options.generateReplicaId ? { generateReplicaId: options.generateReplicaId } : {}),
  });
  return { driver, store, app, plan, runner, bind };
}

async function countOutbox(driver: import('../src/driver.js').SqliteDriver, where = ''): Promise<number> {
  const rows = await driver.query<Row>(`SELECT COUNT(*) AS total FROM sync_outbox ${where}`);
  return Number(rows[0]?.['total'] ?? 0);
}

describe('bound command runner', () => {
  it('读模型不把损坏的合并基线静默回退为空基线', async () => {
    const { driver, runner } = await setup();
    await driver.execute(
      `INSERT INTO sync_merge_state (id, library_id, state_json, updated_at)
       VALUES (1, ?, '{broken', ?)`,
      [LIBRARY_ID, NOW],
    );
    await expect(runner.read()).rejects.toMatchObject({ code: 'REPLICA_STATE_INVALID' });
  });

  it('authors an op, writes the outbox and materializes the legacy plan row in one transaction', async () => {
    const { driver, runner, plan } = await setup();
    const op = await runner.run({ planId: plan.id, actorMemberId: 'mem-owner' }, async (ctx) =>
      ctx.author([{ register: 'plan/title', value: '同步后的标题' }]),
    );

    expect(op.replicaId).toBe(REPLICA_ID);
    expect(op.replicaSeq).toBe(1);
    expect(op.lamport).toBe(1);
    const outbox = await driver.query<Row>('SELECT * FROM sync_outbox WHERE op_id = ?', [op.opId]);
    expect(outbox).toHaveLength(1);
    expect(outbox[0]?.['state']).toBe('pending');
    expect(JSON.parse(String(outbox[0]?.['envelope_json']))).toEqual(op);
    const replicaRows = await driver.query<Row>('SELECT last_seq FROM sync_replica WHERE replica_id = ?', [REPLICA_ID]);
    expect(Number(replicaRows[0]?.['last_seq'])).toBe(1);
    const baselineRows = await driver.query<Row>('SELECT * FROM sync_merge_state WHERE id = 1');
    expect(baselineRows).toHaveLength(0);
    const planRows = await driver.query<Row>('SELECT title FROM plans WHERE id = ?', [plan.id]);
    expect(planRows[0]?.['title']).toBe('同步后的标题');
    const conflicts = await driver.query<Row>("SELECT * FROM sync_conflicts WHERE state = 'open'");
    expect(conflicts).toHaveLength(0);
  });

  it('rolls back business changes, outbox and replica seq when the command fails', async () => {
    const { driver, runner, plan } = await setup();
    await expect(
      runner.run({ planId: plan.id, actorMemberId: 'mem-owner' }, async (ctx) => {
        await ctx.author([{ register: 'plan/title', value: '不应保留' }]);
        const current = await ctx.store.plans.findById(plan.id);
        expect(current).toBeTruthy();
        await ctx.store.plans.update({ ...current!, title: '也不应保留' });
        throw new Error('命令失败');
      }),
    ).rejects.toThrow('命令失败');

    expect(await countOutbox(driver)).toBe(0);
    const replicaRows = await driver.query<Row>('SELECT last_seq FROM sync_replica WHERE replica_id = ?', [REPLICA_ID]);
    expect(Number(replicaRows[0]?.['last_seq'] ?? 0)).toBe(0);
    const planRows = await driver.query<Row>('SELECT title FROM plans WHERE id = ?', [plan.id]);
    expect(planRows[0]?.['title']).toBe('绑定前标题');
  });

  it('enforces binding, maintenance, read-only and binding generation preconditions', async () => {
    const { driver, runner, plan, bind } = await setup();
    const work = async () => undefined;

    await bind({ readOnly: true });
    await expect(runner.run({ planId: plan.id, actorMemberId: 'mem-owner' }, work)).rejects.toMatchObject({ code: 'READ_ONLY' });
    await bind();
    await expect(
      runner.run({ planId: plan.id, actorMemberId: 'mem-owner', expectedBindingGeneration: 99 }, work),
    ).rejects.toMatchObject({ code: 'BINDING_GENERATION_MISMATCH' });

    await driver.execute(
      `INSERT INTO sync_maintenance (id, active, reason, owner, token, started_at, updated_at)
       VALUES (1, 1, 'backup', 'test', 'tok', ?, ?)`,
      [NOW, NOW],
    );
    await expect(runner.run({ planId: plan.id, actorMemberId: 'mem-owner' }, work)).rejects.toMatchObject({ code: 'MAINTENANCE_ACTIVE' });
    await driver.execute('UPDATE sync_maintenance SET active = 0 WHERE id = 1');

    await bind({ state: 'unbound' });
    await expect(runner.run({ planId: plan.id, actorMemberId: 'mem-owner' }, work)).rejects.toMatchObject({ code: 'NOT_BOUND' });
    const model = await runner.read();
    expect(model.status).toBe('unbound');
    expect(model.pendingCount).toBe(0);
  });

  it('derives pending conflicts in the read model, persists sync_conflicts and resolves via resolution op', async () => {
    const { driver, runner, plan } = await setup();
    const opA = await runner.run({ planId: plan.id, actorMemberId: 'mem-owner' }, async (ctx) =>
      ctx.author([
        { register: 'plan/lifecycle', value: { deleted: false, deletedAt: null } },
        { register: 'plan/title', value: '我方标题' },
      ]),
    );

    // 第二个副本在不知晓我方操作的情况下并发写入同一寄存器。
    const foreignOp = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: LIBRARY_ID,
      planId: plan.id,
      replicaId: 'replica-remote-b',
      replicaSeq: 1,
      actorMemberId: 'mem-remote',
      writes: [{ register: 'plan/title', value: '对方标题' }],
      knowledge: createMergeState({ libraryId: LIBRARY_ID }).knowledge,
      maxLamport: 0,
      opId: 'op-remote-b-1',
    });
    await driver.execute(
      `INSERT INTO sync_outbox (op_id, library_id, plan_id, replica_id, replica_seq, lamport,
         envelope_json, state, depends_on_json, quarantine_code, created_at)
       VALUES (?, ?, ?, 'replica-remote-b', 1, 1, ?, 'pending', NULL, NULL, ?)`,
      [foreignOp.opId, LIBRARY_ID, plan.id, JSON.stringify(foreignOp), NOW],
    );

    // 重新执行一次命令（不生成新操作）以刷新持久化的冲突缓存。
    await runner.run({ planId: plan.id, actorMemberId: 'mem-owner' }, async () => undefined);

    const before = await runner.read();
    expect(before.status).toBe('conflict');
    expect(before.pendingCount).toBe(2);
    expect(before.conflicts).toHaveLength(1);
    const conflict = before.conflicts[0]!;
    expect(conflict.planId).toBe(plan.id);
    expect(conflict.register).toBe('plan/title');
    expect(conflict.includesPending).toBe(true);
    expect(conflict.candidates.every((candidate) => candidate.pending)).toBe(true);
    expect(conflict.candidates.map((candidate) => candidate.opId).sort()).toEqual([opA.opId, foreignOp.opId].sort());
    expect(before.plans[0]?.openConflictCount).toBe(1);
    const storedConflicts = await driver.query<Row>("SELECT * FROM sync_conflicts WHERE state = 'open'");
    expect(storedConflicts).toHaveLength(1);

    // 生成解决操作后冲突消失，待发操作仍参与覆盖层且投影选择被保留的候选。
    const resolutionOp = await runner.run({ planId: plan.id, actorMemberId: 'mem-owner' }, async (ctx) => {
      const active = ctx.getActiveConflicts(plan.id);
      expect(active).toHaveLength(1);
      const target = active[0]!;
      return ctx.resolve({
        register: target.register,
        resolvedCandidateIds: target.candidates.map((candidate) => candidate.opId),
        chosenCandidateId: opA.opId,
      });
    });
    expect(resolutionOp.resolution?.chosen).toEqual({ candidateId: opA.opId });
    expect(resolutionOp.replicaSeq).toBe(2);

    const after = await runner.read();
    expect(after.conflicts).toHaveLength(0);
    expect(after.status).toBe('pending');
    expect(after.pendingCount).toBe(3);
    const refreshed = await driver.query<Row>('SELECT state FROM sync_conflicts');
    expect(refreshed.every((row) => row['state'] === 'resolved')).toBe(true);
    const titleRows = await driver.query<Row>('SELECT title FROM plans WHERE id = ?', [plan.id]);
    expect(titleRows[0]?.['title']).toBe('我方标题');
  });

  it('applies accepted acks into the baseline, removes outbox rows and records receipts without advancing pull cursor', async () => {
    const { driver, runner, plan } = await setup();
    const op = await runner.run({ planId: plan.id, actorMemberId: 'mem-owner' }, async (ctx) =>
      ctx.author([
        { register: 'plan/lifecycle', value: { deleted: false, deletedAt: null } },
        { register: 'plan/title', value: '已确认标题' },
      ]),
    );

    const result = await runner.applyAck({ opId: op.opId, status: 'accepted', librarySeq: 7, receivedAt: NOW });
    expect(result.outcome).toBe('applied');
    expect(result.librarySeq).toBe(7);
    expect(await countOutbox(driver)).toBe(0);

    const baseline = await driver.query<Row>('SELECT * FROM sync_merge_state WHERE id = 1');
    expect(baseline).toHaveLength(1);
    expect(String(baseline[0]?.['state_json'])).toContain(op.opId);
    const applied = await driver.query<Row>('SELECT * FROM sync_applied_ops WHERE op_id = ?', [op.opId]);
    expect(applied).toHaveLength(1);
    expect(Number(applied[0]?.['library_seq'])).toBe(7);
    const receipts = await driver.query<Row>('SELECT * FROM sync_ack_receipts WHERE op_id = ?', [op.opId]);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.['status']).toBe('accepted');
    const cursor = await driver.query<Row>('SELECT library_seq FROM sync_cursor WHERE id = 1');
    expect(cursor).toHaveLength(0);

    const model = await runner.read();
    expect(model.status).toBe('idle');
    expect(model.pendingCount).toBe(0);
    expect(model.cursor.librarySeq).toBe(0);
    expect(model.plans[0]?.lifecycle).not.toBe('absent');

    const again = await runner.applyAck({ opId: op.opId, status: 'accepted', librarySeq: 8 });
    expect(again.outcome).toBe('already_recorded');
    expect(await driver.query<Row>('SELECT library_seq FROM sync_cursor WHERE id = 1')).toHaveLength(0);
  });

  it('quarantines permanently rejected ops and their causal dependents without blocking independent outbox rows', async () => {
    const { driver, runner, plan } = await setup();
    const baseline = await runner.run({ planId: plan.id, actorMemberId: 'mem-owner' }, async (ctx) =>
      ctx.author([{ register: 'plan/title', value: '基线标题' }]),
    );
    await runner.applyAck({ opId: baseline.opId, status: 'accepted', librarySeq: 1, receivedAt: NOW });
    const op1 = await runner.run({ planId: plan.id, actorMemberId: 'mem-owner' }, async (ctx) =>
      ctx.author([{ register: 'plan/title', value: '第一步' }]),
    );
    const op2 = await runner.run({ planId: plan.id, actorMemberId: 'mem-owner' }, async (ctx) =>
      ctx.author([{ register: 'plan/notes', value: '依赖第一步' }]),
    );

    // 独立副本的操作不依赖被拒绝操作，应保持待发。
    const independent = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: LIBRARY_ID,
      planId: plan.id,
      replicaId: 'replica-remote-c',
      replicaSeq: 1,
      actorMemberId: 'mem-remote',
      writes: [{ register: 'plan/origin', value: '北京' }],
      knowledge: createMergeState({ libraryId: LIBRARY_ID }).knowledge,
      maxLamport: 0,
      opId: 'op-remote-c-1',
    });
    await driver.execute(
      `INSERT INTO sync_outbox (op_id, library_id, plan_id, replica_id, replica_seq, lamport,
         envelope_json, state, depends_on_json, quarantine_code, created_at)
       VALUES (?, ?, ?, 'replica-remote-c', 1, 1, ?, 'pending', NULL, NULL, ?)`,
      [independent.opId, LIBRARY_ID, plan.id, JSON.stringify(independent), NOW],
    );

    const rejected = await runner.applyAck({
      opId: op1.opId,
      status: 'rejected_permanent',
      code: 'INVALID_REGISTER_VALUE',
      receivedAt: NOW,
    });
    expect(rejected.outcome).toBe('quarantined');
    expect(rejected.quarantinedDependents).toEqual([op2.opId]);
    const titles = await driver.query<Row>('SELECT title FROM plans WHERE id = ?', [plan.id]);
    expect(titles[0]?.['title']).toBe('基线标题');

    const rows = await driver.query<Row>('SELECT op_id, state, quarantine_code, depends_on_json FROM sync_outbox');
    const byId = new Map(rows.map((row) => [String(row['op_id']), row]));
    expect(byId.get(op1.opId)?.['state']).toBe('quarantined');
    expect(byId.get(op1.opId)?.['quarantine_code']).toBe('INVALID_REGISTER_VALUE');
    expect(byId.get(op2.opId)?.['state']).toBe('quarantined');
    expect(byId.get(op2.opId)?.['quarantine_code']).toBe('DEPENDENCY_QUARANTINED');
    expect(JSON.parse(String(byId.get(op2.opId)?.['depends_on_json']))).toEqual([op1.opId]);
    expect(byId.get(independent.opId)?.['state']).toBe('pending');

    const model = await runner.read();
    expect(model.pendingCount).toBe(1);
    expect(model.quarantinedCount).toBe(2);
    expect(model.status).toBe('pending');
    expect(model.plans[0]?.quarantinedCount).toBe(2);

    // 重试类 ack 保持待发、不写终态回执。
    const retry = await runner.applyAck({ opId: independent.opId, status: 'rejected_retryable', code: 'RATE_LIMITED' });
    expect(retry.outcome).toBe('retry');
    expect(await countOutbox(driver, "WHERE op_id = 'op-remote-c-1' AND state = 'pending'")).toBe(1);
    const retryReceipt = await driver.query<Row>('SELECT * FROM sync_ack_receipts WHERE op_id = ?', [independent.opId]);
    expect(retryReceipt).toHaveLength(0);
  });

  it('轮换被隔离操作的副本标识并从新副本序号继续本地写入', async () => {
    const { driver, runner, plan } = await setup({ generateReplicaId: () => 'replica-rotated-b' });
    const rejectedOp = await runner.run({ planId: plan.id, actorMemberId: 'mem-owner' }, async (ctx) =>
      ctx.author([{ register: 'plan/title', value: '将被永久拒绝' }]),
    );
    expect(rejectedOp.replicaId).toBe(REPLICA_ID);

    const rejected = await runner.applyAck({
      opId: rejectedOp.opId,
      status: 'rejected_permanent',
      code: 'INVALID_REGISTER_VALUE',
      receivedAt: NOW,
    });
    expect(rejected.outcome).toBe('quarantined');

    const bindings = await driver.query<Row>('SELECT replica_id FROM sync_binding WHERE id = 1');
    expect(bindings[0]?.['replica_id']).toBe('replica-rotated-b');
    const freshReplica = await driver.query<Row>('SELECT last_seq FROM sync_replica WHERE replica_id = ?', [
      'replica-rotated-b',
    ]);
    expect(freshReplica).toHaveLength(1);
    expect(Number(freshReplica[0]?.['last_seq'])).toBe(0);

    const next = await runner.run({ planId: plan.id, actorMemberId: 'mem-owner' }, async (ctx) =>
      ctx.author([{ register: 'plan/title', value: '隔离后继续写' }]),
    );
    expect(next.replicaId).toBe('replica-rotated-b');
    expect(next.replicaSeq).toBe(1);
    const outbox = await driver.query<Row>('SELECT replica_id, replica_seq, state FROM sync_outbox WHERE op_id = ?', [
      next.opId,
    ]);
    expect(outbox[0]).toMatchObject({ replica_id: 'replica-rotated-b', replica_seq: 1, state: 'pending' });
    const seqRow = await driver.query<Row>('SELECT last_seq FROM sync_replica WHERE replica_id = ?', [
      'replica-rotated-b',
    ]);
    expect(Number(seqRow[0]?.['last_seq'])).toBe(1);
    const titles = await driver.query<Row>('SELECT title FROM plans WHERE id = ?', [plan.id]);
    expect(titles[0]?.['title']).toBe('隔离后继续写');
  });

  it('keeps orphaned/invalid acks idempotent and reports status transitions including read-only and quarantined', async () => {
    const { driver, runner, plan, bind } = await setup();
    const op = await runner.run({ planId: plan.id, actorMemberId: 'mem-owner' }, async (ctx) =>
      ctx.author([{ register: 'plan/notes', value: '将被隔离' }]),
    );
    const invalid = await runner.applyAck({ opId: op.opId, status: 'invalid', code: 'INVALID_OP', receivedAt: NOW });
    expect(invalid.outcome).toBe('quarantined');
    const model = await runner.read();
    expect(model.status).toBe('quarantined');
    expect(model.quarantinedCount).toBe(1);
    expect(model.plans[0]?.quarantinedCount).toBe(1);

    await expect(runner.applyAck({ opId: 'missing-op', status: 'accepted' })).rejects.toMatchObject({ code: 'ACK_NOT_FOUND' });

    await bind({ readOnly: true });
    const readOnly = await runner.read();
    expect(readOnly.status).toBe('read_only');
    expect(readOnly.readOnly).toBe(true);
    const writeRejected = await runner
      .run({ planId: plan.id, actorMemberId: 'mem-owner' }, async (ctx) => ctx.author([{ register: 'plan/notes', value: 'x' }]))
      .catch((error: unknown) => error);
    expect(writeRejected).toBeInstanceOf(BoundSyncError);

    await bind();
    await driver.execute(
      `INSERT INTO sync_maintenance (id, active, reason, owner, token, started_at, updated_at)
       VALUES (1, 1, 'clear', 'test', 'tok', ?, ?)`,
      [NOW, NOW],
    );
    const maintenance = await runner.read();
    expect(maintenance.maintenance).toEqual({ active: true, reason: 'clear' });
    expect(maintenance.status).toBe('read_only');
    expect(maintenance.readOnly).toBe(true);
  });

  it('isolates a conflicted expense from the local read model and restores it after explicit resolution', async () => {
    const { driver, store, runner, plan } = await setup();
    const expenseId = 'exp-conflict-1';
    const revisionPath = expenseRegisterPath(expenseId, 'revision');
    const lifecyclePath = expenseRegisterPath(expenseId, 'lifecycle');
    const baseRevision = {
      occurredOn: '2026-05-01',
      phaseId: null,
      phaseAuto: true,
      category: '餐饮',
      paymentMethod: '现金',
      payerId: 'mem-owner',
      amountCents: 10000,
      amountCnyCents: 10000,
      currency: 'CNY',
      fxRate: null,
      unitBasis: 'per_item',
      unitPriceCents: null,
      quantity: null,
      splitMode: 'equal',
      participants: ['mem-owner'],
      shares: { 'mem-owner': 10000 },
      note: '本地初始账单',
      attachmentIds: [],
      relatedExpenseId: null,
      budgetItemId: null,
      nodeKey: null,
      createdAt: NOW,
    };

    // 本地先写入一笔正常账单。
    await runner.run({ planId: plan.id, actorMemberId: 'mem-owner' }, async (ctx) =>
      ctx.author([
        { register: revisionPath, value: baseRevision },
        { register: lifecyclePath, value: { deleted: false, deletedAt: null } },
      ]),
    );
    expect((await store.expenses.listByPlan(plan.id)).map((expense) => expense.id)).toEqual([expenseId]);

    // 另一副本并发修改同一账单 revision（不知晓本地操作）。
    const foreignOp = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: LIBRARY_ID,
      planId: plan.id,
      replicaId: 'replica-remote-phone',
      replicaSeq: 1,
      actorMemberId: 'mem-remote',
      writes: [
        {
          register: revisionPath,
          value: { ...baseRevision, amountCents: 30000, amountCnyCents: 30000, shares: { 'mem-owner': 30000 }, note: '对方改的账单' },
        },
      ],
      knowledge: createMergeState({ libraryId: LIBRARY_ID }).knowledge,
      maxLamport: 0,
      opId: 'op-remote-expense-1',
    });
    await driver.execute(
      `INSERT INTO sync_outbox (op_id, library_id, plan_id, replica_id, replica_seq, lamport,
         envelope_json, state, depends_on_json, quarantine_code, created_at)
       VALUES (?, ?, ?, 'replica-remote-phone', 1, 1, ?, 'pending', NULL, NULL, ?)`,
      [foreignOp.opId, LIBRARY_ID, plan.id, JSON.stringify(foreignOp), NOW],
    );

    // 刷新持久化冲突与本地物化：冲突账单标记 sync_conflict=1，列表读模型排除，旧内容保留用于对照。
    await runner.run({ planId: plan.id, actorMemberId: 'mem-owner' }, async () => undefined);
    expect(await store.expenses.listByPlan(plan.id)).toEqual([]);
    expect(await store.expenses.listByPlan(plan.id, true)).toEqual([]);
    const during = await driver.query<Row>('SELECT amount, note, sync_conflict FROM expenses WHERE id = ?', [expenseId]);
    expect(Number(during[0]?.['amount'])).toBe(10000);
    expect(Number(during[0]?.['sync_conflict'])).toBe(1);

    // 显式选择对方候选 → 冲突解除，账单以所选内容恢复到列表。
    await runner.run({ planId: plan.id, actorMemberId: 'mem-owner' }, async (ctx) => {
      const active = ctx.getActiveConflicts(plan.id);
      const target = active.find((item) => item.register === revisionPath);
      expect(target).toBeTruthy();
      return ctx.resolve({
        register: revisionPath,
        resolvedCandidateIds: target!.candidates.map((candidate) => candidate.opId),
        chosenCandidateId: foreignOp.opId,
      });
    });
    const afterRows = await store.expenses.listByPlan(plan.id);
    expect(afterRows).toHaveLength(1);
    expect(afterRows[0]).toMatchObject({ id: expenseId, amount: 30000, note: '对方改的账单' });
    const after = await driver.query<Row>('SELECT sync_conflict FROM expenses WHERE id = ?', [expenseId]);
    expect(Number(after[0]?.['sync_conflict'])).toBe(0);
  });
});
