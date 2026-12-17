/**
 * QA · D. 阶段推导与账单阶段归属（记账按行程进程阶段的需求 + 平台仓根 README 的「回归基线」章节（内容量基线） + 平台仓根 README 的「回归基线」章节的「阶段推导」、「跨阶段日数量」条目）
 * ---------------------------------------------------------------
 * 期望值来源：
 * - 记账按行程进程阶段的需求 阶段表 & 11.10 验收：黄山 D1–D5（4 晚）/ 上饶 D5–D8（3 晚）/ 衢州 D8–D9（1 晚）；
 * - 平台仓根 README 的「回归基线」章节（内容量基线） 派生量：跨阶段日 **2 天（D5、D8）**，**均归前一阶段**；Σnights = 8 = 9 − 1；
 * - 平台仓根 README 的「回归基线」章节的「跨阶段日数量」条目：满足 `phases[i].end_day_no === phases[i+1].start_day_no` 的阶段对数 === 2；
 * - 平台仓根 README 的「回归基线」章节的「跨阶段日」条目：落在 D5 / D8 的账单都应带 `is_cross_phase_day = true` 标记。
 */
import { describe, expect, it } from 'vitest';

import {
  attributeExpensePhase,
  buildDateToDayResolver,
  derivePhases,
  deriveStayBases,
  findPhaseForDay,
} from '../../src/phase/index.js';
import type { Expense } from '../../src/types/index.js';
import { referenceTrip } from './helpers.js';

const trip = referenceTrip();
const bases = deriveStayBases(trip);
const phases = derivePhases(bases, trip.days);

/** 构造一笔账单（金额单位：分）。 */
function expense(overrides: Partial<Expense> = {}): Expense {
  return {
    id: 'e1',
    occurred_on: '2031-05-05',
    phase_auto: true,
    category: '餐饮',
    payment_method: '微信',
    payer_id: 'm1',
    amount: 10000,
    currency: 'CNY',
    unit_basis: 'per_group',
    split_mode: 'equal',
    participants: ['m1'],
    shares: { m1: 10000 },
    ...overrides,
  };
}

describe('QA-D · 阶段推导基线（记账按行程进程阶段的需求 / 平台仓根 README 的「回归基线」章节（内容量基线））', () => {
  it('推导出的 3 个阶段：云岭 4 晚 / 白露 3 晚 / 霜溪 1 晚', () => {
    expect(phases).toHaveLength(3);
    expect(phases.map((p) => p.name)).toEqual(['云岭 4 晚', '白露 3 晚', '霜溪 1 晚']);
    expect(phases.map((p) => p.city)).toEqual(['云岭', '白露', '霜溪']);
  });

  it('起止日：D1–D5 / D5–D8 / D8–D9（记账按行程进程阶段的需求 阶段表）', () => {
    expect(phases.map((p) => [p.start_day_no, p.end_day_no])).toEqual([
      [1, 5],
      [5, 8],
      [8, 9],
    ]);
  });

  it('Σnights === 8 === 总天数 9 − 1（平台仓根 README 的「回归基线」章节（内容量基线） 自洽性校验）', () => {
    const totalNights = phases.reduce((acc, p) => acc + (p.nights ?? 0), 0);
    expect(totalNights).toBe(8);
    expect(trip.days).toHaveLength(9);
    expect(totalNights).toBe(trip.days.length - 1);
  });

  it('阶段全部由住宿自动推导（source = auto_derived）', () => {
    expect(phases.every((p) => p.source === 'auto_derived')).toBe(true);
  });
});

