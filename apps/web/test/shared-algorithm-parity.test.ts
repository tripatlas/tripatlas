/**
 * 共享在线 UI 薄适配口径回归。
 * ---------------------------------------------------------------
 * 验证包装层在转换份额、付款人与日期映射后，结果与直接调用共享包逐位相等；
 * 直接透传给共享包的函数不重复做同义比较。
 */

import { describe, expect, it } from 'vitest';
import {
  attachPhaseBudgets,
  attributeExpensePhase,
  derivePhases,
  deriveStayBases,
  type PhaseAttribution,
} from '@tripatlas/core/phase';
import {
  settleExpenses,
  splitEqual,
  splitByRatio,
  type Share,
} from '@tripatlas/core/split';
import { summarizeBudget } from '@tripatlas/core/budget';
import type { Expense, Member, TripData } from '@tripatlas/core/types';
import {
  computeExpensePhase,
  computePersonalStats,
  computeSettlement,
  computeShares,
  OUT_OF_TRIP_PHASE_KEY,
  projectExpensePhaseView,
  sharesToRecord,
} from '@tripatlas/ui/online';
import { buildReferenceTrip } from './support/data/referenceTrip';

/**
 * 行程 —— 用**真实参考样例**（9 天 9 晚，3 个阶段，含 2 个跨阶段日）。
 *
 * 真实数据的阶段边界（D5 / D8 跨阶段）与金额基线都是回归真值，
 * 比人造样例更有价值。
 */
const TRIP: TripData = buildReferenceTrip();

/** 阶段（住宿基地推导）。 */
const PHASES = derivePhases(deriveStayBases(TRIP), TRIP.days);

/** 账单（含一笔跨阶段日）。 */
const EXPENSES: Expense[] = [
  {
    id: 'e1',
    occurred_on: '2031-05-03',
    phase_auto: true,
    category: '餐饮',
    payment_method: '微信',
    payer_id: 'a',
    amount: 30000,
    currency: 'CNY',
    unit_basis: 'per_group',
    split_mode: 'equal',
    participants: ['a', 'b', 'c'],
    shares: { a: 10000, b: 10000, c: 10000 },
  },
  {
    id: 'e2',
    occurred_on: '2031-05-05',
    phase_auto: true,
    category: '住宿',
    payment_method: '现金',
    payer_id: 'b',
    amount: 40000,
    currency: 'CNY',
    unit_basis: 'per_group',
    split_mode: 'equal',
    participants: ['a', 'b', 'c'],
    shares: { a: 13333, b: 13333, c: 13334 },
  },
];

