// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyTrip } from '@tripatlas/core/contract';
import type { Expense, Member, TripData } from '@tripatlas/core/types';
import referenceFixture from '../../core/src/__fixtures__/reference-sample.json';
import { buildBillIndex, liveRecordAmountCents, useLiveRecord, type LiveRecordInput, type UseLiveRecordOptions } from '../src/online/hooks/useLiveRecord.js';
import { OnlineApiError, type OnlineServices } from '../src/online/services.js';
import { createStubServices } from './support/serviceStubs.js';

function member(id: string, userId: string, status: Member['status'] = 'active'): Member {
  return {
    id,
    plan_id: 'p1',
    user_id: userId,
    display_name: id,
    role: 'participant',
    contact: 'none',
    joined_at: '2031-04-01T00:00:00.000Z',
    status,
  };
}

const other = member('lin', 'u-lin');
const self = member('self', 'u-self');
const companion = member('companion', '');
const exited = member('exited', 'u-exited', 'exited');
const roster = [other, self, companion, exited];
const input: LiveRecordInput = {
  amount: '268.', qty: '1', unitPrice: '', note: '青川老街午餐', category: '餐饮', budgetItemId: 'lunch',
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function setup() {
  const services = createStubServices(async () => { throw new Error('未设置测试端口'); });
  const saved: Expense[] = [];
  const listMembers = vi.fn<OnlineServices['members']['listMembers']>().mockResolvedValue(roster);
  const create = vi.fn<OnlineServices['expenses']['createExpense']>(async (_planId, expense) => {
    saved.push(expense);
    return expense;
  });
  services.members.listMembers = listMembers;
  services.expenses.listExpensesAll = async () => [...saved];
  services.expenses.createExpense = create;
  const trip = structuredClone(referenceFixture) as unknown as TripData;
  const options: UseLiveRecordOptions = { planId: 'p1', trip, userId: 'u-self', canRecord: true, myMemberId: 'self' };
  return { services, trip, saved, listMembers, create, options };
}

function billingTrip(dates: readonly (string | undefined)[] = [undefined, undefined]): TripData {
  const trip = createEmptyTrip();
  trip.days = dates.map((date, index) => ({
    day_no: index + 1,
    date,
    title: `第 ${index + 1} 天`,
    place_keys: [],
    slots: { morning: '上午行程', afternoon: '', evening: '' },
    timeline: [{ key: `d${index + 1}-slot-morning`, kind: 'slot', ref: 'slot:morning' }],
  }));
  return trip;
}

function bill(id: string, overrides: Partial<Expense> = {}): Expense {
  return {
    id,
    occurred_on: '2031-04-29',
    phase_auto: true,
    category: '餐饮',
    payment_method: '未指定',
    payer_id: 'self',
    amount: 1200,
    currency: 'CNY',
    unit_basis: 'per_group',
    split_mode: 'equal',
    participants: ['self'],
    shares: { self: 1200 },
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('允许尚未补零的金额原文，不接受重复小数点或额外小数位', () => {
  expect(liveRecordAmountCents('268.')).toBe(26800);
  expect(liveRecordAmountCents('0.29')).toBe(29);
  expect(liveRecordAmountCents('268.25.')).toBeNull();
  expect(liveRecordAmountCents('268.125')).toBeNull();
});

it('选择小林付款和两位参与者后提交金额原文、日期、节点与预算归属，流水和节点都能读到该笔', async () => {
  const { services, options, create } = setup();
  const { result } = renderHook(() => useLiveRecord(options, services));
  await waitFor(() => expect(result.current.expensePayerId).toBe('self'));
  expect(result.current.expenseParticipantIds).toEqual(['lin', 'self', 'companion']);
  act(() => {
    result.current.setExpensePayerId('lin');
    result.current.setExpenseParticipantIds(['companion', 'self']);
  });
  const node = result.current.nodes.find((item) => item.day_no === 1)!;
  await act(async () => {
    expect(await result.current.record(node, { ...input, date: '2031-05-01' })).toMatchObject({ ok: true });
  });
  const [planId, expense, operationId] = create.mock.calls[0]!;
  expect(planId).toBe('p1');
  expect(operationId).toBe(expense.id);
  expect(expense).toMatchObject({
    amount: 26800,
    category: '餐饮',
    currency: 'CNY',
    occurred_on: '2031-05-01',
    node_key: node.key,
    budget_item_id: 'lunch',
    unit_basis: 'per_group',
    payer_id: 'lin',
    participants: ['self', 'companion'],
    shares: { self: 13400, companion: 13400 },
    note: expect.stringContaining('青川老街午餐'),
  });
  expect(result.current.expenses?.map((item) => item.id)).toEqual([expense.id]);
  expect(result.current.billsOfNode(node.key).map((item) => item.id)).toEqual([expense.id]);
});

it('行程日无日期时拒绝整日记账，即使表单传入今天；补日期后可以提交', async () => {
  const { services, options, create } = setup();
  const { result, rerender } = renderHook(({ trip }) => useLiveRecord({ ...options, trip }, services), {
    initialProps: { trip: billingTrip([undefined, '2031-04-29']) },
  });
  await waitFor(() => expect(result.current.expensePayerId).toBe('self'));
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2031, 3, 29, 12));
  const rejected = { ok: false, retry: false, message: expect.stringContaining('请先设置行程日期') };
  const dayInput = { ...input, budgetItemId: '' };
  await act(async () => {
    await expect(result.current.recordDay(1, dayInput)).resolves.toMatchObject(rejected);
    await expect(result.current.recordDay(1, { ...dayInput, date: '2031-04-29' })).resolves.toMatchObject(rejected);
  });
  expect(create).not.toHaveBeenCalled();

  rerender({ trip: billingTrip(['2031-04-30', '2031-04-29']) });
  await act(async () => {
    await expect(result.current.recordDay(1, dayInput)).resolves.toMatchObject({
      ok: true, saved: { occurred_on: '2031-04-30', node_key: null },
    });
  });
  expect(create).toHaveBeenCalledTimes(1);
  expect(result.current.spendOfDay(1)).toEqual({ count: 1, cents: 26800 });
  expect(result.current.spendOfDay(2)).toEqual({ count: 0, cents: 0 });
});

it('无日期节点快记在补日期、改期和重读后按现有规则归集，跨日不重复且原账单保留', async () => {
  const { services, options, saved, create } = setup();
  const readExpenses = vi.spyOn(services.expenses, 'listExpensesAll');
  const { result, rerender } = renderHook(({ trip }) => useLiveRecord({ ...options, trip }, services), {
    initialProps: { trip: billingTrip() },
  });
  await waitFor(() => expect(result.current.expensePayerId).toBe('self'));
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2031, 3, 29, 12));
  const node = result.current.nodes.find((item) => item.key === 'd1-slot-morning')!;
  await act(async () => {
    await expect(result.current.record(node, { ...input, amount: '37.62', budgetItemId: '' })).resolves.toMatchObject({ ok: true });
  });
  const expense = structuredClone(saved[0]!);
  expect(expense).toMatchObject({ occurred_on: '2031-04-29', node_key: 'd1-slot-morning', amount: 3762 });

  const subtotal = { count: 1, cents: 3762 };
  const empty = { count: 0, cents: 0 };
  const expectAttribution = (day: 1 | 2 | null) => {
    expect(result.current.expenses).toEqual([expense]);
    for (const dayNo of [1, 2]) {
      expect(result.current.billsOfDay(dayNo)).toEqual(day === dayNo ? [expense] : []);
      expect(result.current.spendOfDay(dayNo)).toEqual(day === dayNo ? subtotal : empty);
    }
    expect(result.current.billsOfNode('d1-slot-morning')).toEqual(day === null ? [] : [expense]);
    expect(result.current.spendOfNode('d1-slot-morning')).toEqual(day === null ? empty : subtotal);
    expect(result.current.billsOfNode('d2-slot-morning')).toEqual([]);
    expect(result.current.spendOfNode('d2-slot-morning')).toEqual(empty);
  };
  const checkBeforeAndAfterReload = async (day: 1 | 2 | null) => {
    expectAttribution(day);
    readExpenses.mockClear();
    await act(async () => { result.current.reload(); });
    expect(readExpenses).toHaveBeenCalledExactlyOnceWith('p1');
    expectAttribution(day);
  };

  await checkBeforeAndAfterReload(1);
  rerender({ trip: billingTrip(['2031-04-29', undefined]) });
  await checkBeforeAndAfterReload(1);
  rerender({ trip: billingTrip(['2031-04-30', undefined]) });
  await checkBeforeAndAfterReload(null);
  rerender({ trip: billingTrip(['2031-04-30', '2031-04-29']) });
  await checkBeforeAndAfterReload(2);
  expect(create).toHaveBeenCalledTimes(1);
  expect(saved).toEqual([expense]);
});

