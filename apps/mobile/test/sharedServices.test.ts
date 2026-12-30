import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createCapabilityProfile,
  createWorkspaceApp,
  type AiTransport,
  type SyncTransportRequest,
  type Trip,
  type WorkspaceStore,
} from '@tripatlas/core';
import { buildReusableRoute } from '@tripatlas/core/trip';
import type { Expense } from '@tripatlas/core/types';
import {
  LOCAL_MIGRATIONS,
  createMemoryAttachmentFileStore,
  createSqliteBackupPort,
  createSqliteWorkspaceReset,
  createSqliteOperatorBindingProvider,
  createSqliteSyncedWorkspaceStore,
  createSqliteWorkspaceStore,
  migrate,
} from '@tripatlas/local-data';
import { createNodeAttachmentFileStore, createNodeSqliteDriver } from '@tripatlas/local-data/node';
import type { SqliteDriver } from '@tripatlas/local-data';

import { createLocalUiServices } from '../src/sharedServices.js';
import { composeOnlineServices, createRemoteOnlineServices } from '../src/remoteOnlineServices.js';
import { createMobileSyncCredentialStore } from '../src/adapters/syncCredentialStore.js';
import type { NativeSecretStore } from '../src/adapters/secureStore.js';

const tempDirs: string[] = [];
const drivers: Array<{ close(): Promise<void> }> = [];

/** 合法行程作者态：上海往返杭州 2 天 1 晚。 */
function tripV1(title: string): Trip {
  return {
    v: 1,
    title,
    places: {
      home: { name: '上海', type: 'city', city: '上海' },
      spot: { name: '西湖', type: 'spot', city: '杭州' },
      stay: { name: '西湖片区', type: 'area', city: '杭州' },
    },
    days: [
      {
        title: '第一天',
        steps: [
          {
            id: 'd1-1',
            place: 'spot',
            slot: 'morning',
            do: '游览西湖',
            move: { mode: 'rail', how: '高铁 上海→杭州' },
          },
          { id: 'd1-2', place: 'stay', slot: 'evening', do: '入住休息' },
        ],
        night: { area: 'stay', cost: { low: 100, high: 200, basis: 'per_group' } },
      },
      {
        title: '第二天',
        steps: [
          { id: 'd2-1', place: 'spot', slot: 'morning', do: '西湖漫步' },
          {
            id: 'd2-2',
            place: 'home',
            slot: 'evening',
            do: '返回上海',
            move: { mode: 'rail', how: '高铁 杭州→上海' },
          },
        ],
      },
    ],
  };
}

