import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import { createWorkspaceApp, type AiTransport, type SecretStore } from '@tripatlas/core';
import { applyOp, authorOp, createMergeState, SYNC_MERGE_RULES_VERSION, SYNC_PROTOCOL_VERSION } from '@tripatlas/sync';

import {
  assertBoundBinding,
  listOutbox,
  loadOverlayOn,
  readBinding,
} from '../src/boundSyncState.js';
import {
  BACKUP_TABLES,
  createMemoryAttachmentFileStore,
  createSqliteBackupPort,
  createSqliteBoundCommandRunner,
  createSqliteWorkspaceStore,
  getUserVersion,
  LOCAL_MIGRATIONS,
  migrate,
  RESET_TABLES,
  SYNC_TABLES,
  WORKSPACE_RECOVERY_TABLES,
} from '../src/index.js';
import { createNodeSqliteDriver } from '../src/nodeDriver.js';

const tempDirs: string[] = [];
const drivers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.close().catch(() => undefined);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Row = Record<string, unknown>;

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
const EPOCH = 3;

async function openDriver() {
  const dir = mkdtempSync(join(tmpdir(), 'tripatlas-bsyncstate-'));
  tempDirs.push(dir);
  const driver = createNodeSqliteDriver(join(dir, 'workspace.db'));
  drivers.push(driver);
  await driver.open();
  return driver;
}

async function columnNames(driver: import('../src/driver.js').SqliteDriver, table: string): Promise<string[]> {
  const rows = await driver.query<{ name: string }>(`PRAGMA table_info(${table})`);
  return rows.map((row) => row.name);
}

async function setupBound() {
  const driver = await openDriver();
  await migrate(driver, LOCAL_MIGRATIONS);
  const store = createSqliteWorkspaceStore(driver);
  const files = createMemoryAttachmentFileStore();
  let seq = 0;
  const clock = { nowIso: () => new Date(2026, 0, 1, 0, 0, seq).toISOString() };
  const ids = { newId: () => `id-${(seq += 1)}` };
  const transport: AiTransport = { async send() { return { status: 200, bodyText: '{}' }; } };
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
  await driver.execute(
    `INSERT INTO sync_binding (id, state, library_id, account_id, instance_id, epoch, binding_generation,
       replica_id, bound_at, updated_at, read_only)
     VALUES (1, 'bound', ?, 'acct-1', 'inst-1', ?, 2, ?, ?, ?, 0)
     ON CONFLICT(id) DO UPDATE SET state = excluded.state, library_id = excluded.library_id,
       account_id = excluded.account_id, instance_id = excluded.instance_id, epoch = excluded.epoch,
       binding_generation = excluded.binding_generation, replica_id = excluded.replica_id,
       bound_at = excluded.bound_at, updated_at = excluded.updated_at, read_only = excluded.read_only`,
    [LIBRARY_ID, EPOCH, REPLICA_ID, NOW, NOW],
  );
  const runner = createSqliteBoundCommandRunner(driver, { now: () => NOW });
  return { driver, runner, plan };
}

async function countRows(driver: import('../src/driver.js').SqliteDriver, sql: string, params: readonly (string | number | null)[] = []): Promise<number> {
  const rows = await driver.query<Row>(sql, params);
  return Number(rows[0]?.['total'] ?? 0);
}

