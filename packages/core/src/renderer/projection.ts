/**
 * 投影层：稳定锚点（`data-eid`）↔ `TripData` 字段的**纯函数**映射。
 * ---------------------------------------------------------------
 * 【为什么需要这一层】
 * 就地编辑需要把用户点中的 DOM 节点**稳定映射回** `TripData` 字段，
 * 再按字段做不可变更新、交给渲染器重画。
 * 本模块把这套映射做成**零 DOM 依赖的纯函数**，浏览器与 Node 通用，
 * 因此 App / Web / 分享页可以复用同一套「锚点 → 数据路径」规则。
 *
 * 【锚点命名（`data-eid`）】
 * | 节点 | eid |
 * |---|---|
 * | 日卡片 `<article class="daycard">` | `day:<day_no>` |
 * | 当日标题 `<h2>` | `day:<day_no>:title` |
 * | 时段正文 `<li class="slot"><p>` | `day:<day_no>:slot:<morning\|afternoon\|evening>` |
 * | 餐食 `<li class="slot meal">` | `day:<day_no>:meal:<breakfast\|lunch\|dinner>` |
 * | 当天备注 `.daynote` | `day:<day_no>:note` |
 * | 地点 chip `.spot` | `day:<day_no>:spot:<place_key>` |
 * | 交通段 `.mini` | `seg:<segment.id>` |
 *
 * 【约束】
 * - 本模块**不触碰** `window` / `document`；
 * - 只依赖类型与常量（`../types`、`../constants`），不引入任何框架；
 * - 所有变更函数**不可变**：不改入参，返回新的 `TripData`（R-2：`TripData` 结构不变）。
 */

import {
  DAY_SLOT_KEYS,
  DAY_SLOT_LABELS,
  MEAL_SLOT_LABELS,
} from '../constants/enums.js';
import type {
  DaySlotKey,
  ItineraryDay,
  Meal,
  MealSlot,
  Place,
  Segment,
  TripData,
} from '../types/index.js';

/**
 * 稳定锚点属性名（DOM 上的 `data-eid`）。
 *
 * 该属性**不进入**骨架指纹（`../contract/fingerprint.ts` 的 `structuralAttrs` 只保留
 * `id/class/data-sk/data-panel`，且 `daylist` 子树整体被跳过），因此可安全用于锚点。
 */
export const EID_ATTRIBUTE = 'data-eid';

/**
 * 锚点描述符（判别联合，`kind` 为判别式）。
 *
 * 七个 `kind` 与上表一一对应；每种只携带该类型真正用得到的字段，
 * 便于下游按 `kind` 收窄后直接取用（`slot_key` / `meal_slot` / `place_key` / `segment_id`）。
 */
export type EidDescriptor =
  | { kind: 'day'; day_no: number }
  | { kind: 'day-title'; day_no: number }
  | { kind: 'slot'; day_no: number; slot_key: DaySlotKey }
  | { kind: 'meal'; day_no: number; meal_slot: MealSlot }
  | { kind: 'note'; day_no: number }
  | { kind: 'spot'; day_no: number; place_key: string }
  | { kind: 'segment'; segment_id: string };

/** 三个时段 key 的合法集合（用于解析时快速校验）。 */
const DAY_SLOT_KEY_SET: ReadonlySet<string> = new Set(DAY_SLOT_KEYS);

/** 三段安排 → 餐次时段（与 `RenderContext.daySlotToMealSlot` 同一口径）。 */
const DAY_SLOT_TO_MEAL_SLOT: Readonly<Record<DaySlotKey, MealSlot>> = {
  morning: 'breakfast',
  afternoon: 'lunch',
  evening: 'dinner',
};

/** 三个餐次 key 的合法集合。 */
const MEAL_SLOT_KEY_SET: ReadonlySet<string> = new Set<MealSlot>([
  'breakfast',
  'lunch',
  'dinner',
]);

/**
 * 解析 `data-eid` 文本为描述符。
 *
 * 非法 / 未知锚点一律返回 `null`（**不抛错** —— 锚点可能来自旧产物或被手改）。
 *
 * @param eid 锚点字符串
 * @returns 描述符；无法识别时 `null`
 */
