/**
 * 预算估算汇总（**与实际支出完全隔离**的独立数据域，上传 HTML 与 App 数据的双向同步（谁是真源））。
 * ---------------------------------------------------------------
 * 【隔离规则】
 * 本模块只接受 `BudgetItem`（行程域的预算**估算**），**绝不**接受 `Expense`（账单域的实际支出），
 * 两者的合计结果永远不会被相加或合并。
 *
 * 【口径】
 * - 单项均价：`avgOf(item.low, item.high)`（.5 取偶）
 * - 合计均价：`avgOf(Σ low, Σ high)`（与参考模板 `costSum` 逐位一致）
 * - 人均：合计均价 ÷ 出行人数（.5 取偶）
 * - 单位：元（预算估算项 BudgetItem）
 */

import type { BudgetCategory, BudgetItem, CostCategory } from '../types/index.js';
import { BUDGET_CATEGORIES } from '../constants/enums.js';
import { avgOf, perPerson } from '../money/index.js';

/** 某一类别的预算合计。 */
export interface BudgetCategorySummary {
  /** 类别。 */
  category: BudgetCategory;
  /** 项数。 */
  count: number;
  /** 节俭合计（元）。 */
  low: number;
  /** 舒适合计（元）。 */
  high: number;
  /** 预计均价（元）。 */
  avg: number;
}

/** 预算汇总。 */
export interface BudgetSummary {
  /** 项数。 */
  item_count: number;
  /** 节俭合计（元）。 */
  low: number;
  /** 舒适合计（元）。 */
  high: number;
  /** 预计均价（元）。`avgOf(low, high)`。 */
  avg: number;
  /** 逐项均价之和（元）。与 `avg` 在多数数据上相等，保留以便对账。 */
  avg_of_items: number;
  /** 出行人数。 */
  travelers: number;
  /** 人均（元）。合计均价 ÷ 人数。 */
  per_person: number;
  /** 分类别合计（按 的固定类别顺序）。 */
  by_category: BudgetCategorySummary[];
}

/** 单项预算的均价。 */
export function budgetItemAvg(item: BudgetItem): number {
  return avgOf(item.low, item.high);
}

/**
 * 按类别汇总（顺序固定为 `城际交通 → 住宿 → 当地交通 → 门票 → 餐饮`）。
 */
export function summarizeBudgetByCategory(
  items: readonly BudgetItem[],
): BudgetCategorySummary[] {
  const summaries: BudgetCategorySummary[] = [];
  for (const category of BUDGET_CATEGORIES) {
    const rows = items.filter((item) => item.category === category);
    if (rows.length === 0) continue;
    let low = 0;
    let high = 0;
    for (const row of rows) {
      low += row.low;
      high += row.high;
    }
    summaries.push({
      category,
      count: rows.length,
      low,
      high,
      avg: avgOf(low, high),
    });
  }
  return summaries;
}

/**
 * 预算汇总（节俭 / 舒适 / 均价 / 人均 + 分类别）。
 *
 * @param items 预算估算项
 * @param travelers 出行人数（人均口径的分母）
 */
export function summarizeBudget(
  items: readonly BudgetItem[],
  travelers: number,
): BudgetSummary {
  let low = 0;
  let high = 0;
  let avgOfItems = 0;
  for (const item of items) {
    low += item.low;
    high += item.high;
    avgOfItems += budgetItemAvg(item);
  }
  const avg = avgOf(low, high);

  return {
    item_count: items.length,
    low,
    high,
    avg,
    avg_of_items: avgOfItems,
    travelers,
    per_person: perPerson(avg, travelers),
    by_category: summarizeBudgetByCategory(items),
  };
}

/** 预算筛选条件。 */
export interface BudgetFilter {
  /** 只看某一天。 */
  day_no?: number;
  /** 只看某一类别（非预算类别如「购物」时预算项为空）。 */
  category?: CostCategory;
}

function isBudgetItemLike(value: unknown): value is BudgetItem {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item['low'] === 'number' &&
    Number.isFinite(item['low']) &&
    typeof item['high'] === 'number' &&
    Number.isFinite(item['high'])
  );
}

/**
 * 从行程数据估算预算合计均价（元），供计划列表摘要等只读视图共用。
 *
 * 接受已解析的行程对象或 `data_json` 字符串。解析失败、`budget_items`
 * 不是数组、没有结构合法项时返回 0（脏数据不得让列表崩溃），人数非法按 1。
 * 口径与 `summarizeBudget(items, travelers).avg` 一致：先过滤合法项，再取
 * 节俭与舒适合计的中点，不是逐项 high 相加。
 *
 * @param input 行程对象（或 JSON 字符串）
 * @param travelers 出行人数
 */
export function estimateBudgetYuan(input: unknown, travelers: number): number {
  let data = input;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data) as unknown;
    } catch {
      return 0;
    }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 0;
  const items = (data as Record<string, unknown>)['budget_items'];
  if (!Array.isArray(items)) return 0;
  const valid = items.filter(isBudgetItemLike);
  if (valid.length === 0) return 0;
  const safeTravelers =
    typeof travelers === 'number' && Number.isInteger(travelers) && travelers > 0 ? travelers : 1;
  try {
    return summarizeBudget(valid, safeTravelers).avg;
  } catch {
    return 0;
  }
}

/**
 * 按条件筛选预算项（供费用 Tab 的日期 / 类型筛选使用）。
 */
export function filterBudgetItems(
  items: readonly BudgetItem[],
  filter: BudgetFilter = {},
): BudgetItem[] {
  return items.filter((item) => {
    if (filter.day_no !== undefined && item.day_no !== filter.day_no) return false;
    if (filter.category !== undefined && item.category !== filter.category) return false;
    return true;
  });
}
