/**
 * 自动修复（L2 预检面板问题模型 的 `autofix.ts`）。
 * ---------------------------------------------------------------
 * 提供两种用法：
 * - `applyAutoFixes(data, issues, selectedCodes)`：兼容旧接口，按问题码 / 动作 id 全局选择动作；
 * - `applyIssueFixes(data, issues, decisions)`：**按问题逐条选择**动作（键为 `issueKey(issue)`），
 *   每条问题只改自己定位到的那一处，不会把同一动作误用到别的问题上。
 *
 * 【默认不自动应用】解析结果默认保持原样；是否应用、应用哪一个动作，由用户在导入页逐条决定。
 */

import type { TripData } from '../types/index.js';
import {
  BUDGET_CATEGORIES,
  DEFAULT_COUNT_BASIS,
  PLACE_TYPES,
  PLACE_TYPE_LABELS,
  SEGMENT_MODES,
  SEGMENT_MODE_LABELS,
  VERDICTS,
  suggestEnumValue,
} from '../constants/enums.js';
import { ISSUE_CODES } from './issues.js';
import type { AutoFixActionId, ImportIssue } from './types.js';

/** 单条问题的稳定键：同一份解析结果内可复现；修复后重新校验仍用同一口径比对。 */
export function issueKey(issue: ImportIssue): string {
  return `${issue.code}@${issue.location.path}`;
}

/** 可真正执行并消除对应阻塞的动作（界面据此决定是否给出可选项）。 */
export function isFixableIssue(issue: ImportIssue): boolean {
  if (!issue.autoFix && (issue.alternatives ?? []).length === 0) return false;
  const actions = [
    ...(issue.autoFix ? [issue.autoFix.actionId] : []),
    ...(issue.alternatives ?? []).map((item) => item.actionId),
  ];
  return actions.some((action) => actionCanFix(issue, action));
}

/** 动作对该问题是否真的会产生修复效果（`keep_as_is` 只是保留现状，不算修复）。 */
export function actionCanFix(issue: ImportIssue, action: AutoFixActionId): boolean {
  if (action === 'keep_as_is') return false;
  switch (action) {
    case 'create_placeholder_place':
    case 'drop_orphan_rating':
    case 'clamp_to_zero':
    case 'abs_amount':
    case 'swap_low_high':
    case 'round_budget_amount':
    case 'drop_invalid_segment':
    case 'infer_count_basis':
      return true;
    case 'map_enum_nearest':
      return (
        issue.code === ISSUE_CODES.ENUM_INVALID_PLACE_TYPE ||
        issue.code === ISSUE_CODES.ENUM_INVALID_SEGMENT_MODE ||
        issue.code === ISSUE_CODES.ENUM_INVALID_VERDICT ||
        issue.code === ISSUE_CODES.ENUM_INVALID_BUDGET_CATEGORY
      );
    case 'truncate_days':
    case 'use_itinerary_dates':
      return issue.code === ISSUE_CODES.DATE_OUT_OF_PLAN_RANGE;
    case 'use_plan_dates':
      return issue.code === ISSUE_CODES.DATE_MISSING_DAY_DATE;
    case 'ignore_reference':
      return (
        issue.code === ISSUE_CODES.XREF_UNKNOWN_PLACE ||
        issue.code === ISSUE_CODES.XREF_ORPHAN_TRANSIT ||
        issue.code === ISSUE_CODES.XREF_UNKNOWN_BUDGET_DAY ||
        issue.code === ISSUE_CODES.XREF_UNKNOWN_BUDGET_NODE ||
        issue.code === ISSUE_CODES.XREF_UNKNOWN_MEAL ||
        issue.code === ISSUE_CODES.STRUCT_MISSING_BUDGET_ID ||
        issue.code === ISSUE_CODES.STRUCT_DUPLICATE_BUDGET_ID ||
        issue.code === ISSUE_CODES.ENUM_INVALID_MEAL_SLOT
      );
    default:
      return false;
  }
}