export function parseEid(eid: string): EidDescriptor | null {
  if (typeof eid !== 'string' || eid === '') return null;

  // 交通段：`seg:<segment_id>`（segment.id 内若含 `:` 也整体作为 id）。
  if (eid.startsWith('seg:')) {
    const segmentId = eid.slice('seg:'.length);
    return segmentId === '' ? null : { kind: 'segment', segment_id: segmentId };
  }

  // 其余锚点均以 `day:` 开头。
  if (!eid.startsWith('day:')) return null;

  const rest = eid.slice('day:'.length);
  const parts = rest.split(':');
  const dayText = parts[0] ?? '';

  // 天数必须是十进制正整数（从 1 开始，拒绝 `0`、前导 `+`、空串、字母）。
  if (!/^[1-9]\d*$/.test(dayText)) return null;
  const dayNo = Number(dayText);
  if (!Number.isInteger(dayNo) || dayNo < 1) return null;

  // `day:<n>`
  if (parts.length === 1) return { kind: 'day', day_no: dayNo };

  const head = parts[1];

  // `day:<n>:title` / `day:<n>:note`
  if (head === 'title' && parts.length === 2) return { kind: 'day-title', day_no: dayNo };
  if (head === 'note' && parts.length === 2) return { kind: 'note', day_no: dayNo };

  // `day:<n>:slot:<slot_key>`
  if (head === 'slot' && parts.length === 3) {
    const slotKey = parts[2] ?? '';
    if (DAY_SLOT_KEY_SET.has(slotKey)) {
      return { kind: 'slot', day_no: dayNo, slot_key: slotKey as DaySlotKey };
    }
    return null;
  }

  // `day:<n>:meal:<meal_slot>`
  if (head === 'meal' && parts.length === 3) {
    const mealSlot = parts[2] ?? '';
    if (MEAL_SLOT_KEY_SET.has(mealSlot)) {
      return { kind: 'meal', day_no: dayNo, meal_slot: mealSlot as MealSlot };
    }
    return null;
  }

  // `day:<n>:spot:<place_key>`（place_key 允许含 `:`，取其后全部）
  if (head === 'spot' && parts.length >= 3) {
    const placeKey = parts.slice(2).join(':');
    return placeKey === '' ? null : { kind: 'spot', day_no: dayNo, place_key: placeKey };
  }

  return null;
}

/** 在行程里按 `day_no` 查找某一天。 */
function findDay(data: TripData, dayNo: number): ItineraryDay | undefined {
  return data.days.find((day) => day.day_no === dayNo);
}

/** 在行程里按 key 查找地点。 */
function findPlace(data: TripData, key: string): Place | undefined {
  return data.places.find((place) => place.key === key);
}

/** 在行程里按 id 查找交通段。 */
function findSegment(data: TripData, id: string): Segment | undefined {
  return data.segments.find((segment) => segment.id === id);
}

/**
 * 查找某天某餐次的餐食记录（沿 `day.meal_ids` 走，避免按全局扫描误命中别的天）。
 *
 * @param data 行程数据
 * @param day 目标行程日
 * @param mealSlot 餐次
 * @returns 命中则返回 `{ id, meal }`，否则 `undefined`
 */
function findMeal(
  data: TripData,
  day: ItineraryDay,
  mealSlot: MealSlot,
): { id: string; meal: Meal } | undefined {
  for (const mealId of day.meal_ids ?? []) {
    const meal = data.meals[mealId];
    if (meal && meal.slot === mealSlot && meal.day_no === day.day_no) {
      return { id: mealId, meal };
    }
  }
  return undefined;
}

/** 描述锚点的返回结构（供编辑面板展示与判定）。 */
export interface EidDescription {
  /** 锚点描述符。 */
  descriptor: EidDescriptor;
  /** 给界面看的中文标签（如「第 3 天 · 上午」「交通 · 昆明 → 大理」）。 */
  label: string;
  /** 该锚点当前对应的文本内容。 */
  text: string;
  /**
   * 是否允许**文字级**编辑。
   * `.spot` 与 `seg:` 走结构 / 属性级，返回 `false`；容器级 `day:` 亦为 `false`。
   */
  editable: boolean;
}

