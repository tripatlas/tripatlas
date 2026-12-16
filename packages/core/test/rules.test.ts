import { describe, expect, it } from 'vitest';

import {
  AppError,
  normalizePlanForm,
  prepareTripPayload,
  validateBudgetRange,
  validateExpenseBaseFields,
  validatePlanDateRange,
} from '../src/index.js';

function expectValidationError(work: () => unknown, messagePart: string): void {
  try {
    work();
    throw new Error('expected validation error');
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe('VALIDATION');
    expect((error as AppError).message).toContain(messagePart);
  }
}

describe('共享核心计划校验规则', () => {
  it('normalizePlanForm 去除空白并保留可选字段', () => {
    const normalized = normalizePlanForm({
      title: '  云南七日  ',
      origin: ' 昆明 ',
      destinations: [' 大理 ', ''],
      date_from: '2031-05-01',
      date_to: '2031-05-07',
      travelers: 3,
      budget_min: 1000,
      budget_max: 3000,
      preferences: { tags: ['慢节奏'] },
      member_roles: ['成人'],
    });

    expect(normalized.title).toBe('云南七日');
    expect(normalized.destinations).toEqual(['大理']);
    expect(normalized.preferences).toEqual({ tags: ['慢节奏'] });
  });

  it('日期区间与预算区间拒绝非法组合', () => {
    expectValidationError(() => validatePlanDateRange('2031-05-07', '2031-05-01'), '结束日期');
    expectValidationError(() => validatePlanDateRange('2031-13-01', undefined), '出发日期');
    expectValidationError(() => validateBudgetRange(3000, 1000), '预算上限');
    expectValidationError(() => validateBudgetRange(-1, undefined), '预算下限');
  });
});

describe('共享核心行程入口规则', () => {
  it('prepareTripPayload 剥离记账域字段并返回未知字段', () => {
    const result = prepareTripPayload(
      {
        title: '样例',
        days: [],
        places: [],
        expenses: [{ id: 'exp-1' }],
        unknown_field: true,
      },
      { upgrade: false, derivePhases: false },
    );

    expect(result.ledgerFields).toEqual(['expenses']);
    expect(result.unknownFields).toEqual(['unknown_field']);
    expect(result.payload).not.toHaveProperty('expenses');
    // 未知字段保留在载荷中但由 unknownFields 报告，调用方必须拒绝整个请求。
    expect(result.payload['unknown_field']).toBe(true);
  });

  it('按需升级契约：补预算项 id 并归一旧分类「机票」', () => {
    const result = prepareTripPayload(
      {
        title: '样例',
        days: [],
        places: [],
        budget_items: [{ category: '机票', item: '往返机票', amount: 1200 }],
      },
      { upgrade: true, derivePhases: false },
    );
    const items = result.payload['budget_items'] as Array<{ id?: string; category?: string }>;
    expect(items[0]?.id).toBeTruthy();
    expect(items[0]?.category).toBe('城际交通');
  });
});

describe('共享核心账单基础字段校验', () => {
  it('接受合法字段并拒绝非法支付方式 / 分摊方式 / 币种', () => {
    expect(() =>
      validateExpenseBaseFields({
        occurred_on: '2031-05-01',
        amount: 1200,
        category: '城际交通',
        payment_method: '微信',
        unit_basis: 'per_group',
        split_mode: 'equal',
        currency: 'CNY',
      }),
    ).not.toThrow();

    expectValidationError(
      () =>
        validateExpenseBaseFields({
          occurred_on: '2031-05-01',
          amount: 1200,
          category: '城际交通',
          payment_method: '未知方式',
          unit_basis: 'per_group',
          split_mode: 'equal',
          currency: 'CNY',
        }),
      '支付方式',
    );
    expectValidationError(
      () =>
        validateExpenseBaseFields({
          occurred_on: '2031-05-01',
          amount: 1200,
          category: '城际交通',
          payment_method: '微信',
          unit_basis: 'per_group',
          split_mode: 'equal',
          currency: 'cny',
        }),
      '货币代码',
    );
  });
});