describe('本地数据库基线', () => {
  it('空库一次创建当前结构与外围元数据列', async () => {
    const driver = await openDriver();
    await migrate(driver, LOCAL_MIGRATIONS);

    expect(await getUserVersion(driver)).toBe(6);
    expect(await columnNames(driver, 'itinerary_versions')).toEqual(
      expect.arrayContaining(['archive_kind', 'archive_name', 'archive_trigger']),
    );
    expect(await columnNames(driver, 'expenses')).toContain('sync_conflict');

    expect(await columnNames(driver, 'sync_ack_receipts')).toEqual(
      expect.arrayContaining(['epoch', 'replica_id', 'replica_seq']),
    );
    expect(await columnNames(driver, 'sync_applied_ops')).toEqual(
      expect.arrayContaining(['replica_id', 'replica_seq']),
    );
    expect(await columnNames(driver, 'sync_snapshot_meta')).toEqual(
      expect.arrayContaining(['purge_watermark', 'protocol_version', 'merge_rules_version', 'state_hash']),
    );
    expect(await columnNames(driver, 'sync_runtime_state')).toEqual(
      expect.arrayContaining(['state', 'reason_code', 'attempt_count', 'retry_after_at', 'updated_at']),
    );
    expect(await columnNames(driver, 'sync_shared_copies')).toEqual(
      expect.arrayContaining(['plan_id', 'account_id', 'library_id', 'epoch', 'library_seq', 'member_id', 'role', 'state_json']),
    );
    expect(await columnNames(driver, 'workspace_reset_cleanup')).toEqual([
      'id', 'operation', 'generation', 'space_id', 'instance_id', 'account_id', 'device_id',
      'device_issued_at', 'session_issued_at', 'registry_library_id', 'registry_updated_at', 'credentials_done',
    ]);
    expect(WORKSPACE_RECOVERY_TABLES).toContain('workspace_reset_cleanup');
    expect(BACKUP_TABLES).not.toContain('workspace_reset_cleanup');
    expect(RESET_TABLES).not.toContain('workspace_reset_cleanup');
    for (const table of [
      'sync_shared_copies',
      'sync_shared_outbox',
      'sync_shared_applied_ops',
      'sync_shared_conflicts',
    ]) {
      expect(SYNC_TABLES).toContain(table);
      expect(BACKUP_TABLES).not.toContain(table);
    }
  });

  it('v5 升级 v6 保留附件恢复日志，重复迁移不清除待办', async () => {
    const driver = await openDriver();
    await migrate(driver, LOCAL_MIGRATIONS.filter(({ version }) => version <= 5));
    expect(await getUserVersion(driver)).toBe(5);
    expect(await columnNames(driver, 'workspace_reset_cleanup')).toEqual([]);
    expect(await columnNames(driver, 'sync_ack_receipts')).toContain('epoch');
    expect(await columnNames(driver, 'sync_shared_copies')).toContain('account_id');
    await driver.execute(
      `INSERT INTO attachment_restore_journal (id, restore_id, state, payload_json, updated_at)
       VALUES (1, 'restore-fixture', 'committed', ?, ?)`,
      [JSON.stringify({ entries: [], obsoleteIds: ['old-file'] }), NOW],
    );

    await migrate(driver, LOCAL_MIGRATIONS);
    expect(await getUserVersion(driver)).toBe(6);
    await driver.execute(
      `INSERT INTO workspace_reset_cleanup (id, operation, generation, space_id, instance_id)
       VALUES (1, 'restore', 2, 'space_fixture', 'instance-fixture')`,
    );

    await migrate(driver, LOCAL_MIGRATIONS);
    expect(await getUserVersion(driver)).toBe(6);
    expect(await driver.query('SELECT restore_id, state FROM attachment_restore_journal')).toEqual([
      { restore_id: 'restore-fixture', state: 'committed' },
    ]);
    expect(await driver.query('SELECT operation, generation, credentials_done FROM workspace_reset_cleanup')).toEqual([
      { operation: 'restore', generation: 2, credentials_done: 0 },
    ]);
  });

  it('sync_runtime_state 与共享副本表进 SYNC_TABLES，不进 BACKUP_TABLES', () => {
    expect(SYNC_TABLES).toContain('sync_runtime_state');
    expect(BACKUP_TABLES).not.toContain('sync_runtime_state');
    expect(SYNC_TABLES).toContain('sync_shared_copies');
    expect(BACKUP_TABLES).not.toContain('sync_shared_copies');
  });
});