/**
 * 把锚点解析为「可用于界面展示的描述」。
 *
 * @param data 行程数据（唯一真源）
 * @param eid 锚点字符串
 * @returns 描述；锚点非法或引用的实体不存在时返回 `null`
 */
export function describeEid(data: TripData, eid: string): EidDescription | null {
  const descriptor = parseEid(eid);
  if (descriptor === null) return null;

  switch (descriptor.kind) {
    case 'day': {
      const day = findDay(data, descriptor.day_no);
      if (!day) return null;
      return { descriptor, label: `第 ${descriptor.day_no} 天`, text: day.title, editable: false };
    }
    case 'day-title': {
      const day = findDay(data, descriptor.day_no);
      if (!day) return null;
      return {
        descriptor,
        label: `第 ${descriptor.day_no} 天 · 标题`,
        text: day.title,
        editable: true,
      };
    }
    case 'slot': {
      const day = findDay(data, descriptor.day_no);
      if (!day) return null;
      const slotLabel = DAY_SLOT_LABELS[descriptor.slot_key] ?? descriptor.slot_key;
      return {
        descriptor,
        label: `第 ${descriptor.day_no} 天 · ${slotLabel}`,
        text: day.slots[descriptor.slot_key] ?? '',
        editable: true,
      };
    }
    case 'meal': {
      const day = findDay(data, descriptor.day_no);
      if (!day) return null;
      const meal = findMeal(data, day, descriptor.meal_slot);
      if (!meal) return null;
      const mealLabel = MEAL_SLOT_LABELS[descriptor.meal_slot] ?? descriptor.meal_slot;
      return {
        descriptor,
        label: `第 ${descriptor.day_no} 天 · ${mealLabel}`,
        text: meal.meal.text,
        editable: true,
      };
    }
    case 'note': {
      const day = findDay(data, descriptor.day_no);
      if (!day) return null;
      return {
        descriptor,
        label: `第 ${descriptor.day_no} 天 · 备注`,
        text: day.note ?? '',
        editable: true,
      };
    }
    case 'spot': {
      const place = findPlace(data, descriptor.place_key);
      if (!place) return null;
      return {
        descriptor,
        label: `第 ${descriptor.day_no} 天 · 看点 · ${place.name}`,
        text: place.name,
        editable: false,
      };
    }
    case 'segment': {
      const segment = findSegment(data, descriptor.segment_id);
      if (!segment) return null;
      const from = findPlace(data, segment.from_key);
      const to = findPlace(data, segment.to_key);
      const fromName = from ? from.name : segment.from_key;
      const toName = to ? to.name : segment.to_key;
      return {
        descriptor,
        label: `交通 · ${fromName} → ${toName}`,
        text: `${fromName} → ${toName}`,
        editable: false,
      };
    }
    default:
      return null;
  }
}

/**
 * 计算某一天 `.daycard` **内层节点**的应有锚点顺序。
 *
 * 顺序与 `renderDayCards` **完全一致**（这里是唯一顺序真源，Web 端禁止另写一套）：
 * `day-title`（`h2`）在最前；随后按 `daySlotOrder`（上午→下午→晚上，
 * 各对应早餐→午餐→晚餐）**先 meal 后 slot**，仅在该值非空时才产生条目；
 * 若当天有备注，`note` 放在卡片最底部（页脚之后，明确是日级备注而不是某个时段的内容）。
 * 例：只有「上午 + 午餐」的一天 → `[day-title, slot:morning, meal:lunch]`（跳格即顺序）。
 *
 * 只覆盖 `renderDayCards` 卡片内**按位置对齐**的三类节点（标题 / 备注 / 时段·餐食）；
 * `.spot`（带 `data-key`）与 `.mini`（带 `data-segment-id`）由 DOM 侧直接按属性打标，
 * 不在此序列内。
 *
 * @param data 行程数据
 * @param dayNo 行程日
 * @returns 该天内层节点的锚点序列（找不到该天返回空数组）
 */
