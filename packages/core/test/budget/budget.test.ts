/**
 * A. 预算基线（参考样例的 38 条预算项）。
 * ---------------------------------------------------------------
 * 节俭 ¥14,180 / 舒适 ¥24,520 / 均价 ¥19,350 / 人均 ¥6,450（÷3）。
 */
import { describe, expect, it } from 'vitest';

import {
  budgetItemAvg,
  summarizeBudget,
  summarizeBudgetByCategory,
} from '../../src/budget/index.js';
import { loadReferenceTrip } from '../helpers/fixture.js';

describe('A · 预算基线（38 条真实预算项）', () => {
  const trip = loadReferenceTrip();
  const summary = summarizeBudget(trip.budget_items, trip.meta.travelers);

  it('预算项共 38 条', () => {
    expect(trip.budget_items).toHaveLength(38);
    expect(summary.item_count).toBe(38);
  });

  it('合计：节俭 ¥14,180 / 舒适 ¥24,520 / 均价 ¥19,350 / 人均 ¥6,450（÷3）', () => {
    expect(trip.meta.travelers).toBe(3);
    expect(summary.travelers).toBe(3);
    expect(summary.low).toBe(14180);
    expect(summary.high).toBe(24520);
    expect(summary.avg).toBe(19350);
    expect(summary.per_person).toBe(6450);
    expect(summary.low).toBe(trip.budget_items.reduce((sum, item) => sum + item.low, 0));
    expect(summary.high).toBe(trip.budget_items.reduce((sum, item) => sum + item.high, 0));
  });

  it('逐项均价之和与合计均价一致（口径自洽）', () => {
    expect(summary.avg_of_items).toBe(19350);
    expect(summary.avg).toBe(summary.avg_of_items);
  });

  it('分类别合计：城际交通 6600/11000、住宿 3080/6360、当地交通 1320/2030、门票 700/1090、餐饮 2480/4040', () => {
    const rows = summarizeBudgetByCategory(trip.budget_items);
    expect(rows.map((row) => row.category)).toEqual([
      '城际交通',
      '住宿',
      '当地交通',
      '门票',
      '餐饮',
    ]);
    const byCategory = Object.fromEntries(rows.map((row) => [row.category, row]));

    expect(byCategory['城际交通']).toMatchObject({ low: 6600, high: 11000, count: 4 });
    expect(byCategory['住宿']).toMatchObject({ low: 3080, high: 6360, count: 8 });
    expect(byCategory['当地交通']).toMatchObject({ low: 1320, high: 2030, count: 8 });
    expect(byCategory['门票']).toMatchObject({ low: 700, high: 1090, count: 9 });
    expect(byCategory['餐饮']).toMatchObject({ low: 2480, high: 4040, count: 9 });

    // 分类别之和 === 总计
    expect(rows.reduce((acc, row) => acc + row.low, 0)).toBe(summary.low);
    expect(rows.reduce((acc, row) => acc + row.high, 0)).toBe(summary.high);
  });

  it('人均：节俭 ¥4,727 / 舒适 ¥8,173（与参考模板 KPI 一致）', () => {
    expect(Math.round(summary.low / 3)).toBe(4727);
    expect(Math.round(summary.high / 3)).toBe(8173);
  });

  it('住宿按整间计价（per_group），其余按人计价（per_person）', () => {
    const lodging = trip.budget_items.filter((item) => item.category === '住宿');
    const others = trip.budget_items.filter((item) => item.category !== '住宿');
    expect(lodging.length).toBeGreaterThan(0);
    expect(lodging.every((item) => item.count_basis === 'per_group')).toBe(true);
    expect(others.every((item) => item.count_basis === 'per_person')).toBe(true);
  });

  it('单项均价按 .5 取偶（100/101 → 100，101/102 → 102）', () => {
    const item = { id: 'b', day_no: 1, category: '门票' as const, item: 'x' };
    expect(budgetItemAvg({ ...item, low: 100, high: 101 })).toBe(100);
    expect(budgetItemAvg({ ...item, low: 101, high: 102 })).toBe(102);
  });

  it('每个预算项都满足非负整数且 low ≤ high', () => {
    for (const item of trip.budget_items) {
      expect(item.low).toBeGreaterThanOrEqual(0);
      expect(item.high).toBeGreaterThanOrEqual(item.low);
      expect(Number.isInteger(item.low)).toBe(true);
      expect(Number.isInteger(item.high)).toBe(true);
    }
  });
});
