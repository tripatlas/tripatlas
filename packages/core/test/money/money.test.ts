/**
 * B1. 金额引擎：均价与人均取偶、整数分运算、计量口径与比例分摊。
 */
import { describe, expect, it } from 'vitest';

import {
  assertIntegerAmount,
  avgOf,
  centsToYuan,
  computeTotal,
  formatCents,
  formatYuan,
  perPerson,
  ratioShares,
  roundHalfEven,
  yuanToCents,
} from '../../src/money/index.js';

describe('B1 · 均价 avg = (low + high) / 2，四舍五入恰为 .5 时取偶', () => {
  it('边界值：1.5→2、3.5→4、0.5→0、2.5→2、4.5→4、5.5→6', () => {
    expect(avgOf(1, 2)).toBe(2);
    expect(avgOf(3, 4)).toBe(4);
    expect(avgOf(0, 1)).toBe(0);
    expect(avgOf(2, 3)).toBe(2);
    expect(avgOf(4, 5)).toBe(4);
    expect(avgOf(5, 6)).toBe(6);
  });

  it('整数对返回整数（无 .5 时直接取整）', () => {
    expect(avgOf(100, 200)).toBe(150);
    expect(avgOf(305, 400)).toBe(352);
    expect(avgOf(303, 480)).toBe(392);
    expect(avgOf(0, 0)).toBe(0);
  });

  it('与 roundHalfEven 在 .5 边界上口径一致', () => {
    expect(avgOf(100, 101)).toBe(100);
    expect(avgOf(101, 102)).toBe(102);
    expect(roundHalfEven(1.5)).toBe(2);
    expect(roundHalfEven(3.5)).toBe(4);
    expect(roundHalfEven(0.5)).toBe(0);
    expect(roundHalfEven(2.5)).toBe(2);
    for (let low = 0; low <= 20; low += 1) {
      for (let high = low; high <= low + 4; high += 1) {
        expect(avgOf(low, high)).toBe(roundHalfEven((low + high) / 2));
      }
    }
  });

  it('非整数输入抛错', () => {
    expect(() => avgOf(1.5, 2)).toThrow(/整数/);
    expect(() => avgOf(1, 2.5)).toThrow(/整数/);
  });
});

describe('B1 · 人均口径', () => {
  it('人均 = 合计 ÷ 出行人数', () => {
    expect(perPerson(23585, 3)).toBe(7862);
    expect(perPerson(17540, 3)).toBe(5847);
    expect(perPerson(29630, 3)).toBe(9877);
    expect(perPerson(19350, 3)).toBe(6450);
    expect(perPerson(38700, 6)).toBe(6450);
  });

  it('除不尽时四舍五入', () => {
    expect(perPerson(100, 3)).toBe(33);
    expect(perPerson(101, 3)).toBe(34);
    expect(perPerson(102, 3)).toBe(34);
    expect(perPerson(14180, 3)).toBe(4727);
    expect(perPerson(24520, 3)).toBe(8173);
  });

  it('恰为 .5 时取偶', () => {
    expect(perPerson(3, 2)).toBe(2);
    expect(perPerson(1, 2)).toBe(0);
    expect(perPerson(5, 2)).toBe(2);
  });

  it('人数非法时抛错', () => {
    expect(() => perPerson(100, 0)).toThrow();
    expect(() => perPerson(100, -1)).toThrow();
    expect(() => perPerson(100, 2.5)).toThrow();
  });
});

describe('B1 · 「×人数」只在录入时发生一次（不可二次相乘）', () => {
  it('per_person ¥1200×3 = ¥3600，与直接录 ¥3600 等价', () => {
    expect(computeTotal('per_person', 1200, 3)).toBe(3600);
    expect(computeTotal('per_group', 3600, 3)).toBe(3600);
    expect(computeTotal('per_person', 1200, 3)).toBe(computeTotal('per_group', 3600, 3));
  });

  it('per_group 住宿不随人数翻倍', () => {
    expect(computeTotal('per_group', 800, 3)).toBe(800);
    expect(computeTotal('per_group', 800, 1)).toBe(800);
  });

  it('per_item 按件计价', () => {
    expect(computeTotal('per_item', 250, 4)).toBe(1000);
  });

  it('禁止浮点金额并拒绝非法数量', () => {
    expect(() => computeTotal('per_person', 1200.5, 3)).toThrow(/整数/);
    expect(() => computeTotal('per_person', 1.005 * 100, 3)).toThrow(/整数/);
    expect(() => assertIntegerAmount(0.1 + 0.2)).toThrow(/整数/);
    expect(() => yuanToCents(0.1 + 0.2)).toThrow(/整数/);
    expect(() => computeTotal('per_person', 100, -1)).toThrow();
    expect(() => computeTotal('per_person', 100, 1.5)).toThrow();
  });
});

describe('B1 · 比例分摊', () => {
  it('Σ 份额 === 总额且权重按比例分配', () => {
    const equal = ratioShares(100, { a: 1, b: 1, c: 1 }, ['a', 'b', 'c']);
    expect(equal).toEqual({ a: 34, b: 33, c: 33 });

    const weighted = ratioShares(1000, { a: 1, b: 2, c: 7 }, ['a', 'b', 'c']);
    expect(weighted).toEqual({ a: 100, b: 200, c: 700 });

    const four = ratioShares(1000, { a: 1, b: 1, c: 1, d: 1 }, ['a', 'b', 'c', 'd']);
    expect(Object.values(four).reduce((acc, value) => acc + value, 0)).toBe(1000);
  });

  it('多组总额/人数组合下 Σ 恒等于总额', () => {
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

describe('B1 · 元分换算与金额展示', () => {
  it('元 ↔ 分无损换算', () => {
    expect(yuanToCents(14180)).toBe(1418000);
    expect(yuanToCents(17540)).toBe(1754000);
    expect(centsToYuan(1418000)).toBe(14180);
    expect(centsToYuan(1754000)).toBe(17540);
  });

  it('展示函数基于整数，不做浮点累加', () => {
    expect(formatYuan(14180)).toBe('¥14,180');
    expect(formatYuan(17540)).toBe('¥17,540');
    expect(formatCents(1418000)).toBe('¥14,180');
    expect(formatCents(1754000)).toBe('¥17,540');
    expect(formatCents(1234)).toBe('¥12.34');
    expect(formatCents(-1234)).toBe('-¥12.34');
  });
});
