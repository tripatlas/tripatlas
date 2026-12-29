import { describe, expect, it } from 'vitest';

import type {
  AttachmentMeta,
  ExpenseInput,
  ExpenseRecord,
  ItineraryVersionDetail,
  MemberView,
  Phase,
  Plan,
} from '../../src/domain/types.js';
import type { AttachmentFileStore } from '../../src/ports/attachments.js';
import { createAttachmentService } from '../../src/services/attachmentService.js';
import { createExpenseService } from '../../src/services/expenseService.js';
import { createItineraryService } from '../../src/services/itineraryService.js';
import { createMemberService } from '../../src/services/memberService.js';
import type { WorkspaceOperatorBinding } from '../../src/services/operatorContext.js';
import { createPlanService } from '../../src/services/planService.js';
import { loadReferenceTrip } from '../helpers/fixture.js';
import { createMemoryWorkspaceStore } from '../helpers/memoryWorkspaceStore.js';

const NOW = '2026-05-01T08:00:00.000Z';
const LATER = '2026-05-02T00:00:00.000Z';

function seedStore() {
  const store = createMemoryWorkspaceStore();
  const plan: Plan = {
    id: 'p1',
    title: '测试计划',
    origin: '上海',
    destinations: ['成都'],
    travelers: 3,
    preferences: {},
    owner_user_id: 'local-owner',
    created_at: NOW,
    updated_at: NOW,
    revision: 0,
  };
  const memberBase = {
    planId: 'p1',
    contactType: 'none' as const,
    joinedAt: NOW,
    status: 'active' as const,
  };
  const members: MemberView[] = [
    { ...memberBase, id: 'm-owner', userId: 'local-owner', displayName: '拥有者', role: 'owner', seq: 1 },
    { ...memberBase, id: 'm-admin', displayName: '管理员', role: 'admin', seq: 2 },
    { ...memberBase, id: 'm-part', displayName: '参与甲', role: 'participant', seq: 3 },
    { ...memberBase, id: 'm-other', displayName: '参与乙', role: 'participant', seq: 4 },
  ];
  const makeExpense = (id: string, payerId: string): ExpenseRecord => ({
    id,
    planId: 'p1',
    occurred_on: '2026-05-01',
    phase_auto: false,
    category: '餐饮',
    payment_method: '微信',
    payer_id: payerId,
    amount: 10000,
    amount_cny: 10000,
    currency: 'CNY',
    unit_basis: 'per_group',
    split_mode: 'equal',
    participants: ['m-owner', 'm-part'],
    shares: { 'm-owner': 5000, 'm-part': 5000 },
    receipts: [],
    createdAt: NOW,
    updatedAt: NOW,
    revision: 0,
  });
  const attachments: AttachmentMeta[] = [
    {
      id: 'att-owner',
      planId: 'p1',
      expenseId: 'e-owner',
      fileName: 'owner.jpg',
      mimeType: 'image/jpeg',
      byteSize: 3,
      createdAt: NOW,
    },
    {
      id: 'att-part',
      planId: 'p1',
      expenseId: 'e-part',
      fileName: 'part.jpg',
      mimeType: 'image/jpeg',
      byteSize: 3,
      createdAt: NOW,
    },
  ];
  const makeVersion = (id: string, versionNo: number, isActive: boolean): ItineraryVersionDetail => {
    const trip = loadReferenceTrip();
    const tripV1: ItineraryVersionDetail['trip'] = {
      v: 1,
      title: '测试行程',
      places: { westlake: { name: '西湖', type: 'spot', city: '杭州' } },
      days: [{ title: '第一天', steps: [{ id: 'd1-1', place: 'westlake', do: '游览西湖' }] }],
    };
    return {
      id,
      planId: 'p1',
      versionNo,
      source: 'manual',
      fingerprint: `fp-${id}`,
      contractVersion: trip.contract_version,
      rendererVersion: trip.renderer_version,
      isActive,
      createdAt: NOW,
      title: trip.title,
      dayCount: trip.days.length,
      trip: tripV1,
      data: trip,
      phases: [],
    };
  };

  async function seed(): Promise<void> {
    await store.plans.insert(plan);
    for (const member of members) await store.members.insert(member);
    await store.expenses.insert(makeExpense('e-owner', 'm-owner'));
    await store.expenses.insert(makeExpense('e-part', 'm-part'));
    for (const meta of attachments) await store.attachments.insert(meta);
    await store.itinerary.insert(makeVersion('v1', 1, true));
    await store.itinerary.insert(makeVersion('v2', 2, false));
  }

  return { store, plan, seed };
}

