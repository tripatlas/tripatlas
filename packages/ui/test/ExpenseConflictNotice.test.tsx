// @vitest-environment jsdom
/** Shared ledger settlement must wait for role-filtered balances and conflict data. */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { Expense, Member } from '@tripatlas/core/types';
import type { ExpenseSettlementSnapshot } from '@tripatlas/core/contracts/services';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  OnlineServicesProvider,
  ExpenseTab,
  SettlementPanel,
  type OnlineServices,
  type Permissions,
  type Plan,
} from '../src/online/index.js';
import { notifySyncConflictsChanged } from '../src/online/hooks/useRefreshOnFocus.js';
import { createStubServices } from './support/serviceStubs.js';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const plan: Plan = {
  id: 'plan-x', owner_user_id: 'u1', title: '账单冲突计划', origin: '杭州', destinations: ['大理'],
  travelers: 2, preferences: [], accommodation_standard: '', member_roles: [], notes: '', sync_bound: true,
  created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
};
const ownerPermissions: Permissions = {
  role: 'owner', isMember: true, isOwner: true, isAdmin: false, isParticipant: false, isSuperAdmin: false,
  capabilities: [], can: (capability) => capability === 'settlement:view' || capability === 'expense:team_summary' || capability === 'expense:others_detail',
  canEditExpense: () => false, canDeleteExpense: () => false, members: [], userId: 'u1', myMemberId: 'm1',
  loading: false, error: null, ready: true, forbidden: false, refresh: async () => undefined,
};
const members: Member[] = ['小林', '小周'].map((display_name, i) => ({
  id: `m${i}`, user_id: `u${i}`, plan_id: plan.id, display_name,
  role: i ? 'owner' : 'participant', status: 'active', joined_at: plan.created_at, contact: 'none',
}));
const meal: Expense = {
  id: 'meal', occurred_on: '2026-01-01', phase_auto: true, category: '餐饮', payment_method: '未指定',
  payer_id: 'm0', amount: 12000, currency: 'CNY', unit_basis: 'per_group', split_mode: 'equal',
  participants: ['m0', 'm1'], shares: { m0: 6000, m1: 6000 },
};
const even: Expense = { ...meal, id: 'even', participants: ['m0'], shares: { m0: 12000 } };
const balancedTeam: ExpenseSettlementSnapshot = {
  balances: [
    { member_id: 'm0', due: 6000, paid: 12000, net: 6000 },
    { member_id: 'm1', due: 6000, paid: 0, net: -6000 },
  ],
  transfers: [{ from: 'm1', to: 'm0', amount: 6000 }], balanced: true, complete: true,
};
const balancedSelf: ExpenseSettlementSnapshot = {
  balances: [{ member_id: 'm0', due: 6000, paid: 12000, net: 6000 }], transfers: [], balanced: true, complete: true,
};
const unbalancedTeam: ExpenseSettlementSnapshot = {
  balances: [
    { member_id: 'm0', due: 12000, paid: 12000, net: 0 },
    { member_id: 'm1', due: 100, paid: 0, net: -100 },
  ], transfers: [], balanced: false, complete: true,
};
const unbalancedSelf: ExpenseSettlementSnapshot = {
  balances: [{ member_id: 'm0', due: 12000, paid: 12000, net: 0 }], transfers: [], balanced: false, complete: true,
};
const incompleteTeam: ExpenseSettlementSnapshot = {
  balances: [
    { member_id: 'm0', due: 6000, paid: 12000, net: 6000 },
    { member_id: 'm1', due: 6000, paid: 0, net: -6000 },
  ],
  transfers: [{ from: 'm1', to: 'm0', amount: 7777 }], balanced: true, complete: false,
};
const incompleteSelf: ExpenseSettlementSnapshot = {
  balances: [{ member_id: 'm0', due: 6000, paid: 12000, net: 6000 }],
  transfers: [], balanced: true, complete: false,
};
const conflictRows = [
  { conflictId: 'cf-exp-1', planId: plan.id, register: 'expense/exp-1/revision', candidates: [] },
  { conflictId: 'cf-exp-2', planId: plan.id, register: 'expense/exp-1/lifecycle', candidates: [] },
  { conflictId: 'cf-title', planId: plan.id, register: 'plan/title', candidates: [] },
];

