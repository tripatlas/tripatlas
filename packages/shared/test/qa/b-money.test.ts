/**
 * QA · B. money 金额引擎（预算估算项 BudgetItem、计量口径与「翻倍」规则、人均与团队汇总口径 + 平台仓根 README 的「回归基线」章节的「预计均价」、「最小行程导入判定与均价取偶」、「住宿整间计价的余数分配」、「城际交通按人数与整组的等价性」条目）
 * ---------------------------------------------------------------
 * 期望值来源：
 * - 均价「恰为 .5 时取偶」：预算估算项 BudgetItem + 平台仓根 README 的「回归基线」章节的「最小行程导入判定与均价取偶」条目（low=100,high=101 → 100）；
 * - 禁止浮点金额：账单 Expense（金额单位为分，整数存储）+ 计量口径与「翻倍」规则；
 * - 「×人数」只发生一次：计量口径与「翻倍」规则 + 平台仓根 README 的「回归基线」章节的「城际交通按人数与整组的等价性」条目（¥1200×3 ≡ per_group ¥3600）；
 * - 人均 .5 取偶：C.2「人均（÷ 3 人）」= ¥6,450。
 */
import { describe, expect, it } from 'vitest';

import {
  avgOf,
  assertIntegerAmount,
  centsToYuan,
  computeTotal,
  formatCents,
  formatYuan,
  perPerson,
  ratioShares,
  roundHalfEven,
  yuanToCents,
} from '../../src/money/index.js';

describe('QA-B · 均价 avgOf：四舍五入且恰为 .5 时取偶（预算估算项 BudgetItem / 平台仓根 README 的「回归基线」章节的「最小行程导入判定与均价取偶」条目）', () => {
  it('指定的四个边界：1.5→2、3.5→4、0.5→0、2.5→2', () => {
    expect(avgOf(1, 2)).toBe(2); // 1.5 → 2（进位到偶数）
    expect(avgOf(3, 4)).toBe(4); // 3.5 → 4
    expect(avgOf(0, 1)).toBe(0); // 0.5 → 0（退到偶数）
    expect(avgOf(2, 3)).toBe(2); // 2.5 → 2
  });

  it('再取两个边界：4.5→4、5.5→6', () => {
    expect(avgOf(4, 5)).toBe(4);
    expect(avgOf(5, 6)).toBe(6);
  });

  it('平台仓根 README 的「回归基线」章节的「最小行程导入判定与均价取偶」条目 的两个样本：low=100,high=101 → 100；low=101,high=102 → 102', () => {
    expect(avgOf(100, 101)).toBe(100);
    expect(avgOf(101, 102)).toBe(102);
  });

  it('无 .5 时就是 (low+high)/2', () => {
    expect(avgOf(100, 200)).toBe(150);
    expect(avgOf(0, 0)).toBe(0);
  });

  it('avgOf 与 roundHalfEven 在 .5 边界上口径一致', () => {
    for (let low = 0; low <= 20; low += 1) {
      for (let high = low; high <= low + 4; high += 1) {
        expect(avgOf(low, high)).toBe(roundHalfEven((low + high) / 2));
      }
    }
  });

  it('非整数输入抛错（禁止浮点金额）', () => {
    expect(() => avgOf(1.5, 2)).toThrow(/整数/);
    expect(() => avgOf(1, 2.5)).toThrow(/整数/);
  });
});

describe('QA-B · 人均 perPerson：四舍五入且 .5 取偶（C.2 / 7.4）', () => {
  it('C.2 基线：均价 ¥19,350 ÷ 3 人 = ¥6,450', () => {
    expect(perPerson(19350, 3)).toBe(6450);
    // C.2 给出的另一条算法：(14180+24520)/6 = 6450
    expect(perPerson(38700, 6)).toBe(6450);
  });

  it('除不尽时四舍五入', () => {
    expect(perPerson(100, 3)).toBe(33); // 33.33
    expect(perPerson(101, 3)).toBe(34); // 33.67
    expect(perPerson(102, 3)).toBe(34); // 34
    expect(perPerson(14180, 3)).toBe(4727);
    expect(perPerson(24520, 3)).toBe(8173);
  });

  it('恰为 .5 时取偶', () => {
    expect(perPerson(3, 2)).toBe(2); // 1.5 → 2
    expect(perPerson(1, 2)).toBe(0); // 0.5 → 0
    expect(perPerson(5, 2)).toBe(2); // 2.5 → 2
  });

  it('人数非法（0 / 负数 / 非整数）时抛错', () => {
    expect(() => perPerson(100, 0)).toThrow();
    expect(() => perPerson(100, -1)).toThrow();
    expect(() => perPerson(100, 2.5)).toThrow();
  });
});

