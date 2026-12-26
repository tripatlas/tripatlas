/**
 * C. 阶段推导与账单阶段归属（用参考数据实测）。
 * ---------------------------------------------------------------
 * 实测基线（由 fixture 里的住宿基地推导）：
 * | 阶段 | 名称 | start_day_no | end_day_no | nights |
 * |---|---|---|---|---|
 * | P1 | 云岭 4 晚 | 1 | 5 | 4 |
 * | P2 | 白露 3 晚 | 5 | 8 | 3 |
 * | P3 | 霜溪 1 晚 | 8 | 9 | 1 |
 */
import { describe, expect, it } from 'vitest';

import {
  attributeExpensePhase,
  buildDateToDayResolver,
  derivePhases,
  deriveStayBases,
  findPhaseForDay,
  projectExpensePhase,
} from '../../src/phase/index.js';
import type { Expense } from '../../src/types/index.js';
import { loadReferenceTrip } from '../helpers/fixture.js';

const trip = loadReferenceTrip();
const bases = deriveStayBases(trip);
const phases = derivePhases(bases, trip.days);

describe('C · 住宿基地推导（实测）', () => {
  it('推导��� 3 段住宿基地：4 / 3 / 1 晚', () => {
    expect(bases).toHaveLength(3);
    expect(bases.map((base) => base.nights)).toEqual([4, 3, 1]);
    expect(bases.map((base) => base.city)).toEqual(['云岭', '白露', '霜溪']);
    expect(bases.map((base) => base.start_day_no)).toEqual([1, 5, 8]);
  });

  it('住宿基地对应 3 个 hotel 地点', () => {
    const hotelKeys = trip.places.filter((p) => p.type === 'hotel').map((p) => p.key);
    expect(bases.every((base) => hotelKeys.includes(base.place_key))).toBe(true);
  });
});

describe('C · 阶段推导（实测起止日）', () => {
  it('三个阶段的 start / end / nights 与基线一致', () => {
    expect(phases).toHaveLength(3);
    expect(phases.map((p) => [p.name, p.start_day_no, p.end_day_no, p.nights])).toEqual([
      ['云岭 4 晚', 1, 5, 4],
      ['白露 3 晚', 5, 8, 3],
      ['霜溪 1 晚', 8, 9, 1],
    ]);
  });

  it('全部阶段由住宿自动推导（source = auto_derived）', () => {
    expect(phases.every((p) => p.source === 'auto_derived')).toBe(true);
  });

  it('Σnights === days − 1（9 天 8 晚）', () => {
    expect(phases.reduce((acc, p) => acc + (p.nights ?? 0), 0)).toBe(trip.days.length - 1);
  });
});

describe('C · 跨阶段日归前一阶段并标记', () => {
  it('D5 同时属于 P1 与 P2 → 跨阶段日，归 P1（前一阶段）', () => {
    const attribution = findPhaseForDay(phases, 5);
    expect(attribution.is_cross_phase_day).toBe(true);
    expect(attribution.candidates).toHaveLength(2);
    expect(attribution.phase?.id).toBe('phase-1');
  });

  it('D8 同时属于 P2 与 P3 → 跨阶段日，归 P2（前一阶段）', () => {
    const attribution = findPhaseForDay(phases, 8);
    expect(attribution.is_cross_phase_day).toBe(true);
    expect(attribution.phase?.id).toBe('phase-2');
  });

  it('非跨阶段日：D3 → P1，D6 → P2，D9 → P3', () => {
    expect(findPhaseForDay(phases, 3).cross_phase).toBe(false);
    expect(findPhaseForDay(phases, 3).phase?.id).toBe('phase-1');
    expect(findPhaseForDay(phases, 6).phase?.id).toBe('phase-2');
    expect(findPhaseForDay(phases, 6).cross_phase).toBe(false);
    expect(findPhaseForDay(phases, 9).phase?.id).toBe('phase-3');
  });

  it('全行程仅 D5、D8 为跨阶段日', () => {
    const crossDays = trip.days
      .map((day) => day.day_no)
      .filter((dayNo) => findPhaseForDay(phases, dayNo).cross_phase);
    expect(crossDays).toEqual([5, 8]);
  });
});

