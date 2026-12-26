/**
 * 分享响应 DTO —— **白名单构造器**（分享接口的物理隔离）。
 *
 * 【为什么要白名单构造】
 * 分享页是**匿名**访问面：任何一次「顺手 `...spread` 业务对象」都会把
 * 记账域数据（账单、结算、份额、付款人、票据、联系方式）泄漏给访客。
 * 因此本文件**逐字段挑选**并**重新组装**，绝不 `...spread` 任何业务对象。
 *
 * 【字段集恰好是四个顶层键】
 * `Object.keys(dto).sort` ⊆ `['budget_items', 'itinerary', 'plan_public', 'public_meta']`
 *
 * 【自动化断言】（测试：share-dto.test.ts）
 * - 分享接口零账单字段-1 顶层字段集；
 * - 分享接口零账单字段-2 递归键扫描（禁键：`expenses?` `settlements?` `transfers?` `balances?` `shares`
 * `paid` `due` `net` `payer` `receipts?` `contacts?` `emails?` `phones?`）；
 * - 分享接口零账单字段-3 成员姓名扫描（`show_members=false` 时不得出现任何成员 display_name）；
 * - 分享接口零账单字段-4 票据路径扫描（不得出现 `/uploads/`、`/receipts/`）。
 */
import { CONTRACT_VERSION, RENDERER_VERSION, sanitizeHttpUrl } from '@tripatlas/core';
import type {
  BudgetItem,
  DayTimelineItem,
  ItineraryDay,
  Meal,
  Phase,
  Place,
  PlaceInfo,
  PlaceRating,
  Segment,
  TransitDetail,
  TripMeta,
  TripOverview,
} from '@tripatlas/core';

/** 行程域的住宿分站卡（共享包类型名为 `StayCard`，分享 DTO 里称 `Stay`）。 */
export interface PublicStay {
  city: string;
  nights: number;
  area?: string;
  price_range?: string;
  reason?: string;
  hotels?: string[];
}

/** 分享响应 —— **唯一允许的响应形状**。 */
export interface PublicPlanDTO {
  plan_public: {
    title: string;
    subtitle: string;
    meta: {
      headcount: number;
      origin: string;
      destinations: string[];
      start_date?: string;
      end_date?: string;
      days: number;
      nights: number;
    };
    /** 仅当 `show_members = true` 时出现，且只含昵称（无 id / 无联系方式 / 无财务）。 */
    members?: { display_name: string }[];
  };
  itinerary: {
    contract_version: string;
    renderer_version: string;
    title: string;
    meta: TripMeta;
    overview: TripOverview;
    stays: PublicStay[];
    reminders: { category: string; content: string }[];
    days: ItineraryDay[];
    places: Place[];
    place_infos: Record<string, PlaceInfo>;
    ratings: Record<string, PlaceRating>;
    meals: Record<string, Meal>;
    segments: Segment[];
    transit_details: Record<string, TransitDetail>;
    phases: Phase[];
  };
  /** 仅当 `include_budget = true`；否则该键**整个不存在**。 */
  budget_items?: BudgetItem[];
  public_meta: {
    share_id: string;
    generated_at: string;
    includes_budget: boolean;
    show_members: boolean;
    include_notes: boolean;
    /** 分享页是否显示地图（链接级开关；`false` 时不渲染地图容器）。 */
    show_map: boolean;
    renderer_version: string;
    contract_version: string;
    read_only: true;
  };
}

