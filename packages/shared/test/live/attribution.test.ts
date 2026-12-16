/**
 * 账单有效归属（`resolveExpenseAttribution`）：
 * 有命中预算项以预算项的类别 + 节点为准，否则回退账单自身的类别 + node_key。
 */
import { describe, expect, it } from 'vitest';
import { resolveExpenseAttribution } from '../../src/live/index.js';
import type { BudgetItem } from '../../src/types/index.js';

const items: BudgetItem[] = [
  { id: 'b1', day_no: 2, category: '餐饮', item: '午餐', low: 80, high: 120, node_key: 'd2-meal-lunch' },
  { id: 'b2', day_no: 2, category: '城际交通', item: '高铁', low: 100, high: 200 },
  { id: 'b3', day_no: 2, category: '住宿', item: '客栈', low: 300, high: 500 },
];

describe('resolveExpenseAttribution · 有效归属', () => {
  it('命中预算项：类别与节点以预算项为准，即使账单自身写了别的类别 / 节点', () => {
    const attr = resolveExpenseAttribution(items, {
      category: '住宿',
      budget_item_id: 'b1',
      node_key: 'd2-seg-seg-2-1',
    });
    expect(attr.category).toBe('餐饮');
    expect(attr.budgetItemId).toBe('b1');
    expect(attr.nodeKey).toBe('d2-meal-lunch');
    expect(attr.budgetItem?.id).toBe('b1');
  });

  it('预算项未绑定节点时，节点回退到账单自身的 node_key', () => {
    const attr = resolveExpenseAttribution(items, {
      category: '住宿',
      budget_item_id: 'b2',
      node_key: 'd2-meal-lunch',
    });
    expect(attr.category).toBe('城际交通');
    expect(attr.nodeKey).toBe('d2-meal-lunch');
  });

  it('未关联 / 预算项已失效：回退账单自身合法类别与 node_key', () => {
    const unlinked = resolveExpenseAttribution(items, { category: '城际交通', node_key: 'd2-meal-lunch' });
    expect(unlinked.category).toBe('城际交通');
    expect(unlinked.budgetItemId).toBeNull();
    expect(unlinked.nodeKey).toBe('d2-meal-lunch');
    expect(unlinked.budgetItem).toBeNull();

    const dangling = resolveExpenseAttribution(items, {
      category: '购物',
      budget_item_id: 'missing',
      node_key: 'd2-spot-x',
    });
    expect(dangling.category).toBe('购物');
    expect(dangling.budgetItemId).toBeNull();
    expect(dangling.nodeKey).toBe('d2-spot-x');
  });

  it('非法或未知类别归入「其他」', () => {
    expect(resolveExpenseAttribution(items, { category: '乱写' }).category).toBe('其他');
    expect(resolveExpenseAttribution(items, { category: '机票' }).category).toBe('其他');
    expect(resolveExpenseAttribution(items, { category: '交通' }).category).toBe('其他');
  });
});