it('无日期时仍以有效预算节点为准，已删除的预算项按账单自身节点归集', () => {
  const trip = billingTrip();
  trip.budget_items = [{ id: 'ticket', day_no: 2, category: '门票', item: '门票', low: 12, high: 12, node_key: 'd2-slot-morning' }];
  const reassigned = bill('reassigned', { budget_item_id: 'ticket', node_key: 'd1-slot-morning' });
  const removedBudget = bill('removed-budget', { budget_item_id: 'removed', node_key: 'd1-slot-morning' });
  expect(buildBillIndex([reassigned, removedBudget], trip)).toEqual({
    byDay: { 1: [removedBudget], 2: [reassigned] },
    byNode: { 'd1-slot-morning': [removedBudget], 'd2-slot-morning': [reassigned] },
  });
});

it('无日期时不归集无节点、失效节点、重复节点键或个人份额', () => {
  const trip = billingTrip([undefined, undefined, undefined]);
  trip.days[2]!.timeline![0]!.key = 'd2-slot-morning';
  trip.budget_items = [{ id: 'ticket', day_no: 2, category: '门票', item: '门票', low: 12, high: 12, node_key: 'd2-slot-removed' }];
  const expenses = [
    bill('no-node', { note: 'D1 当天' }),
    bill('removed-node', { node_key: 'd1-slot-removed' }),
    bill('removed-budget-node', { budget_item_id: 'ticket', node_key: 'd1-slot-morning' }),
    bill('ambiguous-node', { node_key: 'd2-slot-morning' }),
    bill('share-only', { payer_id: '', node_key: 'd1-slot-morning' }),
  ];
  expect(buildBillIndex(expenses, trip)).toEqual({ byDay: {}, byNode: {} });
});

