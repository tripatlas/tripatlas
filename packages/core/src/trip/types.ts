/**
 * 行程作者态的唯一结构（AI 生成 / 草稿 / 版本持久化都用它）。
 *
 * 设计原则：
 * - 单一事实源：价格挂在产生它的对象上（move.cost / ticket / meals.*.cost / night.cost / extras），
 *   不再有独立 budget_items；住宿由每天的 night 聚合派生，不再有 stays；总览由编译器算。
 * - 步骤即链：每天 steps 有序，上一步即下一步起点，segment 的 from/to 不再手写。
 * - 诚实：AI 尽量给出真实坐标（不确定就省略，不编造）；可由统一地理编码管线按需补全。不确定的信息不编造，也不到处复读「需现场确认」。
 *
 * 编译后的只读渲染视图（TripData 兼容结构）由 `compileTrip` 产出，供现有渲染器 / UI 消费。
 */

export type TripPlaceType = 'spot' | 'food' | 'city' | 'area' | 'station' | 'airport' | 'hotel';

export type TripMoveMode =
  | 'air'
  | 'rail'
  | 'bus'
  | 'drive'
  | 'cableway'
  | 'shuttle'
  | 'boat'
  | 'taxi'
  | 'transit'
  | 'walk';

export type TripBasis = 'per_person' | 'per_group';

export type TripSlot = 'morning' | 'afternoon' | 'evening';

export type TripMealSlot = 'breakfast' | 'lunch' | 'dinner';

export type TripBudgetCategory = '城际交通' | '住宿' | '当地交通' | '门票' | '餐饮';

export interface TripCost {
  /** 节俭价（元，整数，≥ 0）。 */
  low: number;
  /** 舒适价（元，整数，≥ low）。 */
  high: number;
  /** 原始计价口径；默认 move/ticket/meal 按人、night/extras 按组。 */
  basis?: TripBasis;
  note?: string;
}

export interface TripTicket extends TripCost {
  /** 可选消费（如可选小火车），仍计入预算但注明。 */
  optional?: boolean;
}

/** 坐标来源：用于区分人工/导入锁定坐标、AI 模型坐标与可失效的 provider / 行政区近似坐标。 */
export type TripCoordsSource = 'manual' | 'provider' | 'offline_admin' | 'import' | 'ai';

export interface TripCoords {
  lat: number;
  lng: number;
  /** 输入时可为 gcj02 / wgs84 / bd09；入库前统一纠偏并存储为 gcj02。 */
  crs: 'gcj02' | 'wgs84' | 'bd09';
  /** 坐标精度；source 为 ai 时缺省视为 approximate，其余缺省视为 exact。 */
  precision?: 'exact' | 'approximate';
  /** 坐标来源；缺省视为可信显式坐标（改名/改地址/改城市不会自动清除）。 */
  source?: TripCoordsSource;
}

export interface TripPlace {
  name: string;
  type: TripPlaceType;
  /** 所属城市/目的地（用于分组与阶段命名）。 */
  city?: string;
  /** 尽量提供真实坐标；不确定时省略，由统一地理编码管线按需补全。 */
  coords?: TripCoords;
  address?: string;
  open_note?: string;
  ticket?: TripTicket;
  rating?: {
    verdict?: '必去' | '值得去' | '可跳过';
    duration?: string;
    evidence?: string;
    risk?: string;
  };
  tips?: {
    dress?: string;
    food?: string;
    getting_there?: string;
    note?: string;
  };
}

export interface TripMove {
  mode: TripMoveMode;
  /** 可选：本段出发地点 id（places 中已有的车站/机场/城市/地点）；缺省沿用上一节点。 */
  from?: string;
  /** 怎么走（简短具体，如「高铁 G 字头 长沙南→张家界西」）。 */
  how: string;
  duration_min?: number;
  cost?: TripCost;
  /** 预算类别；缺省由方式与起终点城市自动归类。 */
  category?: TripBudgetCategory;
  line?: string;
  first_last?: string;
  ticket_channel?: string;
  alert?: string;
}

