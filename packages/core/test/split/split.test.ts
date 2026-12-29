/**
 * B2. 分摊与结算：余数确定性、按余额排序生成转账建议、双人均口径。
 */
import { describe, expect, it } from 'vitest';

import {
  personalStats,
  settle,
  settleExpenses,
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
    for (let i = 0; i < 50; i += 1) {
      expect(splitEqual(100, ['a', 'b', 'c'])).toEqual(first);
    }
  });

  it('显式 order 决定余数归属（同样输入 → 同样输出）', () => {
    const shares = splitEqual(100, ['a', 'b', 'c'], ['c', 'b', 'a']);
    expect(shares.map((s) => s.member_id)).toEqual(['c', 'b', 'a']);
    expect(shares.map((s) => s.amount)).toEqual([34, 33, 33]);
    expect(splitEqual(100, ['a', 'b', 'c'], ['c', 'b', 'a'])).toEqual(shares);
  });

  it('整数除法时没有余数；负数总额（退款）同样满足 Σ === 总额', () => {
    expect(splitEqual(300, ['a', 'b', 'c']).map((s) => s.amount)).toEqual([100, 100, 100]);
    expect(sumShares(splitEqual(-100, ['a', 'b', 'c']))).toBe(-100);
  });

  it('不同总额与人数组合下 Σ 恒等于总额', () => {
    for (let total = 0; total <= 300; total += 1) {
      for (let n = 1; n <= 8; n += 1) {
        const ids = Array.from({ length: n }, (_, i) => `m${i}`);
        expect(sumShares(splitEqual(total, ids))).toBe(total);
      }
    }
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

  it('按比例：整除时按权重精确分配', () => {
    const shares = splitByRatio(1000, { a: 1, b: 2, c: 7 }, ['a', 'b', 'c']);
    expect(shares.map((s) => s.amount)).toEqual([100, 200, 700]);
    expect(sumShares(shares)).toBe(1000);
  });

  it('按比例：余数按固定顺序补齐，Σ === 总额', () => {
    const shares = splitByRatio(100, { a: 1, b: 1, c: 1 }, ['a', 'b', 'c']);
    expect(shares.map((s) => s.amount)).toEqual([34, 33, 33]);
    expect(sumShares(shares)).toBe(100);
    expect(sumShares(splitByRatio(100, { a: 50, b: 30, c: 20 }, ['a', 'b', 'c']))).toBe(100);
  });

  it('按比例：不同总额与权重下 Σ 恒等于总额，零权重抛错', () => {
    for (let total = 1; total <= 120; total += 1) {
      expect(sumShares(splitByRatio(total, { a: 3, b: 5, c: 7 }, ['a', 'b', 'c']))).toBe(total);
    }
    expect(() => splitByRatio(100, { a: 0, b: 0 })).toThrow();
  });

  it('按比例：支持有限正小数比例并精确分配余数', () => {
    expect(splitByRatio(100, { a: 0.5, b: 1.5 }, ['a', 'b']).map((share) => share.amount)).toEqual([25, 75]);
    expect(splitByRatio(100, { a: 33.33, b: 66.67 }, ['a', 'b']).map((share) => share.amount)).toEqual([34, 66]);
    expect(splitByRatio(100, { a: 0.1, b: 0.2 }, ['a', 'b']).map((share) => share.amount)).toEqual([34, 66]);
    for (const badRatio of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => splitByRatio(100, { a: 1, b: badRatio }, ['a', 'b'])).toThrow(/比例必须为正数/);
    }
  });

  it('排除成员：被排除者份额为 0，其余均分且 Σ === 总额', () => {
    const shares = splitExcludeAll(100, ['a', 'b', 'c'], ['c'], ['a', 'b', 'c']);
    expect(sumShares(shares)).toBe(100);
    expect(shares.find((s) => s.member_id === 'c')?.amount).toBe(0);
    expect(shares.find((s) => s.member_id === 'a')?.amount).toBe(50);
    expect(shares.find((s) => s.member_id === 'b')?.amount).toBe(50);
  });

  it('排除全部成员时无人承担份额', () => {
    const shares = splitExcludeAll(100, ['a', 'b'], ['a', 'b'], ['a', 'b']);
    expect(shares.every((share) => share.amount === 0)).toBe(true);
  });
});

