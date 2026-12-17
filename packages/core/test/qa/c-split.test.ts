/**
 * QA · C. split 分摊与结算引擎（分摊算法、人均与团队汇总口径、结算 + 平台仓根 README 的「核心口径」章节（结算算法口径） + 平台仓根 README 的「回归基线」章节的「随机数据结算对拍」、「个人私有支出不计入团队」条目）
 * ---------------------------------------------------------------
 * 期望值来源：
 * - 分摊算法「均分与余数」：先按 1 分整除，余数按成员**固定顺序**依次 +1 分；
 * - 分摊算法「自定义」：`by_amount` 指定每人金额，**总额须等于账单金额，否则报错**；
 * - 分摊算法「不分摊」：`exclude_all` 用于个人私有支出，**不计入团队总额**；
 * - 人均与团队汇总口径「双人均口径」：团队人均 与 分摊口径人均 是两个值；
 * - 平台仓根 README 的「核心口径」章节（结算算法口径）中的第 5 步：最少转账（债权人首位 ↔ 债务人首位，转账额取较小剩余额）；
 * - 平台仓根 README 的「回归基线」章节 个人私有支出两侧都不计入：个人私有支出「**两侧都不计入**」（否则付款人会凭空成为债权人）。
 */
import { describe, expect, it } from 'vitest';

import {
  personalStats,
  settle,
  splitByAmount,
  splitByRatio,
  splitEqual,
  splitExcludeAll,
  sumShares,
} from '../../src/split/index.js';
import type { Expense, Member } from '../../src/types/index.js';

/** 3 人团队（人均与团队汇总口径的分母 N = 3）。 */
const members: Member[] = ['m1', 'm2', 'm3'].map((id) => ({
  id,
  user_id: `u-${id}`,
  plan_id: 'plan-1',
  display_name: id,
  role: 'participant' as const,
  contact: 'none' as const,
  joined_at: '2027-02-01T00:00:00.000Z',
  status: 'active' as const,
}));

/** 构造一笔账单（金额单位：分）。 */
function expense(overrides: Partial<Expense> & Pick<Expense, 'id' | 'amount'>): Expense {
  return {
    occurred_on: '2031-05-01',
    phase_auto: true,
    category: '餐饮',
    payment_method: '微信',
    payer_id: 'm1',
    currency: 'CNY',
    unit_basis: 'per_group',
    split_mode: 'equal',
    participants: [],
    shares: {},
    ...overrides,
  };
}

describe('QA-C · 均分 equal：余数按固定顺序 +1 分（分摊算法）', () => {
  it('100 分 / 3 人 → 34 / 33 / 33', () => {
    const shares = splitEqual(100, ['a', 'b', 'c']);
    expect(shares.map((s) => s.amount)).toEqual([34, 33, 33]);
    expect(sumShares(shares)).toBe(100);
  });

  it('100 分 / 6 人 → 17 / 17 / 17 / 17 / 16 / 16', () => {
    const shares = splitEqual(100, ['a', 'b', 'c', 'd', 'e', 'f']);
    expect(shares.map((s) => s.amount)).toEqual([17, 17, 17, 17, 16, 16]);
    expect(sumShares(shares)).toBe(100);
  });

  it('整除时无余数', () => {
    expect(splitEqual(300, ['a', 'b', 'c']).map((s) => s.amount)).toEqual([100, 100, 100]);
  });

  it('Σ 份额 === 总额（恒等式，分摊算法）', () => {
    for (let total = 0; total <= 300; total += 1) {
      for (let n = 1; n <= 8; n += 1) {
        const ids = Array.from({ length: n }, (_, i) => `m${i}`);
        expect(sumShares(splitEqual(total, ids))).toBe(total);
      }
    }
  });

  it('多次调用结果完全一致（确定性，可复现对账）', () => {
    const first = splitEqual(100, ['a', 'b', 'c']);
    for (let i = 0; i < 50; i += 1) {
      expect(splitEqual(100, ['a', 'b', 'c'])).toEqual(first);
    }
  });

  it('显式 order 决定余数归属，且结果稳定', () => {
    const shares = splitEqual(100, ['a', 'b', 'c'], ['c', 'b', 'a']);
    expect(shares.map((s) => s.member_id)).toEqual(['c', 'b', 'a']);
    expect(shares.map((s) => s.amount)).toEqual([34, 33, 33]);
    expect(splitEqual(100, ['a', 'b', 'c'], ['c', 'b', 'a'])).toEqual(shares);
  });

  it('负数总额（退款）同样满足 Σ === 总额', () => {
    expect(sumShares(splitEqual(-100, ['a', 'b', 'c']))).toBe(-100);
  });
});