describe('QA-B · 整数「分」运算无浮点误差（账单 Expense、计量口径与「翻倍」规则）', () => {
  it('0.1 + 0.2 这类浮点误差输入必须被拒绝（不得进入账本）', () => {
    // 0.1 + 0.2 === 0.30000000000000004 —— 不是整数，必须抛错
    expect(() => assertIntegerAmount(0.1 + 0.2)).toThrow(/整数/);
    expect(() => yuanToCents(0.1 + 0.2)).toThrow(/整数/);
    expect(() => computeTotal('per_person', 1.005 * 100, 3)).toThrow(/整数/);
  });

  it('元 ↔ 分 的换算无误差', () => {
    expect(yuanToCents(14180)).toBe(1418000);
    expect(centsToYuan(1418000)).toBe(14180);
    // 经典浮点陷阱：1.005 * 100 !== 100.5
    expect(1.005 * 100).not.toBe(100.5);
  });

  it('大额分值求和不产生精度漂移', () => {
    const cents = 9007199254740991; // Number.MAX_SAFE_INTEGER
    expect(yuanToCents(1) * 100).toBe(10000);
    expect(cents + 1 - 1).toBe(cents);
  });

  it('展示函数基于整数，不做浮点累加', () => {
    expect(formatYuan(14180)).toBe('¥14,180');
    expect(formatCents(1418000)).toBe('¥14,180');
    expect(formatCents(1234)).toBe('¥12.34');
    expect(formatCents(-1234)).toBe('-¥12.34');
  });
});

describe('QA-B · 「×人数」只发生一次（计量口径与「翻倍」规则 / 平台仓根 README 的「回归基线」章节的「城际交通按人数与整组的等价性」条目）', () => {
  it('城际交通 per_person ¥1200 × 3 ≡ 直接录 per_group ¥3600（平台仓根 README 的「回归基线」章节的「城际交通按人数与整组的等价性」条目）', () => {
    expect(computeTotal('per_person', 1200, 3)).toBe(3600);
    expect(computeTotal('per_group', 3600, 3)).toBe(3600);
    expect(computeTotal('per_person', 1200, 3)).toBe(computeTotal('per_group', 3600, 3));
  });

  it('住宿 per_group 不随人数翻倍（计量口径与「翻倍」规则）', () => {
    expect(computeTotal('per_group', 800, 3)).toBe(800);
    expect(computeTotal('per_group', 800, 1)).toBe(800);
  });

  it('per_item 按件计价', () => {
    expect(computeTotal('per_item', 250, 4)).toBe(1000);
  });

  it('quantity 非负整数校验', () => {
    expect(() => computeTotal('per_person', 100, -1)).toThrow();
    expect(() => computeTotal('per_person', 100, 1.5)).toThrow();
  });
});

describe('QA-B · ratioShares：Σ 份额 === 总额且余数确定（分摊算法）', () => {
  it('等权 100 分 / 3 人 → 34/33/33，且 Σ === 100（分摊算法 口径）', () => {
    const shares = ratioShares(100, { a: 1, b: 1, c: 1 }, ['a', 'b', 'c']);
    expect(shares['a']).toBe(34);
    expect(shares['b']).toBe(33);
    expect(shares['c']).toBe(33);
    expect(Object.values(shares).reduce((acc, v) => acc + v, 0)).toBe(100);
  });

  it('权重为整数时按比例分配', () => {
    const shares = ratioShares(1000, { a: 1, b: 2, c: 7 }, ['a', 'b', 'c']);
    expect(shares['a']).toBe(100);
    expect(shares['b']).toBe(200);
    expect(shares['c']).toBe(700);
  });

  it('除不尽时余数按固定顺序补齐，Σ 恒等于总额', () => {
    const shares = ratioShares(1000, { a: 1, b: 1, c: 1, d: 1 }, ['a', 'b', 'c', 'd']);
    expect(Object.values(shares).reduce((acc, v) => acc + v, 0)).toBe(1000);
  });

  it('多组总额/人数组合下 Σ 恒等于总额（整数不变量）', () => {
    for (let total = 1; total <= 200; total += 1) {
      for (let n = 1; n <= 7; n += 1) {
        const ratios: Record<string, number> = {};
        const order: string[] = [];
        for (let i = 0; i < n; i += 1) {
          const id = `m${i}`;
          ratios[id] = (i % 3) + 1;
          order.push(id);
        }
        const shares = ratioShares(total, ratios, order);
        const sum = order.reduce((acc, id) => acc + (shares[id] ?? 0), 0);
        expect(sum).toBe(total);
      }
    }
  });

  it('比例之和为 0 时抛错', () => {
    expect(() => ratioShares(100, { a: 0, b: 0 })).toThrow();
  });
});
