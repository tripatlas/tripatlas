/**
 * 导入合并规则（宿主适配层）。
 *
 * 规则本体在共享包 `@tripatlas/shared/merge`；这里把计划资料适配成 `PlanBasics`，
 * 并在入口做一次坐标纠偏。
 */

import { mergeImportedTrip as mergeShared, type ImportMergeResult } from '@tripatlas/shared/merge';
import { normalizeTripCrs } from '@tripatlas/shared/geo';
import type { TripData } from '@tripatlas/shared/types';

export type { ImportMergeResult };

/** 合并所需的最小计划资料。 */
export interface ImportMergePlanBasics {
  title: string;
  origin: string;
  destinations: string[];
  travelers: number;
  date_from?: string;
  date_to?: string;
}

/**
 * 把导入的行程与计划基础资料合并（导入不覆盖计划资料）。
 *
 * @param plan 计划基础资料
 * @param trip 导入解析出的行程
 * @returns 合并后的行程 + 提示
 */
export function mergeImportedTrip(plan: ImportMergePlanBasics, trip: TripData): ImportMergeResult {
  const result = mergeShared(
    {
      title: plan.title,
      origin: plan.origin,
      destinations: plan.destinations,
      travelers: plan.travelers,
      ...(plan.date_from ? { date_from: plan.date_from } : {}),
      ...(plan.date_to ? { date_to: plan.date_to } : {}),
    },
    trip,
  );
  result.trip = normalizeTripCrs(result.trip);
  return result;
}
