import { describe, expect, it } from 'vitest';

import {
  AppError,
  normalizePlanForm,
  prepareTripPayload,
  validateBudgetRange,
  validateExpenseBaseFields,
  validatePlanDateRange,
  fingerprintTripData,
  validateTripShape,
  normalizeMemberDisplayName,
  normalizeMemberContact,
  summarizePlanMetrics,
  buildDraftConflict,
  isDraftExpired,
  ledgerStrippedIssue,
  DRAFT_TTL_DAYS,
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
      { derivePhases: false },
    );

    expect(result.ledgerFields).toEqual(['expenses']);
    expect(result.unknownFields).toEqual(['unknown_field']);
    expect(result.payload).not.toHaveProperty('expenses');
    // 未知字段保留在载荷中但由 unknownFields 报告，调用方必须拒绝整个请求。
    expect(result.payload['unknown_field']).toBe(true);
  });

  it('不再改写历史分类或补写预算项 id', () => {
    const result = prepareTripPayload(
      {
        title: '样例',
        days: [],
        places: [],
        budget_items: [{ category: '机票', item: '往返机票', amount: 1200 }],
      },
      { derivePhases: false },
    );
    const items = result.payload['budget_items'] as Array<{ id?: string; category?: string }>;
    expect(items[0]?.id).toBeUndefined();
    expect(items[0]?.category).toBe('机票');
  });
});

describe('共享核心草稿规则', () => {
  it('基准冲突、过期推导与记账字段剥离提示保持统一口径', () => {
    expect(
      buildDraftConflict('ver_2', 'ver_4', 2, 4),
    ).toEqual({
      base_version_id: 'ver_2',
      current_version_id: 'ver_4',
      base_version_no: 2,
      current_version_no: 4,
    });
    expect(buildDraftConflict('ver_4', 'ver_4', 4, 4)).toBeNull();
    expect(buildDraftConflict(null, 'ver_4', 0, 4)).toBeNull();
    const at = '2026-05-01T00:00:00.000Z';
    expect(isDraftExpired('pending', '2026-05-01T00:00:00.000Z', at)).toBe(true);
    expect(isDraftExpired('pending', '2026-05-02T00:00:00.000Z', at)).toBe(false);
    expect(isDraftExpired('adopted', '2026-04-01T00:00:00.000Z', at)).toBe(false);
    expect(DRAFT_TTL_DAYS).toBe(30);
    expect(ledgerStrippedIssue(['expenses', 'receipts'])).toEqual({
      code: 'LEDGER_FIELD_STRIPPED',
      message: '已忽略记账域字段（expenses、receipts）：账单永不被行程草稿影响',
      fields: ['expenses', 'receipts'],
    });
  });
});

describe('共享核心计划摘要指标', () => {
  it('统一成员数、版本统计、账单合计与生效版本预算估算', () => {
    const metrics = summarizePlanMetrics({
      memberCount: 2,
      itineraryVersionCount: 3,
      latestVersionNo: 3,
      latestActiveVersionId: 'v2',
      latestVersionTitle: '第三版',
      activeVersionData: {
        budget_items: [
          { low: 100, high: 200 },
          { low: 300, high: 400 },
        ],
      },
      travelers: 2,
      expenseTotalCents: 12300,
    });
    expect(metrics).toEqual({
      member_count: 2,
      itinerary_version_count: 3,
      latest_version_no: 3,
      latest_active_version_id: 'v2',
      latest_version_title: '第三版',
      expense_total_cents: 12300,
      budget_estimate_yuan: 500,
    });
    const empty = summarizePlanMetrics({
      memberCount: 0,
      itineraryVersionCount: 0,
      latestVersionNo: 0,
      travelers: 1,
      expenseTotalCents: 0,
    });
    expect(empty.budget_estimate_yuan).toBe(0);
    expect(empty).not.toHaveProperty('latest_active_version_id');
    expect(empty).not.toHaveProperty('latest_version_title');
  });
});

describe('共享核心行程指纹与结构校验', () => {
  it('指纹按规范化 JSON 计算，格式固定且忽略键顺序', () => {
    const canonical = {
      title: '样例',
      days: [{ day_no: 1, title: '抵达' }],
      places: [],
    };
    const reordered = {
      places: [],
      days: [{ title: '抵达', day_no: 1 }],
      title: '样例',
    };
    const first = fingerprintTripData(canonical);
    expect(first).toBe(fingerprintTripData(reordered));
    expect(first).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(fingerprintTripData({ ...canonical, title: '另一份' })).not.toBe(first);
  });

  it('结构校验拒绝缺少标题或每日安排的数据，并限制最多 60 天', () => {
    validateTripShape({ title: '样例', days: [{ day_no: 1 }], places: [] });
    expectValidationError(() => validateTripShape({ days: [], places: [] }), '缺少标题');
    expectValidationError(() => validateTripShape({ title: '样例', places: [] }), '每日安排');
    expectValidationError(
      () =>
        validateTripShape({
          title: '样例',
          places: [],
          days: Array.from({ length: 61 }, (_, index) => ({ day_no: index + 1 })),
        }),
      '不能超过 60 天',
    );
    expectValidationError(
      () => validateTripShape({ title: '样例', days: [{ title: '缺 day_no' }], places: [] }),
      '每日安排格式不合法',
    );
  });
});

describe('共享核心成员称呼与联系方式规则', () => {
  it('称呼去除首尾空白并限制最多 40 字', () => {
    expect(normalizeMemberDisplayName('  小李  ')).toBe('小李');
    expect(normalizeMemberDisplayName('字'.repeat(40))).toBe('字'.repeat(40));
    expectValidationError(() => normalizeMemberDisplayName('   '), '不能为空');
    expectValidationError(() => normalizeMemberDisplayName('字'.repeat(41)), '不能超过 40 字');
  });

  it('联系方式类型为 none 时不保留联系内容', () => {
    expect(normalizeMemberContact('phone', ' 13800000000 ')).toEqual({
      contactType: 'phone',
      contactValue: '13800000000',
    });
    expect(normalizeMemberContact('none', '13800000000')).toEqual({ contactType: 'none' });
    expect(normalizeMemberContact('email', '   ')).toEqual({ contactType: 'email' });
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
