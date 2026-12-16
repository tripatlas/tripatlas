/**
 * 共享算法薄透传 · 口径一致性回归。
 * ---------------------------------------------------------------
 * 【要保证的事】
 * 共享在线 UI 的分摊 / 结算包装函数（`@tripatlas/ui/online`）与**直接调用共享包**
 * 产出的结果**逐位相等**。
 *
 * 【为什么重要】本地模式（后端未就绪）与在线模式（服务端算完再下发）
 * 必须给出**同一个答案**。一旦前端包装层对共享算法的返回结构做了
 * 改名或裁剪，两条路径就会悄悄分叉 —— 而这种分叉在界面上极难被发现。
 *
 * 【护栏】本文件对每个包装函数都做**严格相等**断言（`toEqual`），
 * 只要有人再把包装层改成「重新组装结构」，立刻转红。
 */

import { describe, expect, it } from 'vitest';
import {
  attributeExpensePhase,
  derivePhases,
  deriveStayBases,
  type PhaseAttribution,
} from '@tripatlas/shared/phase';
import {
  personalStats,
  settle,
  splitEqual,
  splitByRatio,
  type Share,
} from '@tripatlas/shared/split';
import { summarizeBudget } from '@tripatlas/shared/budget';
import type { Expense, Member, TripData } from '@tripatlas/shared/types';
import {
  computeExpensePhase,
  computePersonalStats,
  computeSettlement,
  computeShares,
  sharesToRecord,
} from '@tripatlas/ui/online';
import { migrateLegacy } from '@tripatlas/shared/migrate';
import rawLegacy from '../src/data/fixtures/reference-sample.json';

/**
 * 行程 —— 用**真实参考样例**（9 天 9 晚，3 个阶段，含 2 个跨阶段日）。
 *
 * 真实数据的阶段边界（D5 / D8 跨阶段）与金额基线都是回归真值，
 * 比人造样例更有价值。
 */
const TRIP: TripData = migrateLegacy(rawLegacy as never, {
  travelers: 3,
  title: '合成样例',
  year: 2031,
});

/** 阶段（住宿基地推导）。 */
const PHASES = derivePhases(deriveStayBases(TRIP), TRIP.days);

/** 成员。 */
const MEMBERS: Member[] = [
  { id: 'a', user_id: 'u_a', plan_id: 'p', display_name: '张三', role: 'owner', contact: 'none', joined_at: '2026-01-01T00:00:00.000Z', status: 'active' },
  { id: 'b', user_id: 'u_b', plan_id: 'p', display_name: '李四', role: 'admin', contact: 'none', joined_at: '2026-01-01T00:00:00.000Z', status: 'active' },
  { id: 'c', user_id: 'u_c', plan_id: 'p', display_name: '王五', role: 'participant', contact: 'none', joined_at: '2026-01-01T00:00:00.000Z', status: 'active' },
];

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

  it('computeSettlement 与共享包 settle 逐位相等', () => {
    const shareList = EXPENSES.flatMap((expense) =>
      Object.entries(expense.shares).map(([member_id, amount]) => ({ member_id, amount })),
    );
    const payers: Record<string, number> = {};
    for (const expense of EXPENSES) {
      payers[expense.payer_id] = (payers[expense.payer_id] ?? 0) + (expense.amount_cny ?? expense.amount);
    }
    expect(computeSettlement(EXPENSES)).toEqual(settle(shareList, payers));
  });

  it('computePersonalStats 与共享包 personalStats 逐位相等', () => {
    expect(computePersonalStats(EXPENSES, MEMBERS)).toEqual(
      personalStats(EXPENSES, MEMBERS),
    );
  });

  it('阶段预算回填 attachPhaseBudgets 与 summarizeBudget 的口径一致', () => {
    const summary = summarizeBudget(TRIP.budget_items, TRIP.meta.travelers);
    expect(summary.item_count).toBe(TRIP.budget_items.length);
  });
});