export function expectedDayNodes(data: TripData, dayNo: number): EidDescriptor[] {
  const day = data.days.find((item) => item.day_no === dayNo);
  if (!day) return [];

  const result: EidDescriptor[] = [{ kind: 'day-title', day_no: dayNo }];

  // 复刻 renderDayCards 的 mealBySlot 构造（沿 meal_ids，命中即写该 slot 的文本）。
  const mealBySlot: Record<string, string> = {};
  for (const mealId of day.meal_ids ?? []) {
    const meal = data.meals[mealId];
    if (meal) mealBySlot[meal.slot] = meal.text;
  }

  for (const slotKey of DAY_SLOT_KEYS) {
    const mealSlot = DAY_SLOT_TO_MEAL_SLOT[slotKey];
    const mealText = mealSlot ? mealBySlot[mealSlot] : undefined;
    // 与渲染器一致：有餐食文本才发餐食 li。
    if (mealText && mealSlot) {
      result.push({ kind: 'meal', day_no: dayNo, meal_slot: mealSlot });
    }
    // 与渲染器一致：时段正文非空才发正文 li。
    if (day.slots[slotKey]) {
      result.push({ kind: 'slot', day_no: dayNo, slot_key: slotKey });
    }
  }

  // 备注在卡片最底部（时间轴与页脚之后），与 renderDayCards 一致。
  if (day.note) {
    result.push({ kind: 'note', day_no: dayNo });
  }

  return result;
}

/**
 * 更新某一天的标题（不可变）。
 *
 * @param data 行程数据
 * @param day 目标行程日（原对象）
 * @param title 新标题（不允许清空）
 * @returns 新的 `TripData`
 */
function updateDayTitle(data: TripData, day: ItineraryDay, title: string): TripData {
  const nextDays = data.days.map((item) =>
    item === day ? { ...item, title } : item,
  );
  return { ...data, days: nextDays };
}

/**
 * 更新某一天某时段的正文（不可变）。
 *
 * @param data 行程数据
 * @param day 目标行程日（原对象）
 * @param slotKey 时段 key
 * @param text 新正文（允许清空）
 * @returns 新的 `TripData`
 */
function updateDaySlot(
  data: TripData,
  day: ItineraryDay,
  slotKey: DaySlotKey,
  text: string,
): TripData {
  const nextDays = data.days.map((item) =>
    item === day ? { ...item, slots: { ...item.slots, [slotKey]: text } } : item,
  );
  return { ...data, days: nextDays };
}

/**
 * 更新某一天备注（不可变）。
 *
 * @param data 行程数据
 * @param day 目标行程日（原对象）
 * @param note 新备注（允许清空）
 * @returns 新的 `TripData`
 */
function updateDayNote(data: TripData, day: ItineraryDay, note: string): TripData {
  const nextDays = data.days.map((item) =>
    item === day ? { ...item, note } : item,
  );
  return { ...data, days: nextDays };
}

/**
 * 更新餐食文本（不可变）。
 *
 * @param data 行程数据
 * @param mealId 餐食记录 id
 * @param text 新文本（允许清空）
 * @returns 新的 `TripData`
 */
function updateMealText(data: TripData, mealId: string, text: string): TripData {
  const current = data.meals[mealId];
  if (!current) return data;
  return { ...data, meals: { ...data.meals, [mealId]: { ...current, text } } };
}

/**
 * 更新地点名称（不可变）。
 *
 * @param data 行程数据
 * @param placeKey 地点 key
 * @param name 新名称（不允许清空）
 * @returns 新的 `TripData`
 */
function updatePlaceName(data: TripData, placeKey: string, name: string): TripData {
  const nextPlaces = data.places.map((place) =>
    place.key === placeKey ? { ...place, name } : place,
  );
  return { ...data, places: nextPlaces };
}

/** 判断文本是否为「空」（仅空白视作清空）。 */
function isBlank(text: string): boolean {
  return text.trim() === '';
}

