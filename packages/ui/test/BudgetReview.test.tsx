// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Expense } from '@tripatlas/core/types';
import { OnlineServicesProvider } from '../src/online/services.js';
import { BudgetReview } from '../src/online/pages/BudgetReview.js';
import { buildEmptyTrip } from '../src/online/lib/emptyTrip.js';
import { createStubServices } from './support/serviceStubs.js';

const comparison = /超出预算|低于预算|与预算持平|相差/;
const bill: Expense = {
  id: 'ride', occurred_on: '2026-01-02', phase_auto: true, category: '当地交通', payment_method: '现金',
  payer_id: 'm', amount: 72000, currency: 'CNY', unit_basis: 'per_group', split_mode: 'equal',
  participants: ['m'], shares: { m: 72000 }, budget_item_id: 'car', note: '机场接驳',
};

function mount(rows: Expense[], { bound = false, hasBudget = true, multiple = false } = {}) {
  const services = createStubServices(async () => { throw new Error('unexpected request'); });
  const list = vi.fn(async () => rows);
  services.expenses.listExpensesAll = list;
  const data = buildEmptyTrip();
  data.days = [{ day_no: 1, title: '出发', date: '2026-01-02', place_keys: [], slots: { morning: '', afternoon: '', evening: '' } }];
  data.budget_items = hasBudget ? [{ id: 'car', item: '包车', category: '当地交通', day_no: 1, low: 500, high: 700 }] : [];
  if (multiple) data.budget_items.push({ id: 'bus', item: '公交', category: '当地交通', day_no: 1, low: 20, high: 20 });
  const host = document.createElement('div');
  host.innerHTML = '<section id="costpanel"><div class="ovcard"></div></section>';
  document.body.append(host);
  render(<OnlineServicesProvider services={services}>
    <BudgetReview host={host} planId="plan" bound={bound} data={data} liveExpenses={null} permissions={{ members: [], myMemberId: 'm' }}
      phases={[{ id: 'one', name: '海口', source: 'manual', start_day_no: 1, end_day_no: 1 }]} />
  </OnlineServicesProvider>);
  return { list, services, open: () => fireEvent.click(screen.getByRole('button', { name: /预算复盘/ })) };
}

afterEach(() => { cleanup(); document.body.replaceChildren(); });

describe('行程预算复盘', () => {
  it('展开才读账单，逐项核对后点金额打开原单，失效关联单独归类', async () => {
    const { open, list } = mount([bill, { ...bill, id: 'other', note: '夜宵', amount: 3800, budget_item_id: 'missing' }]);
    expect(list).not.toHaveBeenCalled();
    open();
    const phase = await screen.findByText('海口');
    const summary = within(phase.closest('summary')!);
    expect(summary.getByText('超出预算 ¥120')).toBeTruthy();
    fireEvent.click(phase);
    expect(screen.getByText(/包车/)).toBeTruthy();
    expect(screen.getByText('预算 ¥600')).toBeTruthy();
    expect(screen.getByText('¥720')).toBeTruthy();
    expect(screen.getByText('超出预算 ¥120')).toBe(summary.getByText('超出预算 ¥120'));
    expect(screen.getByText(/未关联支出/).textContent).toContain('¥38');
    fireEvent.click(screen.getByRole('button', { name: /机场接驳/ }));
    const detail = await screen.findByTestId('expense-detail');
    expect(within(detail).getByText('机场接驳')).toBeTruthy();
    expect(within(detail).queryByText('夜宵')).toBeNull();
  });

  it.each([
    [58600, '低于预算 ¥14'],
    [60000, '与预算持平'],
  ] as const)('已关联 %i 分时，单项阶段展开后只显示一次「%s」', async (amount, result) => {
    mount([{ ...bill, amount, shares: { m: amount } }]).open();
    fireEvent.click(await screen.findByText('海口'));
    expect(screen.getByText(result)).toBeTruthy();
    expect(document.body.textContent).not.toContain('相差');
  });

  it('多项阶段保留汇总和各项目的预算、差额与原单入口', async () => {
    mount([bill, { ...bill, id: 'fare', note: '车票', budget_item_id: 'bus', amount: 1500, shares: { m: 1500 } }], { multiple: true }).open();
    const phase = await screen.findByText('海口');
    fireEvent.click(phase);
    const summary = within(phase.closest('summary')!);
    expect(summary.getByText('预算 ¥620')).toBeTruthy();
    expect(summary.getByText('超出预算 ¥115')).toBeTruthy();
    expect(screen.getByText('预算 ¥600')).toBeTruthy();
    expect(screen.getByText('超出预算 ¥120')).toBeTruthy();
    expect(screen.getByText('预算 ¥20')).toBeTruthy();
    expect(screen.getByText('低于预算 ¥5')).toBeTruthy();
    expect(screen.getByRole('button', { name: /机场接驳.*¥720/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /车票.*¥15/ })).toBeTruthy();
  });

  it('未设预算时账单仍列入未关联支出，不显示差额', async () => {
    mount([bill], { hasBudget: false }).open();
    await screen.findByText('未设预算');
    expect(screen.getByText(/未关联支出/).textContent).toContain('¥720');
    expect(document.body.textContent).not.toMatch(comparison);
  });

  it('没有账单时不把整个预算当成节省金额', async () => {
    mount([]).open();
    fireEvent.click(await screen.findByText('海口'));
    expect(screen.getByText('尚无关联账单')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(comparison);
  });

  it('多币种按原币列出，阶段和项目分别说明不可比原因', async () => {
    mount([bill, { ...bill, id: 'usd', currency: 'USD', amount: 1400, shares: { m: 1400 } }]).open();
    fireEvent.click(await screen.findByText('海口'));
    expect(screen.getByText(/¥720 .* USD 14/)).toBeTruthy();
    expect(screen.getByText('范围或币种不同')).toBeTruthy();
    expect(screen.getByText('币种不同')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(comparison);
  });

  it('加载失败可重试，份额裁剪时不出现原单或推算金额', async () => {
    const { list, open } = mount([{ ...bill, payer_id: '' }]);
    list.mockRejectedValueOnce(new Error('offline'));
    open();
    fireEvent.click(await screen.findByRole('button', { name: '重新加载' }));
    await screen.findByText(/无法读取完整账单/);
    expect(document.body.textContent).not.toMatch(/机场接驳|¥720/);
    expect(document.body.textContent).not.toMatch(comparison);
  });

  it('存在尚未计入的冲突账单时不计算差额', async () => {
    const { services, open } = mount([bill], { bound: true });
    services.plans.listSyncConflicts = async () => [{ conflictId: 'c', planId: 'plan', register: 'expense/e/revision', candidates: [] }];
    open();
    await screen.findByText(/账单冲突尚未解决/);
    expect(document.body.textContent).not.toMatch(comparison);
  });
});
