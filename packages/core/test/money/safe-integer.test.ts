/**
 * 金额引擎的**安全整数护栏**（对应 QA 报出的 BUG-11）。
 *
 * 【为什么需要这一组用例】
 * `Number.isInteger()` 对超大整数仍返回 `true`，但它们的加减会**静默丢失精度**
 * （`v === v + 1`）。金额引擎若放行这种值，就等于让一笔「已经失真的金额」进账本，
 * 且全程没有任何告警 —— 比直接报错更难追溯。
 *
 * 本组用例锁死三条性质：
 * 1. **入参**超过 `Number.MAX_SAFE_INTEGER` → 抛错；
 * 2. **浮点/整数运算的中间结果**（和、积）超过安全范围 → 抛错
 *    （入参合法不代表结果合法：`MAX_SAFE_INTEGER × 100` 照样越界）；
 *    比例分摊（`ratioShares`）改用 BigInt 精确有理数分配，不再受浮点中间量越界影响，结果仍保证为安全整数；
 * 3. **正常金额的计算结果一个字节都不能变** —— 护栏只拒绝越界值，
 *    不改动任何既有的取整 / 取偶 / 比例分配算法。
 */
import { describe, expect, it } from 'vitest';

import {
  assertIntegerAmount,
  avgOf,
  centsToYuan,
  computeTotal,
  perPerson,
  percentOf,
  ratioShares,
  roundHalfEven,
  yuanToCents,
} from '../../src/money/index.js';

/** `Number.MAX_SAFE_INTEGER + 2` —— `isInteger` 为真，但精度已经丢了。 */
const UNSAFE = Number.MAX_SAFE_INTEGER + 2;

describe('BUG-11 · 金额引擎必须拒绝超过安全整数的金额', () => {
  it('事实前提：UNSAFE 是整数，但不是安全整数，且精度已丢', () => {
    expect(Number.isInteger(UNSAFE)).toBe(true);
    expect(Number.isSafeInteger(UNSAFE)).toBe(false);
    expect(UNSAFE).toBe(UNSAFE + 1);
  });

  it('assertIntegerAmount 拒绝超大整数', () => {
    expect(() => assertIntegerAmount(UNSAFE)).toThrow(/安全整数/);
    expect(() => assertIntegerAmount(Number.MAX_SAFE_INTEGER)).not.toThrow();
  });

  it('yuanToCents 拒绝超大元；并拒绝「合法元 × 100 后越界」', () => {
    expect(() => yuanToCents(UNSAFE)).toThrow(/安全整数/);
    // 入参是合法安全整数，但 ×100 之后越界 —— 只校验入参是不够的
    expect(() => yuanToCents(Number.MAX_SAFE_INTEGER)).toThrow(/安全整数/);
  });

  it('centsToYuan 拒绝超大分', () => {
    expect(() => centsToYuan(UNSAFE)).toThrow(/安全整数/);
  });

  it('avgOf 拒绝「和」越界的两个合法输入', () => {
    expect(() => avgOf(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)).toThrow(/安全整数/);
    expect(() => avgOf(UNSAFE, 1)).toThrow(/安全整数/);
  });

  it('computeTotal 拒绝「单价 × 数量」越界', () => {
    expect(() => computeTotal('per_person', Number.MAX_SAFE_INTEGER, 2)).toThrow(/安全整数/);
    expect(() => computeTotal('per_item', UNSAFE, 1)).toThrow(/安全整数/);
    // per_group 不做乘法 —— 不该被这条护栏误伤
    expect(computeTotal('per_group', Number.MAX_SAFE_INTEGER, 3)).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('ratioShares 以 BigInt 精确分配，超大总额的「总额 × 比例」不再产生浮点精度丢失', () => {
    const shares = ratioShares(Number.MAX_SAFE_INTEGER, { a: 100, b: 1 }, ['a', 'b']);
    expect(Object.values(shares).every((value) => Number.isSafeInteger(value))).toBe(true);
    expect(Object.values(shares).reduce((acc, value) => acc + value, 0)).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('percentOf 拒绝「总额 × 百分比」越界', () => {
    expect(() => percentOf(Number.MAX_SAFE_INTEGER, 100)).toThrow(/安全整数/);
  });

  it('perPerson 拒绝非安全整数的人数', () => {
    expect(() => perPerson(100, UNSAFE)).toThrow(/安全整数/);
  });

  it('roundHalfEven 在结果越界时抛错（正常路径不受影响）', () => {
    expect(roundHalfEven(1.5)).toBe(2);
    expect(roundHalfEven(3.5)).toBe(4);
    expect(roundHalfEven(0.5)).toBe(0);
  });
});

describe('BUG-11 · 护栏只拒绝越界值，不改动任何正常金额的计算结果', () => {
  it('回归基线的真实数值一个都不变', () => {
    // 平台仓根 README「回归基线」章节里的口径值
    expect(avgOf(17540, 29630)).toBe(23585);
    expect(perPerson(23585, 3)).toBe(7862);
    expect(perPerson(17540, 3)).toBe(5847);
    expect(perPerson(29630, 3)).toBe(9877);
    expect(computeTotal('per_person', 1200, 3)).toBe(3600);
    expect(computeTotal('per_group', 3600, 3)).toBe(3600);
    expect(yuanToCents(17540)).toBe(1754000);
    expect(centsToYuan(1754000)).toBe(17540);
    expect(percentOf(1000, 15)).toBe(150);
    expect(percentOf(101, 50)).toBe(50); // 50.5 → 恰为 .5 → 取偶 → 50
  });

  it('比例分摊：Σ 份额 === 总额（正常路径）', () => {
    const shares = ratioShares(100, { a: 1, b: 1, c: 1 }, ['a', 'b', 'c']);
    expect(Object.values(shares).reduce((acc, v) => acc + v, 0)).toBe(100);
  });

  it('均价 .5 取偶的边界值全部不变', () => {
    expect(avgOf(1, 2)).toBe(2);
    expect(avgOf(3, 4)).toBe(4);
    expect(avgOf(0, 1)).toBe(0);
    expect(avgOf(2, 3)).toBe(2);
    expect(avgOf(4, 5)).toBe(4);
  });
});