it('有日期命中时当天按日期、节点按有效归属；日期未命中不回填有日期的节点日', () => {
  const trip = billingTrip(['2031-05-01', '2031-05-02', undefined]);
  const crossDay = bill('cross-day', { occurred_on: '2031-05-01', node_key: 'd2-slot-morning' });
  const crossToUndated = bill('cross-to-undated', { occurred_on: '2031-05-02', node_key: 'd3-slot-morning' });
  const datedNoNode = bill('dated-without-node', { occurred_on: '2031-05-01' });
  const datedStaleNode = bill('dated-stale-node', { occurred_on: '2031-05-02', node_key: 'd2-slot-removed' });
  const outOfTrip = bill('out-of-trip', { node_key: 'd1-slot-morning' });
  const undatedDay = bill('undated-day', { node_key: 'd3-slot-morning' });
  expect(buildBillIndex([crossDay, crossToUndated, datedNoNode, datedStaleNode, outOfTrip, undatedDay], trip)).toEqual({
    byDay: { 1: [crossDay, datedNoNode], 2: [crossToUndated, datedStaleNode], 3: [undatedDay] },
    byNode: { 'd2-slot-morning': [crossDay], 'd3-slot-morning': [crossToUndated, undatedDay] },
  });
});

it('受限参与者替他人记账时以提交总额确认，不把脱敏份额或原始草稿变成可查看的账单', async () => {
  const { services, options, create, saved } = setup();
  // 普通参与者创建及刷新列表时只读到本人折算份额，付款人为空，节点与预算关联均已清空。
  const visibleShare: Expense = {
    id: 'exp_server',
    occurred_on: '2031-05-01',
    phase_auto: true,
    category: '餐饮',
    payment_method: '未指定',
    payer_id: '',
    amount: 13400,
    amount_cny: 13400,
    currency: 'CNY',
    unit_basis: 'per_group',
    split_mode: 'equal',
    participants: ['self'],
    shares: { self: 13400 },
    receipts: [],
    budget_item_id: null,
    node_key: null,
    created_at: '',
  };
  create.mockImplementationOnce(async () => {
    saved.push(visibleShare);
    return visibleShare;
  });
  const { result } = renderHook(() => useLiveRecord(options, services));
  await waitFor(() => expect(result.current.expensePayerId).toBe('self'));
  act(() => {
    result.current.setExpensePayerId('lin');
    result.current.setExpenseParticipantIds(['self', 'lin']);
  });
  const node = result.current.nodes.find((item) => item.day_no === 1)!;
  await act(async () => {
    const outcome = await result.current.record(node, input);
    expect(outcome.ok).toBe(true);
    expect(outcome.message).toContain('¥268.00');
    expect(outcome.message).not.toContain('¥134.00');
    expect(outcome.message).toContain('没有权限查看这笔账单的完整明细');
    expect(outcome.saved).toBeUndefined();
  });
  expect(create.mock.calls[0]?.[1]).toMatchObject({ payer_id: 'lin', node_key: node.key, budget_item_id: 'lunch' });
  expect(result.current.expenses).toMatchObject([{
    id: 'exp_server', amount: 13400, payer_id: '', node_key: null, budget_item_id: null,
  }]);
  expect(result.current.expenses?.[0]?.note).toBeUndefined();
  expect(result.current.billsOfNode(node.key)).toEqual([]);
  expect(result.current.billsOfDay(1)).toEqual([]);
  expect(result.current.spendOfDay(1)).toEqual({ count: 0, cents: 0 });
});

