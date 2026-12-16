/**
 * B1. 金额引擎：均价 .5 取偶、人均、不可二次相乘。
 */
import { describe, expect, it } from 'vitest';

import {
  avgOf,
  computeTotal,
  formatCents,
  formatYuan,
  perPerson,
  ratioShares,
  roundHalfEven,
  yuanToCents,
} from '../../src/money/index.js';

describe('B1 · 均价 avg = (low + high) / 2，四舍五入恰为 .5 时取偶', () => {
  it('边界值：1.5→2、3.5→4、0.5→0', () => {
    expect(avgOf(1, 2)).toBe(2);
    expect(avgOf(3, 4)).toBe(4);
    expect(avgOf(0, 1)).toBe(0);
  });

  it('其余边界：2.5→2、4.5→4（偶数优先）', () => {
    expect(avgOf(2, 3)).toBe(2);
    expect(avgOf(4, 5)).toBe(4);
  });

  it('整数对返回整数（无 .5 时直接取整）', () => {
    expect(avgOf(100, 200)).toBe(150);
    expect(avgOf(305, 400)).toBe(352);
    expect(avgOf(303, 480)).toBe(392);
  });

  it('roundHalfEven 独立函数行为一致', () => {
    expect(roundHalfEven(1.5)).toBe(2);
    expect(roundHalfEven(3.5)).toBe(4);
    expect(roundHalfEven(0.5)).toBe(0);
    expect(roundHalfEven(2.5)).toBe(2);
  });
});

describe('B1 · 人均口径', () => {
  it('人均 = 合计 ÷ 出行人数', () => {
    expect(perPerson(23585, 3)).toBe(7862);
    expect(perPerson(17540, 3)).toBe(5847);
    expect(perPerson(29630, 3)).toBe(9877);
  });

  it('除不尽时四舍五入', () => {
    expect(perPerson(100, 3)).toBe(33);
    expect(perPerson(101, 3)).toBe(34);
  });

  it('人数非法时抛错', () => {
    expect(() => perPerson(100, 0)).toThrow();
    expect(() => perPerson(100, -1)).toThrow();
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

  it('禁止浮点金额：非整数输入抛错', () => {
    expect(() => computeTotal('per_person', 1200.5, 3)).toThrow(/整数/);
  });
});

describe('B1 · 比例分摊', () => {
  it('Σ 份额 === 总额', () => {
    const shares = ratioShares(100, { a: 1, b: 1, c: 1 }, ['a', 'b', 'c']);
    expect(Object.values(shares).reduce((acc, v) => acc + v, 0)).toBe(100);
  });
});

describe('B1 · 金额展示', () => {
  it('元与分的展示都基于整数', () => {
    expect(formatYuan(17540)).toBe('¥17,540');
    expect(yuanToCents(17540)).toBe(1754000);
    expect(formatCents(1754000)).toBe('¥17,540');
    expect(formatCents(1234)).toBe('¥12.34');
  });
});
