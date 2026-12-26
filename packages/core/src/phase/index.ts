/**
 * 阶段（Phase）推导与账单归属（纯函数）。
 * ---------------------------------------------------------------
 * 【阶段归属口径（上传 HTML 与 App 数据的双向同步（谁是真源）、阶段 Phase / 记账按行程进程阶段的需求 / 阶段推导算法）】
 * 1. 阶段**由住宿基地自动推导**（见 `./bases.ts`）；相邻同城先合并。
 * 2. 精确公式（按住宿推导阶段的精确公式）：
 * ```
 * cursor = 1
 * for each 合并后的住宿段 s:
 * nights = max(1, s.nights)
 * start = cursor
 * end = min(days, start + nights) // 含端点
 * cursor = start + nights
 * ```
 * 参考数据（stays 晚数 4 / 3 / 1，days = 9）：
 * | 阶段 | start | end | nights |
 * |---|---|---|---|
 * | 西双版纳 4 晚 | 1 | 5 | 4 |
 * | 腾冲 3 晚 | 5 | 8 | 3 |
 * | 芒市 1 晚 | 8 | 9 | 1 |
 * Σnights = 8 = days − 1 ✓
 * 3. **跨阶段日**：某日同时落在两个阶段的区间内（`phases[i].end_day_no === phases[i+1].start_day_no`）。
 * 跨阶段日**归前一阶段**（`start_day_no` 更小的那个），并打上 `cross_phase` 标记。
 * 4. 账单阶段的**手动覆盖**优先于自动推导：一旦人工指定，`phase_auto = false`。
 */

import type { BudgetItem, Expense, ItineraryDay, Phase } from '../types/index.js';
import type { StayBaseInput } from './bases.js';

export { deriveStayBases, collectCityCandidates, deriveOriginCity, deriveStayCity } from './bases.js';
export type { StayBaseInput } from './bases.js';

/**
 * 由住宿基地推导阶段列表（按住宿推导阶段的精确公式 精确公式）。
 *
 * @param stays 住宿基地序列（按行程先后排列）
 * @param days 行程日列表（用于确定总天数）
 */
export function derivePhases(
  stays: readonly StayBaseInput[],
  days: readonly ItineraryDay[] = [],
): Phase[] {
  if (stays.length === 0) return [];

  // 步骤 1：合并相邻同城
  const merged: StayBaseInput[] = [];
  for (const stay of stays) {
    const last = merged[merged.length - 1];
    if (last && last.city && stay.city && last.city === stay.city) {
      merged[merged.length - 1] = { ...last, nights: last.nights + stay.nights };
    } else {
      merged.push({ ...stay });
    }
  }

  // 步骤 2：逐段推导
  const totalDays = days.length > 0 ? days.length : undefined;
  const phases: Phase[] = [];
  let cursor = 1;

  for (let index = 0; index < merged.length; index += 1) {
    const stay = merged[index];
    if (!stay) continue;
    const nights = Math.max(1, stay.nights);
    const start = cursor;
    const end = totalDays !== undefined ? Math.min(totalDays, start + nights) : start + nights;
    const city = stay.city ?? '';
    const name = stay.name ?? (city ? `${city} ${nights} 晚` : `第${index + 1}阶段 ${nights}晚`);

    phases.push({
      id: `phase-${index + 1}`,
      name,
      ...(city ? { city } : {}),
      start_day_no: start,
      end_day_no: end,
      nights,
      source: 'auto_derived',
    });
    cursor = start + nights;
  }

  return phases;
}

/** 某一天在阶段体系中的归属。 */
export interface DayPhaseAttribution {
  /** 归属阶段（跨阶段日归前一阶段）。 */
  phase?: Phase;
  /** 该日是否横跨两个阶段。 */
  cross_phase: boolean;
  /** 同 `cross_phase`，字段名与账单阶段归属保持一致（账单的阶段归属）。 */
  is_cross_phase_day: boolean;
  /** 覆盖该日的全部阶段。 */
  candidates: Phase[];
}

/**
 * 求某一天归属的阶段（跨阶段日判定 `phaseForDay`）。
 *
 * 跨阶段日（被多个阶段覆盖）**归前一阶段** —— 即 `start_day_no` 最小的那个阶段。
 */
export function findPhaseForDay(
  phases: readonly Phase[],
  dayNo: number,
): DayPhaseAttribution {
  const candidates = phases.filter(
    (phase) => dayNo >= phase.start_day_no && dayNo <= phase.end_day_no,
  );
  if (candidates.length === 0) {
    return { cross_phase: false, is_cross_phase_day: false, candidates: [] };
  }
  const sorted = [...candidates].sort((a, b) => a.start_day_no - b.start_day_no);
  const first = sorted[0];
  return {
    ...(first ? { phase: first } : {}),
    cross_phase: candidates.length > 1,
    is_cross_phase_day: candidates.length > 1,
    candidates,
  };
}

