/**
 * 自动修复（L2 预检面板问题模型 的 `autofix.ts`）。
 * ---------------------------------------------------------------
 * **默认不自动应用**：解析结果默认保持原样，保证「导出 → 解析 → 再导出」的**往返无损**；
 * 是否应用某条修复由用户在**导入预检面板**逐条选择（`options.applyFixes`）。
 *
 * 【动作选择规则】
 * - 传入**问题码**（如 `XREF_ORPHAN_RATING`）→ 应用该问题**自身声明的默认动作**
 * （即 `issue.autoFix.actionId`，两条必须写死的差异化校验规则 的默认动作）；
 * - 传入**动作 id**（如 `create_placeholder_place`）→ 应用该动作；
 * - 传入 `['*']` → 应用全部问题的默认动作。
 */

import type { TripData } from '../types/index.js';
import { DEFAULT_COUNT_BASIS } from '../constants/enums.js';
import { ISSUE_CODES } from './issues.js';
import type { AutoFixActionId, ImportIssue } from './types.js';

/**
 * 按选中的问题码 / 动作 id 应用自动修复。
 *
 * @param data 原始解析结果
 * @param issues 问题列表
 * @param selectedCodes 要应用修复的问题码或动作 id；`['*']` 表示全部
 */
export function applyAutoFixes(
  data: TripData,
  issues: ImportIssue[],
  selectedCodes: string[] = [],
): TripData {
  if (selectedCodes.length === 0) return data;
  const all = selectedCodes.includes('*');

  /** 求某条问题本次要执行的动作。 */
  const actionOf = (issue: ImportIssue): AutoFixActionId | null => {
    if (all) return issue.autoFix?.actionId ?? null;
    if (selectedCodes.includes(issue.code)) return issue.autoFix?.actionId ?? null;
    if (issue.autoFix && selectedCodes.includes(issue.autoFix.actionId)) {
      return issue.autoFix.actionId;
    }
    for (const alternative of issue.alternatives ?? []) {
      if (selectedCodes.includes(alternative.actionId)) return alternative.actionId;
    }
    return null;
  };

  let places = [...(data.places ?? [])];
  let ratings = { ...(data.ratings ?? {}) };
  let segments = [...(data.segments ?? [])];
  let transitDetails = { ...(data.transit_details ?? {}) };
  let budgetItems = [...(data.budget_items ?? [])];
  let days = [...(data.days ?? [])];

  for (const issue of issues) {
    const action = actionOf(issue);
    if (!action) continue;

    switch (action) {
      case 'create_placeholder_place': {
        // 补建占位地点：名字优先取口碑自带的地点名（旧格式 RATE.n），否则退回 key
        const key = issue.location.place_key;
        if (!key) break;
        if (!places.some((place) => place.key === key)) {
          const rating = ratings[key];
          places = [...places, { key, name: rating?.name ?? key, type: 'spot' }];
        }
        break;
      }
      case 'drop_orphan_rating': {
        const key = issue.location.place_key;
        if (!key) break;
        const next: Record<string, (typeof ratings)[string]> = {};
        for (const [ratingKey, value] of Object.entries(ratings)) {
          if (ratingKey === key) continue;
          next[ratingKey] = value;
        }
        ratings = next;
        break;
      }
      case 'ignore_reference': {
        switch (issue.code) {
          case ISSUE_CODES.XREF_UNKNOWN_PLACE: {
            const key = issue.location.place_key;
            if (!key) break;
            days = days.map((day) => ({
              ...day,
              place_keys: day.place_keys.filter((item) => item !== key),
            }));
            break;
          }
          case ISSUE_CODES.XREF_ORPHAN_TRANSIT: {
            const ref = issue.location.path.split('/').pop();
            if (!ref) break;
            const next: Record<string, (typeof transitDetails)[string]> = {};
            for (const [transitKey, value] of Object.entries(transitDetails)) {
              if (transitKey === ref) continue;
              next[transitKey] = value;
            }
            transitDetails = next;
            break;
          }
          case ISSUE_CODES.XREF_UNKNOWN_BUDGET_DAY: {
            const dayNos = new Set(days.map((day) => day.day_no));
            budgetItems = budgetItems.filter((item) => dayNos.has(item.day_no));
            break;
          }
          default:
            break;
        }
        break;
      }
      case 'swap_low_high': {
        budgetItems = budgetItems.map((item) =>
          item.low > item.high ? { ...item, low: item.high, high: item.low } : item,
        );
        break;
      }
      case 'clamp_to_zero': {
        budgetItems = budgetItems.map((item) => ({
          ...item,
          low: Math.max(0, item.low),
          high: Math.max(0, item.high),
        }));
        break;
      }
      case 'round_budget_amount': {
        budgetItems = budgetItems.map((item) => ({
          ...item,
          low: Math.round(item.low),
          high: Math.round(item.high),
        }));
        break;
      }
      case 'drop_invalid_segment': {
        const id = issue.location.path.split('/').pop();
        segments = segments.filter((segment) => segment.id !== id);
        break;
      }
      case 'infer_count_basis': {
        budgetItems = budgetItems.map((item) =>
          item.count_basis ? item : { ...item, count_basis: DEFAULT_COUNT_BASIS[item.category] },
        );
        break;
      }
      default:
        break;
    }
  }

  return {
    ...data,
    days,
    places,
    ratings,
    segments,
    transit_details: transitDetails,
    budget_items: budgetItems,
  };
}
