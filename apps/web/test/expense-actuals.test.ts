/**
 * 「实际记账」区块数据通路（宿主侧）：分 → 渲染器 → 精确展示（无浮点中间值）。
 */
import { describe, expect, it } from 'vitest';
import {
  buildRenderContext,
  renderCostDetail,
  renderCostSummary,
  renderCostTypeSummary,
} from '@tripatlas/shared/renderer';
import type { Expense } from '@tripatlas/shared/types';

import {
  ACTUAL_SECTION_HEADER,
  ACTUAL_SECTION_NOTE,
  buildCostActuals,
  buildCostActualsForTrip,
} from '../src/lib/expenseActuals';
import { buildReferenceTrip } from '../src/data/referenceTrip';

function expense(
  id: string,
  amount: number,
  occurredOn: string,
  category: Expense['category'],
  extra: Partial<Expense> = {},
): Expense {
  return {
    id,
    occurred_on: occurredOn,
    phase_auto: true,
    category,
    payment_method: '未指定',
    payer_id: 'm1',
    amount,
    currency: 'CNY',
    unit_basis: 'per_group',
    split_mode: 'equal',
    participants: ['m1'],
    shares: { m1: amount },
    ...extra,
  } as Expense;
}

describe('buildCostActuals / buildCostActualsForTrip', () => {
  it('null / undefined（未加载成功 / 无读取能力）→ 不提供区块；空数组 → 区块照常渲染空态', () => {
    expect(buildCostActuals(null)).toBeNull();
    expect(buildCostActuals(undefined)).toBeNull();
    expect(buildCostActualsForTrip(buildReferenceTrip(), null)).toBeNull();

    const empty = buildCostActuals([])!;
    expect(empty).not.toBeNull();
    expect(empty.header).toBe(ACTUAL_SECTION_HEADER);
    expect(empty.note).toBe(ACTUAL_SECTION_NOTE);
    expect(empty.entries).toEqual([]);
  });

  it('账单按日期对齐到第几天，金额全程保持整数分；行程外账单不强行归日但保留日期', () => {
    const days = [
      { day_no: 1, date: '2031-05-01' },
      { day_no: 2, date: '2031-05-02' },
    ];
    const actuals = buildCostActualsForTrip({ days }, [
      expense('e1', 5000, '2031-05-01', '餐饮'),
      expense('e2', 1250, '2031-05-01', '餐饮'),
      expense('e3', 8000, '2031-05-02', '住宿'),
      expense('e4', 999, '2031-06-01', '餐饮'),
    ])!;

    expect(actuals.entries.map((entry) => entry.day_no)).toEqual([1, 1, 2, undefined]);
    expect(actuals.entries[2]?.amount).toBe(8000);
    expect(actuals.entries[3]?.date).toBe('2031-06-01');
  });

  it('created_at 透传给渲染器，供同一天账单按记账先后排序', () => {
    const actuals = buildCostActuals([
      expense('e1', 1000, '2031-05-01', '餐饮', { created_at: '2031-05-01T08:00:01.000Z' }),
    ])!;
    expect(actuals.entries[0]?.created_at).toBe('2031-05-01T08:00:01.000Z');
  });

  it('结构化关联：node_key / budget_item_id 直接从账单带出，类别按当前契约原样保留', () => {
    const actuals = buildCostActuals(
      [
        expense('e1', 1000, '2031-05-01', '当地交通', {
          budget_item_id: 'b2',
          node_key: 'd1-seg-s1',
          note: '打车',
        }),
        expense('e2', 2000, '2031-05-01', '餐饮', {
          node_key: 'd1-meal-lunch',
          note: '午饭',
        }),
        expense('e3', 300, '2031-05-01', '当地交通', { note: '公交' }),
      ],
      [{ id: 'm1', display_name: '张三' }],
    )!;
    expect(actuals.entries[0]).toMatchObject({
      budget_item_id: 'b2',
      node_key: 'd1-seg-s1',
      note: '打车',
      paid_by: '张三',
    });
    expect(actuals.entries[1]).toMatchObject({ node_key: 'd1-meal-lunch', note: '午饭' });
    expect(actuals.entries[1]?.budget_item_id).toBeUndefined();
    expect(actuals.entries[2]).toMatchObject({ category: '当地交通', note: '公交' });
    expect(actuals.entries[2]?.node_key).toBeUndefined();
  });

  it('传给渲染器：分 → 元精确格式（¥123.45），概览 / 明细 / 分类汇总同步', () => {
    const trip = buildReferenceTrip();
    const day1 = trip.days[0]!;
    const day2 = trip.days[1]!;
    const food = trip.budget_items.find(
      (item) => item.day_no === day1.day_no && item.category === '餐饮',
    )!;
    const actuals = buildCostActualsForTrip(trip, [
      expense('e1', 12345, day1.date!, '餐饮', {
        budget_item_id: food.id ?? null,
        note: '午饭',
      }),
      expense('e2', 5000, day2.date!, '住宿', { note: '第二晚住宿' }),
    ])!;
    const ctx = buildRenderContext();

    const summary = renderCostSummary(ctx, trip, undefined, actuals);
    expect(summary).toContain('实际记账');
    expect(summary).toContain('¥173.45');

    const detail = renderCostDetail(ctx, trip, { day_no: day1.day_no }, actuals);
    expect(detail).toContain('实际 ¥123.45');
    expect(detail).toContain('已记 ¥123.45');
    expect(detail).toContain('午饭');

    const allDetail = renderCostDetail(ctx, trip, undefined, actuals);
    expect(allDetail).toContain('当天其他记账');
    expect(allDetail).toContain('第二晚住宿');
    expect(allDetail).not.toContain('costactual');

    const typeSummary = renderCostTypeSummary(ctx, trip, { day_no: day1.day_no }, actuals);
    const foodRow = typeSummary.match(/<div class="costcatrow">(?:(?!<\/div>)[\s\S])*?<\/div>/g) ?? [];
    expect(foodRow.some((row) => row.includes('实 ¥123.45'))).toBe(true);
  });
});