describe('共享算法薄透传 · 口径一致性', () => {
  it('computeExpensePhase 与共享包 attributeExpensePhase 逐位相等', () => {
    for (const expense of EXPENSES) {
      const viaRepository = computeExpensePhase(expense, PHASES, TRIP.days);
      const viaShared = attributeExpensePhase(expense, PHASES, {
        dateToDayNo: (date) => TRIP.days.find((day) => day.date === date)?.day_no,
      });
      // ★ 严格相等：不允许包装层改名或裁剪字段
      expect(viaRepository).toEqual(viaShared);
      // 规范字段名必须存在且有值
      expect(typeof viaRepository.is_cross_phase_day).toBe('boolean');
      expect(viaRepository.day_no).toBeGreaterThanOrEqual(1);
    }
  });

  it('跨阶段日的账单归前一阶段，且 is_cross_phase_day 为 true', () => {
    // 样例里有 2 个跨阶段日（D5 / D8）；这里逐个用阶段区间求出跨阶段日再验证归属。
    const crossDayNos: number[] = [];
    for (let index = 0; index < PHASES.length - 1; index += 1) {
      const current = PHASES[index];
      const next = PHASES[index + 1];
      if (current && next && current.end_day_no === next.start_day_no) {
        crossDayNos.push(current.end_day_no);
      }
    }
    expect(crossDayNos.length).toBeGreaterThan(0);

    for (const dayNo of crossDayNos) {
      const day = TRIP.days.find((item) => item.day_no === dayNo);
      expect(day).toBeDefined();
      const expense: Expense = {
        ...EXPENSES[0] as Expense,
        id: `cross-${dayNo}`,
        occurred_on: day?.date ?? '2031-05-05',
      };
      const attribution: PhaseAttribution = computeExpensePhase(expense, PHASES, TRIP.days);
      expect(attribution.is_cross_phase_day).toBe(true);
      // 归**前一阶段**（start_day_no 最小的那个）
      const previous = PHASES.filter(
        (phase) => dayNo >= phase.start_day_no && dayNo <= phase.end_day_no,
      ).sort((a, b) => a.start_day_no - b.start_day_no)[0];
      expect(attribution.phase_id).toBe(previous?.id);
    }
  });

  it('行程外自动账单投影为空阶段，手动覆盖仍保留阶段', () => {
    const autoOut: Expense = {
      ...(EXPENSES[0] as Expense),
      id: 'auto-out',
      occurred_on: '2031-05-20',
      phase_id: 'phase-1',
      phase_auto: true,
    };
    expect(computeExpensePhase(autoOut, PHASES, TRIP.days)).toMatchObject({
      phase_auto: true,
      is_cross_phase_day: false,
      out_of_trip: true,
    });
    const autoProjection = projectExpensePhaseView(autoOut, PHASES, TRIP.days);
    expect(autoProjection).toEqual({
      phase_auto: true,
      is_cross_phase_day: false,
      out_of_trip: true,
    });
    expect(autoProjection.phase_id ?? OUT_OF_TRIP_PHASE_KEY).toBe(OUT_OF_TRIP_PHASE_KEY);

    const manualOut: Expense = {
      ...autoOut,
      id: 'manual-out',
      phase_auto: false,
      phase_id: 'phase-2',
    };
    expect(projectExpensePhaseView(manualOut, PHASES, TRIP.days)).toEqual({
      phase_id: 'phase-2',
      phase_auto: false,
      is_cross_phase_day: false,
      out_of_trip: false,
    });
  });

  it('computeShares 与共享包 splitEqual 逐位相等', () => {
    const total = 30000;
    const ids = ['a', 'b', 'c'];
    expect(computeShares(total, 'equal', ids)).toEqual(splitEqual(total, ids, ids));
  });

  it('computeShares 与共享包 splitByRatio 逐位相等', () => {
    const total = 30000;
    const ids = ['a', 'b', 'c'];
    const ratios = { a: 50, b: 30, c: 20 };
    expect(computeShares(total, 'by_ratio', ids, { ratios })).toEqual(
      splitByRatio(total, ratios, ids),
    );
  });

  it('sharesToRecord 是 Share[] 到账本存储形状的无损投影', () => {
    const total = 30000;
    const ids = ['a', 'b', 'c'];
    const shares: Share[] = splitEqual(total, ids, ids);
    const record = sharesToRecord(shares);
    expect(Object.keys(record).sort()).toEqual([...ids].sort());
    for (const share of shares) {
      expect(record[share.member_id]).toBe(share.amount);
    }
    // 份额合计 === 总额
    expect(Object.values(record).reduce((sum, value) => sum + value, 0)).toBe(total);
  });

  it('computeSettlement 与共享包 settleExpenses 逐位相等且结算平衡', () => {
    const settlement = computeSettlement(EXPENSES);
    expect(settlement).toEqual(settleExpenses(EXPENSES));
    expect(settlement.balanced).toBe(true);
    expect(Object.values(settlement.net).reduce((sum, value) => sum + value, 0)).toBe(0);
  });

  it('computeSettlement 不把个人支出计入团队结算', () => {
    const personal: Expense = {
      ...(EXPENSES[0] as Expense),
      id: 'personal',
      payer_id: 'c',
      amount: 90000,
      split_mode: 'exclude_all',
      participants: [],
      shares: { a: 0, b: 0, c: 0 },
    };
    const settlement = computeSettlement([...EXPENSES, personal]);
    expect(settlement).toEqual(computeSettlement(EXPENSES));
  });

  it('非 CNY 账单按人民币份额结算与人均统计保持平衡', () => {
    const usd: Expense = {
      id: 'e-usd',
      occurred_on: '2031-05-03',
      phase_auto: true,
      category: '餐饮',
      payment_method: '微信',
      payer_id: 'a',
      amount: 10000,
      amount_cny: 72000,
      currency: 'USD',
      fx_rate: 7.2,
      unit_basis: 'per_group',
      split_mode: 'by_amount',
      participants: ['a', 'b'],
      shares: { a: 36000, b: 36000 },
    };
    const settlement = computeSettlement([usd]);
    expect(settlement.balanced).toBe(true);
    expect(settlement.net).toEqual({ a: 36000, b: -36000 });

    const members = [{ id: 'a' }, { id: 'b' }] as Member[];
    const personal = computePersonalStats([usd], members);
    expect(personal.team_total).toBe(72000);
    expect(personal.share_total).toBe(72000);
    expect(personal.same).toBe(true);
  });

  it('阶段预算回填 attachPhaseBudgets 汇总到行程预算总额', () => {
    const attached = attachPhaseBudgets(PHASES, TRIP.budget_items);
    expect(attached).toHaveLength(PHASES.length);
    for (const phase of attached) {
      expect(phase.budget_total_low ?? 0).toBeGreaterThanOrEqual(0);
      expect(phase.budget_total_high ?? 0).toBeGreaterThanOrEqual(phase.budget_total_low ?? 0);
    }
    const totalLow = attached.reduce((sum, phase) => sum + (phase.budget_total_low ?? 0), 0);
    expect(totalLow).toBe(summarizeBudget(TRIP.budget_items, TRIP.meta.travelers).low);
  });
});
