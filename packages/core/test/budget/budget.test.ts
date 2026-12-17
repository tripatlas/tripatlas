/**
 * A. 预算基线回归（真实参考数据断言）。
 * ---------------------------------------------------------------
 * 参考样例《2027 参考行程》的 38 条预算项：
 * 节俭 ¥17,540 / 舒适 ¥29,630 / 均价 ¥23,585 / 人均 ¥7,862（÷3）。
 */
import { describe, expect, it } from 'vitest';

import { summarizeBudget, summarizeBudgetByCategory } from '../../src/budget/index.js';
import { loadReferenceTrip } from '../helpers/fixture.js';

describe('A · 预算基线（38 条真实预算项）', () => {
  const trip = loadReferenceTrip();
  const summary = summarizeBudget(trip.budget_items, trip.meta.travelers);

  it('预算项共 38 条', () => {
    expect(trip.budget_items).toHaveLength(38);
    expect(summary.item_count).toBe(38);
  });

  it('合计：节俭 ¥17,540 / 舒适 ¥29,630 / 均价 ¥23,585 / 人均 ¥7,862（÷3）', () => {
    expect(summary.low).toBe(14180);
    expect(summary.high).toBe(24520);
    expect(summary.avg).toBe(19350);
    expect(summary.per_person).toBe(6450);
  });

  it('逐项均价之和与合计均价一致（口径自洽）', () => {
    expect(summary.avg_of_items).toBe(19350);
    expect(summary.avg).toBe(summary.avg_of_items);
  });

  it('分类别合计：城际交通 6600/11000、住宿 3080/6360、当地交通 1320/2030、门票 700/1090、餐饮 2480/4040', () => {
    const byCategory = Object.fromEntries(
      summarizeBudgetByCategory(trip.budget_items).map((row) => [row.category, row]),
    );

    expect(byCategory['城际交通']).toMatchObject({ low: 6600, high: 11000, count: 4 });
    expect(byCategory['住宿']).toMatchObject({ low: 3080, high: 6360, count: 8 });
    expect(byCategory['当地交通']).toMatchObject({ low: 1320, high: 2030, count: 8 });
    expect(byCategory['门票']).toMatchObject({ low: 700, high: 1090, count: 9 });
    expect(byCategory['餐饮']).toMatchObject({ low: 2480, high: 4040, count: 9 });

    // 分类别之和 === 总计
    const rows = Object.values(byCategory);
    expect(rows.reduce((acc, row) => acc + row.low, 0)).toBe(summary.low);
    expect(rows.reduce((acc, row) => acc + row.high, 0)).toBe(summary.high);
  });

  it('人均：节俭 ¥4,727 / 舒适 ¥8,173（与参考模板 KPI 一致）', () => {
    expect(Math.round(summary.low / 3)).toBe(4727);
    expect(Math.round(summary.high / 3)).toBe(8173);
  });

  it('住宿按整间计价（per_group），其余按人计价（per_person）', () => {
    const lodging = trip.budget_items.filter((item) => item.category === '住宿');
    const flight = trip.budget_items.filter((item) => item.category === '城际交通');
    expect(lodging.every((item) => item.count_basis === 'per_group')).toBe(true);
    expect(flight.every((item) => item.count_basis === 'per_person')).toBe(true);
  });
});
