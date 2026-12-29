// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Expense } from '@tripatlas/core/types';
import { OnlineServicesProvider } from '../src/online/services.js';
import { BudgetReview } from '../src/online/pages/BudgetReview.js';
import { buildEmptyTrip } from '../src/online/lib/emptyTrip.js';
import { createStubServices } from './support/serviceStubs.js';

const bill: Expense = {
  id: 'ride', occurred_on: '2026-01-02', phase_auto: true, category: '当地交通', payment_method: '现金',
  payer_id: 'm', amount: 72000, currency: 'CNY', unit_basis: 'per_group', split_mode: 'equal',
  participants: ['m'], shares: { m: 72000 }, budget_item_id: 'car', note: '机场接驳',
};

function mount(rows: Expense[], bound = false) {
  const services = createStubServices(async () => { throw new Error('unexpected request'); });
  const list = vi.fn(async () => rows);
  services.expenses.listExpensesAll = list;
  const data = buildEmptyTrip();
  data.days = [{ day_no: 1, title: '出发', date: '2026-01-02', place_keys: [], slots: { morning: '', afternoon: '', evening: '' } }];
  data.budget_items = [{ id: 'car', item: '包车', category: '当地交通', day_no: 1, low: 500, high: 700 }];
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
    fireEvent.click(phase);
    expect(screen.getByText(/包车/)).toBeTruthy();
    expect(screen.getAllByText('相差 +¥120')).toHaveLength(2);
    expect(screen.getByText(/未关联支出/).textContent).toContain('¥38');
    fireEvent.click(screen.getByRole('button', { name: /机场接驳/ }));
    const detail = await screen.findByTestId('expense-detail');
    expect(within(detail).getByText('机场接驳')).toBeTruthy();
    expect(within(detail).queryByText('夜宵')).toBeNull();
  });

  it('加载失败可重试，份额裁剪时不出现原单或推算金额', async () => {
    const { list, open } = mount([{ ...bill, payer_id: '' }]);
    list.mockRejectedValueOnce(new Error('offline'));
    open();
    fireEvent.click(await screen.findByRole('button', { name: '重新加载' }));
    await screen.findByText(/无法读取完整账单/);
    expect(document.body.textContent).not.toMatch(/机场接驳|¥720|相差/);
  });

  it('存在尚未计入的冲突账单时不计算差额', async () => {
    const { services, open } = mount([bill], true);
    services.plans.listSyncConflicts = async () => [{ conflictId: 'c', planId: 'plan', register: 'expense/e/revision', candidates: [] }];
    open();
    await screen.findByText(/账单冲突尚未解决/);
    expect(screen.queryByText(/相差/)).toBeNull();
  });
});