function memoryFiles(): AttachmentFileStore {
  const files = new Map<string, Uint8Array>();
  return {
    async put(id, bytes) {
      files.set(id, bytes);
    },
    async get(id) {
      return files.get(id) ?? null;
    },
    async delete(id) {
      files.delete(id);
    },
    async listIds() {
      return [...files.keys()];
    },
  };
}

async function setup() {
  const { store, plan, seed } = seedStore();
  await seed();
  let binding: WorkspaceOperatorBinding = {
    state: 'bound',
    accountId: 'acct-m-owner',
    memberIdByPlan: { p1: 'm-owner' },
  };
  const bind = (memberId: string): void => {
    binding = { state: 'bound', accountId: `acct-${memberId}`, memberIdByPlan: { p1: memberId } };
  };
  const clock = { nowIso: () => LATER };
  const ids = { newId: () => 'generated-id' };
  const operatorBinding = () => binding;
  const plans = createPlanService({ store, clock, ids, operatorBinding, ownerDisplayName: '拥有者' });
  const expenses = createExpenseService({ store, clock, ids, operatorBinding });
  const members = createMemberService({ store, clock, ids, operatorBinding });
  const files = memoryFiles();
  const attachments = createAttachmentService({ store, clock, ids, files, operatorBinding });
  const itinerary = createItineraryService({ store, clock, ids });
  return { store, plan, bind, plans, expenses, members, attachments, files, itinerary };
}