/** 按选中的问题码 / 动作 id 应用自动修复（旧接口）。 */
export function applyAutoFixes(
  data: TripData,
  issues: ImportIssue[],
  selectedCodes: string[] = [],
): TripData {
  if (selectedCodes.length === 0) return data;
  const all = selectedCodes.includes('*');
  const actionOf = (issue: ImportIssue): AutoFixActionId | null => {
    if (all) return issue.autoFix?.actionId ?? null;
    if (selectedCodes.includes(issue.code)) return issue.autoFix?.actionId ?? null;
    if (issue.autoFix && selectedCodes.includes(issue.autoFix.actionId)) return issue.autoFix.actionId;
    for (const alternative of issue.alternatives ?? []) {
      if (selectedCodes.includes(alternative.actionId)) return alternative.actionId;
    }
    return null;
  };

  const draft: Record<string, AutoFixActionId> = {};
  for (const issue of issues) {
    const action = actionOf(issue);
    if (action && actionCanFix(issue, action)) draft[issueKey(issue)] = action;
  }
  return applyIssueFixes(data, issues, draft);
}

/**
 * 按问题逐条应用修复。
 *
 * @param data 原始解析结果
 * @param issues 原始问题列表（修复前校验得到的那一份）
 * @param decisions 键为 `issueKey(issue)` 的逐条动作选择
 */
export function applyIssueFixes(
  data: TripData,
  issues: ImportIssue[],
  decisions: Record<string, AutoFixActionId>,
): TripData {
  /** 第一遍：不改变数组长度的修复（补地点、改枚举、数值、id、日期等）。 */
  let next = data;

  const run = (issue: ImportIssue, action: AutoFixActionId): TripData => applyOne(next, issue, action);

  // 按原始下标处理枚举 / 数值类预算问题；删除类留到第二遍，避免下标偏移。
  for (const issue of issues) {
    const action = decisions[issueKey(issue)];
    if (!action || !actionCanFix(issue, action)) continue;
    if (isRemovalIssue(issue)) continue;
    next = run(issue, action);
  }

  // 第二遍：删除类。预算项的按下标从大到小处理，保证前面记录的 index 仍然有效。
  const removalIssues = issues
    .filter((issue) => {
      const action = decisions[issueKey(issue)];
      return action !== undefined && actionCanFix(issue, action) && isRemovalIssue(issue);
    })
    .map((issue, order) => ({ issue, order, budgetIndex: budgetIndexFromPath(issue.location.path) }))
    .sort((left, right) => {
      if (left.budgetIndex !== null && right.budgetIndex !== null) return right.budgetIndex - left.budgetIndex;
      return left.order - right.order;
    });

  for (const item of removalIssues) {
    const action = decisions[issueKey(item.issue)];
    if (!action) continue;
    next = run(item.issue, action);
  }
  return next;
}

/** 删除类修复：放到第二遍做。 */
function isRemovalIssue(issue: ImportIssue): boolean {
  return (
    issue.code === ISSUE_CODES.XREF_ORPHAN_RATING ||
    issue.code === ISSUE_CODES.XREF_UNKNOWN_BUDGET_DAY ||
    issue.code === ISSUE_CODES.XREF_ORPHAN_TRANSIT ||
    issue.code === ISSUE_CODES.XREF_UNKNOWN_MEAL ||
    issue.code === ISSUE_CODES.XREF_UNKNOWN_SEGMENT_ENDPOINT ||
    issue.code === ISSUE_CODES.ENUM_INVALID_MEAL_SLOT ||
    issue.code === ISSUE_CODES.DATE_OUT_OF_PLAN_RANGE
  );
}

/** 从路径中取预算项下标（只认数字下标形式）。 */
function budgetIndexFromPath(path: string): number | null {
  const match = /^\/trip\/budget_items\/(\d+)(?:\/|$)/.exec(path);
  return match ? Number(match[1]) : null;
}

