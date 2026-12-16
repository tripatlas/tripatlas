/**
 * B2. 分摊与结算：余数确定性、最少转账、双人均口径。
 */
import { describe, expect, it } from 'vitest';

import {
  personalStats,
  settle,
  SPLIT_SUM_MISMATCH,
  SplitSumMismatchError,
  splitByAmount,
  splitByRatio,
  splitEqual,
  splitExcludeAll,
  sumShares,
} from '../../src/split/index.js';
import type { Expense, Member } from '../../src/types/index.js';

describe('B2 · 均分余数确定性', () => {
  it('100 分 / 3 人 → 34 / 33 / 33，且 Σ === 100', () => {
    const shares = splitEqual(100, ['a', 'b', 'c']);
    expect(shares.map((s) => s.amount)).toEqual([34, 33, 33]);
    expect(sumShares(shares)).toBe(100);
  });

  it('100 分 / 6 人 → 17 / 17 / 17 / 17 / 16 / 16，且 Σ === 100', () => {
    const shares = splitEqual(100, ['a', 'b', 'c', 'd', 'e', 'f']);
    expect(shares.map((s) => s.amount)).toEqual([17, 17, 17, 17, 16, 16]);
    expect(sumShares(shares)).toBe(100);
  });

  it('顺序固定、可复现：多次调用结果完全一致', () => {
    const first = splitEqual(100, ['a', 'b', 'c']);
    const second = splitEqual(100, ['a', 'b', 'c']);
    expect(first).toEqual(second);
  });

  it('显式 order 决定余数归属（同样输入 → 同样输出）', () => {
    const shares = splitEqual(100, ['a', 'b', 'c'], ['c', 'b', 'a']);
    expect(shares.map((s) => s.member_id)).toEqual(['c', 'b', 'a']);
    expect(shares.map((s) => s.amount)).toEqual([34, 33, 33]);
    expect(splitEqual(100, ['a', 'b', 'c'], ['c', 'b', 'a'])).toEqual(shares);
  });

  it('整数除法时没有余数', () => {
    const shares = splitEqual(300, ['a', 'b', 'c']);
    expect(shares.map((s) => s.amount)).toEqual([100, 100, 100]);
  });
});

describe('B2 · 其他分摊方式', () => {
  /**
   * 期望值来源：**分摊算法** —— `by_amount`（**指定每人金额，总额须等于账单金额，否则报错**），
   * 错误码 `SPLIT_SUM_MISMATCH`（服务端错误码与 HTTP 映射）。
   * 因此 by_amount **不做任何比例化改写**：那会把 by_amount 悄悄变成 by_ratio，
   * 掩盖"账单金额与分摊明细对不上"这类数据矛盾。
   */
  it('按金额：指定额之和 ≠ 总额 → 抛 SPLIT_SUM_MISMATCH', () => {
    expect(() => splitByAmount(100, { a: 10, b: 20 }, ['a', 'b'])).toThrow(SPLIT_SUM_MISMATCH);
    try {
      splitByAmount(100, { a: 10, b: 20 });
      expect.unreachable('应当抛出 SPLIT_SUM_MISMATCH');
    } catch (error) {
      expect(error).toBeInstanceOf(SplitSumMismatchError);
      expect((error as SplitSumMismatchError).code).toBe('SPLIT_SUM_MISMATCH');
      expect((error as SplitSumMismatchError).expected).toBe(100);
      expect((error as SplitSumMismatchError).actual).toBe(30);
    }
  });

  it('按金额：指定额之和 > 总额同样报错（不做静默截断）', () => {
    expect(() => splitByAmount(100, { a: 80, b: 80 })).toThrow(SPLIT_SUM_MISMATCH);
  });

  it('按金额：指定额之和 === 总额 → 按指定值原样分摊', () => {
    const shares = splitByAmount(100, { a: 30, b: 70 }, ['a', 'b']);
    expect(shares.map((s) => s.member_id)).toEqual(['a', 'b']);
    expect(shares.map((s) => s.amount)).toEqual([30, 70]);
    expect(sumShares(shares)).toBe(100);
  });

  it('按比例：Σ === 总额', () => {
    const shares = splitByRatio(100, { a: 50, b: 30, c: 20 }, ['a', 'b', 'c']);
    expect(sumShares(shares)).toBe(100);
    expect(shares[0]?.amount).toBe(50);
  });

  it('排除成员：被排除者份额为 0，其余均分且 Σ === 总额', () => {
    const shares = splitExcludeAll(100, ['a', 'b', 'c'], ['c'], ['a', 'b', 'c']);
    expect(sumShares(shares)).toBe(100);
    expect(shares.find((s) => s.member_id === 'c')?.amount).toBe(0);
    expect(shares.find((s) => s.member_id === 'a')?.amount).toBe(50);
  });
});

