/**
 * 行程域类型（Itinerary Domain）
 * ---------------------------------------------------------------
 * 本文件只描述**行程**数据，即行程域的实体（TripData / ItineraryDay / Place / PlaceInfo / PlaceRating / Meal / Segment / TransitDetail / BudgetItem / Phase）。
 * 记账域（成员 / 账单 / 分享 / 结算）位于 `./ledger.ts`，两者是**不同的数据域**：
 * - 导入 AI 产出的 HTML 时**只覆盖行程域**，账单永不被导入影响（上传 HTML 与 App 数据的双向同步（谁是真源））；
 * - 预算估算（BudgetItem）与实际支出（Expense）永不合并（上传 HTML 与 App 数据的双向同步（谁是真源）与预算/实际隔离）。
 *
 * 坐标系：地点 lat/lng 一律为 **GCJ-02**（与高德地图一致，坐标系与地理语义）。
 */
import type { TripCoordsSource, TripPlaceType } from '../trip/types.js';

/** 地点类型。**与交通方式枚举（SegmentMode）是两套枚举，不可混用**（地点 Place 枚举口径）。 */
export type PlaceType = 'spot' | 'hotel' | 'air' | 'city' | 'road' | 'food';

/** 交通方式。这 5 个值同时决定地图线段与交通卡的配色（交通段 Segment）。 */
export type SegmentMode = 'air' | 'road' | 'city' | 'walk' | 'within';

/** 餐食时段（餐食 Meal）。 */
export type MealSlot = 'breakfast' | 'lunch' | 'dinner';

/** 行程日的三段安排（行程日 ItineraryDay）。 */
export type DaySlotKey = 'morning' | 'afternoon' | 'evening';

/**
 * 费用类别（行程预算与记账账单共用的唯一口径）。
 *
 * 前 5 项是预算估算会用到的类别（`BudgetCategory`），后 3 项只在账单里出现。
 * 预算与实际按同类别直接对比，不靠别名映射。
 */
export type CostCategory =
  | '城际交通'
  | '住宿'
  | '当地交通'
  | '门票'
  | '餐饮'
  | '购物'
  | '娱乐'
  | '其他';

/** 预算估算类别（预算估算项 BudgetItem，`CostCategory` 的子集）。 */
export type BudgetCategory = '城际交通' | '住宿' | '当地交通' | '门票' | '餐饮';

/**
 * 口径标记。
 * - `per_person`：单价 × 人数（如城际交通、门票、餐饮、当地交通）
 * - `per_group`：整组/整间计价，不随人数翻倍（如住宿）
 * - `per_item`：按件计价（如商品数量）
 */
export type CountBasis = 'per_person' | 'per_group' | 'per_item';

/** 口碑取舍三值枚举，**不可扩展为自由文本**（口碑与取舍 PlaceRating）。 */
export type Verdict = '必去' | '值得去' | '可跳过';

/** 阶段来源（阶段 Phase）。 */
export type PhaseSource = 'auto_derived' | 'manual';

/** 特别提醒分类（顶层结构 TripData reminders）。 */
export type ReminderCategory = '订票时机' | '避寒' | '穿衣' | '关键节点' | '风险' | '吃食';

/** 路线条节点类型。 */
export type RouteNodeKind = 'origin' | 'city' | 'home';

/**
 * 地点（Place）。
 * lat/lng 均为 GCJ-02；**仅用于地图落点与顺序参考，不参与任何金额计算**。
 */
export interface Place {
  /** 稳定标识，行程内唯一。 */
  key: string;
  /** 地点名称。 */
  name: string;
  /** 纬度，[-90, 90]，GCJ-02。 */
  lat?: number;
  /** 经度，[-180, 180]，GCJ-02。 */
  lng?: number;
  /**
   * 坐标来源坐标系（缺省 = `gcj02`）。
   *
   * 【只标记来源，不是运行态】`lat`/`lng` 入库前**必须按它纠偏一次**
   * （见 `@tripatlas/core/geo` 的 `normalizeTripCrs`），之后全链路**零转换**：
   * 内存与存储里恒为 GCJ-02。`unknown` 视为 `gcj02`（原样保留坐标）。
   *
   * 【不得进地图载荷】`buildMapPayload` 只取 `lat`/`lng`/类型等，`crs` 不参与，
   * 否则导出基线会变。
   */
  crs?: 'gcj02' | 'wgs84' | 'unknown';
  /** 地点类型（旧渲染口径，由 v1 地点类型派生）。 */
  type: PlaceType;
  /** 原始 v1 地点类型（用于区分片区、车站、机场、酒店等真实语义）。 */
  place_type?: TripPlaceType;
  /** 坐标定位状态；无坐标时为 unresolved。 */
  geo_status?: 'exact' | 'approximate' | 'unresolved';
  /** 坐标来源（manual / import / provider / offline_admin / ai）；无坐标或未标记时缺省。 */
  source?: TripCoordsSource;
  /** 文字地址（分享页与列表用）。 */
  address?: string;
  /** 营业时间/开放说明（如 "8:00–18:30"）。 */
  open_note?: string;
}