function pending<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function makeHarness({ participant = false, rows = [meal], bound = true, canDelete = false, canCreate = false } = {}) {
  const fail = async (): Promise<never> => { throw new Error('not mocked'); };
  const base = createStubServices(fail);
  const listExpensesAll = vi.fn(async () => rows);
  const listMembers = vi.fn(async () => members);
  const getActiveItinerary = vi.fn(async () => null);
  const getSettlementSnapshot = vi.fn(async () => participant ? balancedSelf : balancedTeam);
  const listSyncConflicts = vi.fn(async () => [] as typeof conflictRows);
  const services: OnlineServices = {
    ...base,
    expenses: { ...base.expenses, listExpensesAll, getSettlementSnapshot },
    members: { ...base.members, listMembers },
    itinerary: { ...base.itinerary, getActiveItinerary },
    plans: { ...base.plans, listSyncConflicts },
  };
  const permissions: Permissions = participant
    ? { ...ownerPermissions, role: 'participant', isOwner: false, isParticipant: true, myMemberId: 'm0',
      can: (capability) => capability === 'settlement:self' }
    : { ...ownerPermissions, canDeleteExpense: () => canDelete,
      can: capability => capability === 'expense:create' ? canCreate : ownerPermissions.can(capability) };
  const mount = () => render(
    <OnlineServicesProvider services={services}>
      <MemoryRouter initialEntries={[`/plans/${plan.id}/expenses`]}>
        <Routes>
          <Route path="/plans/:planId/expenses" element={
            <ExpenseTab planId={plan.id} plan={{ ...plan, sync_bound: bound }} permissions={permissions} />
          } />
        </Routes>
      </MemoryRouter>
    </OnlineServicesProvider>,
  );
  return { services, listExpensesAll, listMembers, getActiveItinerary, getSettlementSnapshot, listSyncConflicts, mount };
}

function expectNoConclusion(): void {
  expect(document.body.textContent).not.toMatch(/¥0|还没有账单|已结清|无需转账|→/);
}