describe('B2 · 结算按余额排序', () => {
  const common: Expense = {
    id: 'common',
    occurred_on: '2031-05-01',
    phase_auto: true,
    category: '餐饮',
    payment_method: '现金',
    split_mode: 'equal',
    payer_id: 'A',
    amount: 300,
    currency: 'CNY',
    unit_basis: 'per_group',
    participants: ['A', 'B', 'C'],
    shares: { A: 100, B: 100, C: 100 },
  };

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

  it('按余额顺序配对可结清，但不保证笔数最少', () => {
    const result = settle([
      { member_id: 'C', amount: 600 },
      { member_id: 'D', amount: 500 },
      { member_id: 'E', amount: 400 },
    ], { A: 900, B: 600 });
    expect(result.balanced).toBe(true);
    expect(result.transfers).toEqual([
      { from: 'C', to: 'A', amount: 600 },
      { from: 'D', to: 'A', amount: 300 },
      { from: 'D', to: 'B', amount: 200 },
      { from: 'E', to: 'B', amount: 400 },
    ]);
    // 另一可行解只需三笔：C 全付 B，D 和 E 全付 A。
    expect(result.net).toEqual({ A: 500 + 400, B: 600, C: -600, D: -500, E: -400 });
  });

  it('转账后所有人净额归零，且多组样例 Σ net === 0', () => {
    const result = settle(
      [
        { member_id: 'A', amount: 100 },
        { member_id: 'B', amount: 200 },
        { member_id: 'C', amount: 300 },
      ],
      { A: 600, B: 0, C: 0 },
    );
    const after: Record<string, number> = { ...result.net };
    for (const transfer of result.transfers) {
      after[transfer.from] = (after[transfer.from] ?? 0) + transfer.amount;
      after[transfer.to] = (after[transfer.to] ?? 0) - transfer.amount;
    }
    expect(Object.values(after)).toEqual([0, 0, 0]);

    const cases: Array<[Array<{ member_id: string; amount: number }>, Record<string, number>]> = [
      [[{ member_id: 'A', amount: 100 }], { A: 100 }],
      [[{ member_id: 'A', amount: 100 }], { B: 100 }],
      [
        [
          { member_id: 'A', amount: 100 },
          { member_id: 'B', amount: 200 },
          { member_id: 'C', amount: 300 },
        ],
        { A: 600 },
      ],
      [
        [
          { member_id: 'A', amount: 3333 },
          { member_id: 'B', amount: 3333 },
          { member_id: 'C', amount: 3334 },
        ],
        { A: 5000, B: 5000 },
      ],
    ];
    for (const [shares, payers] of cases) {
      const settled = settle(shares, payers);
      expect(Object.values(settled.net).reduce((acc, value) => acc + value, 0)).toBe(0);
      expect(settled.balanced).toBe(true);
    }
  });

  it('已结清时无需转账', () => {
    const result = settle([{ member_id: 'A', amount: 100 }], { A: 100 });
    expect(result.balanced).toBe(true);
    expect(result.transfers).toHaveLength(0);
    expect(result.net['A']).toBe(0);
  });

  it('逐笔结算只计入共同支出，个人支出不影响付款和份额', () => {
    const personal: Expense = {
      ...common,
      id: 'personal',
      category: '购物',
      split_mode: 'exclude_all',
      payer_id: 'B',
      amount: 900,
      participants: [],
      shares: { A: 0, B: 0, C: 0 },
    };

    const result = settleExpenses([common, personal]);

    expect(result.due).toEqual({ A: 100, B: 100, C: 100 });
    expect(result.paid).toEqual({ A: 300 });
    expect(result.net).toEqual({ A: 200, B: -100, C: -100 });
    expect(result.balanced).toBe(true);
  });

  it('聚合入口不按零份额推断个人支出，未对平时保留诊断且禁止转账', () => {
    const result = settle(
      [
        { member_id: 'A', amount: 0 },
        { member_id: 'B', amount: 100 },
      ],
      { A: 900, B: 0 },
    );

    expect(result.due).toEqual({ A: 0, B: 100 });
    expect(result.paid).toEqual({ A: 900, B: 0 });
    expect(result.net).toEqual({ A: 900, B: -100 });
    expect(result.balanced).toBe(false);
    expect(result.transfers).toEqual([]);
  });

  it('单笔共同支出份额不足时保留诊断且禁止转账', () => {
    const result = settleExpenses([
      { ...common, amount: 10000, participants: ['B'], shares: { B: 8000 } },
    ]);
    expect(result).toEqual({
      paid: { A: 10000 },
      due: { B: 8000 },
      net: { A: 10000, B: -8000 },
      balanced: false,
      transfers: [],
    });
  });

  it('两笔共同支出的份额误差互抵时仍禁止转账', () => {
    const result = settleExpenses([
      { ...common, id: 'under', amount: 10000, participants: ['B'], shares: { B: 8000 } },
      {
        ...common, id: 'over', amount: 3000, amount_cny: 10000, currency: 'USD',
        payer_id: 'B', participants: ['B'], shares: { B: 12000 },
      },
    ]);
    expect(result).toEqual({
      paid: { A: 10000, B: 10000 },
      due: { B: 20000 },
      net: { A: 10000, B: -10000 },
      balanced: false,
      transfers: [],
    });
  });

  it.each([0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    '金额 %s 不是合法的安全整数分，保留诊断但禁止转账',
    (amount) => {
      const result = settle(
        [{ member_id: 'A', amount }, { member_id: 'B', amount: 100 }],
        { A: amount, C: 100 },
      );
      expect(result.paid).toEqual({ A: amount, C: 100 });
      expect(result.due).toEqual({ A: amount, B: 100 });
      expect(result.net).toEqual({ A: Number.isFinite(amount) ? 0 : Number.NaN, B: -100, C: 100 });
      expect(result.balanced).toBe(false);
      expect(result.transfers).toEqual([]);
    },
  );

  it('逐笔共同支出虽可聚合成整数，小数分账单仍禁止转账', () => {
    const result = settleExpenses([
      { ...common, id: 'half-1', amount: 0.5, participants: ['B'], shares: { B: 0.5 } },
      { ...common, id: 'half-2', amount: 0.5, participants: ['B'], shares: { B: 0.5 } },
    ]);
    expect(result).toEqual({
      paid: { A: 1 }, due: { B: 1 }, net: { A: 1, B: -1 }, balanced: false, transfers: [],
    });
  });

  it('逐笔金额安全但成员汇总超出安全整数范围时禁止转账', () => {
    const result = settleExpenses([
      { ...common, id: 'max', amount: Number.MAX_SAFE_INTEGER, participants: ['B'], shares: { B: Number.MAX_SAFE_INTEGER } },
      { ...common, id: 'extra', amount: 2, participants: ['B'], shares: { B: 2 } },
    ]);
    expect(result.balanced).toBe(false);
    expect(result.transfers).toEqual([]);
  });

  it('单人净额均安全时，整本大额汇总也不能吞掉一分差额', () => {
    const max = Number.MAX_SAFE_INTEGER;
    const result = settle(
      [
        { member_id: 'A', amount: 0 },
        { member_id: 'B', amount: 0 },
        { member_id: 'C', amount: max },
        { member_id: 'D', amount: 1 },
      ],
      { A: max, B: 2 },
    );
    expect(result.net).toEqual({ A: max, B: 2, C: -max, D: -1 });
    expect(result.balanced).toBe(false);
    expect(result.transfers).toEqual([]);
  });

  it('逐笔按人民币分守恒，执行转账建议后每人净额清零', () => {
    const result = settleExpenses([
      { ...common, amount: 101, shares: { A: 34, B: 34, C: 33 } },
      {
        ...common, id: 'foreign', amount: 23, amount_cny: 151, currency: 'USD',
        payer_id: 'C', participants: ['A', 'B'], shares: { A: 76, B: 75 },
      },
    ]);

    expect(Object.values(result.due).reduce((sum, value) => sum + value, 0)).toBe(252);
    expect(Object.values(result.paid).reduce((sum, value) => sum + value, 0)).toBe(252);
    expect(Object.values(result.net).reduce((sum, value) => sum + value, 0)).toBe(0);
    expect(result.balanced).toBe(true);
    expect(result.transfers).toEqual([
      { from: 'B', to: 'C', amount: 109 },
      { from: 'A', to: 'C', amount: 9 },
    ]);

    const after = { ...result.net };
    for (const { from, to, amount } of result.transfers) {
      after[from] = (after[from] ?? 0) + amount;
      after[to] = (after[to] ?? 0) - amount;
    }
    expect(after).toEqual({ A: 0, B: 0, C: 0 });
  });

  it('对平的负整数分退款仍参与结算', () => {
    const result = settleExpenses([
      common,
      { ...common, id: 'refund', amount: -30, shares: { A: -10, B: -10, C: -10 } },
    ]);
    expect(result).toEqual({
      due: { A: 90, B: 90, C: 90 },
      paid: { A: 270 },
      net: { A: 180, B: -90, C: -90 },
      balanced: true,
      transfers: [{ from: 'B', to: 'A', amount: 90 }, { from: 'C', to: 'A', amount: 90 }],
    });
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
    // 历史个人记录即便残留份额，也不能抬高参与结算的金额。
    expect(personalStats(expenses.map((expense) => expense.split_mode === 'exclude_all'
      ? { ...expense, shares: { m1: 20000 } }
      : expense), members)).toEqual(stats);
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

  it('空团队返回全 0，不抛错', () => {
    const stats = personalStats([], []);
    expect(stats.member_count).toBe(0);
    expect(stats.team_total).toBe(0);
    expect(stats.share_total).toBe(0);
  });
});
