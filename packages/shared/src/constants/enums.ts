/**
 * 全部枚举常量与合法性判定。
 *
 * 【两套枚举不可混用】
 * - `PLACE_TYPES` —— 地点类型（地点 Place），描述"这是个什么地方"；
 * - `SEGMENT_MODES` —— 交通方式（交通段 Segment），描述"这段怎么走"，同时决定地图线段配色。
 * 旧模板中 `P.t` 是地点类型、`S.t` 是交通方式，迁移时必须分别落到各自的枚举。
 */

import type {
  BudgetCategory,
  CostCategory,
  CountBasis,
  DaySlotKey,
  ExpenseCategory,
  MealSlot,
  PlaceType,
  SegmentMode,
  SplitMode,
  Verdict,
} from '../types/index.js';

/* ── 地点类型 ────────────────────────────────────────────── */

/** 地点类型枚举（地点 Place）。 */
export const PLACE_TYPES = ['spot', 'hotel', 'air', 'city', 'road', 'food'] as const;

/** 地点类型的中文展示名。 */
export const PLACE_TYPE_LABELS: Readonly<Record<PlaceType, string>> = {
  spot: '景点',
  hotel: '住宿',
  air: '机场',
  city: '市区',
  road: '途经点',
  food: '餐厅',
};

/* ── 交通方式 ────────────────────────────────────────────── */

/** 交通方式枚举（交通段 Segment），这 5 个值同时决定地图线段配色。 */
export const SEGMENT_MODES = ['air', 'road', 'city', 'walk', 'within'] as const;

/** 交通方式的中文展示名。 */
export const SEGMENT_MODE_LABELS: Readonly<Record<SegmentMode, string>> = {
  air: '航班',
  road: '城际公路',
  city: '市内接驳',
  walk: '步行',
  within: '景区内部',
};

/* ── 行程内容枚举 ────────────────────────────────────────── */

/** 餐食时段（餐食 Meal）。 */
export const MEAL_SLOTS = ['breakfast', 'lunch', 'dinner'] as const;

/** 餐食时段中文名。 */
export const MEAL_SLOT_LABELS: Readonly<Record<MealSlot, string>> = {
  breakfast: '早餐',
  lunch: '午餐',
  dinner: '晚餐',
};

/** 行程日三段安排（行程日 ItineraryDay）。 */
export const DAY_SLOT_KEYS = ['morning', 'afternoon', 'evening'] as const;

/** 三段安排中文名。 */
export const DAY_SLOT_LABELS: Readonly<Record<DaySlotKey, string>> = {
  morning: '上午',
  afternoon: '下午',
  evening: '晚上',
};

/** 口碑取舍三值枚举（口碑与取舍 PlaceRating，不可扩展为自由文本）。 */
export const VERDICTS = ['必去', '值得去', '可跳过'] as const;

/** 口碑取舍排序权重（必去 > 值得去 > 可跳过）。 */
export const VERDICT_RANK: Readonly<Record<Verdict, number>> = {
  必去: 0,
  值得去: 1,
  可跳过: 2,
};

/** 特别提醒分类（顶层结构 TripData）。 */
export const REMINDER_CATEGORIES = ['订票时机', '避寒', '穿衣', '关键节点', '风险', '吃食'] as const;

/* ── 预算与口径 ──────────────────────────────────────────── */

/** 费用类别（预算估算与记账账单共用的唯一枚举；前 5 项是预算类别）。 */
export const COST_CATEGORIES = [
  '城际交通',
  '住宿',
  '当地交通',
  '门票',
  '餐饮',
  '购物',
  '娱乐',
  '其他',
] as const;

/** 预算估算类别（预算估算项 BudgetItem，`COST_CATEGORIES` 的前 5 项）。 */
export const BUDGET_CATEGORIES = ['城际交通', '住宿', '当地交通', '门票', '餐饮'] as const;

/**
 * 口径标记。
 * `per_group` 不随人数翻倍；`per_person` 的「×人数」只在录入时乘一次。
 */
export const COUNT_BASES = ['per_person', 'per_group', 'per_item'] as const;

/** 口径标记中文名。 */
export const COUNT_BASIS_LABELS: Readonly<Record<CountBasis, string>> = {
  per_person: '按人计价',
  per_group: '按组/整间计价',
  per_item: '按件计价',
};

/** 账单侧口径标记（与 COUNT_BASES 同名同义，便于按类型名直接复用）。 */
export const UNIT_BASES = COUNT_BASES;

/**
 * 预算类别的**默认口径**：住宿 = per_group，其余 = per_person（预算估算项 BudgetItem）。
 * 仅用于**新建**预算项时的默认值；对已有数据不得据此二次相乘。
 */