describe('账单范围与筛选', () => {
  const paidByOwner: Expense = { ...meal, id: 'paid', payer_id: 'm1', category: '住宿',
    amount: 30000, participants: ['m0', 'm1', 'm2'], shares: { m0: 10000, m1: 10000, m2: 10000 },
    note: '私人备注', receipts: ['private.jpg'] };

  it.each([1280, 390])('在 %ipx 切换个人和仅我付款时排除无关记录，切回团队恢复全部', async (width) => {
    vi.stubGlobal('matchMedia', (media: string) => ({ media, matches: width <= 768 && media.includes('max-width:768px'),
      addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn() }));
    const prefix = width === 390 ? 'expense-card-' : 'expense-row-';
    makeHarness({ rows: [{ ...paidByOwner, amount: 4000, currency: 'USD', amount_cny: 30000 }, meal, even] }).mount();
    await screen.findByTestId(prefix + 'even');
    expect(screen.getByTestId(prefix + 'paid').textContent).toContain('¥300');
    fireEvent.click(screen.getByRole('tab', { name: '个人账单' }));
    expect(screen.queryByTestId(prefix + 'even')).toBeNull();
    expect(screen.getByTestId(prefix + 'meal').textContent).toContain('¥60');
    expect(screen.getByTestId(prefix + 'paid')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '筛选' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '仅我付款' }));
    expect(screen.queryByTestId(prefix + 'meal')).toBeNull();
    expect(screen.getByTestId(prefix + 'paid')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: '团队账单' }));
    for (const id of ['meal', 'paid', 'even']) expect(screen.getByTestId(prefix + id)).toBeTruthy();
  });

  it.each([1280, 390])('在 %ipx 仅参与时可核对本人份额但无他人明细和票据入口', async (width) => {
    vi.stubGlobal('matchMedia', (media: string) => ({ media, matches: width <= 768 && media.includes('max-width:768px'),
      addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn() }));
    const harness = makeHarness({ participant: true, rows: [paidByOwner] });
    harness.getSettlementSnapshot.mockResolvedValue({ ...balancedSelf, balances: [
      { member_id: 'm0', paid: 0, due: 10000, net: -10000 },
    ] });
    harness.mount();
    const row = await screen.findByTestId(width === 390 ? 'expense-card-paid' : 'expense-row-paid');
    expect(row.textContent).toContain('¥100');
    expect(row.textContent).toContain('住宿');
    expect(within(row).queryByRole('button')).toBeNull();
    expect(document.body.textContent).not.toMatch(/私人备注|private.jpg|小周|¥300|团队总支出/);
    if (width === 390) fireEvent.click(screen.getByRole('button', { name: '查看结算' }));
    expect(document.body.textContent).toContain('应付 ¥100');
    fireEvent.click(screen.getByRole('button', { name: '筛选' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '仅我付款' }));
    expect(screen.getByText('当前筛选没有结果')).toBeTruthy();
    expect(screen.queryByText('还没有账单')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '清除筛选' }));
    expect(screen.getByText('住宿')).toBeTruthy();
    expect(harness.listExpensesAll).toHaveBeenCalledTimes(1);
  });

  it.each([1280, 390])('在 %ipx 按发生日和创建时间倒序，查看保存份额与尾差，返回原筛选', async (width) => {
    vi.stubGlobal('matchMedia', (media: string) => ({ media, matches: width <= 768 && media.includes('max-width:768px'),
      addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn() }));
    const prefix = width === 390 ? 'expense-card-' : 'expense-row-';
    const latest = { ...paidByOwner, amount: 26800, note: '青川老街午餐', occurred_on: '2026-01-03',
      created_at: '2026-01-03T15:00:00Z', shares: { m0: 8933, m1: 8934, m2: 8933 } };
    makeHarness({ rows: [meal, { ...latest, id: 'early', note: '早餐', created_at: '2026-01-03T08:00:00Z' }, latest] }).mount();
    await screen.findByTestId(prefix + 'paid');
    expect(screen.getAllByTestId(new RegExp(`^${prefix}`)).map((row) => row.dataset.testid)).toEqual(
      ['paid', 'early', 'meal'].map((id) => prefix + id));
    fireEvent.click(screen.getByRole('button', { name: '筛选' }));
    fireEvent.mouseDown(screen.getAllByRole('combobox')[1]!);
    fireEvent.click(await screen.findByRole('option', { name: '住宿' }));
    fireEvent.click(screen.getByRole('button', { name: '收起筛选' }));
    expect(screen.getByText('全部阶段 · 住宿 · 2 笔')).toBeTruthy();
    expect(screen.getByText('筛选小计').textContent).toContain('¥536.00');
    const row = screen.getByTestId(prefix + 'paid');
    const open = within(row).getByText('¥268.00').closest('button')!;
    fireEvent.click(within(open).getByText('我承担 ¥89.34'));
    const detail = await screen.findByTestId('expense-detail');
    expect(detail.textContent).toContain('青川老街午餐');
    expect(detail.textContent).toContain('付款人本笔净垫付¥178.66');
    expect(detail.textContent).toContain('小周（我） · 含尾差 1 分¥89.34');
    expect(within(detail).getAllByText('¥89.33')).toHaveLength(2);
    expect(detail.textContent).not.toContain('结算建议');
    fireEvent.click(screen.getByRole('button', { name: '返回账单' }));
    expect(screen.getByTestId(prefix + 'paid')).toBe(row);
    expect(screen.getByText('全部阶段 · 住宿 · 2 笔')).toBeTruthy();
    expect(screen.queryByTestId(prefix + 'meal')).toBeNull();
  });

  it('按阶段和类型组合筛空后可清除，行程外记录可单独查看', async () => {
    const harness = makeHarness({ rows: [meal, { ...paidByOwner, phase_auto: false, phase_id: 'day1' }] });
    harness.getActiveItinerary.mockResolvedValue({ data: { days: [] }, phases: [{ id: 'day1', name: '第一站' }] } as never);
    harness.mount();
    await screen.findByTestId('expense-row-meal');
    expect(await screen.findAllByText('行程外')).toHaveLength(1);
    expect(screen.getByText('行程外').parentElement?.textContent).toContain('实 ¥120');
    fireEvent.click(screen.getByRole('button', { name: '筛选' }));
    fireEvent.mouseDown(screen.getAllByRole('combobox')[0]!);
    fireEvent.click(await screen.findByRole('option', { name: '行程外' }));
    expect(screen.queryByTestId('expense-row-paid')).toBeNull();
    expect(screen.getByTestId('expense-row-meal')).toBeTruthy();
    fireEvent.mouseDown(screen.getAllByRole('combobox')[1]!);
    fireEvent.click(await screen.findByRole('option', { name: '住宿' }));
    expect(screen.getByText('当前筛选没有结果')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '清除筛选' }));
    expect(screen.getByTestId('expense-row-paid')).toBeTruthy();
    expect(screen.getByTestId('expense-row-meal')).toBeTruthy();
  });
});

