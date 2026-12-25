/**
 * 行程编译器：把作者态 Trip 确定性地编译成只读渲染视图（TripData 兼容结构）。
 *
 * 所有「程序能算的」都在这里算：
 * - 住宿卡片与晚数（按 night 聚合，连续同一住处合并）；
 * - 预算（按 move.cost / ticket / meals.*.cost / night.cost / extras 汇总，per_person × 人数）；
 * - 总览 KPI / 路线条 / 阶段；
 * - 交通段（steps 链式派生，起终点不可能写错）、节点 key（与 planDayNodes 约定一致）；
 * - 地图坐标与定位状态（来自 AI 模型坐标 / 手动补点 / 地理编码结果）。
 */
import type {
  BudgetCategory,
  BudgetItem,
  DaySlotKey,
  DayTimelineItem,
  ItineraryDay,
  Meal,
  Place,
  PlaceInfo,
  PlaceRating,
  Phase,
  Reminder,
  RouteNodeKind,
  Segment,
  SegmentMode,
  StayCard,
  TransitDetail,
  TripData,
  TripMeta,
  OverviewKpi,
  OverviewRouteNode,
} from '../types/index.js';
import { CONTRACT_VERSION, RENDERER_VERSION } from '../contract/version.js';
import { summarizeBudget, type BudgetSummary } from '../budget/index.js';
import {
  TRIP_MEAL_SLOTS,
  TRIP_REMINDER_CATEGORIES,
  TRIP_SLOTS,
  type Trip,
  type TripBasis,
  type TripBudgetCategory,
  type TripCoordsSource,
  type TripCost,
  type TripDay,
  type TripExtra,
  type TripMealSlot,
  type TripMove,
  type TripMoveMode,
  type TripNight,
  type TripPlace,
  type TripPlaceType,
  type TripReminder,
  type TripSlot,
  type TripStep,
} from './types.js';
import { normalizePlace, isClockTime, normalizeTripCoords, type TripIssue, type TripPlanContext } from './validate.js';

export type TripBudgetStatus = 'within' | 'partial' | 'over' | 'unset';

export interface TripBudgetCheck {
  status: TripBudgetStatus;
  /** 计划预算下限（元）；未设置为 null。 */
  plan_min: number | null;
  /** 计划预算上限（元）；未设置为 null。 */
  plan_max: number | null;
  /** 超出计划上限的金额（元）；未超出为 0。 */
  over_by: number;
  /** 给 KPI hint / 校验提示用的一句话结论。 */
  message: string;
}

export interface ResolvedPlace {
  id: string;
  name: string;
  originalName: string;
  /** v1 地点类型。 */
  type: TripPlaceType;
  /** 渲染视图地点类型。 */
  legacyType: Place['type'];
  city: string;
  matched: boolean;
  hasCoords: boolean;
  lat?: number;
  lng?: number;
  /** 坐标精度：精确坐标为 exact，行政区近似为 approximate。 */
  precision?: 'exact' | 'approximate';
  /** 坐标来源（manual / import / provider / offline_admin / ai）；缺省表示未标记来源。 */
  source?: TripCoordsSource;
}

/** 只读视图元素 → v1 真源定位信息（编辑操作据此把 DOM 动作翻译成 v1 语义操作）。 */
export interface TripProvenance {
  /** step id → 所在天、序号、地点、对应的交通段（无 move 时为 null）。 */
  steps: Record<string, { day_no: number; index: number; place: string; segment_id: string | null }>;
  /** 视图 segment id → 所在天与来源 step id（编译器补的隐式接驳段为 null）。 */
  segments: Record<string, { day_no: number; step_id: string | null }>;
}

export interface CompileTripResult {
  /** 规范化后的 v1（仅保留已知字段，坐标入口归一为 gcj02）。 */
  trip: Trip;
  /** 渲染器 / UI 消费的只读视图（TripData 兼容）。 */
  view: TripData;
  phases: Phase[];
  stays: StayCard[];
  budget: TripBudgetCheck;
  summary: BudgetSummary;
  issues: TripIssue[];
  places: Record<string, ResolvedPlace>;
  provenance: TripProvenance;
}

const ORIGIN_PLACE_KEY = '__origin';
const BUDGET_CATEGORY_ORDER: readonly BudgetCategory[] = ['城际交通', '住宿', '当地交通', '门票', '餐饮'];
const SLOT_ORDER: readonly TripSlot[] = TRIP_SLOTS;
const MEAL_ORDER: readonly TripMealSlot[] = TRIP_MEAL_SLOTS;
const MEAL_LABEL: Record<TripMealSlot, string> = { breakfast: '早餐', lunch: '午餐', dinner: '晚餐' };
const TIMELINE_SLOT_ANCHORS: Record<NonNullable<DayTimelineItem['slot']>, number> = {
  breakfast: 420,
  morning: 540,
  lunch: 720,
  afternoon: 840,
  dinner: 1080,
  evening: 1200,
};