export const DEFAULT_COUNT_BASIS: Readonly<Record<BudgetCategory, CountBasis>> = {
  城际交通: 'per_person',
  住宿: 'per_group',
  当地交通: 'per_person',
  门票: 'per_person',
  餐饮: 'per_person',
};

/* ── 记账域枚举 ──────────────────────────────────────────── */

/** 费用类别（账单 Expense，与预算共用 `COST_CATEGORIES`）。 */
export const EXPENSE_CATEGORIES: readonly ExpenseCategory[] = COST_CATEGORIES;

/**
 * 支付方式（账单 Expense）。
 *
 * `未指定` 是**合法取值**：路上随手记一笔时，用户往往不记得（或不想选）支付方式，
 * 强迫先选一个渠道等于把「记一笔」变成一道表单题。记账页默认就是 `未指定`。
 */
export const PAYMENT_METHODS = [
  '未指定',
  '现金',
  '微信',
  '支付宝',
  '银行卡',
  '信用卡',
  '平台代付',
] as const;

/** 分摊方式（账单 Expense）。 */
export const SPLIT_MODES = ['equal', 'by_amount', 'by_ratio', 'exclude_all'] as const;

/** 分摊方式中文名。 */
export const SPLIT_MODE_LABELS: Readonly<Record<SplitMode, string>> = {
  equal: '均分',
  by_amount: '按金额',
  by_ratio: '按比例',
  exclude_all: '排除成员',
};

/** 计划内角色（成员 Member，不含平台级角色）。 */
export const MEMBER_ROLES = ['owner', 'admin', 'participant'] as const;

/* ── 判定工具 ────────────────────────────────────────────── */

function makeGuard<T extends string>(values: readonly T[]): (value: unknown) => value is T {
  const set = new Set<string>(values);
  return (value: unknown): value is T => typeof value === 'string' && set.has(value);
}

/** 地点类型合法性判定。 */
export const isPlaceType = makeGuard<PlaceType>(PLACE_TYPES);
/** 交通方式合法性判定。 */
export const isSegmentMode = makeGuard<SegmentMode>(SEGMENT_MODES);
/** 餐食时段合法性判定。 */
export const isMealSlot = makeGuard<MealSlot>(MEAL_SLOTS);
/** 口碑取舍合法性判定。 */
export const isVerdict = makeGuard<Verdict>(VERDICTS);
/** 预算类别合法性判定。 */
export const isBudgetCategory = makeGuard<BudgetCategory>(BUDGET_CATEGORIES);
/** 费用类别合法性判定。 */
export const isCostCategory = makeGuard<CostCategory>(COST_CATEGORIES);

/**
 * 把任意值归一化为合法费用类别。
 *
 * 旧账单里的 `交通` 映射为 `当地交通`，旧预算的 `机票` 映射为 `城际交通`；
 * 其余未知值退化为 `其他`。
 */
export function normalizeCostCategory(value: unknown): CostCategory {
  if (value === '机票') return '城际交通';
  if (value === '交通') return '当地交通';
  return isCostCategory(value) ? value : '其他';
}

/**
 * 求"最近的合法枚举值"建议（AI 产出质量不可控时的容错与校验策略：枚举非法 → L2，给出最近的合法值建议）。
 *
 * 规则：完全相等 → 命中；否则大小写/下划线归一后比较；再否则按共享前缀长度打分；
 * 仍无候选则返回 undefined（由调用方降级为"原样保留"）。
 */
export function suggestEnumValue<T extends string>(
  value: unknown,
  allowed: readonly T[],
  labels?: Readonly<Record<T, string>>,
): T | undefined {
  if (typeof value !== 'string') return undefined;
  if ((allowed as readonly string[]).includes(value)) return value as T;

  const normalize = (s: string): string => s.toLowerCase().replace(/[\s_-]/g, '');
  const target = normalize(value);

  const byNormalized = allowed.find((item) => normalize(item) === target);
  if (byNormalized) return byNormalized;

  if (labels) {
    const byLabel = allowed.find((item) => labels[item] === value);
    if (byLabel) return byLabel;
    const byLabelLoose = allowed.find((item) => normalize(labels[item]).includes(target) || target.includes(normalize(labels[item])));
    if (byLabelLoose) return byLabelLoose;
  }

  let best: T | undefined;
  let bestScore = 0;
  for (const item of allowed) {
    const candidate = normalize(item);
    let score = 0;
    const min = Math.min(candidate.length, target.length);
    for (let i = 0; i < min; i += 1) {
      if (candidate[i] === target[i]) score += 1;
      else break;
    }
    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }
  return bestScore >= 2 ? best : undefined;
}