describe('B2 · 结算最少转账（贪心净额抵消）', () => {
  it('构造需要 2 笔转账的样例，输出恰好 2 笔', () => {
    // 应付：A 100 / B 200 / C 300；已付：A 600 / B 0 / C 0
    const shares = [
      { member_id: 'A', amount: 100 },
      { member_id: 'B', amount: 200 },
      { member_id: 'C', amount: 300 },
    ];
    const result = settle(shares, { A: 600, B: 0, C: 0 });

    expect(result.balanced).toBe(true);
    expect(result.transfers).toHaveLength(2);
    expect(result.transfers).toEqual([
      { from: 'C', to: 'A', amount: 300 },
      { from: 'B', to: 'A', amount: 200 },
    ]);
    expect(result.net).toEqual({ A: 500, B: -200, C: -300 });
  });

  it('自检：Σ net === 0', () => {
    const result = settle([{ member_id: 'A', amount: 100 }], { A: 100 });
    expect(result.balanced).toBe(true);
    expect(Object.values(result.net).reduce((acc, v) => acc + v, 0)).toBe(0);
  });

  it('已结清时无需转账', () => {
    const result = settle([{ member_id: 'A', amount: 100 }], { A: 100 });
    expect(result.transfers).toHaveLength(0);
  });
});

describe('B2 · 双人均口径', () => {
  const members: Member[] = ['m1', 'm2', 'm3'].map((id) => ({
    id,
    user_id: `u-${id}`,
    plan_id: 'plan-1',
    display_name: id,
    role: 'participant' as const,
    contact: 'none' as const,
    joined_at: '2027-01-01T00:00:00.000Z',
    status: 'active' as const,
  }));

  it('有排除成员时，团队人均 ≠ 分摊口径人均', () => {
    const expenses: Expense[] = [
      {
        id: 'e1',
        occurred_on: '2031-05-01',
        phase_auto: true,
        category: '餐饮',
        payment_method: '微信',
        payer_id: 'm1',
        amount: 30000, // ¥300
        currency: 'CNY',
        unit_basis: 'per_group',
        split_mode: 'equal',
        participants: ['m1', 'm2', 'm3'],
        shares: { m1: 10000, m2: 10000, m3: 10000 },
      },
      {
        id: 'e2',
        occurred_on: '2031-05-01',
        phase_auto: true,
        category: '购物',
        payment_method: '现金',
        payer_id: 'm1',
        amount: 20000, // ¥200 —— m1 的私有支出，不参与分摊
        currency: 'CNY',
        unit_basis: 'per_group',
        split_mode: 'exclude_all',
        participants: [],
        shares: {},
      },
    ];

    const stats = personalStats(expenses, members);
    expect(stats.team_total).toBe(50000);
    expect(stats.share_total).toBe(30000);
    expect(stats.team_per_capita).toBe(16667);
    expect(stats.share_per_capita).toBe(10000);
    expect(stats.same).toBe(false);
    expect(stats.team_per_capita).not.toBe(stats.share_per_capita);
  });

  it('无排除成员时两个口径相等', () => {
    const expenses: Expense[] = [
      {
        id: 'e1',
        occurred_on: '2031-05-01',
        phase_auto: true,
        category: '餐饮',
        payment_method: '微信',
        payer_id: 'm1',
        amount: 30000,
        currency: 'CNY',
        unit_basis: 'per_group',
        split_mode: 'equal',
        participants: ['m1', 'm2', 'm3'],
        shares: { m1: 10000, m2: 10000, m3: 10000 },
      },
    ];
    const stats = personalStats(expenses, members);
    expect(stats.same).toBe(true);
    expect(stats.team_per_capita).toBe(stats.share_per_capita);
  });
});