it('拼接计价和行程信息后超过 2000 字符则阻止提交；恰好 2000 字符可原样保存', async () => {
  const { services, options, create } = setup();
  const { result } = renderHook(() => useLiveRecord(options, services));
  await waitFor(() => expect(result.current.expensePayerId).toBe('self'));
  const byItem = { ...input, unitPrice: '4.5', qty: '3' };
  const expectedPrefix = 'D1 当天 · 单价 ¥4.50 × 3 · 备注：';
  const note = '注'.repeat(2000 - expectedPrefix.length);
  await expect(result.current.recordDay(1, { ...byItem, note: `${note}溢` })).resolves.toMatchObject({
    ok: false, retry: false, message: expect.stringContaining('2000 字符'),
  });
  expect(create).not.toHaveBeenCalled();
  await act(async () => {
    await expect(result.current.recordDay(1, { ...byItem, note })).resolves.toMatchObject({ ok: true });
  });
  const savedNote = create.mock.calls[0]?.[1].note;
  expect(savedNote).toHaveLength(2000);
  expect(savedNote).toBe(`${expectedPrefix}${note}`);
});

it.each([
  { members: roster, userId: '', myMemberId: 'self', reason: '无法确认你的成员身份' },
  { members: roster, userId: 'u-self', myMemberId: '', reason: '无法确认你的成员身份' },
  { members: roster, userId: 'u-self', myMemberId: 'lin', reason: '无法确认你的成员身份' },
  { members: [], userId: 'u-self', myMemberId: 'self', reason: '还没有有效成员' },
])('不把成员列表首位当作本人；身份或成员不足时拒绝写入 %#', async ({ members, userId, myMemberId, reason }) => {
  const { services, options, create, listMembers } = setup();
  listMembers.mockResolvedValue(members);
  const { result } = renderHook(() => useLiveRecord({ ...options, userId, myMemberId }, services));
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current.expensePayerId).toBe('');
  expect(result.current.expenseRecordBlockedReason).toContain(reason);
  expect(await result.current.recordDay(1, input)).toMatchObject({ ok: false, retry: false });
  expect(create).not.toHaveBeenCalled();
});

it('等待新账号的成员列表，不接受前一账号的选项，失去权限后不写入', async () => {
  const { services, options, create, listMembers } = setup();
  const pending = deferred<Member[]>();
  listMembers.mockImplementationOnce(() => pending.promise);
  const { result, rerender } = renderHook((props) => useLiveRecord(props, services), { initialProps: options });
  expect(await result.current.recordDay(1, input)).toMatchObject({ ok: false, message: '正在核对成员，请稍候' });
  await act(async () => { pending.resolve(roster); });
  act(() => { result.current.setExpenseParticipantIds(['companion']); });
  const hold = deferred<Member[]>();
  listMembers.mockImplementationOnce(() => hold.promise);
  rerender({ ...options, userId: 'u-lin', myMemberId: 'lin' });
  expect(result.current.expensePayerId).toBe('');
  expect(result.current.expenseParticipantIds).toEqual([]);
  await act(async () => { hold.resolve(roster); });
  expect(result.current.expensePayerId).toBe('lin');
  expect(result.current.expenseParticipantIds).toEqual(['lin', 'self', 'companion']);
  const beforeRevocation = result.current.recordDay;
  rerender({ ...options, userId: 'u-lin', myMemberId: 'lin', canRecord: false });
  expect(await beforeRevocation(1, input)).toMatchObject({ ok: false, message: '没有记账权限' });
  expect(create).not.toHaveBeenCalled();
});

