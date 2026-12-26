import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  compileStoredTrip,
  createWorkspaceApp,
  type AiTransport,
  type DraftRecord,
  type SecretStore,
} from '@tripatlas/core';

import {
  BoundSyncError,
  createMemoryAttachmentFileStore,
  createSqliteBackupPort,
  createSqliteOperatorBindingProvider,
  createSqliteSyncedWorkspaceStore,
  createSqliteWorkspaceStore,
  LOCAL_MIGRATIONS,
  migrate,
} from '../src/index.js';
import { createNodeSqliteDriver } from '../src/nodeDriver.js';
import { minimalTrip } from './support/tripV1.js';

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

type Row = Record<string, unknown>;
const LIBRARY_ID = 'lib-synced-1';
const REPLICA_ID = 'replica-synced-a';
const ACCOUNT_ID = 'acct-synced-1';
const BOUND_AT = '2026-06-01T00:00:00.000Z';

async function setup(options: { onLocalChange?: () => void } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tripatlas-synced-store-'));
  tempDirs.push(dir);
  const driver = createNodeSqliteDriver(join(dir, 'workspace.db'));
  drivers.push(driver);
  await driver.open();
  await migrate(driver, LOCAL_MIGRATIONS);
  const store = createSqliteSyncedWorkspaceStore(driver, {
    now: () => BOUND_AT,
    operatorBinding: createSqliteOperatorBindingProvider(driver),
    ...(options.onLocalChange ? { onLocalChange: options.onLocalChange } : {}),
  });
  const rawStore = createSqliteWorkspaceStore(driver);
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
    operatorBinding: createSqliteOperatorBindingProvider(driver),
  });
  const plan = await app.plans.create({
    title: '绑定前标题',
    origin: '上海',
    destinations: ['杭州'],
    travelers: 1,
    preferences: {},
  });
  const members = await rawStore.members.listByPlan(plan.id);
  const owner = members.find((member) => member.role === 'owner')!;
  const bind = async (options: { readOnly?: boolean } = {}) => {
    await driver.execute(
      `INSERT INTO sync_binding (id, state, library_id, account_id, instance_id, epoch, binding_generation,
         replica_id, bound_at, updated_at, read_only)
       VALUES (1, 'bound', ?, ?, 'inst-synced', 1, 1, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET state = 'bound', library_id = excluded.library_id,
         account_id = excluded.account_id, replica_id = excluded.replica_id,
         read_only = excluded.read_only, updated_at = excluded.updated_at`,
      [LIBRARY_ID, ACCOUNT_ID, REPLICA_ID, BOUND_AT, BOUND_AT, options.readOnly ? 1 : 0],
    );
    await driver.execute(
      `INSERT INTO sync_member_links (plan_id, member_id, account_id) VALUES (?, ?, ?)
       ON CONFLICT(plan_id, account_id) DO UPDATE SET member_id = excluded.member_id`,
      [plan.id, owner.id, ACCOUNT_ID],
    );
  };
  return { driver, rawStore, store, app, plan, owner, bind };
}

async function outboxOps(driver: import('../src/driver.js').SqliteDriver): Promise<Row[]> {
  const rows = await driver.query<Row>('SELECT * FROM sync_outbox ORDER BY replica_seq ASC');
  return rows.map((row) => ({ ...row, envelope: JSON.parse(String(row['envelope_json'])) as Row }));
}

function writtenRegisters(op: Row): string[] {
  const writes = ((op['envelope'] as Row)['writes'] ?? []) as Array<{ register: string }>;
  return writes.map((write) => write.register).sort();
}

function draftFor(planId: string, title: string): DraftRecord {
  const trip = minimalTrip(title);
  const compiled = compileStoredTrip(trip, {
    title, origin: '上海', destinations: ['杭州'], days: 1,
  });
  return {
    id: 'draft-local-change',
    planId,
    baseVersionId: null,
    baseVersionNo: 0,
    trip,
    payload: compiled.view,
    sourceChannel: 'ai_generate',
    status: 'pending',
    createdAt: BOUND_AT,
  };
}

