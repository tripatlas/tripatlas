import { describe, expect, it } from 'vitest';
import { buildBudgetReview, buildRenderContext, renderCostDetail, renderCostSummary, reviewCostActuals } from '../../src/renderer/index.js';
import type { BudgetItem, Expense, Phase } from '../../src/types/index.js';
import { loadReferenceTrip } from '../helpers/fixture.js';

const item: BudgetItem = { id: 'car', day_no: 2, category: '当地交通', item: '接驳', low: 550, high: 650 };
const sample = loadReferenceTrip();
const data = { ...sample, budget_items: [item] };
const phases: Phase[] = [
  { id: 'start', name: '出发', start_day_no: 1, end_day_no: 2, source: 'manual' },
  { id: 'end', name: '返程', start_day_no: 2, end_day_no: 3, source: 'manual' },
];
const bill: Expense = {
  id: 'ride', occurred_on: data.days[1]!.date!, phase_auto: true, category: '其他', payment_method: '现金',
  payer_id: 'm', amount: 54001, currency: 'CNY', unit_basis: 'per_group', split_mode: 'equal',
  participants: ['m'], shares: { m: 54001 }, budget_item_id: 'car',
};

describe('预算复盘', () => {
  it('跨阶段日归前一阶段，按团队均价与原始整数分计算；失效关联和未关联独立计入', () => {
    const review = buildBudgetReview(data, phases, [bill, { ...bill, id: 'two', amount: 17999 },
      { ...bill, id: 'stale', budget_item_id: 'removed', amount: 2500 },
      { ...bill, id: 'unlinked', budget_item_id: null, amount: 3300, currency: 'EUR' },
    ])!;
    expect(review.groups[0]).toMatchObject({ phase: { id: 'start' }, budget: 60000, difference: 12000,
      items: [{ difference: 12000, totals: [{ currency: 'CNY', cents: 72000 }] }] });
    expect(review.groups[1]).toMatchObject({ budget: null, difference: null });
    expect(review.unlinked.totals).toEqual([{ currency: 'CNY', cents: 2500 }, { currency: 'EUR', cents: 3300 }]);
  });

  it('部分覆盖只比较已关联项目；未知预算不作零元处理', () => {
    const rows = [item, { ...item, id: 'boat' }];
    const group = buildBudgetReview({ ...data, budget_items: rows }, [], [bill])!.groups[0]!;
    expect(group.difference).toBeNull();
    expect(group.items.map(row => row.difference)).toEqual([-5999, null]);
    expect(buildBudgetReview({ ...data, budget_items: [] }, [], [bill])!.unlinked.budget).toBeNull();
  });

  it.each([
    { currency: 'USD', amount_cny: 12345 }, { occurred_on: '2020-01-01' },
    { phase_auto: false, phase_id: 'end' }, { unit_basis: 'per_person' as const, quantity: 1 },
    { split_mode: 'exclude_all' as const },
  ])('范围不一致不计算差额，也不让筛选后明细重新计算 %o', patch => {
    const expenses = [bill, { ...bill, id: 'extra', ...patch }];
    const group = buildBudgetReview(data, phases, expenses)!.groups[0]!;
    expect(group.difference).toBeNull();
    expect(group.items[0]!.difference).toBeNull();
    const actuals = reviewCostActuals(data, phases, expenses, [], true) ?? undefined;
    const ctx = buildRenderContext();
    expect(renderCostDetail(ctx, data, { day_no: 2 }, actuals)).not.toContain('costitem-diff');
    expect(renderCostSummary(ctx, data, undefined, actuals)).not.toContain('%');
  });

  it('裁剪份额不算全款，也不注入实际记账概览', () => {
    const partial = [{ ...bill, payer_id: '' }];
    expect(buildBudgetReview(data, phases, partial)).toBeNull();
    expect(reviewCostActuals(data, phases, partial, [], true)).toBeNull();
  });
});
