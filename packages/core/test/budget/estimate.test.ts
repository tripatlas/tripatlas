import { describe, expect, it } from 'vitest';

import type { BudgetItem } from '../../src/types/index.js';
import { estimateBudgetYuan, summarizeBudget } from '../../src/budget/index.js';

const ITEMS: BudgetItem[] = [
  { id: 'b1', day_no: 1, category: '住宿', item: '酒店', low: 300, high: 500, count_basis: 'per_group' },
  { id: 'b2', day_no: 1, category: '餐饮', item: '正餐', low: 100, high: 200, count_basis: 'per_person' },
];

describe('estimateBudgetYuan', () => {
  it('对合法预算项取节俭与舒适合计的中点（不是逐项 high 相加）', () => {
    const data = { budget_items: ITEMS };
    expect(estimateBudgetYuan(data, 2)).toBe(summarizeBudget(ITEMS, 2).avg);
    expect(estimateBudgetYuan(data, 2)).toBe(550);
  });

  it('同时接受已序列化的 JSON 文本', () => {
    expect(estimateBudgetYuan(JSON.stringify({ budget_items: ITEMS }), 3)).toBe(550);
  });

  it('过滤结构不合法的项；没有合法项返回 0', () => {
    expect(
      estimateBudgetYuan(
        { budget_items: [{ low: 100, high: 'oops' }, { low: null, high: 200 }, null, ...ITEMS] },
        2,
      ),
    ).toBe(550);
    expect(estimateBudgetYuan({ budget_items: [{ low: 'x', high: 2 }] }, 2)).toBe(0);
    expect(estimateBudgetYuan({ budget_items: 'nope' }, 2)).toBe(0);
  });

  it('非法输入、非法 JSON、非对象、非正整数人数安全处理', () => {
    expect(estimateBudgetYuan(null, 2)).toBe(0);
    expect(estimateBudgetYuan('{bad json', 2)).toBe(0);
    expect(estimateBudgetYuan([], 2)).toBe(0);
    expect(estimateBudgetYuan({ budget_items: ITEMS }, 0)).toBe(550);
    expect(estimateBudgetYuan({ budget_items: ITEMS }, 1.5)).toBe(550);
  });
});