it('不会把空的或失效的选择静默改回全员，取消草稿后恢复默认且不写入', async () => {
  const { services, options, create } = setup();
  const { result } = renderHook(() => useLiveRecord(options, services));
  await waitFor(() => expect(result.current.expensePayerId).toBe('self'));
  act(() => { result.current.setExpenseParticipantIds([]); });
  expect(await result.current.recordDay(1, input)).toMatchObject({ ok: false, message: '至少选择一位参与者' });
  act(() => { result.current.setExpenseParticipantIds(['self', 'exited']); });
  expect(await result.current.recordDay(1, input)).toMatchObject({ ok: false, message: '参与成员已变化，请重新选择参与者' });
  act(() => {
    result.current.setExpensePayerId('exited');
    result.current.setExpenseParticipantIds(['self']);
  });
  expect(await result.current.recordDay(1, input)).toMatchObject({ ok: false, message: '请选择有效的付款人' });
  act(() => { result.current.resetExpenseDraft(); });
  expect(result.current.expensePayerId).toBe('self');
  expect(result.current.expenseParticipantIds).toEqual(['lin', 'self', 'companion']);
  expect(create).not.toHaveBeenCalled();
});

it('并发保存合并成一笔；断网丢响应后原样重试复用快照、时间和编号，下一笔生成新编号', async () => {
  const { services, options, create } = setup();
  const trip = billingTrip();
  const { result } = renderHook(() => useLiveRecord({ ...options, trip }, services));
  await waitFor(() => expect(result.current.expensePayerId).toBe('self'));
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2031, 4, 1, 23, 59));
  const hold = deferred<void>();
  const received = new Map<string, Expense>();
  create.mockImplementation(async (_planId, expense, operationId) => {
    if (!operationId) throw new Error('缺少操作编号');
    const existing = received.get(operationId);
    if (existing) return existing;
    received.set(operationId, expense);
    if (received.size === 1) {
      await hold.promise;
      throw new OnlineApiError(0, '网络中断');
    }
    return expense;
  });
  // 无日期行程的节点记账跨午夜重试时，也必须保留首次的发生日期。
  const node = result.current.nodes.find((item) => item.key === 'd1-slot-morning')!;
  const nodeInput = { ...input, budgetItemId: '' };
  const first = result.current.record(node, nodeInput);
  const second = result.current.record(node, { ...nodeInput });
  await Promise.resolve();
  expect(create).toHaveBeenCalledTimes(1);
  hold.resolve(undefined);
  const uncertain = { ok: false, retry: true, pending: true, message: expect.stringContaining('暂未确认') };
  await expect(first).resolves.toMatchObject(uncertain);
  await expect(second).resolves.toMatchObject(uncertain);
  expect(result.current.expensePayerId).toBe('self');
  vi.setSystemTime(new Date(2031, 4, 2, 0, 1));
  await act(async () => {
    await expect(result.current.record(node, nodeInput)).resolves.toMatchObject({ ok: true, saved: { occurred_on: '2031-05-01' } });
  });
  expect(create.mock.calls[1]).toEqual(create.mock.calls[0]);
  expect(received.size).toBe(1);
  await act(async () => {
    await expect(result.current.record(node, nodeInput)).resolves.toMatchObject({ ok: true, saved: { occurred_on: '2031-05-02' } });
  });
  expect(received.size).toBe(2);
});

it('更改失败草稿的付款人与计价后生成新操作，明确拒绝不会显示为结果待确认', async () => {
  const { services, options, create } = setup();
  create.mockRejectedValueOnce(new OnlineApiError(422, '账单必须关联有效预算'));
  const { result } = renderHook(() => useLiveRecord(options, services));
  await waitFor(() => expect(result.current.expensePayerId).toBe('self'));
  await expect(result.current.recordDay(1, input)).resolves.toEqual({ ok: false, retry: false, message: '账单必须关联有效预算' });
  act(() => { result.current.setExpensePayerId('lin'); });
  await act(async () => {
    await expect(result.current.recordDay(1, { ...input, qty: '3', unitPrice: '4.50', budgetItemId: '' })).resolves.toMatchObject({
      ok: true,
      saved: { payer_id: 'lin', amount: 1350, quantity: 3, unit_price: 450, unit_basis: 'per_item', node_key: null, budget_item_id: null },
    });
  });
  expect(create.mock.calls[0]![2]).not.toBe(create.mock.calls[1]![2]);
});