describe('core 服务账单 self 作用域授权', () => {
  it('participant 只能编辑、删除、恢复自己付款的账单', async () => {
    const { store, bind, expenses } = await setup();
    bind('m-owner');
    await expenses.delete('p1', 'e-owner');

    bind('m-part');
    await expect(expenses.update('p1', 'e-owner', { note: '越权修改' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      details: { reason: 'not_own_expense', action: 'expense:update' },
    });
    await expect(expenses.delete('p1', 'e-owner')).rejects.toMatchObject({
      code: 'FORBIDDEN',
      details: { reason: 'not_own_expense', action: 'expense:delete' },
    });
    await expect(expenses.restore('p1', 'e-owner')).rejects.toMatchObject({
      code: 'FORBIDDEN',
      details: { reason: 'not_own_expense', action: 'expense:delete' },
    });
    expect((await store.expenses.findById('p1', 'e-owner'))?.deletedAt).toBe(LATER);
    expect((await store.expenses.findById('p1', 'e-owner'))?.note).toBeUndefined();

    const updated = await expenses.update('p1', 'e-part', { note: '自己的修改' });
    expect(updated.note).toBe('自己的修改');
    await expenses.delete('p1', 'e-part');
    expect((await store.expenses.findById('p1', 'e-part'))?.deletedAt).toBe(LATER);
    const restored = await expenses.restore('p1', 'e-part');
    expect(restored.deletedAt).toBeUndefined();
  });

  it('admin/owner 可操作他人付款的账单', async () => {
    const { bind, expenses } = await setup();
    bind('m-admin');
    const updated = await expenses.update('p1', 'e-part', { note: '管理员修改' });
    expect(updated.note).toBe('管理员修改');
    await expenses.delete('p1', 'e-part');
    const restored = await expenses.restore('p1', 'e-part');
    expect(restored.deletedAt).toBeUndefined();
  });
});
describe('core 服务附件移除归属校验', () => {
  it('participant 不能移除他人付款账单的附件，可移除自己付款账单的附件', async () => {
    const { store, bind, attachments } = await setup();
    bind('m-part');
    await expect(attachments.remove('att-owner')).rejects.toMatchObject({
      code: 'FORBIDDEN',
      details: { reason: 'not_own_expense', action: 'attachment:remove' },
    });
    expect(await store.attachments.findById('att-owner')).toBeDefined();

    await attachments.remove('att-part');
    expect(await store.attachments.findById('att-part')).toBeUndefined();
  });

  it('admin 可移除任意成员付款账单的附件', async () => {
    const { store, bind, attachments } = await setup();
    bind('m-admin');
    await attachments.remove('att-owner');
    expect(await store.attachments.findById('att-owner')).toBeUndefined();
  });
});

describe('core 服务软删除计划保护', () => {
  it('已删除计划拒绝账单编辑、删除与恢复', async () => {
    const { store, plan, bind, expenses } = await setup();
    bind('m-owner');
    await store.plans.update({ ...plan, deleted_at: LATER });

    await expect(expenses.update('p1', 'e-owner', { note: '改' })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    await expect(expenses.delete('p1', 'e-owner')).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(expenses.restore('p1', 'e-owner')).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await store.expenses.findById('p1', 'e-owner'))?.deletedAt).toBeUndefined();
    expect((await store.expenses.findById('p1', 'e-owner'))?.note).toBeUndefined();
  });

  it('已删除计划拒绝成员修改与移除', async () => {
    const { store, plan, bind, members } = await setup();
    bind('m-owner');
    await store.plans.update({ ...plan, deleted_at: LATER });

    await expect(members.update('p1', 'm-other', { displayName: '改名' })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    await expect(members.remove('p1', 'm-other')).rejects.toMatchObject({ code: 'CONFLICT' });
    const other = await store.members.findById('p1', 'm-other');
    expect(other?.displayName).toBe('参与乙');
    expect(other?.status).toBe('active');
  });

  it('已删除计划拒绝删除行程版本', async () => {
    const { store, plan, itinerary } = await setup();
    await store.plans.update({ ...plan, deleted_at: LATER });

    await expect(itinerary.deleteVersion('p1', 'v2')).rejects.toMatchObject({ code: 'CONFLICT' });
    const v2 = await store.itinerary.findById('p1', 'v2');
    expect(v2?.deletedAt).toBeUndefined();
  });
});

describe('core 服务多币种账单口径', () => {
  const usdExpense: ExpenseInput = {
    occurred_on: '2026-05-01',
    category: '餐饮',
    payment_method: '微信',
    payer_id: 'm-owner',
    amount: 10000,
    currency: 'USD',
    fx_rate: 7.2,
    unit_basis: 'per_group',
    split_mode: 'equal',
    participants: ['m-owner', 'm-part'],
  };

  it('非 CNY 账单按人民币金额生成份额，结算与人均统计平衡', async () => {
    const { bind, expenses } = await setup();
    bind('m-owner');
    const created = await expenses.create('p1', usdExpense);
    expect(created.amount).toBe(10000);
    expect(created.amount_cny).toBe(72000);
    expect(created.currency).toBe('USD');
    expect(created.fx_rate).toBe(7.2);
    expect(created.shares).toEqual({ 'm-owner': 36000, 'm-part': 36000 });
    expect(Object.values(created.shares).reduce((sum, value) => sum + value, 0)).toBe(created.amount_cny);

    const view = await expenses.settlement('p1');
    expect(view.total_cents).toBe(92000);
    expect(view.settlement.balanced).toBe(true);
    expect(view.settlement.net['m-owner']).toBe(36000);
    expect(view.settlement.net['m-part']).toBe(-36000);
    expect(view.settlement.transfers).toContainEqual({ from: 'm-part', to: 'm-owner', amount: 36000 });
    expect(view.personal.team_total).toBe(92000);
    expect(view.personal.share_total).toBe(92000);
    expect(view.personal.same).toBe(true);
  });

  it('仅修改汇率时按人民币权重重新换算份额，切回 CNY 按人民币金额重算', async () => {
    const { bind, expenses } = await setup();
    bind('m-owner');
    const created = await expenses.create('p1', usdExpense);
    const updated = await expenses.update('p1', created.id, { fx_rate: 7 });
    expect(updated.amount_cny).toBe(70000);
    expect(updated.fx_rate).toBe(7);
    expect(updated.shares).toEqual({ 'm-owner': 35000, 'm-part': 35000 });

    const cny = await expenses.update('p1', created.id, { currency: 'CNY', fx_rate: 7 });
    expect(cny.currency).toBe('CNY');
    expect(cny.amount_cny).toBe(10000);
    expect(cny.shares).toEqual({ 'm-owner': 5000, 'm-part': 5000 });
    expect(cny.fx_rate).toBeUndefined();
  });

  it('外币按金额分摊时把原币份额换算为人民币分', async () => {
    const { bind, expenses } = await setup();
    bind('m-owner');
    const created = await expenses.create('p1', {
      ...usdExpense,
      category: '餐饮',
      payment_method: '现金',
      split_mode: 'by_amount',
      shares: { 'm-owner': 6000, 'm-part': 4000 },
    });
    expect(created.amount_cny).toBe(72000);
    expect(created.shares).toEqual({ 'm-owner': 43200, 'm-part': 28800 });
  });

  it('CNY 账单强制忽略传入汇率', async () => {
    const { bind, expenses } = await setup();
    bind('m-owner');
    const created = await expenses.create('p1', { ...usdExpense, currency: 'CNY' });
    expect(created.currency).toBe('CNY');
    expect(created.fx_rate).toBeUndefined();
    expect(created.amount_cny).toBe(10000);
    expect(created.shares).toEqual({ 'm-owner': 5000, 'm-part': 5000 });
  });
});

describe('core 服务结算快照授权与金额校验', () => {
  it('participant 的列表与计划摘要只含本人付款或参与的明细，结算仍使用全量账单', async () => {
    const { store, bind, plans, expenses } = await setup();
    bind('m-owner');
    const ownerExpense = (await store.expenses.findById('p1', 'e-owner'))!;
    const unrelated = { ...ownerExpense, id: 'e-unrelated', participants: ['m-owner'], shares: { 'm-part': 10000 } };
    await store.expenses.insert(unrelated);
    await store.expenses.insert({
      ...ownerExpense,
      id: 'e-zero-share',
      currency: 'USD',
      amount: 100,
      amount_cny: 800,
      fx_rate: 8,
      split_mode: 'by_amount',
      shares: { 'm-owner': 800, 'm-part': 0 },
    });
    await store.expenses.insert({ ...ownerExpense, id: 'e-deleted', deletedAt: LATER });
    const payerOnly = await expenses.create('p1', {
      occurred_on: '2026-05-01',
      category: '购物',
      payment_method: '微信',
      payer_id: 'm-part',
      amount: 3000,
      currency: 'CNY',
      unit_basis: 'per_group',
      split_mode: 'exclude_all',
      participants: [],
    });

    bind('m-part');
    const visible = await expenses.list('p1');
    expect(visible.map((expense) => expense.id).sort()).toEqual(['e-owner', 'e-part', 'e-zero-share', payerOnly.id]);
    expect(visible.some((expense) => expense.id === unrelated.id)).toBe(false);

    const snapshot = await expenses.settlementSnapshot('p1');
    expect(snapshot).toEqual({
      complete: true,
      balances: [{ member_id: 'm-part', due: 20000, paid: 10000, net: -10000 }],
      transfers: [],
      balanced: true,
    });

    for (const [memberId, role, total] of [
      ['m-part', 'participant', 23800],
      ['m-other', 'participant', 0],
      ['m-owner', 'owner', 33800],
      ['m-admin', 'admin', 33800],
    ] as const) {
      bind(memberId);
      const expected = { id: 'p1', my_role: role, expense_total_cents: total };
      expect(await plans.list()).toMatchObject([expected]);
      expect(await plans.getSummary('p1')).toMatchObject(expected);
    }
  });

  it('participant 仅获本人余额、无转账，但 balanced 反映整个结算', async () => {
    const { store, bind, expenses } = await setup();
    const first = (await store.expenses.findById('p1', 'e-owner'))!;
    await store.expenses.update({ ...first, shares: { 'm-owner': 4000, 'm-part': 5000 } });
    const second = (await store.expenses.findById('p1', 'e-part'))!;
    await store.expenses.update({ ...second, shares: { 'm-owner': 6000, 'm-part': 5000 } });
    bind('m-part');

    const snapshot = await expenses.settlementSnapshot('p1');
    expect(snapshot.balances).toEqual([
      { member_id: 'm-part', due: 10000, paid: 10000, net: 0 },
    ]);
    expect(snapshot.transfers).toEqual([]);
    expect(snapshot.balanced).toBe(false);
  });

  it('owner/admin 获全员余额及正常转账建议', async () => {
    const { store, bind, expenses } = await setup();
    const second = (await store.expenses.findById('p1', 'e-part'))!;
    await store.expenses.update({ ...second, payer_id: 'm-owner' });
    const expectedBalances = [
      { member_id: 'm-owner', due: 10000, paid: 20000, net: 10000 },
      { member_id: 'm-admin', due: 0, paid: 0, net: 0 },
      { member_id: 'm-part', due: 10000, paid: 0, net: -10000 },
      { member_id: 'm-other', due: 0, paid: 0, net: 0 },
    ];

    for (const roleMember of ['m-owner', 'm-admin']) {
      bind(roleMember);
      expect(await expenses.settlementSnapshot('p1')).toEqual({
        complete: true,
        balances: expectedBalances,
        transfers: [{ from: 'm-part', to: 'm-owner', amount: 10000 }],
        balanced: true,
      });
    }
  });

  it('team snapshot 保留 active 成员并补齐非 active 的历史结算成员，participant 仍仅本人', async () => {
    const { store, bind, expenses } = await setup();
    await store.members.insert({
      planId: 'p1',
      id: 'm-former',
      displayName: '已退出成员',
      role: 'participant',
      contactType: 'none',
      joinedAt: NOW,
      status: 'left',
      seq: 5,
    });
    const expense = (await store.expenses.findById('p1', 'e-owner'))!;
    await store.expenses.update({
      ...expense,
      shares: { 'm-owner': 2000, 'm-part': 5000, 'm-former': 3000 },
    });

    bind('m-owner');
    expect(await expenses.settlementSnapshot('p1')).toEqual({
      complete: true,
      balances: [
        { member_id: 'm-owner', due: 7000, paid: 10000, net: 3000 },
        { member_id: 'm-admin', due: 0, paid: 0, net: 0 },
        { member_id: 'm-part', due: 10000, paid: 10000, net: 0 },
        { member_id: 'm-other', due: 0, paid: 0, net: 0 },
        { member_id: 'm-former', due: 3000, paid: 0, net: -3000 },
      ],
      transfers: [{ from: 'm-former', to: 'm-owner', amount: 3000 }],
      balanced: true,
    });

    bind('m-part');
    expect(await expenses.settlementSnapshot('p1')).toEqual({
      complete: true,
      balances: [{ member_id: 'm-part', due: 10000, paid: 10000, net: 0 }],
      transfers: [],
      balanced: true,
    });
  });

  it('个人支出保留在全账本 total，不混入共同支出金额；删除恢复更新快照', async () => {
    const { store, bind, expenses } = await setup();
    const secondExpense = (await store.expenses.findById('p1', 'e-part'))!;
    await store.expenses.update({ ...secondExpense, payer_id: 'm-owner' });
    bind('m-owner');
    await expenses.create('p1', {
      occurred_on: '2026-05-01',
      category: '购物',
      payment_method: '微信',
      payer_id: 'm-owner',
      amount: 7000,
      currency: 'CNY',
      unit_basis: 'per_group',
      split_mode: 'exclude_all',
      participants: [],
    });

    const withPersonal = await expenses.settlement('p1');
    expect(withPersonal.complete).toBe(true);
    expect(withPersonal.total_cents).toBe(27000);
    expect(withPersonal.settlement_total_cents).toBe(20000);
    expect(withPersonal.settlement.paid).toEqual({ 'm-owner': 20000 });
    expect(Object.values(withPersonal.settlement.due).reduce((sum, value) => sum + value, 0)).toBe(20000);
    expect(withPersonal.personal.team_total).toBe(27000);
    expect(withPersonal.personal.share_total).toBe(20000);

    await expenses.update('p1', 'e-owner', { amount: 12000, shares: {} });
    expect(await expenses.settlementSnapshot('p1')).toEqual({
      complete: true,
      balances: [
        { member_id: 'm-owner', due: 11000, paid: 22000, net: 11000 },
        { member_id: 'm-admin', due: 0, paid: 0, net: 0 },
        { member_id: 'm-part', due: 11000, paid: 0, net: -11000 },
        { member_id: 'm-other', due: 0, paid: 0, net: 0 },
      ],
      transfers: [{ from: 'm-part', to: 'm-owner', amount: 11000 }],
      balanced: true,
    });
    await expenses.delete('p1', 'e-owner');
    const afterDelete = await expenses.settlementSnapshot('p1');
    expect(afterDelete.balances).toEqual([
      { member_id: 'm-owner', due: 5000, paid: 10000, net: 5000 },
      { member_id: 'm-admin', due: 0, paid: 0, net: 0 },
      { member_id: 'm-part', due: 5000, paid: 0, net: -5000 },
      { member_id: 'm-other', due: 0, paid: 0, net: 0 },
    ]);
    expect(afterDelete.transfers).toEqual([{ from: 'm-part', to: 'm-owner', amount: 5000 }]);
    expect(afterDelete.balanced).toBe(true);
    await expenses.restore('p1', 'e-owner');
    expect(await expenses.settlementSnapshot('p1')).toEqual({
      complete: true,
      balances: [
        { member_id: 'm-owner', due: 11000, paid: 22000, net: 11000 },
        { member_id: 'm-admin', due: 0, paid: 0, net: 0 },
        { member_id: 'm-part', due: 11000, paid: 0, net: -11000 },
        { member_id: 'm-other', due: 0, paid: 0, net: 0 },
      ],
      transfers: [{ from: 'm-part', to: 'm-owner', amount: 11000 }],
      balanced: true,
    });
  });

  it('逐笔异常即使总净额可抵消也标为未对平', async () => {
    const { store, bind, expenses } = await setup();
    bind('m-owner');
    const source = (await store.expenses.findById('p1', 'e-owner'))!;
    await store.expenses.update({ ...source, shares: { 'm-owner': 4000, 'm-part': 5000 } });
    const second = (await store.expenses.findById('p1', 'e-part'))!;
    await store.expenses.update({ ...second, shares: { 'm-owner': 6000, 'm-part': 5000 } });

    const snapshot = await expenses.settlementSnapshot('p1');
    expect(snapshot.balances).toEqual([
      { member_id: 'm-owner', due: 10000, paid: 10000, net: 0 },
      { member_id: 'm-admin', due: 0, paid: 0, net: 0 },
      { member_id: 'm-part', due: 10000, paid: 10000, net: 0 },
      { member_id: 'm-other', due: 0, paid: 0, net: 0 },
    ]);
    expect(snapshot.transfers).toEqual([]);
    expect(snapshot.balanced).toBe(false);
    expect(snapshot.complete).toBe(true);
  });

  it('participant 没有 settlement:view，拒绝全量 settlement 旧入口', async () => {
    const { bind, expenses } = await setup();
    bind('m-part');
    await expect(expenses.settlement('p1')).rejects.toMatchObject({
      code: 'FORBIDDEN',
      details: { capability: 'settlement:view', actual_role: 'participant' },
    });
  });
});

describe('core 服务账单更新清空可空字段', () => {
  const usdInput: ExpenseInput = {
    occurred_on: '2026-05-01',
    category: '餐饮',
    payment_method: '微信',
    payer_id: 'm-owner',
    amount: 10000,
    currency: 'USD',
    fx_rate: 7.2,
    unit_basis: 'per_group',
    split_mode: 'equal',
    participants: ['m-owner', 'm-part'],
    unit_price: 500,
    quantity: 2,
    related_expense_id: 'e-owner',
    budget_item_id: 'b1',
    node_key: 'n1',
  };

  it('显式传 null 清除可空字段并保留未传字段', async () => {
    const { bind, expenses, store } = await setup();
    bind('m-owner');
    const created = await expenses.create('p1', usdInput);
    expect(created.unit_price).toBe(500);
    expect(created.quantity).toBe(2);
    expect(created.related_expense_id).toBe('e-owner');
    expect(created.budget_item_id).toBe('b1');
    expect(created.node_key).toBe('n1');
    expect(created.fx_rate).toBe(7.2);

    const cleared = await expenses.update('p1', created.id, {
      unit_price: null,
      quantity: null,
      related_expense_id: null,
      budget_item_id: null,
      node_key: null,
    });
    expect(cleared.unit_price).toBeUndefined();
    expect(cleared.quantity).toBeUndefined();
    expect(cleared.related_expense_id).toBeUndefined();
    expect(cleared.budget_item_id).toBeUndefined();
    expect(cleared.node_key).toBeUndefined();
    expect(cleared.fx_rate).toBe(7.2);
    expect(cleared.amount_cny).toBe(72000);
    const stored = await store.expenses.findById('p1', created.id);
    expect(stored?.unit_price).toBeUndefined();
    expect(stored?.quantity).toBeUndefined();
    expect(stored?.related_expense_id).toBeUndefined();
    expect(stored?.budget_item_id).toBeUndefined();
    expect(stored?.node_key).toBeUndefined();
  });

  it('仅清空部分字段时保留其余可选字段', async () => {
    const { bind, expenses } = await setup();
    bind('m-owner');
    const created = await expenses.create('p1', usdInput);
    const cleared = await expenses.update('p1', created.id, { unit_price: null });
    expect(cleared.unit_price).toBeUndefined();
    expect(cleared.quantity).toBe(2);
    expect(cleared.related_expense_id).toBe('e-owner');
    expect(cleared.budget_item_id).toBe('b1');
    expect(cleared.node_key).toBe('n1');
  });

  it('汇率传 null 清除 fx_rate 并按原币金额重算人民币金额', async () => {
    const { bind, expenses } = await setup();
    bind('m-owner');
    const created = await expenses.create('p1', usdInput);
    const cleared = await expenses.update('p1', created.id, { fx_rate: null });
    expect(cleared.fx_rate).toBeUndefined();
    expect(cleared.currency).toBe('USD');
    expect(cleared.amount_cny).toBe(10000);
    expect(cleared.shares).toEqual({ 'm-owner': 5000, 'm-part': 5000 });
  });

  it('切回 CNY 强制清除 fx_rate 并按人民币金额重算', async () => {
    const { bind, expenses } = await setup();
    bind('m-owner');
    const created = await expenses.create('p1', usdInput);
    const cny = await expenses.update('p1', created.id, { currency: 'CNY' });
    expect(cny.currency).toBe('CNY');
    expect(cny.fx_rate).toBeUndefined();
    expect(cny.amount_cny).toBe(10000);
    expect(cny.shares).toEqual({ 'm-owner': 5000, 'm-part': 5000 });
  });
});

describe('core 服务账单分摊校验（创建与更新共用）', () => {
  const baseExpense: ExpenseInput = {
    occurred_on: '2026-05-01',
    category: '餐饮',
    payment_method: '微信',
    payer_id: 'm-owner',
    amount: 10000,
    unit_basis: 'per_group',
    split_mode: 'equal',
    participants: ['m-owner', 'm-part'],
  };

  it('创建时拒绝参与者外的分摊键、负份额与非正比例', async () => {
    const { bind, expenses } = await setup();
    bind('m-owner');
    await expect(
      expenses.create('p1', {
        ...baseExpense,
        split_mode: 'by_amount',
        shares: { 'm-owner': 5000, 'm-part': 5000, 'm-admin': 0 },
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION', message: '分摊成员必须在参与者中' });
    await expect(
      expenses.create('p1', {
        ...baseExpense,
        split_mode: 'by_amount',
        shares: { 'm-owner': 11000, 'm-part': -1000 },
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION', message: '份额必须是非负整数（分）' });
    await expect(
      expenses.create('p1', {
        ...baseExpense,
        split_mode: 'by_ratio',
        ratios: { 'm-owner': 1, 'm-part': -1 },
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION', message: '比例必须是正数' });
  });

  it('创建时接受有限小数比例并精确分摊', async () => {
    const { bind, expenses } = await setup();
    bind('m-owner');
    const created = await expenses.create('p1', {
      ...baseExpense,
      split_mode: 'by_ratio',
      ratios: { 'm-owner': 1.5, 'm-part': 2.5 },
    });
    expect(created.shares).toEqual({ 'm-owner': 3750, 'm-part': 6250 });
  });

  it('更新时执行相同的分摊校验', async () => {
    const { bind, expenses } = await setup();
    bind('m-owner');
    const created = await expenses.create('p1', baseExpense);
    await expect(
      expenses.update('p1', created.id, {
        split_mode: 'by_amount',
        shares: { 'm-owner': 10000, 'm-admin': 0 },
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION', message: '分摊成员必须在参与者中' });
    await expect(
      expenses.update('p1', created.id, {
        split_mode: 'by_ratio',
        ratios: { 'm-owner': 0, 'm-part': 1 },
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION', message: '比例必须是正数' });
  });
});

describe('core 服务账单阶段投影（行程外统一为空）', () => {
  const PHASES: Phase[] = [
    { id: 'phase-1', name: '第一阶段', start_day_no: 1, end_day_no: 5, source: 'manual' },
    { id: 'phase-2', name: '第二阶段', start_day_no: 5, end_day_no: 9, source: 'manual' },
  ];
  const baseInput: ExpenseInput = {
    occurred_on: '2031-05-03',
    category: '餐饮',
    payment_method: '微信',
    payer_id: 'm-owner',
    amount: 3000,
    unit_basis: 'per_group',
    split_mode: 'equal',
    participants: ['m-owner', 'm-part'],
  };

  async function setupWithPhases() {
    const ctx = await setup();
    const active = await ctx.store.itinerary.findActive('p1');
    if (!active) throw new Error('测试缺少激活行程版本');
    await ctx.store.itinerary.update({ ...active, phases: PHASES });
    ctx.bind('m-owner');
    return ctx;
  }

  it('自动归属：行程内按日期推导阶段，行程外创建/更新后 phase_id 为空', async () => {
    const { expenses, store } = await setupWithPhases();
    const inside = await expenses.create('p1', baseInput);
    expect(inside.phase_id).toBe('phase-1');
    expect(inside.phase_auto).toBe(true);
    expect(inside.out_of_trip).toBe(false);
    expect((await store.expenses.findById('p1', inside.id))?.phase_id).toBe('phase-1');

    const outside = await expenses.create('p1', {
      ...baseInput,
      occurred_on: '2031-06-01',
      phase_auto: true,
      phase_id: 'phase-2',
    });
    expect(outside.phase_id).toBeUndefined();
    expect(outside.out_of_trip).toBe(true);
    expect((await store.expenses.findById('p1', outside.id))?.phase_id).toBeUndefined();

    const updated = await expenses.update('p1', inside.id, { occurred_on: '2031-06-01' });
    expect(updated.phase_id).toBeUndefined();
    expect(updated.out_of_trip).toBe(true);
    expect((await store.expenses.findById('p1', inside.id))?.phase_id).toBeUndefined();
  });

  it('手动覆盖：行程外仍保留显式阶段且不标 out_of_trip', async () => {
    const { expenses, store } = await setupWithPhases();
    const manual = await expenses.create('p1', {
      ...baseInput,
      occurred_on: '2031-06-01',
      phase_auto: false,
      phase_id: 'phase-2',
    });
    expect(manual.phase_id).toBe('phase-2');
    expect(manual.phase_auto).toBe(false);
    expect(manual.out_of_trip).toBe(false);
    expect((await store.expenses.findById('p1', manual.id))?.phase_id).toBe('phase-2');
  });

  it('读取历史残留 phase_id 的自动账单时按投影清空并标 out_of_trip', async () => {
    const { expenses, store } = await setupWithPhases();
    const stale: ExpenseRecord = {
      id: 'e-stale',
      planId: 'p1',
      occurred_on: '2031-06-01',
      phase_id: 'phase-2',
      phase_auto: true,
      category: '餐饮',
      payment_method: '微信',
      payer_id: 'm-owner',
      amount: 1000,
      amount_cny: 1000,
      currency: 'CNY',
      unit_basis: 'per_group',
      split_mode: 'equal',
      participants: ['m-owner'],
      shares: { 'm-owner': 1000 },
      receipts: [],
      createdAt: NOW,
      updatedAt: NOW,
      revision: 0,
    };
    await store.expenses.insert(stale);

    const view = await expenses.get('p1', 'e-stale');
    expect(view.phase_id).toBeUndefined();
    expect(view.out_of_trip).toBe(true);
    const listed = await expenses.list('p1');
    const listedStale = listed.find((item) => item.id === 'e-stale');
    expect(listedStale?.phase_id).toBeUndefined();
    expect(listedStale?.out_of_trip).toBe(true);
  });
});

describe('core 服务账单软删除同步推进计划版本', () => {
  it('删除/恢复账单在同一事务推进计划 revision 与 updated_at，幂等重复调用不再推进', async () => {
    const { store, bind, expenses } = await setup();
    bind('m-owner');
    const before = await store.plans.findById('p1');
    expect(before?.revision).toBe(0);
    expect(before?.updated_at).toBe(NOW);

    await expenses.delete('p1', 'e-owner');
    const afterDelete = await store.plans.findById('p1');
    expect(afterDelete?.revision).toBe(1);
    expect(afterDelete?.updated_at).toBe(LATER);
    const deletedRecord = await store.expenses.findById('p1', 'e-owner');
    expect(deletedRecord?.deletedAt).toBe(LATER);
    expect(deletedRecord?.revision).toBe(1);

    await expenses.delete('p1', 'e-owner');
    expect((await store.plans.findById('p1'))?.revision).toBe(1);

    await expenses.restore('p1', 'e-owner');
    const afterRestore = await store.plans.findById('p1');
    expect(afterRestore?.revision).toBe(2);
    const restoredRecord = await store.expenses.findById('p1', 'e-owner');
    expect(restoredRecord?.deletedAt).toBeUndefined();
    expect(restoredRecord?.revision).toBe(2);

    await expenses.restore('p1', 'e-owner');
    expect((await store.plans.findById('p1'))?.revision).toBe(2);
    expect((await store.expenses.findById('p1', 'e-owner'))?.revision).toBe(2);
  });
});
