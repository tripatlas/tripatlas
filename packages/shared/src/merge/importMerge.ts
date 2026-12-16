/**
 * 导入合并规则（**唯一实现**）。
 * ---------------------------------------------------------------
 * 用户的抱怨是具体的：「导入 HTML/JSON 之后，我填的名称/日期/人数被文件里的值顶掉了」。
 *
 * 规则：导入只替换**行程内容**（天 / 地点 / 交通段 / 餐食 / 预算 / 住宿 / 提醒），
 * 计划的基础资料（名称 / 出发地 / 目的地 / 人数 / 日期）始终以计划为准。
 *
 * 【为什么在共享包】Web 与 App 各写一份，规则一定会漂移（改一边忘另一边）；
 * 这条规则是**数据规则**，不是 UI 规则，天然属于共享层。
 *
 * 【日期为什么特殊】行程日数量必须与 `days` 数组一致，
 * 否则「9 天行程」会显示成 12 个日期。因此只有按计划日期算出的天数
 * 与导入内容的天数一致时，才覆盖 `meta.days/nights`。
 */

import type { TripData } from '../types/index.js';

/** 计划侧的基础资料（两端各自适配到自己的行/实体）。 */
export interface PlanBasics {
  /** 计划名称。 */
  title: string;
  /** 出发地。 */
  origin?: string;
  /** 目的地列表。 */
  destinations?: string[];
  /** 出行人数。 */
  travelers?: number;
  /** 出发日期（YYYY-MM-DD）。 */
  date_from?: string;
  /** 返回日期（YYYY-MM-DD）。 */
  date_to?: string;
}

/** 合并结果。 */
export interface ImportMergeResult {
  /** 合并后的行程数据（**原地修改并返回**同一个对象）。 */
  trip: TripData;
  /** 需要提示用户的差异（例如日期与导入内容不一致）。 */
  warnings: string[];
}

/** 两个 `YYYY-MM-DD` 相差的天数（首尾都算）。 */
function daysBetween(from: string, to: string): number | null {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b) || b < a) return null;
  return Math.round((b - a) / 86400000) + 1;
}

/**
 * 把导入的行程与计划基础资料合并。
 *
 * @param plan 计划基础资料（真源）
 * @param trip 导入解析出的行程
 * @returns 合并后的行程 + 提示
 */
export function mergeImportedTrip(plan: PlanBasics, trip: TripData): ImportMergeResult {
  const warnings: string[] = [];
  const meta = { ...trip.meta };

  const title = plan.title?.trim();
  if (title) trip.title = title;

  const origin = plan.origin?.trim();
  if (origin) meta.origin = origin;

  if (plan.destinations && plan.destinations.length > 0) {
    meta.destinations = [...plan.destinations];
  }

  if (plan.travelers && plan.travelers > 0) {
    meta.travelers = plan.travelers;
  }

  if (plan.date_from && plan.date_to) {
    const planDays = daysBetween(plan.date_from, plan.date_to);
    const importedDays = trip.days.length;
    if (planDays !== null && planDays === importedDays) {
      meta.date_from = plan.date_from;
      meta.date_to = plan.date_to;
      meta.days = planDays;
      meta.nights = Math.max(0, planDays - 1);
    } else {
      warnings.push(
        `计划的日期（${plan.date_from}—${plan.date_to}）与导入行程的 ${importedDays} 天不一致，已按导入内容显示日期；如需统一，请修改行程或计划日期。`,
      );
    }
  }

  trip.meta = meta;
  return { trip, warnings };
}
