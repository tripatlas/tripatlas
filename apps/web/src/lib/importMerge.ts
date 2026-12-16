/**
 * 导入合并规则（Web 适配层）。
 * ---------------------------------------------------------------
 * 规则本体在共享包 `@tripatlas/shared/merge`（**唯一实现**，App 端同一份），
 * 这里只做两件事：
 * 1. 把平台的 `Plan` 实体适配成共享包的 `PlanBasics`；
 * 2. **入口坐标纠偏一次** —— 对合并后的行程调用 `normalizeTripCrs`，把入口处
 * 标了 `wgs84` 的地点转成 GCJ-02（之后全链路零转换）。
 */

import { mergeImportedTrip as mergeShared, type ImportMergeResult } from '@tripatlas/shared/merge';
import { normalizeTripCrs } from '@tripatlas/shared/geo';
import type { TripData } from '@tripatlas/shared/types';
import type { Plan } from '../data/types';

export type { ImportMergeResult };

/**
 * 把导入的行程与计划基础资料合并（导入不覆盖计划资料）。
 *
 * 【坐标口径】AI 给的坐标默认按 WGS-84 处理，但**只有显式标了 `crs: 'wgs84'`
 * 的地点才会被纠偏**（见 `normalizeTripCrs`）：解析侧若没有任何 `crs` 标记，
 * 视为已是 GCJ-02，**不做任何换算**，避免把正确坐标又转一次。此约定在
 * `normalizePlaceCrs` 内实现，这里只负责在入口处调用一次。
 *
 * @param plan 计划（基础资料真源）
 * @param trip 导入解析出的行程
 * @returns 合并后的行程 + 提示（`trip` 已做过坐标纠偏，`crs` 统一为 `'gcj02'`）
 */
export function mergeImportedTrip(plan: Plan, trip: TripData): ImportMergeResult {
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
  // 入口纠偏一次：只转显式 wgs84 的地点，其余坐标原样。
  result.trip = normalizeTripCrs(result.trip);
  return result;
}