describe('synced workspace store', () => {
  it('未绑定空间写入只落业务表，不产生同步操作', async () => {
    const { driver, app, plan, owner } = await setup();
    await app.plans.update(plan.id, { title: '未绑定改名', notes: '备注' });
    await app.itinerary.saveVersion(plan.id, { trip: minimalTrip('初版') });
    await app.expenses.create(plan.id, {
      occurred_on: '2026-05-01',
      category: '餐饮',
      amount: 120,
      payment_method: '未指定',
      payer_id: owner.id,
      unit_basis: 'per_item',
      split_mode: 'equal',
      participants: [owner.id],
    });
    expect(await outboxOps(driver)).toHaveLength(0);
    expect((await app.plans.get(plan.id))?.title).toBe('未绑定改名');
    expect((await app.expenses.list(plan.id)).length).toBe(1);
  });

  it('绑定空间内新建计划为当前账号补建成员映射并生成发件箱操作', async () => {
    const { driver, app, rawStore, bind } = await setup();
    await bind();
    const created = await app.plans.create({
      title: '绑定后新计划',
      origin: '上海',
      destinations: ['杭州'],
      travelers: 2,
      preferences: {},
    });
    const members = await rawStore.members.listByPlan(created.id);
    const owner = members.find((member) => member.role === 'owner');
    expect(owner).toBeTruthy();
    expect(owner?.userId).toBe(ACCOUNT_ID);

    const links = await driver.query<Row>(
      'SELECT member_id FROM sync_member_links WHERE plan_id = ? AND account_id = ?',
      [created.id, ACCOUNT_ID],
    );
    expect(links[0]?.['member_id']).toBe(owner?.id);

    const ops = await outboxOps(driver);
    expect(ops).toHaveLength(1);
    expect(ops[0]?.['plan_id']).toBe(created.id);
    expect(writtenRegisters(ops[0]!)).toEqual(
      expect.arrayContaining(['plan/title', `member/${owner!.id}/role`]),
    );
    expect((ops[0]?.['envelope'] as Row)['actorMemberId']).toBe(owner?.id);
    expect((await app.plans.get(created.id))?.title).toBe('绑定后新计划');
  });

  it('绑定后普通计划修改自动生成发件箱操作并物化业务表', async () => {
    const { driver, app, plan, bind } = await setup();
    await bind();
    await app.plans.update(plan.id, { title: '同步新标题', notes: '同步备注' });
    const ops = await outboxOps(driver);
    expect(ops).toHaveLength(1);
    expect(ops[0]?.['plan_id']).toBe(plan.id);
    expect(ops[0]?.['state']).toBe('pending');
    expect(writtenRegisters(ops[0]!)).toEqual(['plan/notes', 'plan/title']);
    const current = await app.plans.get(plan.id);
    expect(current?.title).toBe('同步新标题');
    expect(current?.notes).toBe('同步备注');
    const replica = await driver.query<Row>('SELECT last_seq FROM sync_replica WHERE replica_id = ?', [REPLICA_ID]);
    expect(Number(replica[0]?.['last_seq'])).toBe(1);
  });

  it('事务内多步写入合并为一个操作并保持寄存器完整', async () => {
    const { driver, app, plan, bind } = await setup();
    await bind();
    const added = await app.members.add(plan.id, { displayName: '匿名朋友' });
    const version = await app.itinerary.saveVersion(plan.id, { trip: minimalTrip('带同行人') });
    expect(await app.members.list(plan.id)).toHaveLength(2);

    let ops = await outboxOps(driver);
    expect(ops).toHaveLength(2);
    const memberRegisters = writtenRegisters(ops[0]!);
    expect(memberRegisters).toContain(`member/${added.id}/profile`);
    expect(memberRegisters).toContain(`member/${added.id}/role`);
    expect(memberRegisters).toContain(`member/${added.id}/lifecycle`);
    const versionRegisters = writtenRegisters(ops[1]!);
    expect(versionRegisters).toContain(`itineraryVersion/${version.id}/content`);
    expect(versionRegisters).toContain(`itineraryVersion/${version.id}/lifecycle`);
    expect(versionRegisters).toContain('plan/activeVersionId');

    const rawPlan = await driver.query<Row>('SELECT active_version_id FROM plans WHERE id = ?', [plan.id]);
    expect(rawPlan[0]?.['active_version_id']).toBe(version.id);

    ops = await outboxOps(driver);
    expect(Number(ops[1]?.['replica_seq'])).toBe(2);
  });

  it('维护窗口或只读绑定时拒绝写入并回滚，不留下发件箱操作', async () => {
    const { driver, app, plan, bind } = await setup();
    await bind();
    await driver.execute(
      `INSERT INTO sync_maintenance (id, active, reason, updated_at) VALUES (1, 1, 'backup', ?)
       ON CONFLICT(id) DO UPDATE SET active = 1, reason = 'backup', updated_at = excluded.updated_at`,
      [BOUND_AT],
    );
    await expect(app.plans.update(plan.id, { title: '维护期写入' })).rejects.toThrow(/维护|只读状态/);
    expect((await app.plans.get(plan.id))?.title).toBe('绑定前标题');
    expect(await outboxOps(driver)).toHaveLength(0);

    await driver.execute('UPDATE sync_maintenance SET active = 0 WHERE id = 1');
    await driver.execute('UPDATE sync_binding SET read_only = 1 WHERE id = 1');
    await expect(app.plans.update(plan.id, { title: '只读写入' })).rejects.toThrow(/只读/);
    expect((await app.plans.get(plan.id))?.title).toBe('绑定前标题');
    expect(await outboxOps(driver)).toHaveLength(0);
  });

  it('绑定账号未映射到计划成员时拒绝生成操作', async () => {
    const { driver, store, plan, bind } = await setup();
    await bind();
    await driver.execute('DELETE FROM sync_member_links WHERE plan_id = ?', [plan.id]);
    await expect(store.plans.update({ ...plan, title: '未映射写入' })).rejects.toMatchObject({
      name: BoundSyncError.name,
      code: 'ACTOR_NOT_MAPPED',
    });
    expect(await outboxOps(driver)).toHaveLength(0);
  });

  it('已绑定空间真实写入提交后通知本地变更，未绑定写入与无变化事务不通知', async () => {
    const onLocalChange = vi.fn();
    const { app, store, plan, bind } = await setup({ onLocalChange });

    await app.plans.update(plan.id, { title: '未绑定不通知' });
    await store.drafts.insert(draftFor(plan.id, '未绑定草稿'));
    await store.transaction(async () => undefined);
    expect(onLocalChange).not.toHaveBeenCalled();

    await bind();
    await app.plans.update(plan.id, { title: '绑定后通知' });
    expect(onLocalChange).toHaveBeenCalledTimes(1);
    await store.transaction(async () => undefined);
    expect(onLocalChange).toHaveBeenCalledTimes(1);
  });

  it('事务内多步写入只通知一次，事务回滚不通知', async () => {
    const onLocalChange = vi.fn();
    const { store, plan, bind } = await setup({ onLocalChange });
    await bind();

    const draft = draftFor(plan.id, '事务草稿');
    await store.transaction(async (tx) => {
      await tx.plans.update({ ...plan, title: '事务标题' });
      await tx.drafts.insert(draft);
    });
    expect(onLocalChange).toHaveBeenCalledTimes(1);
    expect((await store.plans.findById(plan.id))?.title).toBe('事务标题');
    expect((await store.drafts.findById(draft.id))?.sourceChannel).toBe('ai_generate');

    await expect(
      store.transaction(async (tx) => {
        await tx.plans.update({ ...plan, title: '回滚标题' });
        throw new Error('abort transaction');
      }),
    ).rejects.toThrow('abort transaction');
    expect(onLocalChange).toHaveBeenCalledTimes(1);
    expect((await store.plans.findById(plan.id))?.title).toBe('事务标题');
  });

  it('绑定空间内草稿新增与更新各自通知本地变更', async () => {
    const onLocalChange = vi.fn();
    const { store, plan, bind } = await setup({ onLocalChange });
    await bind();

    const draft = draftFor(plan.id, '草稿同步');
    await store.drafts.insert(draft);
    expect(onLocalChange).toHaveBeenCalledTimes(1);

    await store.drafts.update({ ...draft, status: 'adopted' });
    expect(onLocalChange).toHaveBeenCalledTimes(2);
    expect((await store.drafts.findById(draft.id))?.status).toBe('adopted');
  });

  it('本地变更通知抛错不影响已提交写入', async () => {
    const onLocalChange = vi.fn(() => {
      throw new Error('listener failed');
    });
    const { app, plan, bind } = await setup({ onLocalChange });
    await bind();

    await app.plans.update(plan.id, { title: '通知失败仍保存' });
    expect(onLocalChange).toHaveBeenCalledTimes(1);
    expect((await app.plans.get(plan.id))?.title).toBe('通知失败仍保存');
  });
});