/** DTO 构造入参。 */
export interface BuildPublicPlanDTOInput {
  /** 分享链接 id。 */
  shareId: string;
  /** 链接配置。 */
  includeBudget: boolean;
  showMembers: boolean;
  includeNotes: boolean;
  /** 分享页是否显示地图（链接级开关，缺省 true）。 */
  showMap?: boolean;
  /** 生成时间。 */
  generatedAt: string;
  /** 计划投影（来自 `plans` 表，不含成员表）。 */
  plan: {
    name: string;
    subtitle: string | null;
    origin: string | null;
    destinations: string[];
    headcount: number | null;
    start_date: string | null;
    end_date: string | null;
    days: number | null;
    publicRoster: string[];
  };
  /** 行程数据（来自 `itinerary_versions.data_json`）。 */
  itinerary: {
    data: Record<string, unknown>;
    phases: Phase[];
    contractVersion: string;
    rendererVersion: string;
  } | null;
}

/* ── 基础取值工具（全部是「白名单」的第一道闸）──────────────────────────── */

/** 取字符串。 */
function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

/** 取非负整数。 */
function num(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** 取字符串数组。 */
function strArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

/** 取对象。 */
function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** 取数组。 */
function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/* ── 逐字段白名单挑选器 ─────────────────────────────────────────────────── */

/** 挑选行程 meta。 */
function pickMeta(value: unknown): TripMeta {
  const meta = obj(value);
  return {
    travelers: num(meta['travelers'], 1),
    origin: str(meta['origin']),
    destinations: strArray(meta['destinations']),
    date_from: str(meta['date_from']),
    date_to: str(meta['date_to']),
    days: num(meta['days'], 0),
    nights: num(meta['nights'], 0),
  };
}

/** 挑选总览（不含预算时剔除「预算估算」KPI）。 */
function pickOverview(value: unknown, includeBudget: boolean): TripOverview {
  const overview = obj(value);
  const kpis = arr(overview['kpis'])
    .filter((raw) => includeBudget || str(obj(raw)['label']) !== '预算估算')
    .map((raw): TripOverview['kpis'][number] => {
      const kpi = obj(raw);
      const picked: TripOverview['kpis'][number] = { label: str(kpi['label']), value: str(kpi['value']) };
      if (typeof kpi['hint'] === 'string') picked.hint = kpi['hint'];
      return picked;
    });
  const route = arr(overview['route']).map((raw): TripOverview['route'][number] => {
    const node = obj(raw);
    return { name: str(node['name']), kind: str(node['kind'], 'origin') as TripOverview['route'][number]['kind'] };
  });
  return {
    kpis,
    route,
    decisions: strArray(overview['decisions']),
  };
}

/** 挑选住宿分站卡（不含预算时剔除由住宿成本汇总出的参考价）。 */
function pickStays(value: unknown, includeBudget: boolean): PublicStay[] {
  return arr(value).map((raw) => {
    const stay = obj(raw);
    const picked: PublicStay = { city: str(stay['city']), nights: num(stay['nights'], 0) };
    if (typeof stay['area'] === 'string') picked.area = stay['area'];
    if (includeBudget && typeof stay['price_range'] === 'string') picked.price_range = stay['price_range'];
    if (typeof stay['reason'] === 'string') picked.reason = stay['reason'];
    if (Array.isArray(stay['hotels'])) picked.hotels = strArray(stay['hotels']);
    return picked;
  });
}

/** 挑选特别提醒。 */
function pickReminders(value: unknown): PublicPlanDTO['itinerary']['reminders'] {
  return arr(value).map((raw) => {
    const reminder = obj(raw);
    return { category: str(reminder['category']), content: str(reminder['content']) };
  });
}

/** 挑选当天时间轴（渲染器展开日卡正文的唯一依据；只含展示所需引用字段）。 */
function pickTimeline(value: unknown): DayTimelineItem[] {
  const slotValues = ['breakfast', 'morning', 'lunch', 'afternoon', 'dinner', 'evening'];
  return arr(value).map((raw) => {
    const item = obj(raw);
    const rawKind = str(item['kind'], 'slot');
    const kind: DayTimelineItem['kind'] =
      rawKind === 'meal' || rawKind === 'segment' || rawKind === 'place' ? rawKind : 'slot';
    const picked: DayTimelineItem = {
      key: str(item['key']),
      kind,
      ref: str(item['ref']),
    };
    if (typeof item['slot'] === 'string' && slotValues.includes(item['slot'])) {
      picked.slot = item['slot'] as NonNullable<DayTimelineItem['slot']>;
    }
    if (typeof item['time'] === 'string') picked.time = item['time'];
    return picked;
  });
}

/** 挑选行程日。 */
function pickDays(value: unknown, includeNotes: boolean): ItineraryDay[] {
  return arr(value).map((raw) => {
    const day = obj(raw);
    const slots = obj(day['slots']);
    const picked: ItineraryDay = {
      day_no: num(day['day_no'], 0),
      title: str(day['title']),
      place_keys: strArray(day['place_keys']),
      slots: {
        morning: str(slots['morning']),
        afternoon: str(slots['afternoon']),
        evening: str(slots['evening']),
      },
    };
    if (typeof day['date'] === 'string') picked.date = day['date'];
    if (includeNotes && typeof day['note'] === 'string') picked.note = day['note'];
    if (Array.isArray(day['meal_ids'])) picked.meal_ids = strArray(day['meal_ids']);
    if (Array.isArray(day['timeline'])) picked.timeline = pickTimeline(day['timeline']);
    return picked;
  });
}

/** 挑选地点。 */
function pickPlaces(value: unknown): Place[] {
  return arr(value).map((raw) => {
    const place = obj(raw);
    const picked: Place = { key: str(place['key']), name: str(place['name']), type: str(place['type'], 'spot') as Place['type'] };
    if (typeof place['lat'] === 'number') picked.lat = place['lat'];
    if (typeof place['lng'] === 'number') picked.lng = place['lng'];
    if (place['crs'] === 'gcj02' || place['crs'] === 'wgs84' || place['crs'] === 'unknown') {
      picked.crs = place['crs'];
    }
    if (typeof place['address'] === 'string') picked.address = place['address'];
    if (typeof place['open_note'] === 'string') picked.open_note = place['open_note'];
    return picked;
  });
}

/** 去掉编译器拼进门票说明里的价格句（保留「需预约/开放说明」等非价格内容）。 */
function stripTicketPriceNote(ticketNote: string): string {
  if (ticketNote === '') return '';
  return ticketNote
    .split('；')
    .map((part) => part.trim())
    .filter((part) => part !== '' && !/^门票约\s/.test(part))
    .join('；');
}

/** 挑选地点补充信息（不含预算时剔除自动拼接的门票价格句）。 */
function pickPlaceInfos(value: unknown, includeBudget: boolean): Record<string, PlaceInfo> {
  const out: Record<string, PlaceInfo> = {};
  for (const [key, raw] of Object.entries(obj(value))) {
    const info = obj(raw);
    const picked: PlaceInfo = {};
    if (typeof info['desc'] === 'string') picked.desc = info['desc'];
    if (typeof info['food'] === 'string') picked.food = info['food'];
    const guideUrl = sanitizeHttpUrl(info['guide_url']);
    if (guideUrl) picked.guide_url = guideUrl;
    if (typeof info['ticket_note'] === 'string') {
      const note = includeBudget ? info['ticket_note'] : stripTicketPriceNote(info['ticket_note']);
      if (note !== '') picked.ticket_note = note;
    }
    if (typeof info['dress_note'] === 'string') picked.dress_note = info['dress_note'];
    out[key] = picked;
  }
  return out;
}

/** 挑选口碑与取舍（不含预算时剔除门票价格字段）。 */
function pickRatings(value: unknown, includeBudget: boolean): Record<string, PlaceRating> {
  const out: Record<string, PlaceRating> = {};
  for (const [key, raw] of Object.entries(obj(value))) {
    const rating = obj(raw);
    const picked: PlaceRating = { place_key: str(rating['place_key'], key) };
    if (typeof rating['name'] === 'string') picked.name = rating['name'];
    if (typeof rating['score'] === 'string') picked.score = rating['score'];
    if (typeof rating['platform'] === 'string') picked.platform = rating['platform'];
    if (includeBudget && typeof rating['ticket'] === 'string') picked.ticket = rating['ticket'];
    if (typeof rating['duration'] === 'string') picked.duration = rating['duration'];
    if (typeof rating['verdict'] === 'string') picked.verdict = rating['verdict'] as PlaceRating['verdict'];
    if (typeof rating['evidence'] === 'string') picked.evidence = rating['evidence'];
    if (typeof rating['risk_flag'] === 'string') picked.risk_flag = rating['risk_flag'];
    out[key] = picked;
  }
  return out;
}

/** 挑选餐食。 */
function pickMeals(value: unknown): Record<string, Meal> {
  const out: Record<string, Meal> = {};
  for (const [key, raw] of Object.entries(obj(value))) {
    const meal = obj(raw);
    out[key] = {
      id: str(meal['id'], key),
      day_no: num(meal['day_no'], 0),
      slot: str(meal['slot'], 'breakfast') as Meal['slot'],
      text: str(meal['text']),
    };
  }
  return out;
}

/** 挑选交通段（不含预算时剔除交通费用标签）。 */
function pickSegments(value: unknown, includeBudget: boolean): Segment[] {
  return arr(value).map((raw) => {
    const segment = obj(raw);
    const picked: Segment = {
      id: str(segment['id']),
      day_no: num(segment['day_no'], 0),
      mode: str(segment['mode'], 'road') as Segment['mode'],
      from_key: str(segment['from_key']),
      to_key: str(segment['to_key']),
    };
    if (typeof segment['how'] === 'string') picked.how = segment['how'];
    if (typeof segment['duration'] === 'string') picked.duration = segment['duration'];
    if (includeBudget && typeof segment['cost_text'] === 'string') picked.cost_text = segment['cost_text'];
    if (typeof segment['alert'] === 'string') picked.alert = segment['alert'];
    return picked;
  });
}

/** 挑选公交/班线明细。 */
function pickTransitDetails(value: unknown): Record<string, TransitDetail> {
  const out: Record<string, TransitDetail> = {};
  for (const [key, raw] of Object.entries(obj(value))) {
    const detail = obj(raw);
    const picked: TransitDetail = { ref: str(detail['ref'], key) };
    if (typeof detail['line'] === 'string') picked.line = detail['line'];
    if (typeof detail['first_last'] === 'string') picked.first_last = detail['first_last'];
    if (typeof detail['ticket_channel'] === 'string') picked.ticket_channel = detail['ticket_channel'];
    out[key] = picked;
  }
  return out;
}

/**
 * 挑选预算估算项（行程域，**不是**实际支出）。
 *
 * `includeNotes=false` 时**不产出** `note` 键（不留空串占位）——
 * Web 端直接渲染本 DTO，`days[].note` 与 `budget_items[].note` 都必须剥离，
 * 否则备注会随公开分享泄漏。
 */
function pickBudgetItems(value: unknown, includeNotes: boolean): BudgetItem[] {
  return arr(value).map((raw) => {
    const item = obj(raw);
    const picked: BudgetItem = {
      id: str(item['id']),
      day_no: num(item['day_no'], 0),
      category: str(item['category'], '其他') as BudgetItem['category'],
      item: str(item['item']),
      low: num(item['low'], 0),
      high: num(item['high'], 0),
    };
    if (includeNotes && typeof item['note'] === 'string') picked.note = item['note'];
    if (typeof item['count_basis'] === 'string') picked.count_basis = item['count_basis'] as BudgetItem['count_basis'];
    if (typeof item['node_key'] === 'string') picked.node_key = item['node_key'];
    return picked;
  });
}

/** 挑选阶段（不含预算时剔除阶段预算合计）。 */
function pickPhases(value: unknown, includeBudget: boolean): Phase[] {
  return arr(value).map((raw) => {
    const phase = obj(raw);
    const picked: Phase = {
      id: str(phase['id']),
      name: str(phase['name']),
      start_day_no: num(phase['start_day_no'], 0),
      end_day_no: num(phase['end_day_no'], 0),
      source: str(phase['source'], 'auto_derived') as Phase['source'],
    };
    if (typeof phase['city'] === 'string') picked.city = phase['city'];
    if (typeof phase['nights'] === 'number') picked.nights = phase['nights'];
    if (includeBudget && typeof phase['budget_total_low'] === 'number') {
      picked.budget_total_low = phase['budget_total_low'];
    }
    if (includeBudget && typeof phase['budget_total_high'] === 'number') {
      picked.budget_total_high = phase['budget_total_high'];
    }
    return picked;
  });
}

/**
 * 构造分享响应 DTO（白名单构造）。
 *
 * @param input 构造入参。
 * @returns `PublicPlanDTO`。
 */
export function buildPublicPlanDTO(input: BuildPublicPlanDTOInput): PublicPlanDTO {
  const data = input.itinerary?.data ?? {};
  const includeNotes = input.includeNotes;

  const includeBudget = input.includeBudget;
  const itinerary: PublicPlanDTO['itinerary'] = {
    contract_version: str(data['contract_version'], input.itinerary?.contractVersion ?? CONTRACT_VERSION),
    renderer_version: str(data['renderer_version'], input.itinerary?.rendererVersion ?? RENDERER_VERSION),
    title: str(data['title'], input.plan.name),
    meta: pickMeta(data['meta']),
    overview: pickOverview(data['overview'], includeBudget),
    stays: pickStays(data['stays'], includeBudget),
    reminders: includeNotes ? pickReminders(data['reminders']) : [],
    days: pickDays(data['days'], includeNotes),
    places: pickPlaces(data['places']),
    place_infos: pickPlaceInfos(data['place_infos'], includeBudget),
    ratings: pickRatings(data['ratings'], includeBudget),
    meals: pickMeals(data['meals']),
    segments: pickSegments(data['segments'], includeBudget),
    transit_details: pickTransitDetails(data['transit_details']),
    phases: pickPhases(input.itinerary?.phases ?? [], includeBudget),
  };

  const planPublic: PublicPlanDTO['plan_public'] = {
    title: str(data['title'], input.plan.name),
    subtitle: input.plan.subtitle ?? '',
    meta: {
      headcount: input.plan.headcount ?? itinerary.meta.travelers ?? 0,
      origin: input.plan.origin ?? itinerary.meta.origin,
      destinations: input.plan.destinations.length > 0 ? input.plan.destinations : itinerary.meta.destinations,
      days: input.plan.days ?? itinerary.meta.days,
      nights: itinerary.meta.nights,
    },
  };
  if (input.plan.start_date) planPublic.meta.start_date = input.plan.start_date;
  if (input.plan.end_date) planPublic.meta.end_date = input.plan.end_date;

  // 成员名单：**仅**在 show_members = true 时出现，且只含昵称。
  if (input.showMembers) {
    planPublic.members = input.plan.publicRoster.map((displayName) => ({ display_name: displayName }));
  }

  const dto: PublicPlanDTO = {
    plan_public: planPublic,
    itinerary,
    public_meta: {
      share_id: input.shareId,
      generated_at: input.generatedAt,
      includes_budget: input.includeBudget,
      show_members: input.showMembers,
      include_notes: includeNotes,
      show_map: input.showMap ?? true,
      renderer_version: itinerary.renderer_version,
      contract_version: itinerary.contract_version,
      read_only: true,
    },
  };

  // 预算估算：仅当 include_budget = true；否则该键**整个不存在**，且上面已剔除预算派生字段。
  if (includeBudget) {
    dto.budget_items = pickBudgetItems(data['budget_items'], includeNotes);
  }

  return dto;
}