/**
 * 构造"日期 → 行程日"解析器（基于 `ItineraryDay.date`）。
 * @returns 返回一个函数；无法解析时返回 undefined。
 */
export function buildDateToDayResolver(
  days: readonly ItineraryDay[],
): (date: string) => number | undefined {
  const map = new Map<string, number>();
  for (const day of days) {
    if (day.date) map.set(day.date, day.day_no);
  }
  return (date: string): number | undefined => map.get(date);
}

/** 账单阶段归属结果。 */
export interface PhaseAttribution {
  /** 归属阶段 id。 */
  phase_id?: string;
  /** 是否为自动推导（手动覆盖后为 false）。 */
  phase_auto: boolean;
  /** 归属日是否为跨阶段日（账单的阶段归属 字段名 `is_cross_phase_day`）。 */
  is_cross_phase_day: boolean;
  /** 解析出的行程日。 */
  day_no?: number;
  /** 是否落在行程区间外。 */
  out_of_trip?: boolean;
}

/**
 * 账单阶段归属。
 *
 * 优先级：
 * 1. 人工覆盖（`expense.phase_id` 存在且 `phase_auto === false`）→ 原样保留，`phase_auto = false`；
 * 2. 自动推导（按 `occurred_on` → 行程日 → 阶段），跨阶段日归前一阶段 → `phase_auto = true`；
 * 3. 落在行程区间外 → `phase_id` 为空。
 *
 * @param expense 账单
 * @param phases 阶段列表
 * @param options 可选：`dayNo` 直接指定行程日；或 `dateToDayNo` 提供日期解析器
 */
export function attributeExpensePhase(
  expense: Expense,
  phases: readonly Phase[],
  options?: { dayNo?: number; dateToDayNo?: (date: string) => number | undefined },
): PhaseAttribution {
  // 1) 手动覆盖优先
  if (expense.phase_id && expense.phase_auto === false) {
    return { phase_id: expense.phase_id, phase_auto: false, is_cross_phase_day: false };
  }

  // 2) 自动推导
  const dayNo =
    options?.dayNo ?? (options?.dateToDayNo ? options.dateToDayNo(expense.occurred_on) : undefined);

  if (dayNo === undefined) {
    return { phase_auto: true, is_cross_phase_day: false, out_of_trip: true };
  }

  const attribution = findPhaseForDay(phases, dayNo);
  if (!attribution.phase) {
    return { phase_auto: true, is_cross_phase_day: false, day_no: dayNo, out_of_trip: true };
  }
  return {
    phase_id: attribution.phase.id,
    phase_auto: true,
    is_cross_phase_day: attribution.cross_phase,
    day_no: dayNo,
  };
}

/** 账单阶段投影结果：可直接并入账单视图/读模型的有效阶段字段。 */
export interface ExpensePhaseProjection {
  /** 有效归属阶段；行程外或没有归属阶段时省略。 */
  phase_id?: string;
  /** 是否为自动推导。 */
  phase_auto: boolean;
  is_cross_phase_day: boolean;
  out_of_trip: boolean;
}

/**
 * 把账单与归属结果投影为有效阶段字段（核心服务与共享 UI 共用同一口径）。
 *
 * - 手动覆盖（`phase_auto === false` 且显式指定 `phase_id`）：原样保留手动阶段；
 * - 自动推导：只采用本次归属结果，行程外或没有归属阶段时不带 `phase_id`，
 *   不沿用账单上历史残留的阶段。
 */
export function projectExpensePhase(
  expense: Pick<Expense, 'phase_id' | 'phase_auto'>,
  attribution: PhaseAttribution,
): ExpensePhaseProjection {
  if (expense.phase_auto === false && expense.phase_id) {
    return {
      phase_id: expense.phase_id,
      phase_auto: false,
      is_cross_phase_day: false,
      out_of_trip: false,
    };
  }
  return {
    ...(attribution.phase_id ? { phase_id: attribution.phase_id } : {}),
    phase_auto: attribution.phase_auto,
    is_cross_phase_day: attribution.is_cross_phase_day,
    out_of_trip: attribution.out_of_trip === true,
  };
}

/**
 * 回填阶段的预算估算合计（派生字段，单位：元）。
 *
 * 归属口径与账单一致：跨阶段日的预算项归**前一阶段**。
 *
 * @param phases 阶段列表
 * @param budgetItems 预算估算项
 * @returns 新的阶段数组（不修改入参）
 */
export function attachPhaseBudgets(
  phases: readonly Phase[],
  budgetItems: readonly BudgetItem[],
): Phase[] {
  return phases.map((phase) => {
    let low = 0;
    let high = 0;
    for (const item of budgetItems) {
      const attribution = findPhaseForDay(phases, item.day_no);
      if (attribution.phase?.id !== phase.id) continue;
      low += item.low;
      high += item.high;
    }
    return { ...phase, budget_total_low: low, budget_total_high: high };
  });
}