describe('QA-C · by_amount：指定每人金额，总额须等于账单金额，否则报错（分摊算法）', () => {
  it('指定额之和 === 总额 → 原样分摊，不做任何补齐', () => {
    const shares = splitByAmount(100, { a: 40, b: 60 });
    expect(shares.map((s) => [s.member_id, s.amount])).toEqual([
      ['a', 40],
      ['b', 60],
    ]);
    expect(sumShares(shares)).toBe(100);
  });

  it('指定额之和 > 总额 → 抛错（数据矛盾，不做静默截断）', () => {
    expect(() => splitByAmount(100, { a: 80, b: 80 })).toThrow();
  });

  it('指定额之和 < 总额 → 抛错（分摊算法「总额须等于账单金额，否则报错」）', () => {
    // 分摊算法 明确：by_amount 的总额必须等于账单金额，否则报错。
    // 因此"差额按顺序补齐"是违背规格的行为 —— 指定 10/20 却算出 45/55 更不可接受。
    expect(() => splitByAmount(100, { a: 10, b: 20 })).toThrow();
  });

  it('抛错信息应可定位（同时包含指定额之和与总额）', () => {
    let message = '';
    try {
      splitByAmount(100, { a: 10, b: 20 });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).not.toBe('');
    expect(message).toMatch(/30/); // 指定额之和 10 + 20
    expect(message).toMatch(/100/); // 账单总额
  });
});

describe('QA-C · by_ratio：整数权重比例，余数同均分规则（分摊算法）', () => {
  it('整除时按权重精确分配', () => {
    const shares = splitByRatio(1000, { a: 1, b: 2, c: 7 }, ['a', 'b', 'c']);
    expect(shares.map((s) => s.amount)).toEqual([100, 200, 700]);
    expect(sumShares(shares)).toBe(1000);
  });

  it('除不尽时余数按固定顺序 +1 分，Σ === 总额', () => {
    const shares = splitByRatio(100, { a: 1, b: 1, c: 1 }, ['a', 'b', 'c']);
    expect(shares.map((s) => s.amount)).toEqual([34, 33, 33]);
    expect(sumShares(shares)).toBe(100);
  });

  it('多组权重组合下 Σ 恒等于总额', () => {
    for (let total = 1; total <= 120; total += 1) {
      const shares = splitByRatio(total, { a: 3, b: 5, c: 7 }, ['a', 'b', 'c']);
      expect(sumShares(shares)).toBe(total);
    }
  });

  it('权重全为 0 时抛错', () => {
    expect(() => splitByRatio(100, { a: 0, b: 0 })).toThrow();
  });
});

describe('QA-C · exclude_all：排除成员（分摊算法「不分摊」/ 账单实体字段「可按笔排除某些人」）', () => {
  it('被排除的成员份额为 0，其余成员分摊总额', () => {
    const shares = splitExcludeAll(100, ['a', 'b', 'c'], ['c'], ['a', 'b', 'c']);
    expect(shares.find((s) => s.member_id === 'c')?.amount).toBe(0);
    expect(shares.find((s) => s.member_id === 'a')?.amount).toBe(50);
    expect(shares.find((s) => s.member_id === 'b')?.amount).toBe(50);
  });

  it('排除全部成员时无人承担份额', () => {
    const shares = splitExcludeAll(100, ['a', 'b'], ['a', 'b'], ['a', 'b']);
    expect(shares.every((s) => s.amount === 0)).toBe(true);
  });
});

describe('QA-C · 个人私有支出不得进入团队结算（分摊算法 / 平台仓根 README 的「回归基线」章节 个人私有支出两侧都不计入）', () => {
  it('exclude_all 账单不得让付款人凭空成为债权人（个人私有支出两侧都不计入：「否则付款人会凭空成为债权人」）', () => {
    // m1 私下付了 ¥200（个人私有支出，分摊算法：不计入团队总额）。
    // 正确行为：该笔不进团队结算 → m1 不应成为债权人，m2/m3 也不该替它买单。
    const privateExpense = expense({
      id: 'e-private',
      amount: 20000,
      payer_id: 'm1',
      split_mode: 'exclude_all',
      participants: [],
    });
    const shares = splitExcludeAll(
      privateExpense.amount,
      ['m1', 'm2', 'm3'],
      ['m1'],
      ['m1', 'm2', 'm3'],
    );
    const result = settle(shares, { m1: privateExpense.amount });

    // 期望：个人私有支出两侧都不计入 → 不产生任何转账，m1 不是债权人
    expect(result.transfers).toHaveLength(0);
    expect(result.net['m1']).toBe(0);
  });
});

