import { describe, expect, it } from 'vitest';

import {
  computeExpenseAmountCny,
  computeExpenseShares,
  ExpenseRuleError,
  isValidExpenseDate,
  sanitizeExpensePatch,
} from '../../src/expenses/index.js';

function catchRuleError(run: () => unknown): ExpenseRuleError {
  try {
    run();
  } catch (error) {
    if (error instanceof ExpenseRuleError) return error;
    throw error;
  }
  throw new Error('预期抛出 ExpenseRuleError');
}

describe('expenses rules', () => {
  it('校验真实存在的 YYYY-MM-DD 日期', () => {
    expect(isValidExpenseDate('2026-02-28')).toBe(true);
    expect(isValidExpenseDate('2024-02-29')).toBe(true);
    expect(isValidExpenseDate('2026-02-29')).toBe(false);
    expect(isValidExpenseDate('2026-2-3')).toBe(false);
    expect(isValidExpenseDate('not-a-date')).toBe(false);
  });

  it('净化更新补丁：只保留白名单字段并原样保留分类', () => {
    expect(
      sanitizeExpensePatch({
        category: '交通',
        payment_method: 'cash',
        split_mode: 'by_ratio',
        amount: 1200,
        fx_rate: 1.5,
        note: null,
        ratios: { a: 1, b: 2 },
        unknown_field: 'drop',
      }),
    ).toEqual({
      category: '交通',
      payment_method: 'cash',
      split_mode: 'by_ratio',
      amount: 1200,
      fx_rate: 1.5,
      note: null,
      ratios: { a: 1, b: 2 },
    });
    expect(sanitizeExpensePatch({ amount: 100 }).amount).toBe(100);
  });

  it('净化补丁时对每个字段给出稳定的字段级错误', () => {
    expect(catchRuleError(() => sanitizeExpensePatch({ occurred_on: '2026-02-30' })).details).toEqual({
      fields: { occurred_on: '日期格式应为 YYYY-MM-DD' },
    });
    expect(catchRuleError(() => sanitizeExpensePatch({ amount: 1.5 })).message).toBe('金额必须是安全整数（单位：分）');
    expect(catchRuleError(() => sanitizeExpensePatch({ fx_rate: 0 })).message).toBe('汇率必须为正数');
    expect(catchRuleError(() => sanitizeExpensePatch({ ratios: { a: 0 } })).message).toBe('比例必须是正数');
    expect(catchRuleError(() => sanitizeExpensePatch({ note: 'x'.repeat(201) })).message).toBe('内容过长');
    expect(catchRuleError(() => sanitizeExpensePatch({ split_mode: 'weird' })).message).toBe('不支持的分摊方式');
    expect(catchRuleError(() => sanitizeExpensePatch({ amount: null })).message).toBe('金额必须是安全整数（单位：分）');
    expect(catchRuleError(() => sanitizeExpensePatch({ participants: [1] })).message).toBe('参与者必须是成员 id 列表');
  });

  it('换汇金额四舍五入并拒绝超出安全整数的结果', () => {
    expect(computeExpenseAmountCny(1001, 1.5)).toBe(1502);
    expect(computeExpenseAmountCny(1001, null)).toBe(1001);
    const error = catchRuleError(() => computeExpenseAmountCny(Number.MAX_SAFE_INTEGER, 2));
    expect(error.details).toEqual({ fields: { amount: '金额换算后超出可表示范围' } });
    expect(error.message).toBe('金额过大');
  });

  it('换汇金额按十进制整数缩放四舍五入，避免浮点舍入误差', () => {
    expect(computeExpenseAmountCny(100, 1.005)).toBe(101);
    expect(computeExpenseAmountCny(1000, 1.005)).toBe(1005);
    expect(computeExpenseAmountCny(100, 0.29)).toBe(29);
    expect(computeExpenseAmountCny(3, 0.5)).toBe(2);
    expect(computeExpenseAmountCny(100, 1.005e2)).toBe(10050);
    expect(computeExpenseAmountCny(1_000_000_000, 1e-7)).toBe(100);
    expect(computeExpenseAmountCny(1_000_000_000, 0.0000001)).toBe(100);

    const zeroRate = catchRuleError(() => computeExpenseAmountCny(100, 0));
    expect(zeroRate.details).toEqual({ fields: { fx_rate: '汇率必须为正数' } });
    expect(zeroRate.message).toBe('汇率必须为正数');
    expect(catchRuleError(() => computeExpenseAmountCny(100, -1)).message).toBe('汇率必须为正数');
    expect(catchRuleError(() => computeExpenseAmountCny(100, Number.NaN)).message).toBe('汇率必须为正数');
    expect(catchRuleError(() => computeExpenseAmountCny(100, Number.POSITIVE_INFINITY)).message).toBe('汇率必须为正数');
    expect(catchRuleError(() => computeExpenseAmountCny(1.5, null)).message).toBe('金额必须是安全整数（单位：分）');
  });

  it('四种分摊方式都按共享引擎生成份额快照', () => {
    const members = ['a', 'b', 'c'];
    expect(computeExpenseShares({ amount: 100, split_mode: 'equal' }, ['a', 'b', 'c'], members, members)).toEqual({
      a: 34,
      b: 33,
      c: 33,
    });
    expect(
      computeExpenseShares(
        { amount: 100, split_mode: 'by_amount', shares: { a: 70, b: 20, c: 10 } },
        ['a', 'b', 'c'],
        members,
        members,
      ),
    ).toEqual({ a: 70, b: 20, c: 10 });
    expect(
      computeExpenseShares(
        { amount: 100, split_mode: 'by_ratio', ratios: { a: 1, b: 3 } },
        ['a', 'b'],
        members,
        members,
      ),
    ).toEqual({ a: 25, b: 75 });
    expect(computeExpenseShares({ amount: 500, split_mode: 'exclude_all' }, [], members, members)).toEqual({
      a: 0,
      b: 0,
      c: 0,
    });
  });

  it('equal 允许调用方传入参与人子集，部分成员排除且金额守恒', () => {
    const shares = computeExpenseShares({ amount: 101, split_mode: 'equal' }, ['a', 'c'], [], ['a', 'b', 'c']);

    expect(shares).toEqual({ a: 51, c: 50 });
    expect(Object.values(shares).reduce((sum, value) => sum + value, 0)).toBe(101);
    expect(shares.b).toBeUndefined();
  });

  it('共同支出模式的空参与人报错，exclude_all 仍生成全员 0 份额', () => {
    const none = catchRuleError(() => computeExpenseShares({ amount: 100, split_mode: 'equal' }, [], [], ['a', 'b']));
    expect(none.code).toBe('SPLIT_NO_PARTICIPANTS');

    expect(computeExpenseShares({ amount: 100, split_mode: 'exclude_all' }, [], [], ['a', 'b'])).toEqual({
      a: 0,
      b: 0,
    });
  });

  it('分摊错误映射为领域错误码：无参与者、份额不符、不支持的方式', () => {
    const members = ['a', 'b'];
    const none = catchRuleError(() => computeExpenseShares({ amount: 100, split_mode: 'equal' }, [], members, members));
    expect(none.code).toBe('SPLIT_NO_PARTICIPANTS');
    expect(none.details).toEqual({ fields: { participants: '至少需要一位参与者' } });

    const mismatch = catchRuleError(() =>
      computeExpenseShares(
        { amount: 100, split_mode: 'by_amount', shares: { a: 30, b: 20 } },
        ['a', 'b'],
        members,
        members,
      ),
    );
    expect(mismatch.code).toBe('SPLIT_SUM_MISMATCH');
    expect(mismatch.details).toEqual({ expected: 100, actual: 50 });
    expect(mismatch.message).toBe('份额总额与账单金额不符');

    const unsupported = catchRuleError(() => computeExpenseShares({ amount: 100, split_mode: 'weird' }, ['a'], members, members));
    expect(unsupported.code).toBe('VALIDATION');
    expect(unsupported.details).toEqual({ fields: { split_mode: '不支持的分摊方式' } });
  });

  it('成员排序为空时退化为成员表顺序', () => {
    expect(computeExpenseShares({ amount: 100, split_mode: 'equal' }, ['a', 'b', 'c'], [], ['a', 'b', 'c'])).toEqual({
      a: 34,
      b: 33,
      c: 33,
    });
  });

  it('多币种账单按人民币总额生成份额并校验合计', () => {
    const members = ['a', 'b', 'c'];
    expect(
      computeExpenseShares({ amount: 10000, amount_cny: 72000, split_mode: 'equal' }, members, members, members),
    ).toEqual({ a: 24000, b: 24000, c: 24000 });
    expect(
      computeExpenseShares(
        { amount: 10000, amount_cny: 72000, split_mode: 'by_amount', shares: { a: 6000, b: 4000 } },
        ['a', 'b'],
        members,
        members,
      ),
    ).toEqual({ a: 43200, b: 28800 });
    expect(
      computeExpenseShares(
        {
          amount: 10000,
          amount_cny: 72000,
          split_mode: 'by_amount',
          shares: { a: 36000, b: 36000 },
          shares_in_cny: true,
        },
        ['a', 'b'],
        members,
        members,
      ),
    ).toEqual({ a: 36000, b: 36000 });
    expect(
      computeExpenseShares(
        { amount: 10000, amount_cny: 72000, split_mode: 'by_ratio', ratios: { a: 1, b: 3 } },
        ['a', 'b'],
        members,
        members,
      ),
    ).toEqual({ a: 18000, b: 54000 });
    expect(
      computeExpenseShares({ amount: 10000, amount_cny: 72000, split_mode: 'exclude_all' }, [], members, members),
    ).toEqual({ a: 0, b: 0, c: 0 });

    const mismatch = catchRuleError(() =>
      computeExpenseShares(
        { amount: 10000, amount_cny: 72000, split_mode: 'by_amount', shares: { a: 6000, b: 3000 } },
        ['a', 'b'],
        members,
        members,
      ),
    );
    expect(mismatch.code).toBe('SPLIT_SUM_MISMATCH');
    expect(mismatch.details).toEqual({ expected: 10000, actual: 9000 });

    const invalidCny = catchRuleError(() =>
      computeExpenseShares({ amount: 100, amount_cny: 100.5, split_mode: 'equal' }, members, members, members),
    );
    expect(invalidCny.code).toBe('VALIDATION');
  });

  it('拒绝分摊成员超出参与者、非正比例与非负整数份额', () => {
    const members = ['a', 'b', 'c'];
    const extraShare = catchRuleError(() =>
      computeExpenseShares(
        { amount: 100, split_mode: 'by_amount', shares: { a: 70, b: 20, c: 10 } },
        ['a', 'b'],
        members,
        members,
      ),
    );
    expect(extraShare.code).toBe('VALIDATION');
    expect(extraShare.details).toEqual({ fields: { shares: '分摊成员必须在参与者中' } });

    const extraRatio = catchRuleError(() =>
      computeExpenseShares(
        { amount: 100, split_mode: 'by_ratio', ratios: { a: 1, b: 1, c: 1 } },
        ['a', 'b'],
        members,
        members,
      ),
    );
    expect(extraRatio.details).toEqual({ fields: { ratios: '分摊成员必须在参与者中' } });

    const extraRatioFallback = catchRuleError(() =>
      computeExpenseShares(
        { amount: 100, split_mode: 'by_ratio', shares: { a: 1, b: 1, c: 1 } },
        ['a', 'b'],
        members,
        members,
      ),
    );
    expect(extraRatioFallback.details).toEqual({ fields: { ratios: '分摊成员必须在参与者中' } });

    for (const badValue of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const badShare = catchRuleError(() =>
        computeExpenseShares(
          { amount: 100, split_mode: 'by_amount', shares: { a: 100, b: badValue } },
          ['a', 'b'],
          members,
          members,
        ),
      );
      expect(badShare.code).toBe('VALIDATION');
      expect(badShare.details).toEqual({ fields: { shares: '份额必须是非负整数（分）' } });
    }

    for (const badRatio of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const badRatios = catchRuleError(() =>
        computeExpenseShares(
          { amount: 100, split_mode: 'by_ratio', ratios: { a: 1, b: badRatio } },
          ['a', 'b'],
          members,
          members,
        ),
      );
      expect(badRatios.code).toBe('VALIDATION');
      expect(badRatios.details).toEqual({ fields: { ratios: '比例必须是正数' } });

      const badFallback = catchRuleError(() =>
        computeExpenseShares(
          { amount: 100, split_mode: 'by_ratio', shares: { a: 1, b: badRatio } },
          ['a', 'b'],
          members,
          members,
        ),
      );
      expect(badFallback.details).toEqual({ fields: { ratios: '比例必须是正数' } });
    }
  });

  it('净化补丁拒绝负数或小数份额与非法比例', () => {
    const negativeShare = catchRuleError(() => sanitizeExpensePatch({ shares: { a: -1 } }));
    expect(negativeShare.code).toBe('VALIDATION');
    expect(negativeShare.details).toEqual({ fields: { shares: '份额必须是非负整数（分）' } });
    expect(catchRuleError(() => sanitizeExpensePatch({ shares: { a: 1.5 } })).details).toEqual({
      fields: { shares: '份额必须是非负整数（分）' },
    });
    for (const badRatio of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const bad = catchRuleError(() => sanitizeExpensePatch({ ratios: { a: badRatio } }));
      expect(bad.code).toBe('VALIDATION');
      expect(bad.details).toEqual({ fields: { ratios: '比例必须是正数' } });
    }
  });
});
