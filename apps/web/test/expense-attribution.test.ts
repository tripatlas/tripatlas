/**
 * 账单有效归属在节点小计里的落地：
 * - 挂了预算项 → 跟着预算项的类别 + 绑定节点走（改挂别的预算项就从原节点移走）；
 * - 没挂预算项 → 按账单自身 node_key 归属，类别不匹配也计入该节点小计；
 * - 预算项失效 → 回退账单自身类别与 node_key。
 */
import { describe, expect, it, vi } from 'vitest';
import { buildLiveNodes } from '@tripatlas/core/live';
import type { Expense, TripData } from '@tripatlas/core/types';

vi.mock('../src/services/http/onlineApi', () => ({
  computeShares: () => [],
  sharesToRecord: () => ({}),
  createExpense: vi.fn(),
  updateExpense: vi.fn(),
  deleteExpense: vi.fn(),
  listMembers: vi.fn(async () => []),
  listExpensesAll: vi.fn(async () => []),
  listExpenses: vi.fn(async () => []),
}));

import { buildBillIndex, buildSpendIndex } from '@tripatlas/ui/online';
import { buildReferenceTrip } from './support/data/referenceTrip';

function expense(id: string, amount: number, occurredOn: string, extra: Partial<Expense>): Expense {
  return {
    id,
    occurred_on: occurredOn,
    phase_auto: true,
    category: '餐饮',
    payment_method: '未指定',
    payer_id: 'm1',
    amount,
    currency: 'CNY',
    unit_basis: 'per_group',
    split_mode: 'equal',
    participants: ['m1'],
    shares: { m1: amount },
    ...extra,
  } as Expense;
}

describe('节点小计 · 有效归属', () => {
  const base = buildReferenceTrip();
  const nodes = buildLiveNodes(base);
  const lunch = nodes.find((node) => node.day_no === 2 && node.key === 'd2-meal-lunch')!;
  const day2Date = base.days.find((day) => day.day_no === 2)!.date!;
  const ticketItem = base.budget_items.find(
    (item) => item.day_no === 2 && item.category === '门票' && Boolean(item.id),
  )!;
  const targetSpot = nodes.find(
    (node) => node.day_no === 2 && node.kind === 'spot' && node.place_type === 'spot' && node.key !== lunch.key,
  )!;
  const trip: TripData = {
    ...base,
    budget_items: base.budget_items.map((item) =>
      item.id === ticketItem.id ? { ...item, node_key: targetSpot.key } : item,
    ),
  };

  it('未挂预算项：按有效节点归属节点小计，类别不一致也保留在节点下', () => {
    const ok = expense('e1', 5000, day2Date, { category: '餐饮', node_key: lunch.key, budget_item_id: null });
    const wrongCategory = expense('e2', 7000, day2Date, {
      category: '购物',
      node_key: lunch.key,
      budget_item_id: null,
    });
    const spend = buildSpendIndex([ok, wrongCategory], trip);
    expect(spend.byNode[lunch.key]).toEqual({ count: 2, cents: 12000 });
    expect(spend.byDay['2']).toEqual({ count: 2, cents: 12000 });
  });

  it('挂了预算项：以预算项的类别 + 绑定节点为准，从原节点移走且不重复计算', () => {
    // 账单原本写在午餐节点上，但改挂了绑定到景点的门票预算项 → 归属移到景点（类别门票）
    const moved = expense('e3', 3000, day2Date, {
      category: '餐饮',
      node_key: lunch.key,
      budget_item_id: ticketItem.id,
    });
    const bills = buildBillIndex([moved], trip);
    expect(bills.byNode[lunch.key]).toBeUndefined();
    expect(bills.byNode[targetSpot.key]).toHaveLength(1);
    const spend = buildSpendIndex([moved], trip);
    expect(spend.byNode[lunch.key]).toBeUndefined();
    expect(spend.byNode[targetSpot.key]).toEqual({ count: 1, cents: 3000 });
    // 当天小计不看归属，只看 occurred_on
    expect(spend.byDay['2']).toEqual({ count: 1, cents: 3000 });
  });

  it('预算项已失效时回退账单自身类别与节点（仍按 node_key 归入景点节点）', () => {
    const dangling = expense('e4', 1200, day2Date, {
      category: '购物',
      node_key: targetSpot.key,
      budget_item_id: 'b-missing',
    });
    const spend = buildSpendIndex([dangling], trip);
    expect(spend.byNode[targetSpot.key]).toEqual({ count: 1, cents: 1200 });
    expect(spend.byDay['2']).toEqual({ count: 1, cents: 1200 });
  });
});