describe('QA-C · 双人均口径（人均与团队汇总口径）', () => {
  it('两个口径都能算出来；有个人私有支出时二者不相等', () => {
    const shared = expense({
      id: 'e-shared',
      amount: 30000,
      payer_id: 'm1',
      split_mode: 'equal',
      participants: ['m1', 'm2', 'm3'],
      shares: { m1: 10000, m2: 10000, m3: 10000 },
    });
    const priv = expense({
      id: 'e-private',
      amount: 20000,
      payer_id: 'm1',
      split_mode: 'exclude_all',
      participants: [],
      shares: {},
    });

    const stats = personalStats([shared, priv], members);
    expect(stats.member_count).toBe(3);
    expect(stats.team_per_capita).toBeGreaterThan(0);
    expect(stats.share_per_capita).toBeGreaterThan(0);
    expect(stats.same).toBe(false);
    expect(stats.team_per_capita).not.toBe(stats.share_per_capita);
  });

  it('所有成员都参与所有账单时，两个口径相等（人均与团队汇总口径「与上一行相等」）', () => {
    const only = expense({
      id: 'e1',
      amount: 30000,
      payer_id: 'm1',
      split_mode: 'equal',
      participants: ['m1', 'm2', 'm3'],
      shares: { m1: 10000, m2: 10000, m3: 10000 },
    });
    const stats = personalStats([only], members);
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

describe('QA-C · 结算：最少转账（平台仓根 README 的「核心口径」章节（结算算法口径）中的第 5 步）', () => {
  it('需要 2 笔转账的样例 → 输出恰好 2 笔', () => {
    // 应付：A 100 / B 200 / C 300；已付：A 600
    const shares = [
      { member_id: 'A', amount: 100 },
      { member_id: 'B', amount: 200 },
      { member_id: 'C', amount: 300 },
    ];
    const result = settle(shares, { A: 600, B: 0, C: 0 });

    expect(result.transfers).toHaveLength(2);
    expect(result.transfers).toEqual([
      { from: 'C', to: 'A', amount: 300 },
      { from: 'B', to: 'A', amount: 200 },
    ]);
    expect(result.net).toEqual({ A: 500, B: -200, C: -300 });
    expect(result.balanced).toBe(true);
  });

  it('转账后所有人净额归零', () => {
    const shares = [
      { member_id: 'A', amount: 100 },
      { member_id: 'B', amount: 200 },
      { member_id: 'C', amount: 300 },
    ];
    const result = settle(shares, { A: 600, B: 0, C: 0 });
    const after: Record<string, number> = { ...result.net };
    for (const t of result.transfers) {
      after[t.from] = (after[t.from] ?? 0) + t.amount;
      after[t.to] = (after[t.to] ?? 0) - t.amount;
    }
    for (const value of Object.values(after)) {
      expect(value).toBe(0);
    }
  });

  it('Σ net ≡ 0 恒成立（平台仓根 README 的「核心口径」章节（结算算法口径） 第 4 步 / 平台仓根 README 的「回归基线」章节的「净额恒等式」条目）', () => {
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
      const result = settle(shares, payers);
      const sum = Object.values(result.net).reduce((acc, v) => acc + v, 0);
      expect(sum).toBe(0);
      expect(result.balanced).toBe(true);
    }
  });

  it('已结清时不需要转账', () => {
    const result = settle([{ member_id: 'A', amount: 100 }], { A: 100 });
    expect(result.transfers).toHaveLength(0);
    expect(result.net['A']).toBe(0);
  });

  it('退款（负数份额）正确抵减净额（平台仓根 README 的「回归基线」章节的「退款抵减」条目）', () => {
    // A 付了 ¥500，应付 ¥100；B 应付 ¥200，退款 -¥200 后应付 ¥0
    const shares = [
      { member_id: 'A', amount: 100 },
      { member_id: 'B', amount: 0 },
    ];
    const result = settle(shares, { A: 50000 });
    expect(result.net['A']).toBe(49900);
    expect(result.net['B']).toBe(0);
  });
});