export interface TripStep {
  /**
   * 稳定且全局唯一的步骤 id（小写字母、数字、短横线，1–24 位，如 `d1-1`）。
   * 用于编辑操作定位、预算节点 key 与同步合并，跨版本保持不变。
   */
  id: string;
  /** places 中的 id。 */
  place: string;
  /** 时段；缺省由编译器按顺序补全。 */
  slot?: TripSlot;
  /** 可选开始时刻（HH:MM，24 小时制）；编译期按它给当天时间轴排序。 */
  start_time?: string;
  /** 在这里做什么（简短动作，不重复地点名）。 */
  do: string;
  /** 从上一个节点（D1 首步为出发地，之后每天首步为前一晚住处）到这里的交通。 */
  move?: TripMove;
}

export interface TripMeal {
  text: string;
  cost?: TripCost;
  /** 可选开始时刻（HH:MM，24 小时制）；编译期按它给当天时间轴排序。 */
  start_time?: string;
}

export interface TripNight {
  /** 住地片区（area / city / hotel 地点 id）。 */
  area: string;
  /** 仅当是真实、有把握的酒店时给出（places 中 type=hotel）。 */
  hotel?: string;
  cost: TripCost;
  reason?: string;
  note?: string;
}

export interface TripDay {
  title: string;
  steps: TripStep[];
  /**
   * 可选时段总览文案（按上午/下午/晚上覆盖由步骤自动拼接的总览）：
   * 有值时直接作为该时段总览渲染，空串表示不显示总览；未设置时沿用步骤文案拼接。
   */
  slot_overviews?: Partial<Record<TripSlot, string>>;
  meals?: Partial<Record<TripMealSlot, TripMeal>>;
  /** 当晚住宿；最后一晚不要给。 */
  night?: TripNight;
  note?: string;
}

export interface TripReminder {
  category: '订票时机' | '避寒' | '穿衣' | '关键节点' | '风险' | '吃食';
  text: string;
}

export interface TripExtra {
  day?: number;
  label: string;
  low: number;
  high: number;
  category?: TripBudgetCategory;
  note?: string;
}

export interface Trip {
  v: 1;
  title: string;
  /** 决策要点 2–5 条（原 overview.decisions）。 */
  summary?: string[];
  places: Record<string, TripPlace>;
  days: TripDay[];
  reminders?: TripReminder[];
  extras?: TripExtra[];
}

/** 固定的行程预算类别（与渲染器预算类别一致）。 */
export const TRIP_BUDGET_CATEGORIES: readonly TripBudgetCategory[] = [
  '城际交通',
  '住宿',
  '当地交通',
  '门票',
  '餐饮',
] as const;

export const TRIP_PLACE_TYPES: readonly TripPlaceType[] = [
  'spot',
  'food',
  'city',
  'area',
  'station',
  'airport',
  'hotel',
] as const;

export const TRIP_MOVE_MODES: readonly TripMoveMode[] = [
  'air',
  'rail',
  'bus',
  'drive',
  'cableway',
  'shuttle',
  'boat',
  'taxi',
  'transit',
  'walk',
] as const;

export const TRIP_MOVE_MODE_LABELS: Readonly<Record<TripMoveMode, string>> = {
  air: '飞机',
  rail: '火车',
  bus: '大巴',
  drive: '自驾',
  cableway: '索道',
  shuttle: '景区车',
  boat: '游船',
  taxi: '打车',
  transit: '公共交通',
  walk: '步行',
};

/** 步骤 id 合法格式：1–24 位小写字母/数字/短横线，且以字母或数字开头。 */
export const TRIP_STEP_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,23}$/;

export const TRIP_SLOTS: readonly TripSlot[] = ['morning', 'afternoon', 'evening'] as const;
export const TRIP_MEAL_SLOTS: readonly TripMealSlot[] = ['breakfast', 'lunch', 'dinner'] as const;
export const TRIP_REMINDER_CATEGORIES = ['订票时机', '避寒', '穿衣', '关键节点', '风险', '吃食'] as const;

/**
 * AI 局部修改范围：整份行程，或按天（1 起 day_no）。
 * `days` 经 normalizeTripEditScope 规范化后为非空、去重、升序。
 */
export type TripEditScope =
  | { kind: 'all' }
  | { kind: 'days'; day_nos: number[] };