/**
 * 按锚点做**文字级**不可变编辑。
 *
 * 支持的文字级锚点：`day-title` / `slot` / `meal` / `note` / `spot`（地点名称）。
 * - 时段正文、餐食、备注**允许清空**；
 * - 当日标题、地点名称**不允许清空**（空串 / 纯空白即抛 `Error`）；
 * - `day:`（容器）与 `seg:`（交通段）走结构 / 属性级，不支持文字级编辑 → 抛 `Error`。
 *
 * @param data 行程数据（唯一真源，**不被修改**）
 * @param eid 锚点字符串
 * @param text 新文本
 * @returns 新的 `TripData`
 * @throws 锚点非法、实体不存在、或对「不允许清空」的字段传入空文本
 */
export function applyTextEdit(data: TripData, eid: string, text: string): TripData {
  const descriptor = parseEid(eid);
  if (descriptor === null) {
    throw new Error(`无法识别的锚点：${eid}`);
  }

  switch (descriptor.kind) {
    case 'day-title': {
      const day = findDay(data, descriptor.day_no);
      if (!day) throw new Error(`找不到第 ${descriptor.day_no} 天`);
      if (isBlank(text)) throw new Error('当日标题不能为空');
      return updateDayTitle(data, day, text);
    }
    case 'slot': {
      const day = findDay(data, descriptor.day_no);
      if (!day) throw new Error(`找不到第 ${descriptor.day_no} 天`);
      // 时段正文允许清空。
      return updateDaySlot(data, day, descriptor.slot_key, text);
    }
    case 'meal': {
      const day = findDay(data, descriptor.day_no);
      if (!day) throw new Error(`找不到第 ${descriptor.day_no} 天`);
      const found = findMeal(data, day, descriptor.meal_slot);
      if (!found) throw new Error(`第 ${descriptor.day_no} 天没有对应的餐食记录`);
      // 餐食文本允许清空。
      return updateMealText(data, found.id, text);
    }
    case 'note': {
      const day = findDay(data, descriptor.day_no);
      if (!day) throw new Error(`找不到第 ${descriptor.day_no} 天`);
      // 备注允许清空。
      return updateDayNote(data, day, text);
    }
    case 'spot': {
      const place = findPlace(data, descriptor.place_key);
      if (!place) throw new Error(`找不到地点：${descriptor.place_key}`);
      if (isBlank(text)) throw new Error('地点名称不能为空');
      return updatePlaceName(data, descriptor.place_key, text);
    }
    case 'day':
    case 'segment':
      throw new Error(`该锚点不支持文字级编辑：${eid}`);
    default:
      throw new Error(`无法识别的锚点：${eid}`);
  }
}

/**
 * 列出行程中**全部**可编辑锚点（按 DOM 呈现顺序：逐天、逐时段）。
 *
 * 顺序与 `renderDayCards` 的渲染顺序一致，供顺序遍历 / 定位：
 * `day` → `day-title` → （逐 `daySlotOrder`：`meal` → `slot`）→ `note` → 各 `spot` → 各 `segment`。
 *
 * @param data 行程数据
 * @returns 描述符数组（无副作用、确定性）
 */
export function listEditableEids(data: TripData): EidDescriptor[] {
  const result: EidDescriptor[] = [];

  const days = [...data.days].sort((a, b) => a.day_no - b.day_no);
  for (const day of days) {
    // 日容器锚点。
    result.push({ kind: 'day', day_no: day.day_no });
    // 卡片内层节点（标题 / 时段·餐食 / 备注）—— 与渲染器同一顺序（唯一真源）。
    for (const node of expectedDayNodes(data, day.day_no)) result.push(node);

    // 看点：按 place_keys 顺序。
    for (const placeKey of day.place_keys) {
      if (findPlace(data, placeKey)) {
        result.push({ kind: 'spot', day_no: day.day_no, place_key: placeKey });
      }
    }

    // 交通段：按当天段顺序。
    for (const segment of data.segments) {
      if (segment.day_no === day.day_no) {
        result.push({ kind: 'segment', segment_id: segment.id });
      }
    }
  }

  return result;
}
