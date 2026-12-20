/**
 * Trip v3：行程的唯一作者态结构（AI 生成 / 草稿 / 版本持久化都用它）。
 *
 * 设计原则：
 * - 单一事实源：价格挂在产生它的对象上（move.cost / ticket / meals.*.cost / night.cost / extras），
 *   不再有独立 budget_items；住宿由每天的 night 聚合派生，不再有 stays；总览由编译器算。
 * - 步骤即链：每天 steps 有序，上一步即下一步起点，segment 的 from/to 不再手写。
 * - 诚实：AI 不输出坐标（由地名词典回填）；不确定的信息不编造，也不到处复读「需现场确认」。
 *
 * 编译后的只读渲染视图（TripData 兼容结构）由 `compileTrip` 产出，供现有渲染器 / UI 消费。
 */

export type TripV3PlaceType = 'spot' | 'food' | 'city' | 'area' | 'station' | 'airport' | 'hotel';

export type TripV3MoveMode =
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

export type TripV3Basis = 'per_person' | 'per_group';

export type TripV3Slot = 'morning' | 'afternoon' | 'evening';

export type TripV3MealSlot = 'breakfast' | 'lunch' | 'dinner';

export type TripV3BudgetCategory = '城际交通' | '住宿' | '当地交通' | '门票' | '餐饮';

export interface TripV3Cost {
  /** 节俭价（元，整数，≥ 0）。 */
  low: number;
  /** 舒适价（元，整数，≥ low）。 */
  high: number;
  /** 原始计价口径；默认 move/ticket/meal 按人、night/extras 按组。 */
  basis?: TripV3Basis;
  note?: string;
}

export interface TripV3Ticket extends TripV3Cost {
  /** 可选消费（如可选小火车），仍计入预算但注明。 */
  optional?: boolean;
}

export interface TripV3Coords {
  lat: number;
  lng: number;
  crs: 'gcj02' | 'wgs84';
}

export interface TripV3Place {
  name: string;
  type: TripV3PlaceType;
  /** 所属城市/目的地（用于分组与阶段命名）。 */
  city?: string;
  /** AI 一般不输出，由地名词典回填；如输出也仅作参考会被词典覆盖。 */
  coords?: TripV3Coords;
  address?: string;
  open_note?: string;
  ticket?: TripV3Ticket;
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

export interface TripV3Move {
  mode: TripV3MoveMode;
  /** 怎么走（简短具体，如「高铁 G 字头 长沙南→张家界西」）。 */
  how: string;
  duration_min?: number;
  cost?: TripV3Cost;
  /** 预算类别；缺省由方式与起终点城市自动归类。 */
  category?: TripV3BudgetCategory;
  line?: string;
  first_last?: string;
  ticket_channel?: string;
  alert?: string;
}

export interface TripV3Step {
  /** places 中的 id。 */
  place: string;
  /** 时段；缺省由编译器按顺序补全。 */
  slot?: TripV3Slot;
  /** 在这里做什么（简短动作，不重复地点名）。 */
  do: string;
  /** 从上一个节点（D1 首步为出发地，之后每天首步为前一晚住处）到这里的交通。 */
  move?: TripV3Move;
}

export interface TripV3Meal {
  text: string;
  cost?: TripV3Cost;
}

export interface TripV3Night {
  /** 住地片区（area / city / hotel 地点 id）。 */
  area: string;
  /** 仅当是真实、有把握的酒店时给出（places 中 type=hotel）。 */
  hotel?: string;
  cost: TripV3Cost;
  reason?: string;
  note?: string;
}

export interface TripV3Day {
  title: string;
  steps: TripV3Step[];
  meals?: Partial<Record<TripV3MealSlot, TripV3Meal>>;
  /** 当晚住宿；最后一晚不要给。 */
  night?: TripV3Night;
  note?: string;
}

export interface TripV3Reminder {
  category: '订票时机' | '避寒' | '穿衣' | '关键节点' | '风险' | '吃食';
  text: string;
}

export interface TripV3Extra {
  day?: number;
  label: string;
  low: number;
  high: number;
  category?: TripV3BudgetCategory;
  note?: string;
}

export interface TripV3 {
  v: 3;
  title: string;
  /** 决策要点 2–5 条（原 overview.decisions）。 */
  summary?: string[];
  places: Record<string, TripV3Place>;
  days: TripV3Day[];
  reminders?: TripV3Reminder[];
  extras?: TripV3Extra[];
}

/** 固定的 trip v3 预算类别（与渲染器预算类别一致）。 */
export const TRIP_V3_BUDGET_CATEGORIES: readonly TripV3BudgetCategory[] = [
  '城际交通',
  '住宿',
  '当地交通',
  '门票',
  '餐饮',
] as const;

export const TRIP_V3_PLACE_TYPES: readonly TripV3PlaceType[] = [
  'spot',
  'food',
  'city',
  'area',
  'station',
  'airport',
  'hotel',
] as const;

export const TRIP_V3_MOVE_MODES: readonly TripV3MoveMode[] = [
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

export const TRIP_V3_MOVE_MODE_LABELS: Readonly<Record<TripV3MoveMode, string>> = {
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

export const TRIP_V3_SLOTS: readonly TripV3Slot[] = ['morning', 'afternoon', 'evening'] as const;
export const TRIP_V3_MEAL_SLOTS: readonly TripV3MealSlot[] = ['breakfast', 'lunch', 'dinner'] as const;
export const TRIP_V3_REMINDER_CATEGORIES = ['订票时机', '避寒', '穿衣', '关键节点', '风险', '吃食'] as const;