afterEach(async () => {
  for (const driver of drivers.splice(0)) {
    await driver.close().catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function memorySecrets(): NativeSecretStore {
  const values = new Map<string, string>();
  return {
    async get(key) { return values.get(key) ?? null; },
    async set(key, value) { values.set(key, value); },
    async remove(key) { values.delete(key); },
    async listKeys() { return [...values.keys()]; },
  };
}

async function setup(spaceId = 'target') {
  const dir = mkdtempSync(join(tmpdir(), 'tripatlas-mobile-ui-'));
  tempDirs.push(dir);
  const driver: SqliteDriver = createNodeSqliteDriver(join(dir, 'workspace.db'));
  drivers.push(driver);
  await driver.open();
  await migrate(driver, LOCAL_MIGRATIONS);
  const store: WorkspaceStore = createSqliteWorkspaceStore(driver);
  const files = createMemoryAttachmentFileStore();
  let seq = 0;
  const clock = { nowIso: () => new Date(Date.UTC(2026, 4, 1, 8, 0, seq)).toISOString() };
  const ids = { newId: () => `id-${(seq += 1)}` };
  const transport: AiTransport = {
    async send() {
      return { status: 200, bodyText: JSON.stringify({ choices: [{ message: { content: 'ok' } }] }) };
    },
  };
  const secrets = memorySecrets();
  const workspaceReset = createSqliteWorkspaceReset({
    driver, files, clock, credentials: createMobileSyncCredentialStore(secrets), instanceId: 'inst-mobile', spaceId,
  });
  await workspaceReset.resume();
  const app = createWorkspaceApp({
    store,
    clock,
    ids,
    secrets,
    transport,
    backup: createSqliteBackupPort(driver, clock.nowIso, files, workspaceReset),
    workspaceReset,
    files,
  });
  const services = createLocalUiServices({ app, store });
  return { app, store, files, driver, services };
}

/** 与真机一致：同步写入桥 + 经串行驱动队列读取操作者绑定（事务内权限校验回归）。 */
async function setupSynced(accountId?: string, diskFiles = false) {
  const dir = mkdtempSync(join(tmpdir(), 'tripatlas-mobile-ui-synced-'));
  tempDirs.push(dir);
  const driver: SqliteDriver = createNodeSqliteDriver(join(dir, 'workspace.db'));
  drivers.push(driver);
  await driver.open();
  await migrate(driver, LOCAL_MIGRATIONS);
  let seq = 0;
  const clock = { nowIso: () => new Date(Date.UTC(2026, 4, 1, 8, 0, seq)).toISOString() };
  const ids = { newId: () => `id-${(seq += 1)}` };
  const files = diskFiles ? createNodeAttachmentFileStore(join(dir, 'attachments')) : createMemoryAttachmentFileStore();
  const operatorBinding = createSqliteOperatorBindingProvider(driver);
  const store = createSqliteSyncedWorkspaceStore(driver, { now: clock.nowIso, operatorBinding });
  if (accountId) {
    const boundAt = '2026-05-01T00:00:00.000Z';
    await driver.execute(
      `INSERT INTO sync_binding (id, state, library_id, account_id, instance_id, epoch, binding_generation,
         replica_id, bound_at, updated_at, read_only)
       VALUES (1, 'bound', 'lib-mobile', ?, 'inst-mobile', 1, 1, 'replica-mobile', ?, ?, 0)`,
      [accountId, boundAt, boundAt],
    );
  }
  const transport: AiTransport = {
    async send() {
      return { status: 200, bodyText: JSON.stringify({ choices: [{ message: { content: 'ok' } }] }) };
    },
  };
  const makeApp = () => createWorkspaceApp({
    store,
    clock,
    ids,
    secrets: memorySecrets(),
    transport,
    backup: createSqliteBackupPort(driver, clock.nowIso, files),
    files,
    operatorBinding,
  });
  const app = makeApp();
  const services = createLocalUiServices({ app, store });
  return { app, services, store, driver, makeApp, files };
}

describe('Android 本地共享 UI 服务适配器', () => {
  it('本地未绑定或绑定后离线不请求邀请；激活绑定会话后才发送一次鉴权 GET', async () => {
    const { services } = await setup();
    const send = vi.fn(async (_request: SyncTransportRequest) => ({
      status: 200,
      json: { plan_title: '环青海湖', role: 'admin', omitted_field: '不透传' },
    }));
    let binding: 'unbound' | 'active' | 'offline' = 'unbound';
    const capabilities = createCapabilityProfile('local', { remoteConnection: true, ownPlanSync: true });
    const getSnapshot = () => ({
      capabilities,
      manifest: null,
      session: {
        token: binding === 'unbound' ? 'local' : 'android-session',
        user: {
          id: 'traveler',
          display_name: '同行者',
          email: 'traveler@example.test',
          platform_role: 'user' as const,
          status: 'active' as const,
          created_at: '2026-01-01T00:00:00.000Z',
        },
      },
      bound: binding !== 'unbound',
      remoteActive: binding === 'active',
      error: null,
    });
    const remote = createRemoteOnlineServices({ transport: { send }, getSnapshot });
    const composed = composeOnlineServices(services, remote, () => getSnapshot().remoteActive);

    await expect(composed.members.previewInvitation('tok/123')).rejects.toMatchObject({ status: 503, code: 'OFFLINE' });
    expect(send).not.toHaveBeenCalled();

    binding = 'active';
    await expect(composed.members.previewInvitation('tok/123')).resolves.toEqual({ plan_title: '环青海湖', role: 'admin' });
    expect(send).toHaveBeenCalledExactlyOnceWith({
      method: 'GET',
      path: '/api/invitations/tok%2F123/preview',
      auth: 'session',
      headers: { Authorization: 'Bearer android-session' },
    });

    binding = 'offline';
    await expect(composed.members.previewInvitation('tok/123')).rejects.toMatchObject({ status: 503, code: 'OFFLINE' });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, 'route-owner'])('从路线创建独立的新计划和生效首版（账号：%s）', async (account) => {
    const { services, driver } = await setupSynced(account);
    const { id: sourceId } = await services.plans.createPlan({
      title: '原计划', origin: '上海', destinations: ['杭州'],
      date_from: '2026-05-01', date_to: '2026-05-02', travelers: 3,
      preferences: ['偏好'], accommodation_standard: '', member_roles: [], notes: '私人备注',
    });
    await services.itinerary.saveItineraryVersion({
      planId: sourceId, trip: tripV1('原路线'), source: 'manual',
    });
    await services.members.addAnonymousMember(sourceId, { displayName: '同行人' });
    const sourceMembers = await services.members.listMembers(sourceId);
    const source = await services.itinerary.getActiveItinerary(sourceId);
    const { id } = await services.plans.createFromRoute!({
      title: '  新计划  ', dateFrom: '2028-02-29',
      trip: buildReusableRoute(source!.trip, {
        title: '待复用路线', includeBudget: false, includeDescriptions: false,
      }),
    });

    expect(id).not.toBe(sourceId);
    expect(await services.plans.getPlan(id)).toMatchObject({
      title: '新计划', date_from: '2028-02-29', date_to: '2028-03-01', travelers: 1, notes: '', preferences: [],
    });
    const bundle = await services.itinerary.getItineraryBundle(id);
    expect(bundle.versions).toHaveLength(1);
    expect(bundle.activeDetail).toMatchObject({ plan_id: id, version_no: 1, is_active: true, trip: { title: '新计划' } });
    expect(bundle.activeDetail?.id).not.toBe(source!.id);
    expect(bundle.activeDetail?.derived_from_version_id).toBeUndefined();
    expect(bundle.activeDetail?.data.days.map((day) => day.date)).toEqual(['2028-02-29', '2028-03-01']);
    const firstStep = bundle.activeDetail?.trip.days[0]?.steps[0];
    expect(firstStep).toMatchObject({ do: '到达', move: { mode: 'rail' } });
    expect(bundle.activeDetail?.trip.places[firstStep!.place]?.name).toBe('西湖');
    expect(bundle.activeDetail?.data.budget_items).toEqual([]);
    const members = await services.members.listMembers(id);
    expect(members).toMatchObject([{ role: 'owner' }]);
    expect(sourceMembers.map((member) => member.id)).not.toContain(members[0]?.id);
    expect(await services.itinerary.getActiveItinerary(sourceId)).toEqual(source);
    expect(await services.plans.getPlan(sourceId)).toMatchObject({ travelers: 3, notes: '私人备注' });
    expect(await services.templates!.list()).toEqual([]);

    expect(await driver.query('SELECT plan_id FROM sync_shared_copies WHERE plan_id = ?', [id])).toEqual([]);
    expect(await driver.query('SELECT member_id, account_id FROM sync_member_links WHERE plan_id = ?', [id]))
      .toEqual(account ? [{ member_id: members[0]?.id, account_id: account }] : []);
    expect(await driver.query('SELECT op_id FROM sync_outbox WHERE plan_id = ?', [id]))
      .toHaveLength(account ? 1 : 0);
  });

  it('日期或首版校验失败时不残留计划、成员、版本、模板或同步写入', async () => {
    const { services, driver } = await setupSynced('route-owner');
    const trip = tripV1('待复用路线');
    await expect(services.plans.createFromRoute!({ title: '错误日期', dateFrom: '2026-02-29', trip }))
      .rejects.toMatchObject({ code: 'VALIDATION' });
    delete trip.days[0]?.night;
    await expect(services.plans.createFromRoute!({ title: '无效行程', dateFrom: '2026-05-01', trip }))
      .rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringContaining('night') });

    expect(await driver.query('SELECT id FROM plans')).toEqual([]);
    expect(await driver.query('SELECT member_id FROM plan_members')).toEqual([]);
    expect(await driver.query('SELECT plan_id FROM itinerary_versions')).toEqual([]);
    expect(await driver.query('SELECT plan_id FROM sync_member_links')).toEqual([]);
    expect(await driver.query('SELECT op_id FROM sync_outbox')).toEqual([]);
    expect(await services.templates!.list()).toEqual([]);
  });

  it('离线重开核对正文与附件字节，缺失、损坏和其他付款人的私有票据分别处理', async () => {
    const account = 'offline-reader';
    const { app, services, store, driver, files, makeApp } = await setupSynced(account, true);
    const { id: planId } = await services.plans.createPlan({
      title: '出发前核对', origin: '', destinations: [], travelers: 2, preferences: [],
      accommodation_standard: '', member_roles: [], notes: '',
    });
    expect(await services.offlineCheck!.checkPlan(planId)).toEqual({ version: null, attachments: [] });
    await services.itinerary.saveItineraryVersion({ planId, trip: tripV1('本机路线'), source: 'manual' });
    await services.members.addAnonymousMember(planId, { displayName: '小林' });
    const members = await services.members.listMembers(planId);
    const owner = members.find(m => m.role === 'owner')!;
    const participant = members.find(m => m.display_name === '小林')!;
    const bill = await services.expenses.createExpense(planId, {
      id: '', occurred_on: '2026-05-01', phase_auto: true, category: '餐饮', payment_method: '微信',
      payer_id: owner.id, amount: 26800, currency: 'CNY', unit_basis: 'per_group', split_mode: 'equal',
      participants: [owner.id, participant.id], shares: {},
    });
    const add = (fileName: string, expenseId?: string) => app.attachments.add({
      planId, fileName, bytes: new Uint8Array([3, 7]), ...(expenseId ? { expenseId } : {}),
    });
    await add('路线.pdf');
    await files.delete((await add('缺失.pdf')).id);
    await files.put((await add('损坏.pdf')).id, new Uint8Array([7, 3]));
    const privateReceipt = await add('私人收据.jpg', bill.id);
    await driver.close();
    await driver.open();
    const reopened = createLocalUiServices({ app: makeApp(), store });
    const check = () => reopened.offlineCheck!.checkPlan(planId);
    const result = await check();
    expect(result.version).toBe('版本 1');
    expect(result.attachments).toHaveLength(4);
    expect(result.attachments).toEqual(expect.arrayContaining([
      { name: '路线.pdf', readable: true }, { name: '缺失.pdf', readable: false },
      { name: '损坏.pdf', readable: false }, { name: '私人收据.jpg', readable: true },
    ]));
    await driver.execute('UPDATE sync_member_links SET member_id = ? WHERE plan_id = ? AND account_id = ?',
      [participant.id, planId, account]);
    const read = vi.spyOn(files, 'get');
    expect((await check()).attachments).toHaveLength(3);
    expect(read).not.toHaveBeenCalledWith(privateReceipt.id);
  });
  it('同名空间之间只替换已打开的目标库，切换后旧服务拒绝全量操作', async () => {
    const source = await setup('source');
    const target = await setup();
    let activeId: string | null = 'target';
    const ui = createLocalUiServices({
      app: target.app, store: target.store,
      openedSpace: { id: 'target', readActiveId: async () => activeId },
    });
    for (const [space, title] of [[source, '来源计划'], [target, '目标计划']] as const) {
      await space.app.workspace.rename('同名空间');
      await space.services.plans.createPlan({
        title, origin: '上海', destinations: ['杭州'], travelers: 1,
        preferences: [], accommodation_standard: '舒适', member_roles: [], notes: '',
      });
    }
    const { json } = await source.app.data.exportBackup();
    for (activeId of ['source', null]) {
      await expect(ui.data!.restoreBackup(json)).rejects.toThrow('当前空间已变化');
      await expect(ui.data!.clearAllData()).rejects.toThrow('当前空间已变化');
      await expect(ui.workspace!.deleteAllData()).rejects.toThrow('当前空间已变化');
      await expect(ui.data!.exportBackup()).rejects.toThrow('当前空间已变化');
    }
    expect(await ui.plans.listPlans()).toMatchObject([{ title: '目标计划' }]);
    activeId = 'target';
    await ui.data!.restoreBackup(json);
    expect(await ui.plans.listPlans()).toMatchObject([{ title: '来源计划' }]);
    await ui.data!.clearAllData();
    expect(await ui.plans.listPlans()).toEqual([]);
    expect(await source.services.plans.listPlans()).toMatchObject([{ title: '来源计划' }]);
  });

  it('回收站：删除后的计划可列出并恢复', async () => {
    const { services } = await setup();
    const created = await services.plans.createPlan({
      title: '待删除计划',
      origin: '上海',
      destinations: ['杭州'],
      travelers: 1,
      preferences: [],
      accommodation_standard: '舒适',
      member_roles: [],
      notes: '',
    });
    expect(await services.plans.listDeletedPlans()).toEqual([]);
    await services.plans.deletePlan(created.id);
    expect(await services.plans.listPlans()).toEqual([]);
    expect(await services.plans.listDeletedPlans()).toEqual([
      { id: created.id, title: '待删除计划', deleted_at: expect.any(String) },
    ]);
    await services.plans.restorePlan(created.id);
    expect(await services.plans.listDeletedPlans()).toEqual([]);
    expect((await services.plans.listPlans()).map((plan) => plan.id)).toEqual([created.id]);
  });

  it('计划与成员：创建、更新、列表摘要与匿名成员管理', async () => {
    const { services } = await setup();
    const created = await services.plans.createPlan({
      title: '成都四日',
      origin: '上海',
      destinations: ['成都', '乐山'],
      date_from: '2026-05-01',
      date_to: '2026-05-04',
      travelers: 2,
      preferences: ['美食', '人文'],
      accommodation_standard: '舒适',
      member_roles: [],
      notes: '慢节奏',
    });
    const plans = await services.plans.listPlans();
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ id: created.id, title: '成都四日', my_role: 'owner' });

    const detail = await services.plans.getPlan(created.id);
    expect(detail?.preferences).toEqual(['美食', '人文']);
    expect(detail?.owner_user_id).toBe('local-owner');
    const record = await services.plans.getPlanRecord(created.id);
    expect(record?.notes).toBe('慢节奏');
    expect(record?.owner_user_id).toBe('local-owner');

    await services.plans.updatePlan(created.id, { title: '成都乐山四日', preferences: ['美食'] });
    const updated = await services.plans.getPlan(created.id);
    expect(updated?.title).toBe('成都乐山四日');
    expect(updated?.preferences).toEqual(['美食']);

    const owner = (await services.members.listMembers(created.id))[0];
    expect(owner).toMatchObject({ role: 'owner', display_name: '我', user_id: 'local-owner' });

    await services.members.addAnonymousMember(created.id, { displayName: '小李', role: 'participant' });
    const members = await services.members.listMembers(created.id);
    const friend = members.find((member) => member.display_name === '小李');
    expect(friend).toMatchObject({ role: 'participant', status: 'active' });
    await services.members.updateAnonymousMember(created.id, friend!.id, { displayName: '李四', role: 'admin' });
    expect((await services.members.listMembers(created.id)).find((m) => m.id === friend!.id)).toMatchObject({
      display_name: '李四',
      role: 'admin',
    });
    await services.members.removeAnonymousMember(created.id, friend!.id);
    expect((await services.members.listMembers(created.id)).some((m) => m.id === friend!.id)).toBe(false);
  });

  it('更新计划时可显式清空日期与预算', async () => {
    const { services } = await setup();
    const created = await services.plans.createPlan({
      title: '可清空字段',
      origin: '上海',
      destinations: ['杭州'],
      date_from: '2026-06-01',
      date_to: '2026-06-03',
      travelers: 2,
      budget_min: 1000,
      budget_max: 2000,
      preferences: [],
      accommodation_standard: '',
      member_roles: [],
      notes: '',
    });
    await services.plans.updatePlan(created.id, {
      date_from: '',
      date_to: '',
      budget_min: undefined,
      budget_max: undefined,
    });
    const record = await services.plans.getPlanRecord(created.id);
    expect(record?.date_from).toBeUndefined();
    expect(record?.date_to).toBeUndefined();
    expect(record?.budget_min).toBeUndefined();
    expect(record?.budget_max).toBeUndefined();
  });

  it('行程版本、账单、结算与票据走核心规则', async () => {
    const { services, files, store, driver } = await setup();
    const { id: planId } = await services.plans.createPlan({
      title: '测试计划',
      origin: '',
      destinations: [],
      travelers: 2,
      preferences: [],
      accommodation_standard: '',
      member_roles: [],
      notes: '',
    });
    await services.members.addAnonymousMember(planId, { displayName: '小李' });
    const members = await services.members.listMembers(planId);
    const owner = members.find((m) => m.role === 'owner')!;
    const friend = members.find((m) => m.display_name === '小李')!;

    const trip = tripV1('成都四日');
    const saved = await services.itinerary.saveItineraryVersion({
      planId,
      trip,
      source: 'manual',
      note: '首版',
    });
    expect(saved.version_no).toBe(1);
    expect(saved.is_active).toBe(true);
    expect(saved.trip.v).toBe(1);
    expect(saved.data.title).toBe('成都四日');
    const bundle = await services.itinerary.getItineraryBundle(planId);
    expect(bundle.versions).toHaveLength(1);
    expect(bundle.activeDetail?.data.title).toBe('成都四日');
    expect(bundle.activeDetail?.trip.title).toBe('成都四日');
    const active = await services.itinerary.getActiveItinerary(planId);
    expect(active?.id).toBe(saved.id);

    const expense = await services.expenses.createExpense(planId, {
      id: '',
      occurred_on: '2026-05-01',
      phase_auto: true,
      category: '餐饮',
      payment_method: '微信',
      payer_id: owner.id,
      amount: 12000,
      currency: 'CNY',
      unit_basis: 'per_group',
      split_mode: 'equal',
      participants: [owner.id, friend.id],
      shares: {},
    });
    expect(expense.amount).toBe(12000);
    expect(expense.shares).toEqual({ [owner.id]: 6000, [friend.id]: 6000 });

    const listed = await services.expenses.listExpensesAll(planId);
    expect(listed).toHaveLength(1);
    const snapshot = await services.expenses.getSettlementSnapshot(planId);
    expect(snapshot).toEqual({
      complete: true,
      balances: [
        { member_id: owner.id, due: 6000, paid: 12000, net: 6000 },
        { member_id: friend.id, due: 6000, paid: 0, net: -6000 },
      ],
      transfers: [{ from: friend.id, to: owner.id, amount: 6000 }],
      balanced: true,
    });
    const balances = await services.expenses.getSettlementBalances(planId);
    expect(balances.find((b) => b.member_id === owner.id)?.net).toBe(6000);
    expect(balances.find((b) => b.member_id === friend.id)?.net).toBe(-6000);

    const record = (await store.expenses.findById(planId, expense.id))!;
    await store.expenses.update({ ...record, shares: { [owner.id]: 8000, [friend.id]: 6000 } });
    const diagnostic = await services.expenses.getSettlementSnapshot(planId);
    expect(diagnostic.balanced).toBe(false);
    expect(diagnostic.balances.find((item) => item.member_id === owner.id)?.net).toBe(4000);
    await expect(services.expenses.getSettlementBalances(planId)).rejects.toMatchObject({
      details: { reason: 'settlement_unbalanced' },
    });
    await driver.execute('UPDATE expenses SET sync_conflict = 1 WHERE id = ?', [expense.id]);
    await expect(services.expenses.getSettlementBalances(planId)).rejects.toMatchObject({
      details: { reason: 'settlement_incomplete' },
    });
    await driver.execute('UPDATE expenses SET sync_conflict = 0 WHERE id = ?', [expense.id]);
    const updated = await services.expenses.updateExpense(planId, expense.id, { amount: 20000, shares: {} });
    expect(updated.amount).toBe(20000);
    await services.expenses.deleteExpense(planId, expense.id);
    expect(await services.expenses.listExpensesAll(planId)).toHaveLength(0);
    await services.expenses.restoreExpense(planId, expense.id);
    expect(await services.expenses.listExpensesAll(planId)).toHaveLength(1);

    const file = new File([new Uint8Array([1, 2, 3])], 'receipt.png', { type: 'image/png' });
    const bytes = new Uint8Array([1, 2, 3]);
    Object.defineProperty(file, 'arrayBuffer', { value: async () => bytes.buffer });
    const [receipt] = await services.expenses.uploadReceipt(planId, expense.id, [file]);
    expect(receipt?.id).toBeTruthy();
    expect(files.size()).toBe(1);
    const withReceipt = (await services.expenses.listExpensesAll(planId))[0];
    expect(withReceipt?.receipts).toContain(receipt!.id);
    const blob = await services.expenses.downloadReceipt(receipt!.id, planId);
    expect(blob.size).toBe(3);
    await services.expenses.deleteReceipt(planId, expense.id, receipt!.id);
    expect(files.size()).toBe(0);
  });

  it('结算快照遵守 participant 本人范围，旧团队余额入口拒绝 participant', async () => {
    const accountId = 'acct-settlement-participant';
    const { services, driver } = await setupSynced(accountId);
    const { id: planId } = await services.plans.createPlan({
      title: '成员结算范围',
      origin: '',
      destinations: [],
      travelers: 2,
      preferences: [],
      accommodation_standard: '',
      member_roles: [],
      notes: '',
    });
    await services.members.addAnonymousMember(planId, { displayName: '小李' });
    const members = await services.members.listMembers(planId);
    const owner = members.find((member) => member.role === 'owner')!;
    const participant = members.find((member) => member.display_name === '小李')!;
    await driver.execute('DELETE FROM sync_member_links WHERE plan_id = ?', [planId]);
    await driver.execute(
      'INSERT INTO sync_member_links (plan_id, member_id, account_id) VALUES (?, ?, ?)',
      [planId, participant.id, accountId],
    );

    await services.expenses.createExpense(planId, {
      id: '',
      occurred_on: '2026-05-01',
      phase_auto: true,
      category: '餐饮',
      payment_method: '微信',
      payer_id: owner.id,
      amount: 12000,
      currency: 'CNY',
      unit_basis: 'per_group',
      split_mode: 'equal',
      participants: [owner.id, participant.id],
      shares: {},
    });

    const snapshot = await services.expenses.getSettlementSnapshot(planId);
    expect(snapshot).toEqual({
      complete: true,
      balances: [{ member_id: participant.id, due: 6000, paid: 0, net: -6000 }],
      transfers: [],
      balanced: true,
    });
    await expect(services.expenses.getSettlementBalances(planId)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('本地账单已提交但响应丢失时，重启后并发重试不会重复落账或入发件箱', async () => {
    const { services, store, driver, makeApp } = await setupSynced('acct-expense-retry');
    const plan = {
      title: '离线记账', origin: '', destinations: [], travelers: 1, preferences: [],
      accommodation_standard: '', member_roles: [], notes: '',
    };
    const { id: planId } = await services.plans.createPlan(plan);
    const [owner] = await services.members.listMembers(planId);
    const input: Expense = {
      id: '', occurred_on: '2026-05-01', phase_auto: true, category: '餐饮', payment_method: '微信',
      payer_id: owner!.id, amount: 12000, currency: 'CNY', unit_basis: 'per_group',
      split_mode: 'equal', participants: [owner!.id], shares: {},
    };
    const mutationId = 'expense-save-attempt';
    const readOutbox = () => driver.query('SELECT op_id FROM sync_outbox WHERE plan_id = ? ORDER BY op_id', [planId]);
    const before = await readOutbox();
    const transaction = driver.transaction.bind(driver);
    vi.spyOn(driver, 'transaction').mockImplementationOnce(async (work) => {
      await transaction(work);
      throw new Error('本地提交响应丢失');
    });
    await expect(services.expenses.createExpense(planId, input, mutationId)).rejects.toThrow('本地提交响应丢失');
    const [saved] = await services.expenses.listExpensesAll(planId);
    expect(saved).toMatchObject({ amount: 12000, shares: { [owner!.id]: 12000 } });
    const revision = (await store.plans.findById(planId))?.revision;
    const outbox = await readOutbox();
    expect(outbox).toHaveLength(before.length + 1);

    await driver.close();
    await driver.open();
    const reopened = createLocalUiServices({ app: makeApp(), store });
    const retried = await Promise.all([
      reopened.expenses.createExpense(planId, input, mutationId),
      reopened.expenses.createExpense(planId, input, mutationId),
    ]);
    expect(retried).toEqual([saved, saved]);
    expect(await reopened.expenses.listExpensesAll(planId)).toEqual([saved]);
    expect((await store.plans.findById(planId))?.revision).toBe(revision);
    expect(await readOutbox()).toEqual(outbox);

    const [another, concurrent] = await Promise.all([
      reopened.expenses.createExpense(planId, input, 'another-expense-save-attempt'),
      reopened.expenses.createExpense(planId, input, 'another-expense-save-attempt'),
    ]);
    expect(concurrent).toEqual(another);
    expect(another.id).not.toBe(saved!.id);
    expect(await reopened.expenses.listExpensesAll(planId)).toHaveLength(2);
    const { id: anotherPlanId } = await reopened.plans.createPlan({ ...plan, title: '另一计划' });
    const [anotherOwner] = await reopened.members.listMembers(anotherPlanId);
    const otherPlanExpense = await reopened.expenses.createExpense(anotherPlanId, {
      ...input, payer_id: anotherOwner!.id, participants: [anotherOwner!.id],
    }, mutationId);
    expect(otherPlanExpense.id).not.toBe(saved!.id);
  });

  it('草稿：导入草稿创建、查看差异、采纳与放弃', async () => {
    const { services } = await setup();
    const { id: planId } = await services.plans.createPlan({
      title: '草稿测试',
      origin: '',
      destinations: [],
      travelers: 1,
      preferences: [],
      accommodation_standard: '',
      member_roles: [],
      notes: '',
    });
    const v1 = await services.itinerary.saveItineraryVersion({
      planId,
      trip: tripV1('旧标题'),
      source: 'manual',
    });
    const created = await services.drafts.createDraft(planId, {
      trip: tripV1('新标题'),
      source_channel: 'manual',
      base_version_id: v1.id,
      issues: [
        { severity: 'warn', code: 'X', path: 'days[0]', message: '提示' },
        { severity: 'warn', code: 'TRIP_PLACE_UNRESOLVED', path: 'places.spot', message: '地点未定位' },
        { severity: 'warn', code: 'TRIP_PLACE_APPROXIMATE', path: 'places.stay', message: '坐标来自近似匹配' },
      ],
      ai_reply: '  第二天改为慢游  ',
    });
    expect(created.base_version_id).toBe(v1.id);
    expect(created.base_version_no).toBe(1);
    expect(created.status).toBe('pending');
    expect(created.conflict).toBeNull();

    const view = await services.drafts.getDraft(created.id);
    expect(view.trip.title).toBe('新标题');
    expect(view.payload.title).toBe('新标题');
    expect(view.issues.some((issue) => issue.code === 'X')).toBe(true);
    expect(view.issues.some((issue) => issue.code === 'TRIP_PLACE_UNRESOLVED')).toBe(true);
    expect(view.issues.some((issue) => issue.code === 'TRIP_PLACE_APPROXIMATE')).toBe(true);
    // 留意项条数只统计非坐标解析类提示，列表摘要与详情口径一致。
    expect(created.issues_count).toBe(1);
    expect(view.issues_count).toBe(1);
    const listed = await services.drafts.listDrafts(planId, 'all');
    expect(listed.find((item) => item.id === created.id)?.issues_count).toBe(1);
    expect(view.diff).not.toBeNull();
    expect(view.ai_reply).toBe('第二天改为慢游');

    const adopted = await services.drafts.adoptDraft(created.id);
    expect(adopted.draft.status).toBe('adopted');
    expect(adopted.draft.adopted_version_id).toBe(adopted.version.id);
    expect(adopted.version.version_no).toBe(2);
    expect(adopted.version.data.title).toBe('新标题');
    expect(adopted.version.trip.title).toBe('新标题');

    const second = await services.drafts.createDraft(planId, {
      trip: tripV1('要放弃的'),
      source_channel: 'ai_mcp',
      base_version_id: adopted.version.id,
    });
    expect(second.base_version_id).toBe(adopted.version.id);
    expect(second.base_version_no).toBe(2);
    const discarded = await services.drafts.discardDraft(second.id);
    expect(discarded.status).toBe('discarded');
  });

  it('草稿视图读取当前生效快照：当前行程更新后识别与基准版本的冲突', async () => {
    const { services } = await setup();
    const { id: planId } = await services.plans.createPlan({
      title: '生效快照',
      origin: '',
      destinations: [],
      travelers: 1,
      preferences: [],
      accommodation_standard: '',
      member_roles: [],
      notes: '',
    });
    const v1 = await services.itinerary.saveItineraryVersion({
      planId,
      trip: tripV1('基准版'),
      source: 'manual',
    });
    const draft = await services.drafts.createDraft(planId, {
      trip: tripV1('草稿版'),
      source_channel: 'manual',
      base_version_id: v1.id,
    });
    expect(draft.conflict).toBeNull();

    const v2 = await services.itinerary.saveItineraryVersion({
      planId,
      trip: tripV1('当前版'),
      source: 'manual',
      mode: 'snapshot',
    });
    expect(v2.is_active).toBe(true);
    expect(v2.id).not.toBe(v1.id);
    // 编号版本列表不包含当前生效快照，草稿视图必须通过生效快照接口定位当前内容。
    const versionList = await services.itinerary.listVersions(planId);
    expect(versionList.some((version) => version.is_active)).toBe(false);

    const viewed = await services.drafts.getDraft(draft.id);
    expect(viewed.conflict).toEqual({
      base_version_id: v1.id,
      current_version_id: v2.id,
      base_version_no: 1,
      current_version_no: 0,
    });
    expect(viewed.conflict_diff).not.toBeNull();
  });

  it('已绑定空间新建计划后立即读取资料与成员：owner 已关联当前账号', async () => {
    const ACCOUNT_ID = 'acct-mobile-owner';
    const { services } = await setupSynced(ACCOUNT_ID);
    const { id: planId } = await services.plans.createPlan({
      title: '刚建好的计划',
      origin: '',
      destinations: [],
      travelers: 1,
      preferences: [],
      accommodation_standard: '',
      member_roles: [],
      notes: '',
    });
    const detail = await services.plans.getPlan(planId);
    expect(detail?.title).toBe('刚建好的计划');
    const members = await services.members.listMembers(planId);
    const owner = members.find((member) => member.role === 'owner');
    expect(owner).toMatchObject({ user_id: ACCOUNT_ID, is_anonymous: false, status: 'active' });
  });

  it('同步写入桥：草稿采纳与模板实例化在事务内校验权限不重入驱动队列', async () => {
    const { app, services } = await setupSynced();
    const { id: planId } = await services.plans.createPlan({
      title: '串行驱动测试',
      origin: '',
      destinations: [],
      travelers: 1,
      preferences: [],
      accommodation_standard: '',
      member_roles: [],
      notes: '',
    });
    const v1 = await services.itinerary.saveItineraryVersion({
      planId,
      trip: tripV1('旧版本'),
      source: 'manual',
    });
    const draft = await services.drafts.createDraft(planId, {
      trip: tripV1('草稿版本'),
      source_channel: 'manual',
      base_version_id: v1.id,
    });
    const adopted = await services.drafts.adoptDraft(draft.id);
    expect(adopted.version.version_no).toBe(2);
    expect(adopted.version.data.title).toBe('草稿版本');

    const template = await app.templates.createFromTrip('模板一', tripV1('模板版本'));
    const instantiated = await app.templates.instantiate(template.id, '从模板新建');
    expect(instantiated.plan.title).toBe('从模板新建');
    expect(instantiated.version.versionNo).toBe(1);
  });

  it('AI 配置映射与本地能力桩', async () => {
    const { services } = await setup();
    expect(await services.ai.getMyAiConfigs()).toEqual([]);
    const created = await services.ai.createMyAiConfig({
      protocol: 'openai_chat',
      base_url: 'https://example.com/v1',
      model: 'test-model',
      api_key: 'sk-test-1234',
    });
    expect(created.configured).toBe(true);
    expect(created.has_key).toBe(true);
    expect(created.enabled).toBe(false);
    const enabled = await services.ai.enableMyAiConfig(created.id);
    expect(enabled.enabled).toBe(true);
    const options = await services.ai.getGenerationOptions();
    expect(options).toMatchObject({
      personal_configured: true,
      personal_model: 'test-model',
      platform_available: false,
      default_source: 'personal',
      max_days: 30,
      max_extra_requirements: 2000,
    });
    expect((await services.ai.getChannels()).mcp.enabled).toBe(false);
    expect((await services.mcp.getMcpAccess()).enabled).toBe(false);
    await services.ai.deleteMyAiConfig(created.id);
    expect(await services.ai.getMyAiConfigs()).toEqual([]);

    await expect(services.members.inviteMember('p', 'participant')).rejects.toThrow('未连接服务端');
  });

  it('共享计划本地副本在计划详情中标记 sync_bound，离线匿名写入仍可用', async () => {
    const { app, store } = await setup();
    const created = await app.plans.create({
      title: '共享计划副本',
      origin: '上海',
      destinations: ['杭州'],
      travelers: 2,
      preferences: {},
    });
    const sync = {
      readStatus: async () => ({
        binding: 'unbound',
        sharedPlanIds: [created.id],
      }),
    } as unknown as Parameters<typeof createLocalUiServices>[0]['sync'];
    const services = createLocalUiServices({ app, store, sync });
    expect((await services.plans.getPlan(created.id))?.sync_bound).toBe(true);
    expect((await services.plans.getPlan(created.id))?.owner_user_id).toBeTruthy();
    expect((await services.plans.getPlanRecord(created.id))?.sync_bound).toBe(true);
    expect((await services.plans.getPlanRecord(created.id))?.owner_user_id).toBe(
      (await services.plans.getPlan(created.id))?.owner_user_id,
    );

    await services.members.addAnonymousMember(created.id, { displayName: '匿名同行', role: 'participant' });
    const members = await services.members.listMembers(created.id);
    expect(members.some((member) => member.is_anonymous && member.display_name === '匿名同行')).toBe(true);
  });
});