/** 找到问题指向的预算项下标列表。 */
function budgetIndexesOf(data: TripData, issue: ImportIssue): number[] {
  const items = data.budget_items ?? [];
  const fromPath = budgetIndexFromPath(issue.location.path);
  if (fromPath !== null) return fromPath < items.length ? [fromPath] : [];
  const prefix = '/trip/budget_items/';
  if (!issue.location.path.startsWith(prefix)) return [];
  const name = issue.location.path.slice(prefix.length).split('/')[0] ?? '';
  const matched: number[] = [];
  items.forEach((item, index) => {
    if (item.item === name) matched.push(index);
  });
  return matched;
}

/** 从路径中取 `/trip/<collection>/<id>/...` 的 id。 */
function idFromPath(path: string, collection: string): string | null {
  const match = new RegExp(`^/trip/${collection}/([^/]+)`).exec(path);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

/** 给预算项生成一个当前数据里不存在的 id。 */
function uniqueBudgetId(data: TripData, seed: string): string {
  const used = new Set((data.budget_items ?? []).map((item) => item.id));
  let index = 1;
  let candidate = `b-${seed}-${index}`;
  while (used.has(candidate)) {
    index += 1;
    candidate = `b-${seed}-${index}`;
  }
  return candidate;
}

/** 给某一天补日期（按计划出发日 + day_no - 1 天推导）。 */
function dateForDay(start: string, dayNo: number): string {
  const base = new Date(`${start}T00:00:00Z`);
  if (Number.isNaN(base.getTime())) return start;
  base.setUTCDate(base.getUTCDate() + Math.max(0, dayNo - 1));
  return base.toISOString().slice(0, 10);
}

/** 对单条问题执行一个修复动作，返回新的行程数据。 */
function applyOne(data: TripData, issue: ImportIssue, action: AutoFixActionId): TripData {
  let places = [...(data.places ?? [])];
  let ratings = { ...(data.ratings ?? {}) };
  let segments = [...(data.segments ?? [])];
  let transitDetails = { ...(data.transit_details ?? {}) };
  let budgetItems = [...(data.budget_items ?? [])];
  let days = [...(data.days ?? [])];
  const meals = { ...(data.meals ?? {}) };
  let meta = { ...data.meta };

  const finish = (extra?: Partial<TripData>): TripData => ({
    ...data,
    days,
    places,
    ratings,
    segments,
    transit_details: transitDetails,
    budget_items: budgetItems,
    meals,
    meta,
    ...extra,
  });

  switch (action) {
    case 'create_placeholder_place': {
      const key = issue.location.place_key ?? (issue.code === ISSUE_CODES.XREF_UNKNOWN_PLACE ? idFromPath(issue.location.path, 'days') : null);
      const targetKey = key ?? null;
      if (!targetKey) break;
      if (!places.some((place) => place.key === targetKey)) {
        const rating = ratings[targetKey];
        places.push({ key: targetKey, name: rating?.name ?? targetKey, type: 'spot' });
      }
      break;
    }
    case 'drop_orphan_rating': {
      const key = issue.location.place_key ?? idFromPath(issue.location.path, 'ratings');
      if (!key) break;
      const next: typeof ratings = {};
      for (const [ratingKey, value] of Object.entries(ratings)) {
        if (ratingKey === key) continue;
        next[ratingKey] = value;
      }
      ratings = next;
      break;
    }
    case 'map_enum_nearest': {
      if (issue.code === ISSUE_CODES.ENUM_INVALID_PLACE_TYPE) {
        const key = issue.location.place_key ?? idFromPath(issue.location.path, 'places');
        places = places.map((place) => {
          if (place.key !== key) return place;
          const next = suggestEnumValue(place.type, PLACE_TYPES, PLACE_TYPE_LABELS) ?? 'spot';
          return { ...place, type: next };
        });
      } else if (issue.code === ISSUE_CODES.ENUM_INVALID_SEGMENT_MODE) {
        const id = idFromPath(issue.location.path, 'segments');
        segments = segments.map((segment) => {
          if (segment.id !== id) return segment;
          const next = suggestEnumValue(segment.mode, SEGMENT_MODES, SEGMENT_MODE_LABELS) ?? 'city';
          return { ...segment, mode: next };
        });
      } else if (issue.code === ISSUE_CODES.ENUM_INVALID_VERDICT) {
        const key = issue.location.place_key ?? idFromPath(issue.location.path, 'ratings');
        if (!key) break;
        const current = ratings[key];
        if (!current) break;
        const next = suggestEnumValue(current.verdict, VERDICTS) ?? '值得去';
        ratings[key] = { ...current, verdict: next };
      } else if (issue.code === ISSUE_CODES.ENUM_INVALID_BUDGET_CATEGORY) {
        budgetItems = budgetItems.map((item, index) => {
          if (!budgetIndexesOf(data, issue).includes(index)) return item;
          const next = suggestEnumValue(item.category, BUDGET_CATEGORIES) ?? '餐饮';
          return { ...item, category: next };
        });
      }
      break;
    }
    case 'clamp_to_zero': {
      const indexes = budgetIndexesOf(data, issue);
      budgetItems = budgetItems.map((item, index) => {
        if (!indexes.includes(index)) return item;
        const low = Math.max(0, item.low);
        const high = Math.max(0, item.high);
        return { ...item, low: Math.min(low, high), high: Math.max(low, high) };
      });
      break;
    }
    case 'abs_amount': {
      const indexes = budgetIndexesOf(data, issue);
      budgetItems = budgetItems.map((item, index) => {
        if (!indexes.includes(index)) return item;
        const low = Math.abs(item.low);
        const high = Math.abs(item.high);
        return { ...item, low: Math.min(low, high), high: Math.max(low, high) };
      });
      break;
    }
    case 'swap_low_high': {
      const indexes = budgetIndexesOf(data, issue);
      budgetItems = budgetItems.map((item, index) =>
        indexes.includes(index) && item.low > item.high ? { ...item, low: item.high, high: item.low } : item,
      );
      break;
    }
    case 'round_budget_amount': {
      const indexes = budgetIndexesOf(data, issue);
      budgetItems = budgetItems.map((item, index) =>
        indexes.includes(index) ? { ...item, low: Math.round(item.low), high: Math.round(item.high) } : item,
      );
      break;
    }
    case 'drop_invalid_segment': {
      const id = idFromPath(issue.location.path, 'segments');
      if (!id) break;
      segments = segments.filter((segment) => segment.id !== id);
      break;
    }
    case 'infer_count_basis': {
      const indexes = budgetIndexesOf(data, issue);
      budgetItems = budgetItems.map((item, index) =>
        indexes.includes(index) && !item.count_basis
          ? { ...item, count_basis: DEFAULT_COUNT_BASIS[item.category] }
          : item,
      );
      break;
    }
    case 'ignore_reference': {
      switch (issue.code) {
        case ISSUE_CODES.XREF_UNKNOWN_PLACE: {
          const key = issue.location.place_key ?? idFromPath(issue.location.path, 'days');
          if (!key) break;
          const dayNo = issue.location.day_no;
          days = days.map((day) =>
            dayNo !== undefined && day.day_no !== dayNo
              ? day
              : { ...day, place_keys: (day.place_keys ?? []).filter((item) => item !== key) },
          );
          break;
        }
        case ISSUE_CODES.XREF_ORPHAN_TRANSIT: {
          const ref = issue.location.path.split('/').pop();
          if (!ref) break;
          const next: typeof transitDetails = {};
          for (const [transitKey, value] of Object.entries(transitDetails)) {
            if (transitKey === ref) continue;
            next[transitKey] = value;
          }
          transitDetails = next;
          break;
        }
        case ISSUE_CODES.XREF_UNKNOWN_BUDGET_DAY: {
          const indexes = budgetIndexesOf(data, issue);
          budgetItems = budgetItems.filter((_, index) => !indexes.includes(index));
          break;
        }
        case ISSUE_CODES.XREF_UNKNOWN_BUDGET_NODE: {
          const indexes = budgetIndexesOf(data, issue);
          budgetItems = budgetItems.map((item, index) => {
            if (!indexes.includes(index)) return item;
            const { node_key: _removed, ...rest } = item;
            return rest;
          });
          break;
        }
        case ISSUE_CODES.XREF_UNKNOWN_MEAL: {
          const dayNo = issue.location.day_no;
          const known = new Set(Object.keys(meals));
          days = days.map((day) =>
            dayNo !== undefined && day.day_no !== dayNo
              ? day
              : { ...day, meal_ids: (day.meal_ids ?? []).filter((id) => known.has(id)) },
          );
          break;
        }
        case ISSUE_CODES.STRUCT_MISSING_BUDGET_ID: {
          const indexes = budgetIndexesOf(data, issue);
          budgetItems = budgetItems.map((item, index) =>
            indexes.includes(index) && String(item.id ?? '').trim() === ''
              ? { ...item, id: uniqueBudgetId(data, `d${item.day_no}-${index + 1}`) }
              : item,
          );
          break;
        }
        case ISSUE_CODES.STRUCT_DUPLICATE_BUDGET_ID: {
          const indexes = budgetIndexesOf(data, issue);
          if (indexes.length === 0) break;
          const target = indexes[0]!;
          budgetItems = budgetItems.map((item, index) =>
            index === target ? { ...item, id: uniqueBudgetId(data, `d${item.day_no}-${index + 1}`) } : item,
          );
          break;
        }
        case ISSUE_CODES.ENUM_INVALID_MEAL_SLOT: {
          const mealId = idFromPath(issue.location.path, 'meals');
          if (mealId) delete meals[mealId];
          break;
        }
        default:
          break;
      }
      break;
    }
    case 'truncate_days': {
      const fromDate = meta.date_from;
      const toDate = meta.date_to;
      const removedDayNos = new Set<number>();
      days = days.filter((day) => {
        if (issue.location.day_no !== undefined && day.day_no !== issue.location.day_no) return true;
        if (!day.date) return true;
        const outside = (fromDate && day.date < fromDate) || (toDate && day.date > toDate);
        if (outside) removedDayNos.add(day.day_no);
        return !outside;
      });
      if (removedDayNos.size > 0) {
        // 被裁掉的天不再保留挂在其上的交通、预算与餐食，避免留下新的悬空引用。
        segments = segments.filter((segment) => !removedDayNos.has(segment.day_no));
        budgetItems = budgetItems.filter((item) => !removedDayNos.has(item.day_no));
        for (const meal of Object.values(meals)) {
          if (removedDayNos.has(meal.day_no)) delete meals[meal.id];
        }
      }
      meta = { ...meta, days: days.length, nights: Math.max(0, days.length - 1) };
      break;
    }
    case 'use_itinerary_dates': {
      const dates = days
        .map((day) => day.date)
        .filter((value): value is string => typeof value === 'string' && value !== '')
        .sort();
      if (dates.length === 0) break;
      meta = {
        ...meta,
        date_from: dates[0]!,
        date_to: dates[dates.length - 1]!,
        days: days.length,
        nights: Math.max(0, days.length - 1),
      };
      break;
    }
    case 'use_plan_dates': {
      const start = meta.date_from;
      if (!start) break;
      const dayNo = issue.location.day_no;
      days = days.map((day) =>
        (dayNo === undefined || day.day_no === dayNo) && !day.date
          ? { ...day, date: dateForDay(start, day.day_no) }
          : day,
      );
      break;
    }
    case 'keep_as_is':
    default:
      break;
  }

  return finish();
}