/** 地点补充信息（地点补充 PlaceInfo）。 */
export interface PlaceInfo {
  /** 描述。 */
  desc?: string;
  /** 吃什么。 */
  food?: string;
  /** 攻略链接。 */
  guide_url?: string;
  /** 票价/预约说明。 */
  ticket_note?: string;
  /** 着装/礼仪提示（如"不露肩露膝"）。 */
  dress_note?: string;
}

/**
 * 口碑与取舍（PlaceRating）。
 *
 * `name` 用于口碑条目尚未挂到地点字典上（孤儿口碑）时显示"地点名 + 评分"，
 * 默认修复动作 `create_placeholder_place` 用这个名字补建占位地点。
 */
export interface PlaceRating {
  /** 关联地点 key。 */
  place_key: string;
  /** 口碑条目自带的地点名；孤儿口碑时用于展示与补建地点。 */
  name?: string;
  /** 评分区间（形如 "4.5–5.0"）。 */
  score?: string;
  /** 平台与点评量。 */
  platform?: string;
  /** 门票。 */
  ticket?: string;
  /** 建议时长。 */
  duration?: string;
  /** 取舍判断，三值枚举。 */
  verdict?: Verdict;
  /** 口碑关键词与依据。 */
  evidence?: string;
  /** 风险标记（如"信息有出入，需现场确认"）。 */
  risk_flag?: string;
}

/** 餐食（Meal）。 */
export interface Meal {
  /** 唯一标识。 */
  id: string;
  /** 归属日（1 起）。 */
  day_no: number;
  /** 时段。 */
  slot: MealSlot;
  /** 餐食内容与人均参考价。 */
  text: string;
}

/** 交通段（Segment）。 */
export interface Segment {
  /** 唯一标识。 */
  id: string;
  /** 归属日（1 起）。 */
  day_no: number;
  /** 交通方式，决定地图线段配色。 */
  mode: SegmentMode;
  /** 交通方式的中文显示标签（如「高铁」「索道」「环保车」）；缺省回退到 mode 的通用标签。 */
  mode_label?: string;
  /** 起点地点 key。 */
  from_key: string;
  /** 终点地点 key。 */
  to_key: string;
  /** 怎么坐。 */
  how?: string;
  /** 耗时。 */
  duration?: string;
  /** 费用原文表述（如 "¥900–1760/人"）。 */
  cost_text?: string;
  /** 特别提醒。 */
  alert?: string;
}

/** 公交/班线明细（TransitDetail）。 */
export interface TransitDetail {
  /** 关联交通段，形如 `{day_no}|{from_key}>{to_key}`。 */
  ref: string;
  /** 线路/班次。 */
  line?: string;
  /** 首末班时间。 */
  first_last?: string;
  /** 购票渠道。 */
  ticket_channel?: string;
}

/**
 * 预算估算项（BudgetItem）。
 *
 * 【金额单位】`low` / `high` 的单位是**元**（整数）。
 * 【不可二次相乘】low/high 恒为**团队合计口径**：
 * - `count_basis` 只记录"原始计价口径"（元/人、元/间、元/件），用于展示与与账单口径对比；
 * - 汇总阶段**绝不**再乘一次人数；「×人数」只在录入时发生一次（见 `@tripatlas/core/money`）。
 */
export interface BudgetItem {
  /** 行程内唯一标识（如 `b1`），账单 `budget_item_id` 按它关联。 */
  id: string;
  /** 归属日（1 起）。 */
  day_no: number;
  /** 类别。 */
  category: BudgetCategory;
  /** 项目名。 */
  item: string;
  /** 节俭价（≥ 0），单位：元。 */
  low: number;
  /** 舒适价（≥ low），单位：元。 */
  high: number;
  /** 情况说明。 */
  note?: string;
  /** 口径标记，默认按"住宿 = per_group，其余 = per_person"推断。 */
  count_basis?: CountBasis;
  /** 绑定的行程节点 key（如 `d2-spot-manting`）；记一笔默认按它推荐关联。 */
  node_key?: string;
}

/** 阶段（Phase）。由住宿基地自动推导，跨阶段日归前一阶段。 */
export interface Phase {
  /** 唯一标识。 */
  id: string;
  /** 阶段名（如"西双版纳 4 晚"）。 */
  name: string;
  /** 所属城市。 */
  city?: string;
  /** 覆盖的行程日（含端点）。 */
  start_day_no: number;
  /** 覆盖的行程日（含端点）。 */
  end_day_no: number;
  /** 晚数。 */
  nights?: number;
  /** 来源：自动推导 / 用户手动。 */
  source: PhaseSource;
  /** 该阶段预算估算合计（派生），单位：元。 */
  budget_total_low?: number;
  /** 该阶段预算估算合计（派生），单位：元。 */
  budget_total_high?: number;
}

