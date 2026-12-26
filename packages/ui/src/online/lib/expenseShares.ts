/**
 * 账单分摊与结算的纯函数薄透传（规则本体来自 `@tripatlas/core/split`）。
 */

import {
  personalStats,
  settle,
  splitByAmount,
  splitByRatio,
  splitEqual,
  splitExcludeAll,
  type Share,
} from '@tripatlas/core/split';
import {
  attributeExpensePhase,
  projectExpensePhase,
  type ExpensePhaseProjection,
  type PhaseAttribution,
} from '@tripatlas/core/phase';
import type { Expense, Member, Phase, SplitMode } from '@tripatlas/core/types';

/** 按分摊方式计算份额。 */
export function computeShares(
  total: number,
  mode: SplitMode,
  memberIds: readonly string[],
  extra?: { amounts?: Record<string, number>; ratios?: Record<string, number>; excluded?: string[] },
): Share[] {
  switch (mode) {
    case 'by_amount':
      return splitByAmount(total, extra?.amounts ?? {}, memberIds);
    case 'by_ratio':
      return splitByRatio(total, extra?.ratios ?? {}, memberIds);
    case 'exclude_all':
      return splitExcludeAll(total, memberIds, extra?.excluded ?? [], memberIds);
    case 'equal':
    default:
      return splitEqual(total, memberIds, memberIds);
  }
}

/** 把份额列表投影成账单的 `shares` 字段（`Record<成员 id, 金额>`）。 */
export function sharesToRecord(shares: readonly Share[]): Record<string, number> {
  const record: Record<string, number> = {};
  for (const share of shares) record[share.member_id] = share.amount;
  return record;
}

/** 结算（最少转账笔数）。 */
export function computeSettlement(expenses: readonly Expense[]): ReturnType<typeof settle> {
  const shareList = expenses.flatMap((expense) =>
    Object.entries(expense.shares).map(([member_id, amount]) => ({ member_id, amount })),
  );
  const payers: Record<string, number> = {};
  for (const expense of expenses) {
    payers[expense.payer_id] = (payers[expense.payer_id] ?? 0) + (expense.amount_cny ?? expense.amount);
  }
  return settle(shareList, payers);
}

/** 双人均口径统计。 */
export function computePersonalStats(
  expenses: readonly Expense[],
  members: readonly Member[],
): ReturnType<typeof personalStats> {
  return personalStats(expenses, members);
}

/** 行程外账单在阶段汇总与筛选中的统一键。 */
export const OUT_OF_TRIP_PHASE_KEY = '__outside__';

/** 账单的阶段归属（自动推导 / 手动覆盖）。 */
export function computeExpensePhase(
  expense: Expense,
  phases: readonly Phase[],
  days: readonly { day_no: number; date?: string }[],
): PhaseAttribution {
  const dateToDay = new Map<string, number>();
  for (const day of days) {
    if (day.date) dateToDay.set(day.date, day.day_no);
  }
  return attributeExpensePhase(expense, phases, {
    dateToDayNo: (date: string) => dateToDay.get(date),
  });
}

/**
 * 账单有效阶段投影（阶段汇总与筛选共用，逻辑来自 `@tripatlas/core/phase`）。
 * 自动归属的行程外账单返回空的 `phase_id`，不沿用历史残留阶段。
 */
export function projectExpensePhaseView(
  expense: Expense,
  phases: readonly Phase[],
  days: readonly { day_no: number; date?: string }[],
): ExpensePhaseProjection {
  return projectExpensePhase(expense, computeExpensePhase(expense, phases, days));
}

/** 把出行人数规整为可用于人均计算的正整数。 */
export function safeTravelers(travelers: number | undefined): number {
  if (typeof travelers !== 'number' || !Number.isFinite(travelers)) return 1;
  if (!Number.isInteger(travelers) || travelers < 1) return 1;
  return travelers;
}