describe('ExpenseTab · role-filtered settlement snapshot', () => {
  it('即使快照完整也不把未知同步路径当作已结清', async () => {
    const harness = makeHarness({ rows: [] });
    harness.getSettlementSnapshot.mockResolvedValue({ balances: [], transfers: [], balanced: true, complete: true });
    harness.listSyncConflicts.mockResolvedValue([{ ...conflictRows[0]!, register: 'future/one/state' }]);
    harness.mount();
    const notice = await screen.findByTestId('expense-sync-conflict-notice');
    expect(notice.textContent).toContain('无法确认是否影响账单');
    expect(notice.textContent).not.toContain('0 笔账单');
    expectNoConclusion();
  });

  it('counts unique conflicted expense IDs and links to conflict resolution', async () => {
    const harness = makeHarness({ rows: [] });
    harness.getSettlementSnapshot.mockResolvedValue({ balances: [], transfers: [], balanced: true, complete: false });
    harness.listSyncConflicts.mockResolvedValue(conflictRows);
    harness.mount();
    const notice = await screen.findByTestId('expense-sync-conflict-notice');
    expect(notice.textContent).toContain('有 1 笔账单');
    expect(notice.textContent).toContain('暂不计入账单列表、统计与结算');
    expect(screen.getByTestId('expense-sync-conflict-link').getAttribute('href')).toBe('/plans/plan-x/conflicts');
    expectNoConclusion();
  });

  it.each([
    ['团队', false, incompleteTeam],
    ['本人', true, incompleteSelf],
  ] as const)('complete=false 且冲突列表为空时，%s只显示暂计，不发布结清或最终转账', async (_label, participant, snapshot) => {
    const harness = makeHarness({ participant });
    harness.getSettlementSnapshot.mockResolvedValue(snapshot);
    harness.listSyncConflicts.mockResolvedValue([]);
    harness.mount();
    const incompleteNotice = await screen.findByTestId('expense-settlement-incomplete');
    expect(incompleteNotice.textContent).toContain('结算尚未包含全部账单');
    expect(screen.queryByTestId('expense-sync-conflict-notice')).toBeNull();
    const panel = screen.getByTestId('settlement-panel').textContent ?? '';
    expect(panel).toContain('暂计应收 ¥60');
    expect(panel).toContain(participant ? '暂不提供最终结清结论' : '暂不提供最终转账建议');
    expect(panel).not.toMatch(/已结清|无需转账|→|¥77\.77/);
    const text = document.body.textContent ?? '';
    expect(text).not.toMatch(/已结清|无需转账|→|¥77\.77|共 1 笔结清|团队总支出|我的账务/);
    if (participant) expect(text).not.toContain('小周');
  });

  it('complete=false 且本人快照净额为零时，不把暂计零净额标为已结清', async () => {
    const harness = makeHarness({ participant: true });
    harness.getSettlementSnapshot.mockResolvedValue({
      balances: [{ member_id: 'm0', due: 0, paid: 0, net: 0 }],
      transfers: [], balanced: true, complete: false,
    });
    harness.listSyncConflicts.mockResolvedValue([]);
    harness.mount();
    await screen.findByTestId('expense-settlement-incomplete');
    expect(screen.getByTestId('settlement-panel').textContent).toContain('暂无法确认净额');
    expectNoConclusion();
  });

  it('桌面删除一笔后仅可撤销 5 秒，过期账单不会加入下一次撤销', async () => {
    const harness = makeHarness({ rows: [meal, even], canDelete: true });
    harness.services.expenses.deleteExpense = vi.fn(async () => undefined);
    const restore = vi.fn(async () => even);
    harness.services.expenses.restoreExpense = restore;
    harness.mount();
    await screen.findByTestId('expense-row-meal');
    vi.useFakeTimers();

    harness.listExpensesAll.mockResolvedValueOnce([even]);
    await act(async () => { fireEvent.click(screen.getByTestId('delete-expense-meal')); });
    const notice = screen.getByTestId('expense-undo');
    expect(notice.textContent).toContain('账单已删除');
    fireEvent.mouseEnter(notice);
    fireEvent.focus(within(notice).getByRole('button', { name: '撤销' }));
    act(() => vi.advanceTimersByTime(4_999));
    expect(within(notice).getByRole('button', { name: '撤销' }).hasAttribute('disabled')).toBe(false);
    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByTestId('expense-undo')).toBeNull();
    expect(screen.queryByTestId('expense-row-meal')).toBeNull();

    const slowRefresh = pending<Expense[]>();
    harness.listExpensesAll.mockReturnValueOnce(slowRefresh.promise);
    await act(async () => { fireEvent.click(screen.getByTestId('delete-expense-even')); });
    harness.listExpensesAll.mockResolvedValueOnce([even]);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '撤销' })); });
    expect(restore.mock.calls).toEqual([[plan.id, 'even']]);
    await act(async () => slowRefresh.resolve([]));
    expect(screen.getByTestId('expense-row-even')).toBeTruthy();
    expect(screen.queryByTestId('expense-undo')).toBeNull();
  });

  it.each(['撤销', '到期'])('手机删除后立即记账，原提示%s不重置草稿或备注焦点', async (action) => {
    vi.stubGlobal('matchMedia', (media: string) => ({
      media, matches: media.includes('max-width:768px'), addEventListener: vi.fn(), removeEventListener: vi.fn(),
      addListener: vi.fn(), removeListener: vi.fn(),
    }));
    const harness = makeHarness({ canCreate: true, canDelete: true });
    const restore = vi.fn(async () => meal);
    harness.services.expenses.restoreExpense = restore;
    harness.services.expenses.deleteExpense = vi.fn(async () => undefined);
    harness.mount();
    fireEvent.click(await screen.findByTestId('expense-card-meal'));
    vi.useFakeTimers();
    harness.listExpensesAll.mockResolvedValueOnce([]);
    await act(async () => { fireEvent.click(screen.getByTestId('delete-expense-meal')); });
    const notice = screen.getByTestId('expense-undo');
    act(() => vi.advanceTimersByTime(2_000));
    fireEvent.click(screen.getByTestId('add-expense'));
    const sheet = screen.getByRole('dialog', { name: '记一笔' });
    expect(within(sheet).getByTestId('expense-undo')).toBe(notice);
    const note = within(sheet).getByLabelText('备注') as HTMLTextAreaElement;
    fireEvent.change(note, { target: { value: '下一笔' } });
    act(() => note.focus());
    act(() => vi.advanceTimersByTime(2_999));
    const undo = within(notice).getByRole('button', { name: '撤销' });
    if (action === '撤销') {
      expect(fireEvent.mouseDown(undo)).toBe(false);
      await act(async () => { fireEvent.click(undo); });
      expect(restore.mock.calls).toEqual([[plan.id, 'meal']]);
    } else {
      act(() => vi.advanceTimersByTime(1));
      expect(restore).not.toHaveBeenCalled();
    }
    expect(screen.queryByTestId('expense-undo')).toBeNull();
    expect(document.activeElement).toBe(note);
    expect(note.value).toBe('下一笔');
  });

  it('手机连续删除重置撤销窗口，逐笔撤销失败可重试且不自动展开结算', async () => {
    vi.stubGlobal('matchMedia', (media: string) => ({
      media, matches: media.includes('max-width:768px'), addEventListener: vi.fn(), removeEventListener: vi.fn(),
      addListener: vi.fn(), removeListener: vi.fn(),
    }));
    const harness = makeHarness({ rows: [meal, even], canDelete: true });
    const restore = vi.fn(async () => meal).mockRejectedValueOnce(new Error('暂时无法恢复'));
    harness.services.expenses.restoreExpense = restore;
    harness.services.expenses.deleteExpense = vi.fn(async () => undefined);
    harness.mount();
    await screen.findByTestId('expense-card-meal');
    vi.useFakeTimers();
    for (const [id, remaining] of [['meal', [even]], ['even', []]] as const) {
      fireEvent.click(screen.getByTestId(`expense-card-${id}`));
      harness.listExpensesAll.mockResolvedValueOnce([...remaining]);
      await act(async () => { fireEvent.click(screen.getByTestId(`delete-expense-${id}`)); });
      expect(screen.queryByTestId(`expense-card-${id}`)).toBeNull();
      expect(screen.queryByTestId('settlement-panel')).toBeNull();
      act(() => vi.advanceTimersByTime(4_000));
    }
    const undo = async (name: string) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
    await undo('撤销上一笔');
    expect(screen.getByTestId('expense-action-error').textContent).toContain('暂时无法恢复');
    await undo('撤销上一笔');
    expect(screen.queryByTestId('expense-action-error')).toBeNull();
    await undo('撤销');
    expect(restore.mock.calls).toEqual([[plan.id, 'even'], [plan.id, 'even'], [plan.id, 'meal']]);
    expect(screen.queryByText('账单已删除')).toBeNull();
  });

  it.each([1280, 390])('waits for the late conflict result and retries failures at %ipx', async (width) => {
    vi.stubGlobal('matchMedia', (media: string) => ({
      media, matches: width <= 768 && media.includes('max-width:768px'), addEventListener: vi.fn(),
      removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(),
    }));
    const harness = makeHarness();
    const bills = pending<Expense[]>();
    const team = pending<Member[]>();
    const snapshot = pending<ExpenseSettlementSnapshot>();
    const conflicts = pending<typeof conflictRows>();
    harness.listExpensesAll.mockReturnValueOnce(bills.promise);
    harness.listMembers.mockReturnValueOnce(team.promise);
    harness.getSettlementSnapshot.mockReturnValueOnce(snapshot.promise);
    harness.listSyncConflicts.mockReturnValueOnce(conflicts.promise);
    harness.mount();
    expectNoConclusion();
    await act(async () => {
      bills.resolve([meal]); team.resolve(members); snapshot.resolve(balancedTeam);
    });
    if (width === 390) {
      expect(screen.queryByTestId('settlement-panel')).toBeNull();
      expect(screen.getByRole('button', { name: '查看结算' }).hasAttribute('disabled')).toBe(true);
      expect(screen.getByText('正在核对账单')).toBeTruthy();
    } else expect(screen.getByTestId('settlement-panel').textContent).toContain('正在核对账单');
    expect(width === 390 ? screen.getByTestId('expense-card-meal') : screen.getByRole('table')).toBeTruthy();
    expectNoConclusion();
    await act(async () => conflicts.reject(new Error('conflicts unavailable')));
    if (width === 390) {
      expect(screen.queryByTestId('settlement-panel')).toBeNull();
      expect(screen.getByText('暂时无法确认结算结果')).toBeTruthy();
    } else expect(screen.getByTestId('settlement-panel').textContent).toContain('暂时无法确认结算结果');
    expectNoConclusion();
    const retryConflicts = pending<typeof conflictRows>();
    harness.listSyncConflicts.mockReturnValueOnce(retryConflicts.promise);
    await act(async () => { fireEvent.click(screen.getByTestId('expense-load-retry')); });
    expectNoConclusion();
    await act(async () => retryConflicts.resolve([]));
    if (width === 390) {
      expect(screen.queryByTestId('settlement-panel')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: '查看结算' }));
    }
    expect(screen.getByTestId('settlement-panel').textContent).toContain('小周 → 小林 ¥60');
    expect(document.body.textContent).toContain('团队总支出（全部记录金额）¥120');
    const refreshing = pending<ExpenseSettlementSnapshot>();
    harness.getSettlementSnapshot.mockReturnValueOnce(refreshing.promise);
    harness.listSyncConflicts.mockResolvedValueOnce(conflictRows);
    await act(async () => notifySyncConflictsChanged());
    expectNoConclusion();
    await act(async () => refreshing.resolve(balancedTeam));
    expect(document.body.textContent).toContain('以下为暂计金额');
    expectNoConclusion();
    harness.listExpensesAll.mockResolvedValueOnce([meal, even]);
    await act(async () => notifySyncConflictsChanged());
    expect(screen.queryByTestId('expense-sync-conflict-notice')).toBeNull();
    expect(document.body.textContent).toContain('全部记录金额）¥240');
    expect(document.body.textContent).toContain('小周 → 小林 ¥60');
    expect(screen.getAllByText('餐饮')).toHaveLength(2);
  });

  it('账单和成员首次失败优先于等待中的冲突；重试完成后才展示空账本', async () => {
    const harness = makeHarness({ rows: [] });
    harness.listExpensesAll.mockRejectedValueOnce(new Error('账单失败'));
    harness.listMembers.mockRejectedValueOnce(new Error('成员失败'));
    const oldConflicts = pending<typeof conflictRows>();
    harness.listSyncConflicts.mockReturnValueOnce(oldConflicts.promise);
    harness.getSettlementSnapshot.mockResolvedValue({ balances: [], transfers: [], balanced: true, complete: true });
    harness.mount();
    await screen.findByText(/暂时无法确认结算结果/);
    expectNoConclusion();
    fireEvent.click(screen.getByTestId('expense-load-retry'));
    await screen.findByText('还没有账单');
    await act(async () => oldConflicts.resolve(conflictRows));
    expect(screen.queryByTestId('expense-sync-conflict-notice')).toBeNull();
    expect(document.body.textContent).toContain('还没有共同支出');
  });

  it('只有个人记录时，团队不发布结清结论', async () => {
    const harness = makeHarness({ rows: [{ ...meal, split_mode: 'exclude_all', shares: {} }] });
    harness.getSettlementSnapshot.mockResolvedValue({
      balances: members.map(({ id }) => ({ member_id: id, due: 0, paid: 0, net: 0 })),
      transfers: [], balanced: true, complete: true,
    });
    harness.mount();
    await screen.findByText(/还没有共同支出/);
    expect(document.body.textContent).not.toMatch(/已结清|无需转账|→/);
    expect(document.body.textContent).toContain('全部记录金额）¥120');
    expect(document.body.textContent).toContain('参与结算金额）¥0');
  });

  it.each([false, true])('空账本的活跃成员零余额不能作为结清依据（受限成员 %s）', async (participant) => {
    const harness = makeHarness({ participant, rows: [] });
    harness.getSettlementSnapshot.mockResolvedValue({
      balances: members.filter(({ id }) => !participant || id === 'm0')
        .map(({ id }) => ({ member_id: id, due: 0, paid: 0, net: 0 })),
      transfers: [], balanced: true, complete: true,
    });
    harness.mount();
    await screen.findByText('还没有账单');
    expect(screen.getAllByText(participant ? '本人可见账单中没有共同支出。' : '还没有共同支出。')).toHaveLength(1);
    expect(document.body.textContent).not.toMatch(/已结清|无需转账|→/);
    if (participant) expect(document.body.textContent).not.toMatch(/¥0|小周/);
  });

  it('只有个人记录且本人余额为零时仅提示一次，不显示结清', async () => {
    const harness = makeHarness({ participant: true, rows: [{ ...meal, split_mode: 'exclude_all', shares: {} }] });
    harness.getSettlementSnapshot.mockResolvedValue({
      balances: [{ member_id: 'm0', due: 0, paid: 0, net: 0 }], transfers: [], balanced: true, complete: true,
    });
    harness.mount();
    await screen.findByText('我的账务');
    expect(screen.getAllByText('本人可见账单中没有共同支出。')).toHaveLength(1);
    expectNoConclusion();
  });

  it('有未结老成员转账时，不因当前成员净额为零而隐藏建议', () => {
    const panelMembers = members.map((member) => ({ ...member, role: member.role as Member['role'] }));
    const settlement = {
      due: { m0: 0, m1: 0 }, paid: { m0: 0, m1: 0 }, net: { m0: 0, m1: 0 }, balanced: true,
      transfers: [{ from: 'departed', to: 'm0', amount: 4500 }],
    };
    render(<SettlementPanel settlement={settlement} members={panelMembers} hasSharedExpenses />);
    expect(screen.getByText(/未知成员 → 小林/)).toBeTruthy();
    expect(screen.getByText('¥45')).toBeTruthy();
    expect(screen.queryByText('所有人已结清，无需转账')).toBeNull();
  });

  it('waits for snapshot and conflict together and shows zero only after confirmed success', async () => {
    const harness = makeHarness({ rows: [even] });
    const snapshot = pending<ExpenseSettlementSnapshot>();
    const conflicts = pending<typeof conflictRows>();
    harness.getSettlementSnapshot.mockReturnValueOnce(snapshot.promise);
    harness.listSyncConflicts.mockReturnValueOnce(conflicts.promise);
    harness.mount();
    await act(async () => conflicts.resolve([]));
    expectNoConclusion();
    await act(async () => snapshot.resolve({ balances: [
      { member_id: 'm0', due: 12000, paid: 12000, net: 0 },
      { member_id: 'm1', due: 0, paid: 0, net: 0 },
    ], transfers: [], balanced: true, complete: true }));
    expect(document.body.textContent).toContain('所有人已结清，无需转账');
  });

  it.each([false, true])('never labels an unbalanced snapshot settled; limited role %s', async (participant) => {
    const harness = makeHarness({ participant, rows: participant ? [meal] : [even] });
    harness.getSettlementSnapshot.mockResolvedValue(participant ? unbalancedSelf : unbalancedTeam);
    harness.mount();
    await screen.findByText(/账单金额未对平/);
    expectNoConclusion();
    expect(document.body.textContent).toContain('餐饮');
    if (participant) expect(document.body.textContent).not.toMatch(/团队总支出|小周/);
  });

  it('participant receives only self balance and self-scoped empty shared-spend wording', async () => {
    const harness = makeHarness({ participant: true, rows: [{ ...meal, split_mode: 'exclude_all', shares: {} }] });
    harness.mount();
    await screen.findByText('本人可见账单中没有共同支出。');
    expect(screen.getAllByText('应收 ¥60')).toHaveLength(2);
    const text = document.body.textContent ?? '';
    expect(text).not.toMatch(/所有人|全体|团队总支出|小周|无需转账|已结清/);
    expect(harness.getSettlementSnapshot).toHaveBeenCalledTimes(1);
  });

  it('treats a missing required conflict capability as unavailable rather than conflict-free', async () => {
    const harness = makeHarness();
    Reflect.deleteProperty(harness.services.plans, 'listSyncConflicts');
    harness.mount();
    await screen.findByText(/暂时无法确认结算结果/);
    expectNoConclusion();
  });

  it('个人消费与共同支出混记时分别显示全部记录、参与结算金额和转账', async () => {
    const harness = makeHarness({ rows: [
      { ...meal, split_mode: 'exclude_all', shares: {} },
      { ...meal, id: 'shared', amount: 6000, shares: { m0: 3000, m1: 3000 } },
    ] });
    harness.getSettlementSnapshot.mockResolvedValue({ balanced: true, complete: true, balances: [
      { member_id: 'm0', due: 3000, paid: 6000, net: 3000 },
      { member_id: 'm1', due: 3000, paid: 0, net: -3000 },
    ], transfers: [{ from: 'm1', to: 'm0', amount: 3000 }] });
    harness.mount();
    await screen.findByText(/小周 → 小林/);
    expect(document.body.textContent).toContain('全部记录金额）¥180');
    expect(document.body.textContent).toContain('参与结算金额）¥60');
    expect(document.body.textContent).toContain('小周 → 小林 ¥30');
  });

  it('行程分类单独重试，返回 null 仍可确认账单', async () => {
    const harness = makeHarness();
    harness.getActiveItinerary.mockRejectedValueOnce(new Error('分类失败'));
    harness.mount();
    await screen.findByText(/小周 → 小林/);
    expect(screen.queryByText('按阶段汇总')).toBeNull();
    fireEvent.click(screen.getByText('重试行程分类'));
    await screen.findByText('按阶段汇总');
    expect(harness.getSettlementSnapshot).toHaveBeenCalledTimes(1);
  });

  it.each([1280, 390])('受限成员在 %ipx 只显示本人快照，刷新失败不沿用旧金额', async (width) => {
    vi.stubGlobal('matchMedia', (media: string) => ({
      media, matches: width <= 768 && media.includes('max-width:768px'),
      addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(),
    }));
    const harness = makeHarness({ participant: true });
    harness.listExpensesAll.mockResolvedValueOnce([{ ...meal, shares: { m0: 11000, m1: 1000 } }]);
    harness.getSettlementSnapshot.mockResolvedValueOnce({ balanced: true, complete: true, transfers: [], balances: [
      { member_id: 'm0', due: 11000, paid: 12000, net: 1000 },
    ] });
    harness.mount();
    expectNoConclusion();
    if (width === 390) fireEvent.click(await screen.findByRole('button', { name: '查看结算' }));
    await screen.findByText('我的账务');
    expect(screen.getAllByText('应收 ¥10')).toHaveLength(2);
    expect(document.body.textContent).not.toMatch(/团队总支出|小周|→|¥60/);
    const refresh = pending<ExpenseSettlementSnapshot>();
    harness.getSettlementSnapshot.mockReturnValueOnce(refresh.promise);
    await act(async () => notifySyncConflictsChanged());
    expect(screen.queryByText('我的账务')).toBeNull();
    expectNoConclusion();
    await act(async () => refresh.reject(new Error('结算刷新失败')));
    expectNoConclusion();
    fireEvent.click(screen.getByTestId('expense-load-retry'));
    await screen.findByText('我的账务');
    expect(screen.getAllByText('应收 ¥60')).toHaveLength(2);
    expect(document.body.textContent).toContain('本人可见账单 1 笔');
  });

  it('retries an initial snapshot failure and keeps null itinerary independent', async () => {
    const harness = makeHarness();
    harness.getSettlementSnapshot.mockRejectedValueOnce(new Error('snapshot unavailable'));
    harness.mount();
    await screen.findByText(/暂时无法确认结算结果/);
    expectNoConclusion();
    const retry = pending<ExpenseSettlementSnapshot>();
    harness.getSettlementSnapshot.mockReturnValueOnce(retry.promise);
    await act(async () => { fireEvent.click(screen.getByTestId('expense-load-retry')); });
    expectNoConclusion();
    await act(async () => retry.resolve(balancedTeam));
    expect(document.body.textContent).toContain('小周 → 小林 ¥60');
    expect(harness.listExpensesAll).toHaveBeenCalledTimes(2);
    expect(harness.listSyncConflicts).toHaveBeenCalledTimes(2);
    expect(harness.listMembers).toHaveBeenCalledTimes(1);
    expect(harness.getActiveItinerary).toHaveBeenCalledTimes(1);
  });
});