/** 行程基础信息（顶层结构 TripData meta）。 */
export interface TripMeta {
  /** 出行人数（人均口径的分母）。 */
  travelers: number;
  /** 出发地。 */
  origin: string;
  /** 目的地数组。 */
  destinations: string[];
  /** 出发日期（YYYY-MM-DD）。 */
  date_from: string;
  /** 返回日期（YYYY-MM-DD）。 */
  date_to: string;
  /** 总天数。 */
  days: number;
  /** 总晚数。 */
  nights: number;
}

/** 总览 KPI（顶层结构 TripData overview）。 */
export interface OverviewKpi {
  /** 指标名。 */
  label: string;
  /** 指标值（已格式化，可直接展示）。 */
  value: string;
  /** 补充说明。 */
  hint?: string;
}

/** 路线条节点（顶层结构 TripData overview）。 */
export interface OverviewRouteNode {
  /** 地点/城市名。 */
  name: string;
  /** 节点类型。 */
  kind: RouteNodeKind;
}

/** 总览（顶层结构 TripData overview）。 */
export interface TripOverview {
  /** KPI 数组。 */
  kpis: OverviewKpi[];
  /** 路线条（起点 → 各地 → 返回）。 */
  route: OverviewRouteNode[];
  /** 决策说明（如"除夕放在版纳最暖"）。 */
  decisions: string[];
}

/** 住宿分站卡（顶层结构 TripData stays）。 */
export interface StayCard {
  /** 城市。 */
  city: string;
  /** 晚数。 */
  nights: number;
  /** 推荐片区。 */
  area?: string;
  /** 参考价区间（如"中档 ¥500–1200，高端 ¥1500+"）。 */
  price_range?: string;
  /** 选择理由。 */
  reason?: string;
  /** 建议住宿列表。 */
  hotels?: string[];
}

/** 特别提醒（顶层结构 TripData reminders）。 */
export interface Reminder {
  /** 分类。 */
  category: ReminderCategory;
  /** 正文。 */
  content: string;
}

/** 行程日（ItineraryDay）。 */
export interface ItineraryDay {
  /** 第几天，从 1 开始。 */
  day_no: number;
  /** 实际日期（YYYY-MM-DD）；缺省时由基础信息 + day_no 推导。 */
  date?: string;
  /** 当天标题（如 "2/5 除夕 · 长沙 → 景洪"）。 */
  title: string;
  /** 当天地点 key 序列。 */
  place_keys: string[];
  /** 三段安排。 */
  slots: Record<DaySlotKey, string>;
  /** 当天唯一有序时间轴；旧数据可能缺省。 */
  timeline?: DayTimelineItem[];
  /** 关联 meal 记录 id。 */
  meal_ids?: string[];
  /** 当天特别提示。 */
  note?: string;
}

/** 当天时间轴项：slot 为时段提示，meal/segment/place 通过 ref 指向行程实体；旧数据可能无 slot。 */
export interface DayTimelineItem {
  /** 当天唯一节点 key（与记账/预算 node_key 对齐）。 */
  key: string;
  kind: 'slot' | 'meal' | 'segment' | 'place';
  slot?: 'breakfast' | 'morning' | 'lunch' | 'afternoon' | 'dinner' | 'evening';
  /** 引用：slot:<slot> / meal:<slot> / segment:<id> / place:<place_key>。 */
  ref: string;
  /** 可选开始时刻（HH:MM）。 */
  time?: string;
}

/**
 * 行程数据根结构（TripData）。
 *
 * 这是**唯一真源**的行程侧载体；App 内渲染与分享页都以本结构为输入。
 */
export interface TripData {
  /** 数据契约版本。 */
  contract_version: string;
  /** 期望的渲染器版本。 */
  renderer_version: string;
  /** 行程标题。 */
  title: string;
  /** 基础信息（头部摘要由它生成，不单独维护副标题）。 */
  meta: TripMeta;
  /** 总览 Tab 内容。 */
  overview: TripOverview;
  /** 住宿分站卡。 */
  stays: StayCard[];
  /** 特别提醒块。 */
  reminders: Reminder[];
  /** 行程日列表。 */
  days: ItineraryDay[];
  /** 地点字典。 */
  places: Place[];
  /** 地点补充信息（key → 补充）。 */
  place_infos: Record<string, PlaceInfo>;
  /** 口碑与取舍（key → 口碑）。 */
  ratings: Record<string, PlaceRating>;
  /** 每日餐食（id → 餐食）。 */
  meals: Record<string, Meal>;
  /** 交通段列表。 */
  segments: Segment[];
  /** 公交/班线明细（ref → 明细）。 */
  transit_details: Record<string, TransitDetail>;
  /** 预算估算项。 */
  budget_items: BudgetItem[];
}

/** 预算类别在 中是**中文枚举字面量**，此处保留字面量以便直接展示。 */
export const BUDGET_CATEGORY_ORDER: readonly BudgetCategory[] = [
  '城际交通',
  '住宿',
  '当地交通',
  '门票',
  '餐饮',
] as const;