function minutesOfClock(value: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

function legacyPlaceType(type: TripPlaceType): Place['type'] {
  switch (type) {
    case 'area':
    case 'station':
      return 'city';
    case 'airport':
      return 'air';
    case 'hotel':
      return 'hotel';
    case 'food':
      return 'food';
    case 'spot':
      return 'spot';
    case 'city':
      return 'city';
  }
}

function formatYuan(amount: number): string {
  return `¥${Math.round(amount).toLocaleString('en-US')}`;
}

function formatRange(low: number, high: number): string {
  return low === high ? formatYuan(low) : `${formatYuan(low)}–${formatYuan(high)}`;
}

function formatDuration(minutes: number): string {
  if (minutes < 60) return `约 ${minutes} 分钟`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `约 ${h} 小时` : `约 ${h} 小时 ${m} 分钟`;
}

function truncate(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

function isPerPerson(basis: unknown, fallback: TripBasis): boolean {
  if (basis === 'per_person') return true;
  if (basis === 'per_group') return false;
  return fallback === 'per_person';
}

/** 取费用原始口径下的 [low, high] 与口径。 */
function costOf(cost: TripCost | undefined, fallbackBasis: TripBasis): { low: number; high: number; basis: TripBasis } {
  if (!cost) return { low: 0, high: 0, basis: fallbackBasis };
  return { low: cost.low, high: cost.high, basis: cost.basis ?? fallbackBasis };
}

/** v1 预算类别（未显式给时按方式与起终点城市推导）。 */
function moveCategory(move: TripMove, from: ResolvedPlace | undefined, to: ResolvedPlace | undefined): TripBudgetCategory {
  if (move.category) return move.category;
  if (move.mode === 'air' || move.mode === 'rail') return '城际交通';
  if (move.mode === 'bus' || move.mode === 'drive' || move.mode === 'boat') {
    const a = from?.city ?? '';
    const b = to?.city ?? '';
    return a && b && a !== b ? '城际交通' : '当地交通';
  }
  return '当地交通';
}

function routeKind(kind: 'origin' | 'city' | 'home'): RouteNodeKind {
  return kind;
}

function addDaysIso(dateFrom: string | undefined, offset: number): string | undefined {
  if (!dateFrom) return undefined;
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateFrom);
  if (!match) return undefined;
  const base = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  if (Number.isNaN(base)) return undefined;
  const d = new Date(base + offset * 86_400_000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

interface MoveStyle {
  mode: SegmentMode;
  label: string;
}

function moveStyle(move: TripMove): MoveStyle {
  const how = move.how ?? '';
  switch (move.mode) {
    case 'air':
      return { mode: 'air', label: '飞机' };
    case 'rail': {
      if (/高铁|G\d+/i.test(how)) return { mode: 'road', label: '高铁' };
      if (/动车|D\d+/i.test(how)) return { mode: 'road', label: '动车' };
      return { mode: 'road', label: '火车' };
    }
    case 'bus':
      // 跨城/景区线路大巴统一用公路色与「大巴」标签；市内公交请用 transit
      return { mode: 'road', label: '大巴' };
    case 'drive': {
      if (/包车/.test(how)) return { mode: 'road', label: '包车' };
      if (/自驾/.test(how)) return { mode: 'road', label: '自驾' };
      return { mode: 'road', label: '驾车' };
    }
    case 'cableway':
      return { mode: 'within', label: '索道' };
    case 'shuttle':
      return { mode: 'within', label: /环保车/.test(how) ? '环保车' : '景区车' };
    case 'boat':
      return { mode: 'within', label: '游船' };
    case 'taxi':
      return { mode: 'city', label: '打车' };
    case 'transit': {
      if (/地铁/.test(how)) return { mode: 'city', label: '地铁' };
      if (/公交/.test(how)) return { mode: 'city', label: '公交' };
      return { mode: 'city', label: '公共交通' };
    }
    case 'walk':
      return { mode: 'walk', label: '步行' };
  }
}

const MOVE_MODES: readonly TripMoveMode[] = [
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
];

/**
 * 把任意提醒分类归到允许的 6 类（完整行程导入宽容处理；补丁 addReminder 仍严格校验）。
 */
export function normalizeReminderCategory(value: unknown): TripReminder['category'] {
  const raw = typeof value === 'string' ? value.trim() : '';
  if ((TRIP_REMINDER_CATEGORIES as readonly string[]).includes(raw)) {
    return raw as TripReminder['category'];
  }
  if (/订票|购票|预约|门票|车票|抢票/.test(raw)) return '订票时机';
  if (/衣|鞋|穿|装备|雨具|携带|带上|带好/.test(raw)) return '穿衣';
  if (/寒|冷|热|晒|雨|天气|气温|暖/.test(raw)) return '避寒';
  if (/吃|餐|食|喝|水/.test(raw)) return '吃食';
  if (/节点|时间|返程|出发|行程|赶|末班/.test(raw)) return '关键节点';
  return '风险';
}

/** 完整行程校验前归一化 reminders.category（模型偶尔会自造「防滑鞋」等非空分类；缺失/空值仍交给严格校验拒绝）。 */
export function coerceReminderCategories<T>(raw: T): T {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const record = raw as Record<string, unknown>;
  const reminders = record['reminders'];
  if (!Array.isArray(reminders)) return raw;
  const next = reminders.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const reminder = item as Record<string, unknown>;
    if (typeof reminder['category'] !== 'string' || reminder['category'].trim() === '') return reminder;
    const category = normalizeReminderCategory(reminder['category']);
    return category === reminder['category'] ? reminder : { ...reminder, category };
  });
  return { ...record, reminders: next } as T;
}

/**
 * 规范化 v1 输入（只保留已知字段、去空白、坐标入口归一），不修改原对象。
 * 校验由 `validateTrip` 完成；这里假设结构基本可读（调用方在 parse 阶段已做）。
 */
export function normalizeTrip(raw: Trip, plan: TripPlanContext): Trip {
  const places: Record<string, TripPlace> = {};
  for (const [id, rawPlace] of Object.entries(raw.places ?? {})) {
    if (!rawPlace || typeof rawPlace !== 'object') continue;
    const place = rawPlace as TripPlace;
    places[id] = normalizePlace({
      ...place,
      name: typeof place.name === 'string' ? place.name : '',
      type: (TRIP_PLACE_TYPES_SET.has(place.type) ? place.type : 'spot') as TripPlaceType,
    });
  }
  const days: TripDay[] = (Array.isArray(raw.days) ? raw.days : []).map((rawDay, dayIndex) => {
    const day = rawDay as TripDay;
    const steps: TripStep[] = (Array.isArray(day.steps) ? day.steps : []).map((rawStep, stepIndex) => {
      const step = rawStep as TripStep;
      const move = step.move;
      const normalizedMove: TripMove | undefined =
        move && typeof move === 'object'
          ? {
              mode: (MOVE_MODES.includes(move.mode) ? move.mode : 'transit') as TripMoveMode,
              ...(typeof move.from === 'string' && move.from.trim() ? { from: move.from.trim() } : {}),
              how: typeof move.how === 'string' ? move.how.trim() : '',
              ...(typeof move.duration_min === 'number' ? { duration_min: move.duration_min } : {}),
              ...(move.cost ? { cost: normalizeCost(move.cost) } : {}),
              ...(move.category ? { category: move.category } : {}),
              ...(move.line?.trim() ? { line: move.line.trim() } : {}),
              ...(move.first_last?.trim() ? { first_last: move.first_last.trim() } : {}),
              ...(move.ticket_channel?.trim() ? { ticket_channel: move.ticket_channel.trim() } : {}),
              ...(move.alert?.trim() ? { alert: move.alert.trim() } : {}),
            }
          : undefined;
      const stepId =
        typeof step.id === 'string' && step.id.trim()
          ? step.id.trim()
          : `d${dayIndex + 1}-${stepIndex + 1}`;
      return {
        id: stepId,
        place: typeof step.place === 'string' ? step.place.trim() : '',
        ...(step.slot && (SLOT_ORDER as readonly string[]).includes(step.slot) ? { slot: step.slot } : {}),
        ...(isClockTime(step.start_time) ? { start_time: step.start_time } : {}),
        do: typeof step.do === 'string' ? step.do.trim() : '',
        ...(normalizedMove ? { move: normalizedMove } : {}),
      };
    });
    const meals: TripDay['meals'] = {};
    if (day.meals && typeof day.meals === 'object') {
      for (const slot of MEAL_ORDER) {
        const meal = day.meals[slot];
        if (meal && typeof meal.text === 'string' && meal.text.trim()) {
          meals[slot] = {
            text: meal.text.trim(),
            ...(meal.cost ? { cost: normalizeCost(meal.cost) } : {}),
            ...(isClockTime(meal.start_time) ? { start_time: meal.start_time } : {}),
          };
        }
      }
    }
    let night: TripNight | undefined;
    if (day.night && typeof day.night === 'object') {
      const n = day.night;
      night = {
        area: typeof n.area === 'string' ? n.area.trim() : '',
        ...(typeof n.hotel === 'string' && n.hotel.trim() ? { hotel: n.hotel.trim() } : {}),
        ...(n.cost ? { cost: normalizeCost(n.cost) } : { cost: { low: 0, high: 0 } }),
        ...(n.reason?.trim() ? { reason: n.reason.trim() } : {}),
        ...(n.note?.trim() ? { note: n.note.trim() } : {}),
      };
    }
    const slotOverviews: Partial<Record<TripSlot, string>> = {};
    if (day.slot_overviews && typeof day.slot_overviews === 'object') {
      for (const slot of SLOT_ORDER) {
        const value = day.slot_overviews[slot];
        if (typeof value === 'string') slotOverviews[slot] = value.trim();
      }
    }
    return {
      title: typeof day.title === 'string' ? day.title.trim() : '',
      steps,
      ...(Object.keys(slotOverviews).length > 0 ? { slot_overviews: slotOverviews } : {}),
      ...(Object.keys(meals).length > 0 ? { meals } : {}),
      ...(night ? { night } : {}),
      ...(day.note?.trim() ? { note: day.note.trim() } : {}),
    };
  });
  const summary = Array.isArray(raw.summary)
    ? raw.summary.filter((item): item is string => typeof item === 'string' && item.trim() !== '').map((item) => item.trim())
    : [];
  const reminders: TripReminder[] = Array.isArray(raw.reminders)
    ? raw.reminders
        .filter((item): item is TripReminder => Boolean(item) && typeof item.text === 'string' && item.text.trim() !== '')
        .map((item) => ({ category: normalizeReminderCategory(item.category), text: item.text.trim() }))
    : [];
  const extras: TripExtra[] = Array.isArray(raw.extras)
    ? raw.extras
        .filter((item): item is TripExtra => Boolean(item) && typeof item.label === 'string' && item.label.trim() !== '')
        .map((item) => ({
          label: item.label.trim(),
          low: typeof item.low === 'number' ? item.low : 0,
          high: typeof item.high === 'number' ? item.high : 0,
          ...(typeof item.day === 'number' ? { day: item.day } : {}),
          ...(item.category ? { category: item.category } : {}),
          ...(item.note?.trim() ? { note: item.note.trim() } : {}),
        }))
    : [];
  const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : plan.title;
  return {
    v: 1,
    title,
    ...(summary.length > 0 ? { summary } : {}),
    places,
    days,
    ...(reminders.length > 0 ? { reminders } : {}),
    ...(extras.length > 0 ? { extras } : {}),
  };
}

const TRIP_PLACE_TYPES_SET = new Set<string>(['spot', 'food', 'city', 'area', 'station', 'airport', 'hotel']);

function normalizeCost(cost: TripCost): TripCost {
  return {
    low: typeof cost.low === 'number' ? cost.low : 0,
    high: typeof cost.high === 'number' ? cost.high : 0,
    ...(cost.basis === 'per_person' || cost.basis === 'per_group' ? { basis: cost.basis } : {}),
    ...(typeof (cost as { note?: unknown }).note === 'string' && (cost as { note?: string }).note?.trim()
      ? { note: (cost as { note: string }).note.trim() }
      : {}),
  };
}

interface BudgetDraft {
  day_no: number;
  category: BudgetCategory;
  item: string;
  low: number;
  high: number;
  note?: string;
  count_basis: TripBasis;
  node_key: string;
}

/**
 * 编译行程（输入应已通过 `validateTrip` 且完成 `normalizeTrip`）。
 */
export function compileTrip(rawTrip: Trip, plan: TripPlanContext): CompileTripResult {
  const trip = normalizeTrip(rawTrip, plan);
  const issues: TripIssue[] = [];
  const travelers = plan.travelers && plan.travelers > 0 ? Math.floor(plan.travelers) : 1;
  // 实际行程天数（trip.days.length）是唯一真源；计划日期只作参考/起始日。
  const dayCount = trip.days.length;
  const dateTo = plan.date_from ? addDaysIso(plan.date_from, Math.max(0, dayCount - 1)) ?? plan.date_to : plan.date_to;

  /* ── 1. 地点解析（可信坐标，未提供则保持未定位） ───────────────────── */
  const resolved: Record<string, ResolvedPlace> = {};

  const resolveOne = (id: string, place: TripPlace): ResolvedPlace => {
    const originalName = place.name.trim();
    const explicitCoords = place.coords;
    const precision = explicitCoords ? explicitCoords.precision ?? 'exact' : undefined;
    const name = originalName || id;
    let city = place.city?.trim() || '';
    if (!city && place.type === 'city') city = name;
    const hasCoords =
      explicitCoords !== undefined &&
      typeof explicitCoords.lat === 'number' &&
      Number.isFinite(explicitCoords.lat) &&
      typeof explicitCoords.lng === 'number' &&
      Number.isFinite(explicitCoords.lng);
    return {
      id,
      name,
      originalName,
      type: place.type,
      legacyType: legacyPlaceType(place.type),
      city,
      matched: hasCoords,
      hasCoords,
      ...(hasCoords && explicitCoords
        ? {
            lat: explicitCoords.lat,
            lng: explicitCoords.lng,
            precision: precision ?? 'exact',
            ...(explicitCoords.source ? { source: explicitCoords.source } : {}),
          }
        : {}),
    };
  };

  for (const [id, place] of Object.entries(trip.places)) {
    resolved[id] = resolveOne(id, place);
  }

  const stayPlaceKey = (night: TripNight): string => night.hotel ?? night.area;

  /* ── 2. 逐日编译：steps → 段落 / 预算 / 视图日 ───────────────────── */
  const segments: Segment[] = [];
  const provenance: TripProvenance = { steps: {}, segments: {} };
  const transitDetails: Record<string, TransitDetail> = {};
  const budgetDrafts: BudgetDraft[] = [];
  let budgetSeq = 0;
  const nextBudgetId = (): string => {
    budgetSeq += 1;
    return `b${budgetSeq}`;
  };
  const pushBudget = (draft: BudgetDraft): void => {
    if (draft.low === 0 && draft.high === 0) return;
    budgetDrafts.push(draft);
  };
  const scale = (low: number, high: number, basis: TripBasis): { low: number; high: number } => {
    if (isPerPerson(basis, 'per_person')) {
      return { low: low * travelers, high: high * travelers };
    }
    return { low, high };
  };

  const ticketCharged = new Set<string>();
  const days: ItineraryDay[] = [];
  const mealsOut: Record<string, Meal> = {};
  const staysDraft: Array<{
    key: string;
    areaId: string;
    areaName: string;
    city: string;
    nights: number;
    hotelNames: string[];
    reasons: string[];
    prices: Array<{ low: number; high: number; basis: TripBasis }>;
    startDayNo: number;
  }> = [];
  let previousNightKey: string | null = null;

  // 新版显式 move.from 直接引用真实地点（如出发车站）；仅旧数据缺少 move.from 时
  // 才用计划出发地 + origin_coords 合成兼容占位，保证历史草稿路线不丢。
  const firstStepMove = trip.days[0]?.steps[0]?.move;
  const firstStepExplicitFrom =
    firstStepMove && typeof firstStepMove.from === 'string' && resolved[firstStepMove.from]
      ? firstStepMove.from
      : null;
  const needsOriginFallback = Boolean(firstStepMove) && firstStepExplicitFrom === null;
  let originResolved: ResolvedPlace | null = null;
  if (needsOriginFallback) {
    const originName = plan.origin || '出发地';
    const explicitOrigin = plan.origin_coords ? normalizeTripCoords(plan.origin_coords) : null;
    const hasCoords = explicitOrigin !== null;
    originResolved = {
      id: ORIGIN_PLACE_KEY,
      name: originName,
      originalName: originName,
      type: 'city',
      legacyType: 'city',
      city: originName,
      matched: hasCoords,
      hasCoords,
      ...(explicitOrigin
        ? {
            lat: explicitOrigin.lat,
            lng: explicitOrigin.lng,
            precision: explicitOrigin.precision ?? 'exact',
            ...(explicitOrigin.source ? { source: explicitOrigin.source } : {}),
          }
        : {}),
    };
    resolved[ORIGIN_PLACE_KEY] = originResolved;
  }

  for (let d = 0; d < trip.days.length; d += 1) {
    const day = trip.days[d];
    if (!day) continue;
    const dayNo = d + 1;
    const isLast = dayNo === dayCount;
    const placeKeys: string[] = [];
    const slotTexts: Record<TripSlot, string[]> = { morning: [], afternoon: [], evening: [] };
    const mealIds: string[] = [];
    const steps = day.steps;
    type TimelineDraft = {
      key: string;
      kind: DayTimelineItem['kind'];
      slot: NonNullable<DayTimelineItem['slot']>;
      ref: string;
      time?: string;
      seq: number;
    };
    const timelineDrafts: TimelineDraft[] = [];
    const seenPlaceKeys = new Set<string>();
    let timelineSeq = 0;

    let prevKey: string | null = dayNo === 1 ? (needsOriginFallback ? ORIGIN_PLACE_KEY : null) : previousNightKey;

    const addPlaceKey = (key: string): void => {
      if (!placeKeys.includes(key)) placeKeys.push(key);
    };

    /* 2a. 住宿落点预解析（当天最后需要一段到住地） */
    let nightPlaceKey: string | null = null;
    let stayNodeKey: string | null = null;
    let lastPlaceNodeKey: string | null = null;
    const nightInfo: TripNight | undefined = !isLast ? day.night : undefined;
    let areaPlace: TripPlace | undefined;
    if (nightInfo) {
      areaPlace = trip.places[nightInfo.area];
      nightPlaceKey = stayPlaceKey(nightInfo);
    }

    for (let s = 0; s < steps.length; s += 1) {
      const step = steps[s];
      if (!step) continue;
      const placeKey = step.place;
      const place = resolved[placeKey];
      if (!place) continue;
      const slot: TripSlot = step.slot ?? (s === 0 ? 'morning' : s === steps.length - 1 ? 'evening' : 'afternoon');
      addPlaceKey(placeKey);

      // 交通段（segment id 直接复用稳定 step id，手工编辑/记一笔/预算节点 key 都随之稳定）
      let stepSegmentId: string | null = null;
      const explicitFrom =
        step.move && typeof step.move.from === 'string' && resolved[step.move.from]
          ? step.move.from
          : null;
      const fromKey = explicitFrom ?? prevKey;
      if (step.move && fromKey && fromKey !== placeKey) {
        const from = resolved[fromKey];
        const move = step.move;
        const style = moveStyle(move);
        const segId = step.id;
        stepSegmentId = segId;
        provenance.segments[segId] = { day_no: dayNo, step_id: step.id };
        const cost = costOf(move.cost, 'per_person');
        const seg: Segment = {
          id: segId,
          day_no: dayNo,
          mode: style.mode,
          mode_label: style.label,
          from_key: fromKey,
          to_key: placeKey,
          how: move.how,
          ...(typeof move.duration_min === 'number' ? { duration: formatDuration(move.duration_min) } : {}),
          ...(move.cost && !(cost.low === 0 && cost.high === 0)
            ? {
                cost_text: `${cost.low === cost.high ? '' : '约 '}${formatRange(cost.low, cost.high)}${
                  isPerPerson(cost.basis, 'per_person') ? '/人' : '/组'
                }`,
              }
            : {}),
          ...(move.alert?.trim() ? { alert: move.alert.trim() } : {}),
        };
        segments.push(seg);
        timelineDrafts.push({
          key: `d${dayNo}-seg-${segId}`,
          kind: 'segment',
          slot,
          ref: `segment:${segId}`,
          ...(step.start_time ? { time: step.start_time } : {}),
          seq: timelineSeq++,
        });
        // 长途/公路段必须带班线或购票明细（v2 导入校验的硬约束）；无明细时给空 ref 占位，
        // 不编造线路与首末班时间。
        if (
          style.mode === 'air' ||
          style.mode === 'road' ||
          move.line ||
          move.first_last ||
          move.ticket_channel
        ) {
          const ref = `${dayNo}|${fromKey}>${placeKey}`;
          transitDetails[ref] = {
            ...transitDetails[ref],
            ref,
            ...(move.line ? { line: move.line } : {}),
            ...(move.first_last ? { first_last: move.first_last } : {}),
            ...(move.ticket_channel ? { ticket_channel: move.ticket_channel } : {}),
          };
        }
        if (move.cost && !(cost.low === 0 && cost.high === 0)) {
          const category = moveCategory(move, from, place);
          const scaled = scale(cost.low, cost.high, cost.basis);
          pushBudget({
            day_no: dayNo,
            category,
            item: `${style.label} ${from?.name ?? fromKey} → ${place.name}`,
            low: scaled.low,
            high: scaled.high,
            ...(move.cost.note?.trim() ? { note: move.cost.note.trim() } : {}),
            count_basis: cost.basis,
            node_key: `d${dayNo}-seg-${segId}`,
          });
        }
      }

      // 门票（同一地点只收一次，记在首次到访日）
      if (place.type !== 'hotel' && !ticketCharged.has(placeKey)) {
        const ticket = trip.places[placeKey]?.ticket;
        if (ticket) {
          ticketCharged.add(placeKey);
          const basis: TripBasis = ticket.basis ?? 'per_person';
          const c = costOf(ticket, 'per_person');
          if (!(c.low === 0 && c.high === 0)) {
            const scaled = scale(c.low, c.high, basis);
            const noteParts: string[] = [];
            if (ticket.note?.trim()) noteParts.push(ticket.note.trim());
            if (ticket.optional) noteParts.push('可选消费');
            pushBudget({
              day_no: dayNo,
              category: '门票',
              item: `${place.name}门票${ticket.optional ? '（可选）' : ''}`,
              low: scaled.low,
              high: scaled.high,
              ...(noteParts.length > 0 ? { note: noteParts.join('；') } : {}),
              count_basis: basis,
              node_key: `d${dayNo}-spot-${placeKey}`,
            });
          }
        }
      }

      // 时段正文：只有景区/餐饮这类「去了哪」需要点名的地点才补地点名；
      // 机场、车站、酒店、城市只是载体，补「（长水机场）」这类后缀只会让正文变吵。
      const nameMentioned = step.do.includes(place.name) || step.do.includes(place.originalName);
      const needsName = place.legacyType === 'spot';
      slotTexts[slot].push(!needsName || nameMentioned ? step.do : `${step.do}（${place.name}）`);
      provenance.steps[step.id] = { day_no: dayNo, index: s, place: placeKey, segment_id: stepSegmentId };
      const placeNodeKey = seenPlaceKeys.has(placeKey)
        ? `d${dayNo}-spot-${placeKey}-${step.id}`
        : `d${dayNo}-spot-${placeKey}`;
      lastPlaceNodeKey = placeNodeKey;
      seenPlaceKeys.add(placeKey);
      timelineDrafts.push({
        key: placeNodeKey,
        kind: 'place',
        slot,
        ref: `place:${placeKey}`,
        ...(step.start_time ? { time: step.start_time } : {}),
        seq: timelineSeq++,
      });
      prevKey = placeKey;
    }

    // 当天返回住地：若最后一步不是当晚住地 place，补一个隐式接驳步骤
    if (nightInfo && nightPlaceKey && nightInfo.area) {
      const nightResolved = resolved[nightPlaceKey];
      const lastKey: string | null = prevKey;
      if (nightResolved && lastKey !== nightPlaceKey) {
        const stayName = nightInfo.hotel
          ? resolved[nightInfo.hotel]?.name ?? nightResolved.name
          : areaPlace?.name ?? nightResolved.name;
        const segId = `__stay-${dayNo}`;
        provenance.segments[segId] = { day_no: dayNo, step_id: null };
        const seg: Segment = {
          id: segId,
          day_no: dayNo,
          mode: 'within',
          mode_label: '接驳',
          from_key: lastKey ?? nightPlaceKey,
          to_key: nightPlaceKey,
          how: nightInfo.hotel ? `前往${stayName}` : `返回${stayName}住宿`,
        };
        if (seg.from_key !== seg.to_key) {
          segments.push(seg);
          timelineDrafts.push({
            key: `d${dayNo}-seg-${segId}`,
            kind: 'segment',
            slot: 'evening',
            ref: `segment:${segId}`,
            seq: timelineSeq++,
          });
        }
        stayNodeKey = seenPlaceKeys.has(nightPlaceKey)
          ? `d${dayNo}-spot-${nightPlaceKey}-__stay-${dayNo}`
          : `d${dayNo}-spot-${nightPlaceKey}`;
        seenPlaceKeys.add(nightPlaceKey);
        timelineDrafts.push({
          key: stayNodeKey,
          kind: 'place',
          slot: 'evening',
          ref: `place:${nightPlaceKey}`,
          seq: timelineSeq++,
        });
        addPlaceKey(nightPlaceKey);
        slotTexts.evening.push(nightInfo.hotel ? `入住${stayName}` : `返回${stayName}住宿`);
      } else {
        stayNodeKey = lastPlaceNodeKey ?? `d${dayNo}-spot-${nightPlaceKey}`;
        addPlaceKey(nightPlaceKey);
      }
    }

    // 餐食
    if (day.meals) {
      for (const slot of MEAL_ORDER) {
        const meal = day.meals[slot];
        if (!meal) continue;
        const mealId = `m${dayNo}-${slot}`;
        mealsOut[mealId] = { id: mealId, day_no: dayNo, slot, text: meal.text };
        mealIds.push(mealId);
        timelineDrafts.push({
          key: `d${dayNo}-meal-${slot}`,
          kind: 'meal',
          slot,
          ref: `meal:${slot}`,
          ...(meal.start_time ? { time: meal.start_time } : {}),
          seq: timelineSeq++,
        });
        if (meal.cost) {
          const basis: TripBasis = meal.cost.basis ?? 'per_person';
          const c = costOf(meal.cost, 'per_person');
          const scaled = scale(c.low, c.high, basis);
          pushBudget({
            day_no: dayNo,
            category: '餐饮',
            item: `${MEAL_LABEL[slot]}：${truncate(meal.text, 20)}`,
            low: scaled.low,
            high: scaled.high,
            ...(meal.cost.note?.trim() ? { note: meal.cost.note.trim() } : {}),
            count_basis: basis,
            node_key: `d${dayNo}-meal-${slot}`,
          });
        }
      }
    }

    // 住宿预算 + 聚合草稿
    if (nightInfo && nightPlaceKey && nightInfo.area) {
      const stayKey: string = nightPlaceKey;
      const stayResolved = resolved[stayKey];
      const areaResolved = resolved[nightInfo.area];
      const stayName = nightInfo.hotel ? resolved[nightInfo.hotel]?.name ?? stayResolved?.name ?? stayKey : areaResolved?.name ?? stayResolved?.name ?? stayKey;
      const basis: TripBasis = nightInfo.cost.basis ?? 'per_group';
      const c = costOf(nightInfo.cost, 'per_group');
      const scaled = scale(c.low, c.high, basis);
      pushBudget({
        day_no: dayNo,
        category: '住宿',
        item: `住宿 · ${stayName}`,
        low: scaled.low,
        high: scaled.high,
        ...(nightInfo.note?.trim() ? { note: nightInfo.note.trim() } : {}),
        count_basis: basis,
        node_key: stayNodeKey ?? `d${dayNo}-spot-${stayKey}`,
      });

      const last = staysDraft[staysDraft.length - 1];
      const canMerge =
        last &&
        last.key === stayKey &&
        last.areaId === nightInfo.area &&
        last.startDayNo + last.nights === dayNo;
      const hotelName = nightInfo.hotel ? resolved[nightInfo.hotel]?.name : undefined;
      const areaName = areaResolved?.name ?? stayName;
      const city = areaResolved?.city || stayResolved?.city || plan.destinations[0] || '';
      const reason = [nightInfo.reason, nightInfo.note].filter((item): item is string => Boolean(item && item.trim())).join('；');
      if (canMerge && last) {
        last.nights += 1;
        if (hotelName && !last.hotelNames.includes(hotelName)) last.hotelNames.push(hotelName);
        if (reason && !last.reasons.includes(reason)) last.reasons.push(reason);
        last.prices.push({ low: c.low, high: c.high, basis });
      } else {
        staysDraft.push({
          key: stayKey,
          areaId: nightInfo.area,
          areaName,
          city,
          nights: 1,
          hotelNames: hotelName ? [hotelName] : [],
          reasons: reason ? [reason] : [],
          prices: [{ low: c.low, high: c.high, basis }],
          startDayNo: dayNo,
        });
      }
      previousNightKey = stayKey;
    } else if (isLast) {
      previousNightKey = null;
    }

    // 组装 v2 日
    const date = addDaysIso(plan.date_from, d);
    const title = day.title || `第 ${dayNo} 天`;
    const overviews = day.slot_overviews;
    const slotOrJoined = (slot: TripSlot): string => {
      const overview = overviews?.[slot];
      if (overview !== undefined) return overview;
      return slotTexts[slot].length > 0 ? slotTexts[slot].join('；') : '';
    };
    const slots: Record<DaySlotKey, string> = {
      morning: slotOrJoined('morning'),
      afternoon: slotOrJoined('afternoon'),
      evening: slotOrJoined('evening'),
    };
    const momentOf = (item: TimelineDraft): number => {
      if (item.time) {
        const minutes = minutesOfClock(item.time);
        if (minutes !== null) return minutes;
      }
      return TIMELINE_SLOT_ANCHORS[item.slot];
    };
    const orderedDrafts = [...timelineDrafts].sort((a, b) => momentOf(a) - momentOf(b) || a.seq - b.seq);
    const timeline: DayTimelineItem[] = [];
    const leadEmitted = new Set<string>();
    for (const item of orderedDrafts) {
      if (
        (item.slot === 'morning' || item.slot === 'afternoon' || item.slot === 'evening') &&
        !leadEmitted.has(item.slot) &&
        slots[item.slot].trim() !== ''
      ) {
        leadEmitted.add(item.slot);
        timeline.push({
          key: `d${dayNo}-slot-${item.slot}`,
          kind: 'slot',
          slot: item.slot,
          ref: `slot:${item.slot}`,
        });
      }
      timeline.push({
        key: item.key,
        kind: item.kind,
        slot: item.slot,
        ref: item.ref,
        ...(item.time ? { time: item.time } : {}),
      });
    }
    days.push({
      day_no: dayNo,
      ...(date ? { date } : {}),
      title,
      place_keys: placeKeys,
      slots,
      timeline,
      ...(mealIds.length > 0 ? { meal_ids: mealIds } : {}),
      ...(day.note ? { note: day.note } : {}),
    });
  }

  /* ── 3. 可选消费（extras）────────────────────────────────────────── */
  for (const extra of trip.extras ?? []) {
    const dayNo = Math.min(Math.max(extra.day ?? 1, 1), Math.max(dayCount, 1));
    const category: BudgetCategory = extra.category ?? '当地交通';
    pushBudget({
      day_no: dayNo,
      category: BUDGET_CATEGORY_ORDER.includes(category) ? category : '当地交通',
      item: extra.label,
      low: extra.low,
      high: extra.high,
      ...(extra.note ? { note: extra.note } : {}),
      count_basis: 'per_group',
      node_key: '',
    });
  }

  /* ── 4. 预算项与汇总 ─────────────────────────────────────────────── */
  const budgetItems: BudgetItem[] = budgetDrafts
    .map((draft) => ({
      id: nextBudgetId(),
      day_no: draft.day_no,
      category: draft.category,
      item: draft.item,
      low: draft.low,
      high: draft.high,
      ...(draft.note ? { note: draft.note } : {}),
      count_basis: draft.count_basis,
      ...(draft.node_key ? { node_key: draft.node_key } : {}),
    }))
    .sort((a, b) => a.day_no - b.day_no);
  const summary = summarizeBudget(budgetItems, travelers);
  const planMin = typeof plan.budget_min_yuan === 'number' && plan.budget_min_yuan > 0 ? plan.budget_min_yuan : null;
  const planMax = typeof plan.budget_max_yuan === 'number' && plan.budget_max_yuan > 0 ? plan.budget_max_yuan : null;
  const budget = buildBudgetCheck(summary, planMin, planMax);

  /* ── 5. 住宿卡片 / 阶段 ──────────────────────────────────────────── */
  const stays: StayCard[] = staysDraft.map((draft) => {
    const lows = draft.prices.map((p) => p.low);
    const highs = draft.prices.map((p) => p.high);
    const low = Math.min(...lows);
    const high = Math.max(...highs);
    const basis = draft.prices[0]?.basis ?? 'per_group';
    const unit = basis === 'per_person' ? '/人/晚' : '/晚';
    const priceRange = `约 ${formatRange(low, high)}${unit}`;
    return {
      city: draft.city,
      nights: draft.nights,
      area: draft.areaName,
      price_range: priceRange,
      ...(draft.reasons.length > 0 ? { reason: draft.reasons.join('；') } : {}),
      ...(draft.hotelNames.length > 0 ? { hotels: draft.hotelNames } : {}),
    };
  });

  const phases = derivePhasesFromStays(stays, dayCount);

  /* ── 6. 地点 / 口碑 / 补充信息 ───────────────────────────────────── */
  const placesOut: Place[] = [];
  const ratingsOut: Record<string, PlaceRating> = {};
  const placeInfosOut: Record<string, PlaceInfo> = {};
  const pushPlaceOut = (id: string, place: TripPlace): void => {
    const r = resolved[id];
    if (!r) return;
    const legacy: Place = {
      key: id,
      name: r.name,
      type: r.legacyType,
      place_type: r.type,
      geo_status: r.hasCoords ? (r.precision === 'approximate' ? 'approximate' : 'exact') : 'unresolved',
      ...(r.hasCoords ? { lat: r.lat, lng: r.lng, crs: 'gcj02' as const } : {}),
      ...(r.source ? { source: r.source } : {}),
      ...(place.address?.trim() ? { address: place.address.trim() } : {}),
      ...(place.open_note?.trim()
        ? { open_note: place.open_note.trim() }
        : r.type === 'station'
          ? { open_note: '车站' }
          : r.type === 'airport'
            ? { open_note: '机场' }
            : {}),
    };
    placesOut.push(legacy);

    const ticket = place.ticket;
    const rating = place.rating;
    if (rating || ticket) {
      const ticketParts: string[] = [];
      if (ticket && !(ticket.low === 0 && ticket.high === 0)) {
        ticketParts.push(
          `${ticket.low === ticket.high ? '' : '约 '}${formatRange(ticket.low, ticket.high)}${
            (ticket.basis ?? 'per_person') === 'per_person' ? '/人' : '/组'
          }${ticket.optional ? '（可选）' : ''}`,
        );
      }
      if (ticket?.note?.trim()) ticketParts.push(ticket.note.trim());
      ratingsOut[id] = {
        place_key: id,
        name: r.name,
        ...(rating?.verdict ? { verdict: rating.verdict } : {}),
        ...(rating?.duration?.trim() ? { duration: rating.duration.trim() } : {}),
        ...(rating?.evidence?.trim() ? { evidence: rating.evidence.trim() } : {}),
        ...(rating?.risk?.trim() ? { risk_flag: rating.risk.trim() } : {}),
        ...(ticketParts.length > 0 ? { ticket: ticketParts.join('；') } : {}),
      };
    }

    const tips = place.tips;
    const descParts: string[] = [];
    if (tips?.note?.trim()) descParts.push(tips.note.trim());
    if (tips?.getting_there?.trim()) descParts.push(`怎么到：${tips.getting_there.trim()}`);
    const ticketNoteParts: string[] = [];
    if (ticket?.note?.trim()) ticketNoteParts.push(ticket.note.trim());
    if (ticket && ticket.low > 0) {
      ticketNoteParts.push(
        `门票约 ${formatRange(ticket.low, ticket.high)}${(ticket.basis ?? 'per_person') === 'per_person' ? '/人' : '/组'}`,
      );
    }
    const info: PlaceInfo = {};
    if (descParts.length > 0) info.desc = descParts.join('；');
    if (tips?.food?.trim()) info.food = tips.food.trim();
    if (tips?.dress?.trim()) info.dress_note = tips.dress.trim();
    if (ticketNoteParts.length > 0) info.ticket_note = ticketNoteParts.join('；');
    if (Object.keys(info).length > 0) placeInfosOut[id] = info;
  };

  if (originResolved) {
    const originPlace: TripPlace = { name: originResolved.name, type: 'city', city: originResolved.city };
    pushPlaceOut(ORIGIN_PLACE_KEY, originPlace);
  }
  for (const [id, place] of Object.entries(trip.places)) {
    pushPlaceOut(id, place);
  }

  /* ── 7. 总览 / KPI / 路线条 / 提醒 ──────────────────────────────── */
  const phaseLabels = staysDraft.map((draft) => draft.areaName || draft.city).filter((v, i, arr) => v && arr.indexOf(v) === i);
  const decisions = (trip.summary && trip.summary.length > 0 ? trip.summary : []).slice(0, 6);
  if (decisions.length === 0 && stays.length > 0) {
    // 预算判断统一放在「预算估算」KPI 的 hint 中，不再重复写入总览决策。
    decisions.push(stays.map((stay) => `${stay.area ?? stay.city}住 ${stay.nights} 晚`).join('，'));
  }
  const kpis: OverviewKpi[] = [
    {
      label: '行程天数',
      value: `${dayCount} 天 ${Math.max(0, dayCount - 1)} 晚`,
      ...(plan.date_from && dateTo ? { hint: `${plan.date_from} 至 ${dateTo}` } : {}),
    },
    { label: '出行人数', value: `${travelers} 人` },
    {
      label: '预算估算',
      value: summary.low === summary.high ? formatYuan(summary.low) : `${formatYuan(summary.low)}–${formatYuan(summary.high)}`,
      hint: budget.message,
    },
  ];
  if (phaseLabels.length > 0) {
    kpis.push({
      label: '核心区域',
      value: phaseLabels.join(' + '),
      hint: phases.map((phase) => phase.name).join('，'),
    });
  }
  const route: OverviewRouteNode[] = [{ name: plan.origin || '出发地', kind: routeKind('origin') }];
  for (const stay of stays) {
    const name = stay.area ?? stay.city;
    const last = route[route.length - 1];
    if (name && (!last || last.name !== name)) route.push({ name, kind: routeKind('city') });
  }
  route.push({ name: plan.origin || '出发地', kind: routeKind('home') });

  const reminders: Reminder[] = (trip.reminders ?? []).map((item) => ({
    category: item.category,
    content: item.text,
  }));

  /* ── 8. meta & 视图 ─────────────────────────────────────────────── */
  const meta: TripMeta = {
    travelers,
    origin: plan.origin,
    destinations: plan.destinations,
    date_from: plan.date_from ?? '',
    date_to: dateTo ?? '',
    days: dayCount,
    nights: Math.max(0, dayCount - 1),
  };
  const view: TripData = {
    contract_version: CONTRACT_VERSION,
    renderer_version: RENDERER_VERSION,
    title: trip.title || plan.title,
    meta,
    overview: { kpis, route, decisions },
    stays,
    reminders,
    days,
    places: placesOut,
    place_infos: placeInfosOut,
    ratings: ratingsOut,
    meals: mealsOut,
    segments,
    transit_details: transitDetails,
    budget_items: budgetItems,
  };

  /* ── 9. 未解析/近似坐标提醒（不阻塞；只提醒日程实际引用的地点） ────── */
  const referencedOut = new Set<string>();
  for (const day of days) {
    for (const key of day.place_keys) referencedOut.add(key);
    for (const item of day.timeline ?? []) {
      if (item.ref.startsWith('place:')) referencedOut.add(item.ref.slice('place:'.length));
    }
  }
  for (const segment of segments) {
    referencedOut.add(segment.from_key);
    referencedOut.add(segment.to_key);
  }
  for (const [id, r] of Object.entries(resolved)) {
    if (id === ORIGIN_PLACE_KEY || !referencedOut.has(id)) continue;
    if (!r.hasCoords) {
      issues.push({
        severity: 'warn',
        code: 'TRIP_PLACE_UNRESOLVED',
        path: `places.${id}.name`,
        message: `地点「${r.originalName}」未解析坐标：保留名称，可在后续版本补全或重新定位`,
      });
    } else if (r.precision === 'approximate') {
      issues.push({
        severity: 'warn',
        code: 'TRIP_PLACE_APPROXIMATE',
        path: `places.${id}`,
        message: `地点「${r.name}」仅有行政区近似坐标，可补全精确位置`,
      });
    }
  }

  return { trip, view, phases, stays, budget, summary, issues, places: resolved, provenance };
}

/**
 * 由住宿分站卡（编译产物，已按连续住处聚合）直接推导阶段：
 * 阶段名与晚数和 stays 卡片一一对应，不再扫描 segments 猜基地。
 */
export function derivePhasesFromStays(stays: readonly StayCard[], dayCount: number): Phase[] {
  const phases: Phase[] = [];
  let cursor = 1;
  for (let i = 0; i < stays.length; i += 1) {
    const stay = stays[i];
    if (!stay) continue;
    const nights = Math.max(1, Math.floor(stay.nights) || 1);
    const start = cursor;
    const end = Math.min(dayCount, start + nights);
    const label = stay.area || stay.city || `第 ${i + 1} 段`;
    phases.push({
      id: `phase-${i + 1}`,
      name: `${label} ${nights} 晚`,
      ...(stay.city ? { city: stay.city } : {}),
      start_day_no: start,
      end_day_no: end,
      nights,
      source: 'auto_derived',
    });
    cursor = start + nights;
  }
  return phases;
}

function buildBudgetCheck(summary: BudgetSummary, planMin: number | null, planMax: number | null): TripBudgetCheck {
  const low = summary.low;
  const high = summary.high;
  if (planMax === null) {
    return {
      status: 'unset',
      plan_min: planMin,
      plan_max: null,
      over_by: 0,
      message: `预计花费 ${formatRange(low, high)}（计划未设置预算上限）`,
    };
  }
  if (low > planMax) {
    return {
      status: 'over',
      plan_min: planMin,
      plan_max: planMax,
      over_by: low - planMax,
      message: `超出计划预算上限 ${formatYuan(planMax)}：节俭估算 ${formatYuan(low)}，超出 ${formatYuan(low - planMax)}`,
    };
  }
  if (high > planMax) {
    return {
      status: 'partial',
      plan_min: planMin,
      plan_max: planMax,
      over_by: high - planMax,
      message: `节俭估算 ${formatYuan(low)} 在计划内，舒适估算 ${formatYuan(high)} 超出上限 ${formatYuan(planMax)}（超出 ${formatYuan(high - planMax)}）`,
    };
  }
  const rangeText = planMin !== null ? `${formatYuan(planMin)}–${formatYuan(planMax)}` : `上限 ${formatYuan(planMax)}`;
  return {
    status: 'within',
    plan_min: planMin,
    plan_max: planMax,
    over_by: 0,
    message: `预计花费 ${formatRange(low, high)}，在计划预算 ${rangeText} 内`,
  };
}

export { formatRange };