describe('C · 账单阶段归属', () => {
  const baseExpense: Expense = {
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
  };

  it('自动推导：跨阶段日的账单归前一阶段，并打上跨阶段标记', () => {
    const attribution = attributeExpensePhase(baseExpense, phases, { dayNo: 5 });
    expect(attribution.phase_id).toBe('phase-1');
    expect(attribution.phase_auto).toBe(true);
    expect(attribution.is_cross_phase_day).toBe(true);

    const d8 = attributeExpensePhase(baseExpense, phases, { dayNo: 8 });
    expect(d8.phase_id).toBe('phase-2');
    expect(d8.is_cross_phase_day).toBe(true);

    const nonCross = attributeExpensePhase(baseExpense, phases, { dayNo: 3 });
    expect(nonCross.phase_id).toBe('phase-1');
    expect(nonCross.is_cross_phase_day).toBe(false);
  });

  it('按发生日期解析到行程日并归属阶段', () => {
    const resolve = buildDateToDayResolver(trip.days);
    expect(resolve('2031-05-01')).toBe(1);
    expect(resolve('2031-05-09')).toBe(9);
    expect(resolve('2027-03-01')).toBeUndefined();

    const attribution = attributeExpensePhase(baseExpense, phases, { dateToDayNo: resolve });
    expect(attribution.day_no).toBe(5);
    expect(attribution.phase_id).toBe('phase-1');
    expect(attribution.is_cross_phase_day).toBe(true);
  });

  it('手动覆盖优先：phase_auto = false 时保留原阶段', () => {
    const manual: Expense = { ...baseExpense, phase_id: 'phase-2', phase_auto: false };
    const attribution = attributeExpensePhase(manual, phases, { dayNo: 5 });
    expect(attribution.phase_id).toBe('phase-2');
    expect(attribution.phase_auto).toBe(false);
  });

  it('行程区间外：phase_id 为空且标记 out_of_trip', () => {
    const attribution = attributeExpensePhase(baseExpense, phases, { dayNo: 99 });
    expect(attribution.phase_id).toBeUndefined();
    expect(attribution.out_of_trip).toBe(true);
  });

  it('自动归属在行程外或无法解析日期时清除历史 phase_id', () => {
    const stale: Expense = { ...baseExpense, phase_id: 'phase-1', phase_auto: true };
    const noDate = attributeExpensePhase(stale, phases, {});
    expect(noDate.phase_id).toBeUndefined();
    expect(noDate.out_of_trip).toBe(true);

    const outside = attributeExpensePhase(stale, phases, { dayNo: 99 });
    expect(outside.phase_id).toBeUndefined();
    expect(outside.out_of_trip).toBe(true);
  });

  it('手动覆盖在行程外或无日期解析时仍保留指定阶段', () => {
    const manual: Expense = { ...baseExpense, phase_id: 'phase-2', phase_auto: false };
    const outside = attributeExpensePhase(manual, phases, { dayNo: 99 });
    expect(outside.phase_id).toBe('phase-2');
    expect(outside.phase_auto).toBe(false);
    expect(outside.out_of_trip).toBeUndefined();
  });

  it('projectExpensePhase 统一投影自动归属与手动覆盖', () => {
    const stale: Expense = { ...baseExpense, phase_id: 'phase-1', phase_auto: true };
    expect(projectExpensePhase(stale, attributeExpensePhase(stale, phases, { dayNo: 99 }))).toEqual({
      phase_auto: true,
      is_cross_phase_day: false,
      out_of_trip: true,
    });
    expect(projectExpensePhase(stale, attributeExpensePhase(stale, phases, { dayNo: 5 }))).toEqual({
      phase_id: 'phase-1',
      phase_auto: true,
      is_cross_phase_day: true,
      out_of_trip: false,
    });
    const manual: Expense = { ...baseExpense, phase_id: 'phase-2', phase_auto: false };
    expect(projectExpensePhase(manual, attributeExpensePhase(manual, phases, { dayNo: 99 }))).toEqual({
      phase_id: 'phase-2',
      phase_auto: false,
      is_cross_phase_day: false,
      out_of_trip: false,
    });
  });
});