describe('applyAcks 单事务批量', () => {
  it('任一条抛错时整批回滚（发件箱与回执全部不变）', async () => {
    const { driver, runner, plan } = await setupBound();
    const op1 = await runner.run({ planId: plan.id, actorMemberId: 'mem-owner' }, async (ctx) =>
      ctx.author([{ register: 'plan/title', value: '一' }]),
    );
    const op2 = await runner.run({ planId: plan.id, actorMemberId: 'mem-owner' }, async (ctx) =>
      ctx.author([{ register: 'plan/notes', value: '二' }]),
    );
    const op3 = await runner.run({ planId: plan.id, actorMemberId: 'mem-owner' }, async (ctx) =>
      ctx.author([{ register: 'plan/origin', value: '上海' }]),
    );

    await expect(
      runner.applyAcks([
        { opId: op1.opId, status: 'accepted', librarySeq: 1, epoch: EPOCH },
        { opId: op2.opId, status: 'accepted', librarySeq: 2, epoch: EPOCH },
        // 第 3 条指向不存在的发件箱行 → 抛 ACK_NOT_FOUND，整批回滚。
        { opId: 'missing-op', status: 'accepted', librarySeq: 3, epoch: EPOCH },
      ]),
    ).rejects.toMatchObject({ code: 'ACK_NOT_FOUND' });

    // 前两条的回执与发件箱变更一并回滚。
    expect(await countRows(driver, 'SELECT COUNT(*) AS total FROM sync_outbox')).toBe(3);
    expect(await countRows(driver, 'SELECT COUNT(*) AS total FROM sync_ack_receipts')).toBe(0);
    expect(await countRows(driver, 'SELECT COUNT(*) AS total FROM sync_merge_state')).toBe(0);
    const stillPending = await driver.query<Row>(
      'SELECT op_id, state FROM sync_outbox WHERE op_id IN (?, ?)',
      [op1.opId, op2.opId],
    );
    expect(stillPending.every((row) => row['state'] === 'pending')).toBe(true);
    void op3;
  });

  it('全部成功时批量落地（回执与发件箱按条更新）', async () => {
    const { driver, runner, plan } = await setupBound();
    const op1 = await runner.run({ planId: plan.id, actorMemberId: 'mem-owner' }, async (ctx) =>
      ctx.author([{ register: 'plan/title', value: '一' }]),
    );
    const op2 = await runner.run({ planId: plan.id, actorMemberId: 'mem-owner' }, async (ctx) =>
      ctx.author([{ register: 'plan/notes', value: '二' }]),
    );

    const results = await runner.applyAcks([
      { opId: op1.opId, status: 'accepted', librarySeq: 1, epoch: EPOCH },
      { opId: op2.opId, status: 'accepted', librarySeq: 2, epoch: EPOCH },
    ]);
    expect(results.map((result) => result.outcome)).toEqual(['applied', 'applied']);
    expect(await countRows(driver, 'SELECT COUNT(*) AS total FROM sync_outbox')).toBe(0);
    expect(await countRows(driver, 'SELECT COUNT(*) AS total FROM sync_ack_receipts')).toBe(2);
    expect(await countRows(driver, 'SELECT COUNT(*) AS total FROM sync_merge_state')).toBe(1);
    const receipt = await driver.query<Row>(
      'SELECT epoch, replica_id, replica_seq, library_seq FROM sync_ack_receipts WHERE op_id = ?',
      [op1.opId],
    );
    expect(receipt[0]?.['replica_id']).toBe(op1.replicaId);
    expect(Number(receipt[0]?.['replica_seq'])).toBe(op1.replicaSeq);
    expect(Number(receipt[0]?.['epoch'])).toBe(EPOCH);
    expect(Number(receipt[0]?.['library_seq'])).toBe(1);
  });
});