describe('QA-D · 跨阶段日（记账按行程进程阶段的需求 / 平台仓根 README 的「回归基线」章节的「跨阶段日」条目 / 平台仓根 README 的「回归基线」章节的「跨阶段日数量」条目）', () => {
  it('跨阶段日恰为 2 天（D5、D8）—— 阶段对数 === 2', () => {
    const boundaryPairs = phases.filter(
      (phase, index) => index > 0 && phase.start_day_no === phases[index - 1]?.end_day_no,
    );
    expect(boundaryPairs).toHaveLength(2);
    expect(boundaryPairs.map((p) => p.start_day_no)).toEqual([5, 8]);
  });

  it('D5 跨阶段 → 归前一阶段（云岭）', () => {
    const attribution = findPhaseForDay(phases, 5);
    expect(attribution.cross_phase).toBe(true);
    expect(attribution.candidates).toHaveLength(2);
    expect(attribution.phase?.name).toBe('云岭 4 晚');
    expect(attribution.phase?.id).toBe('phase-1');
  });

  it('D8 跨阶段 → 归前一阶段（白露）', () => {
    const attribution = findPhaseForDay(phases, 8);
    expect(attribution.cross_phase).toBe(true);
    expect(attribution.candidates).toHaveLength(2);
    expect(attribution.phase?.name).toBe('白露 3 晚');
    expect(attribution.phase?.id).toBe('phase-2');
  });

  it('非跨阶段日归属唯一', () => {
    expect(findPhaseForDay(phases, 3).cross_phase).toBe(false);
    expect(findPhaseForDay(phases, 3).phase?.id).toBe('phase-1');
    expect(findPhaseForDay(phases, 6).cross_phase).toBe(false);
    expect(findPhaseForDay(phases, 6).phase?.id).toBe('phase-2');
    expect(findPhaseForDay(phases, 9).cross_phase).toBe(false);
    expect(findPhaseForDay(phases, 9).phase?.id).toBe('phase-3');
  });

  it('全行程内恰好 2 天被标记为跨阶段日', () => {
    const crossDays = trip.days
      .map((day) => day.day_no)
      .filter((dayNo) => findPhaseForDay(phases, dayNo).cross_phase);
    expect(crossDays).toEqual([5, 8]);
  });
});

describe('QA-D · 账单阶段归属（记账按行程进程阶段的需求 / 平台仓根 README 的「回归基线」章节的「跨阶段日」条目）', () => {
  it('D5 的账单：归前一阶段 + 带跨阶段日标记 `is_cross_phase_day`', () => {
    const attribution = attributeExpensePhase(expense(), phases, { dayNo: 5 });
    expect(attribution.phase_id).toBe('phase-1');
    expect(attribution.phase_auto).toBe(true);
    // 平台仓根 README 的「回归基线」章节的「跨阶段日」条目 / 账单的阶段归属 时序图：字段名必须是 `is_cross_phase_day`
    expect(attribution).toHaveProperty('is_cross_phase_day', true);
  });

  it('D8 的账单：归前一阶段 + 带跨阶段日标记 `is_cross_phase_day`', () => {
    const attribution = attributeExpensePhase(expense(), phases, { dayNo: 8 });
    expect(attribution.phase_id).toBe('phase-2');
    expect(attribution).toHaveProperty('is_cross_phase_day', true);
  });

  it('非跨阶段日的账单不带跨阶段标记', () => {
    const attribution = attributeExpensePhase(expense(), phases, { dayNo: 3 });
    expect(attribution.phase_id).toBe('phase-1');
    expect(attribution).toHaveProperty('is_cross_phase_day', false);
  });

  it('手动覆盖优先：phase_auto === false 时阶段固定，不再随日期重推导（11.4）', () => {
    const manual = expense({ phase_id: 'phase-3', phase_auto: false });
    const attribution = attributeExpensePhase(manual, phases, { dayNo: 5 });
    expect(attribution.phase_id).toBe('phase-3');
    expect(attribution.phase_auto).toBe(false);
  });

  it('行程区间外：标记 out_of_trip，阶段为空（11.5「行程外」）', () => {
    const attribution = attributeExpensePhase(expense(), phases, { dayNo: 99 });
    expect(attribution.phase_id).toBeUndefined();
    expect(attribution.out_of_trip).toBe(true);
  });

  it('按日期解析：occurred_on → day_no → 阶段（记账按行程进程阶段的需求「默认按发生日期自动落到对应阶段」）', () => {
    const resolve = buildDateToDayResolver(trip.days);
    expect(resolve('2031-05-01')).toBe(1);
    expect(resolve('2031-05-09')).toBe(9);
    expect(resolve('2027-03-01')).toBeUndefined();

    const attribution = attributeExpensePhase(
      expense({ occurred_on: '2031-05-05' }), // D5
      phases,
      { dateToDayNo: resolve },
    );
    expect(attribution.day_no).toBe(5);
    expect(attribution.phase_id).toBe('phase-1');
  });
});
