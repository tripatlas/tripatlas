/**
 * 渲染上下文（Render Context）。
 * ---------------------------------------------------------------
 * 渲染内容函数（`./content.ts`）必须**自包含**（可被 `toString` 内联到浏览器运行时），
 * 因此它们不允许直接引用模块级常量。所有需要的常量通过本上下文**以数据形式**传入，
 * 再由运行时脚本以 JSON 注入 —— 这样常量仍然只有**一份真源**（`../constants`）。
 */

import type {
  BudgetCategory,
  CostCategory,
  DaySlotKey,
  MealSlot,
  PlaceType,
  SegmentMode,
  Verdict,
} from '../types/index.js';
import {
  BUDGET_CATEGORIES,
  COST_CATEGORIES,
  DAY_SLOT_KEYS,
  DAY_SLOT_LABELS,
  MEAL_SLOTS,
  MEAL_SLOT_LABELS,
  PLACE_TYPES,
  PLACE_TYPE_LABELS,
  SEGMENT_MODES,
  SEGMENT_MODE_LABELS,
  VERDICTS,
} from '../constants/enums.js';
import { PROTECTED_TOKENS } from '../styles/tokens.js';

/** 渲染上下文。 */
export interface RenderContext {
  /** 地点类型中文名。 */
  placeTypeLabels: Record<PlaceType, string>;
  /** 交通方式中文名。 */
  segmentModeLabels: Record<SegmentMode, string>;
  /** 交通方式地图配色（受保护令牌，供运行时派生地图载荷）。 */
  segmentModeColors: Record<SegmentMode, string>;
  /** 餐食时段中文名。 */
  mealSlotLabels: Record<MealSlot, string>;
  /** 三段安排中文名。 */
  daySlotLabels: Record<DaySlotKey, string>;
  /** 口碑取舍中文名（枚举本身即中文）。 */
  verdictLabels: Record<Verdict, string>;
  /** 地点类型顺序。 */
  placeTypeOrder: readonly PlaceType[];
  /** 交通方式顺序。 */
  segmentModeOrder: readonly SegmentMode[];
  /** 餐食时段顺序。 */
  mealSlotOrder: readonly MealSlot[];
  /** 三段安排顺序。 */
  daySlotOrder: readonly DaySlotKey[];
  /** 三段安排 → 餐次时段的对应关系（上午→早餐 / 下午→午餐 / 晚上→晚餐）。 */
  daySlotToMealSlot: Record<DaySlotKey, MealSlot>;
  /** 口碑取舍顺序。 */
  verdictOrder: readonly Verdict[];
  /** 预算类别顺序。 */
  budgetCategories: readonly BudgetCategory[];
  /** 费用类别顺序（预算 + 实际共用；类型筛选 chip 用）。 */
  costCategories: readonly CostCategory[];
  /** 三个 Tab 的标题。 */
  tabLabels: { trip: string; cost: string; stay: string };
}

/**
 * 构建渲染上下文（数据来自 `../constants` 单一真源）。
 */
export function buildRenderContext(): RenderContext {
  return {
    placeTypeLabels: { ...PLACE_TYPE_LABELS },
    segmentModeLabels: { ...SEGMENT_MODE_LABELS },
    segmentModeColors: {
      air: PROTECTED_TOKENS['--air'],
      road: PROTECTED_TOKENS['--road'],
      city: PROTECTED_TOKENS['--city'],
      walk: PROTECTED_TOKENS['--walk'],
      within: PROTECTED_TOKENS['--within'],
    },
    mealSlotLabels: { ...MEAL_SLOT_LABELS },
    daySlotLabels: { ...DAY_SLOT_LABELS },
    verdictLabels: { 必去: '必去', 值得去: '值得去', 可跳过: '可跳过' },
    placeTypeOrder: [...PLACE_TYPES],
    segmentModeOrder: [...SEGMENT_MODES],
    mealSlotOrder: [...MEAL_SLOTS],
    daySlotOrder: [...DAY_SLOT_KEYS],
    daySlotToMealSlot: { morning: 'breakfast', afternoon: 'lunch', evening: 'dinner' },
    verdictOrder: [...VERDICTS],
    budgetCategories: [...BUDGET_CATEGORIES],
    costCategories: [...COST_CATEGORIES],
    tabLabels: { trip: '每日行程', cost: '预算', stay: '总览与提醒' },
  };
}