describe('回执 epoch 语义', () => {
  it('同 epoch → already_recorded（不重复推进）', async () => {
    const { driver, runner, plan } = await setupBound();
    const op = await runner.run({ planId: plan.id, actorMemberId: 'mem-owner' }, async (ctx) =>
      ctx.author([{ register: 'plan/title', value: '已确认' }]),
    );
    const first = await runner.applyAck({ opId: op.opId, status: 'accepted', librarySeq: 7, epoch: EPOCH });
    expect(first.outcome).toBe('applied');

    const again = await runner.applyAck({ opId: op.opId, status: 'accepted', librarySeq: 8, epoch: EPOCH });
    expect(again.outcome).toBe('already_recorded');

    const receipt = await driver.query<Row>('SELECT epoch, status FROM sync_ack_receipts WHERE op_id = ?', [op.opId]);
    expect(Number(receipt[0]?.['epoch'])).toBe(EPOCH);
  });

  it('已存回执 epoch 更旧 → 重新判定并覆盖回执（re-evaluated）', async () => {
    const { driver, runner, plan } = await setupBound();
    const op1 = await runner.run({ planId: plan.id, actorMemberId: 'mem-owner' }, async (ctx) =>
      ctx.author([{ register: 'plan/title', value: '基线标题' }]),
    );
    await runner.applyAck({ opId: op1.opId, status: 'accepted', librarySeq: 1, epoch: EPOCH });

    const op2 = await runner.run({ planId: plan.id, actorMemberId: 'mem-owner' }, async (ctx) =>
      ctx.author([{ register: 'plan/notes', value: '新备注' }]),
    );
    // 人为植入一条旧 epoch 的回执（模拟上一代次的迟到记录），但发件箱仍保留该待发操作。
    await driver.execute(
      `INSERT INTO sync_ack_receipts (op_id, library_id, plan_id, library_seq, status, result_json, received_at, epoch)
       VALUES (?, ?, ?, 9, 'accepted', '{}', ?, 1)`,
      [op2.opId, LIBRARY_ID, plan.id, NOW],
    );

    const result = await runner.applyAck({ opId: op2.opId, status: 'accepted', librarySeq: 10, epoch: EPOCH });
    expect(result.outcome).toBe('re-evaluated');

    const receipt = await driver.query<Row>('SELECT epoch, status, library_seq FROM sync_ack_receipts WHERE op_id = ?', [op2.opId]);
    expect(Number(receipt[0]?.['epoch'])).toBe(EPOCH);
    expect(receipt[0]?.['status']).toBe('accepted');
    expect(Number(receipt[0]?.['library_seq'])).toBe(10);
    expect(await countRows(driver, 'SELECT COUNT(*) AS total FROM sync_outbox WHERE op_id = ?', [op2.opId])).toBe(0);
  });

  it('传入 ack 的 epoch 更旧 → stale_ignored（丢弃迟到响应，不动发件箱与回执）', async () => {
    const { driver, runner, plan } = await setupBound();
    const op = await runner.run({ planId: plan.id, actorMemberId: 'mem-owner' }, async (ctx) =>
      ctx.author([{ register: 'plan/notes', value: '迟到' }]),
    );
    await driver.execute(
      `INSERT INTO sync_ack_receipts (op_id, library_id, plan_id, library_seq, status, result_json, received_at, epoch)
       VALUES (?, ?, ?, 5, 'accepted', '{}', ?, 5)`,
      [op.opId, LIBRARY_ID, plan.id, NOW],
    );

    const result = await runner.applyAck({ opId: op.opId, status: 'accepted', librarySeq: 6, epoch: 3 });
    expect(result.outcome).toBe('stale_ignored');

    const receipt = await driver.query<Row>('SELECT epoch FROM sync_ack_receipts WHERE op_id = ?', [op.opId]);
    expect(Number(receipt[0]?.['epoch'])).toBe(5);
    expect(await countRows(driver, 'SELECT COUNT(*) AS total FROM sync_outbox WHERE op_id = ? AND state = ?', [op.opId, 'pending'])).toBe(1);
  });
});

describe('发件箱全局排序', () => {
  it('跨计划按副本序号排序并可叠加因果依赖', async () => {
    const { driver } = await setupBound();
    const state = createMergeState({ libraryId: LIBRARY_ID });
    const first = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: LIBRARY_ID,
      planId: 'plan-b',
      replicaId: 'replica-order',
      replicaSeq: 1,
      actorMemberId: 'mem-owner',
      writes: [{ register: 'plan/title', value: '计划 B' }],
      knowledge: state.knowledge,
      maxLamport: state.maxLamport,
    });
    expect(applyOp(state, first).status).toBe('applied');
    const second = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: LIBRARY_ID,
      planId: 'plan-a',
      replicaId: 'replica-order',
      replicaSeq: 2,
      actorMemberId: 'mem-owner',
      writes: [{ register: 'plan/title', value: '计划 A' }],
      knowledge: state.knowledge,
      maxLamport: state.maxLamport,
    });

    // 先写入副本序号更大的跨计划行，验证查询不按 plan_id 分组破坏因果顺序。
    await driver.execute(
      `INSERT INTO sync_outbox (op_id, library_id, plan_id, replica_id, replica_seq, lamport,
         envelope_json, state, depends_on_json, quarantine_code, created_at)
       VALUES (?, ?, 'plan-a', ?, 2, 2, ?, 'pending', NULL, NULL, ?)`,
      [second.opId, LIBRARY_ID, second.replicaId, JSON.stringify(second), NOW],
    );
    await driver.execute(
      `INSERT INTO sync_outbox (op_id, library_id, plan_id, replica_id, replica_seq, lamport,
         envelope_json, state, depends_on_json, quarantine_code, created_at)
       VALUES (?, ?, 'plan-b', ?, 1, 1, ?, 'pending', NULL, NULL, ?)`,
      [first.opId, LIBRARY_ID, first.replicaId, JSON.stringify(first), NOW],
    );

    const rows = await listOutbox(driver);
    expect(rows.map((row) => row.op_id)).toEqual([first.opId, second.opId]);
    const binding = assertBoundBinding(await readBinding(driver));
    const { overlay } = await loadOverlayOn(driver, binding, createMergeState({ libraryId: LIBRARY_ID }));
    expect(Object.keys(overlay.plans).sort()).toEqual(['plan-a', 'plan-b']);
  });
});
