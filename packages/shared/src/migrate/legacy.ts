/**
 * 旧格式（参考样例的 8 个 JS 对象）→ 新契约 `TripData` 的迁移器。
 * ---------------------------------------------------------------
 * 【范围】**只迁行程域，不迁账单**（上传 HTML 与 App 数据的双向同步（谁是真源））：旧格式里根本没有账单，
 * 迁移结果也绝不会写进 `Expense` / `Member` / `ShareLink`。
 *
 * 【字段映射规则（逐条可对拍）】
 *
 * | 旧对象 | 旧字段 | 新字段 | 规则 |
 * |---|---|---|---|
 * | `P` | `n` / `lat` / `lng` / `t` | `places[].name/lat/lng/type` | `t` 必须是地点类型枚举；非法 → `spot` + issue |
 * | `INFO` | `d` / `f` / `u` | `place_infos[].desc/food/guide_url` | 逐键 1:1 |
 * | `RATE` | `s`/`p`/`f`/`t`/`g`/`d` | `ratings[].score/platform/ticket/duration/verdict/evidence` | `g` 必须是三值枚举；非法 → 丢弃 + issue |
 * | `RATE` | 无对应地点的 key | 保留在 `ratings` | **不**自动造地点 → 由导入器记 `XREF_ORPHAN_RATING`（L2） |
 * | `MEALS` | `[].lab` / `[].x` | `meals[].slot` / `meals[].text` | 早/午/晚 → breakfast/lunch/dinner；id = `m-d{day}-{slot}` |
 * | `DAYINFO` | `t` | `days[].title` | 同时解析出 `M/D` 与农历/节日注记 → `days[].date` |
 * | `DAYINFO` | `p` | `days[].place_keys` | 顺序保留 |
 * | `DAYINFO` | `s[0..2]` | `days[].slots.morning/afternoon/evening` | 三段一一对应 |
 * | `DAYINFO` | `f` | `days[].note` | 旧格式的"当天餐食概览"落到 行程日 ItineraryDay 的自由文本备注位，保证信息不丢 |
 * | `S` | `d`/`t`/`a`/`b`/`m`/`v`/`dur`/`cost`/`cny` | `segments[].day_no/mode/from_key/to_key/name/how/duration/cost_text/alert` | `t` 必须是交通方式枚举；非法 → `city` + issue |
 * | `TRANSIT` | key + `ln`/`tm`/`tk` | `transit_details[ref].line/first_last/ticket_channel` | key 形如 `{day}|{from}>{to}`，即 公交/班线明细 TransitDetail 的 `ref` |
 * | `COST` | `d`/`t`/`item`/`low`/`high`/`note` | `budget_items[].day_no/category/item/low/high/note` | `t` 必须是预算类别枚举；`count_basis` 按 默认推断 |
 *
 * 【预算口径】
 * 旧格式 `COST.low/high` 已经是**团队合计**（城际交通等已含 ×人数，住宿为整间价），
 * 因此迁移后**不得**再乘人数 —— `count_basis` 仅记录原始计价口径，
 * 汇总阶段一律直接求和（见 `@tripatlas/shared/budget`）。
 */

import type {
  BudgetCategory,
  BudgetItem,
  ItineraryDay,
  Meal,
  MealSlot,
  Place,
  PlaceInfo,
  PlaceRating,
  Segment,
  SegmentMode,
  TransitDetail,
  TripData,
} from '../types/index.js';
import {
  DEFAULT_COUNT_BASIS,
  isBudgetCategory,
  isPlaceType,
  isSegmentMode,
  isVerdict,
} from '../constants/enums.js';
import { CONTRACT_VERSION, RENDERER_VERSION } from '../contract/version.js';
import { deriveStayBases, deriveOriginCity } from '../phase/bases.js';
import { summarizeBudget } from '../budget/index.js';
import { perPerson } from '../money/index.js';

/* ── 旧格式结构 ──────────────────────────────────────────── */

/** 旧 `P`：地点字典。 */
export interface LegacyPlace {
  /** 名称。 */
  n: string;
  /** 纬度。 */
  lat?: number;
  /** 经度。 */
  lng?: number;
  /** 地点类型。 */
  t: string;
}

/** 旧 `INFO`：地点补充。 */
export interface LegacyInfo {
  /** 描述。 */
  d?: string;
  /** 吃什么。 */
  f?: string;
  /** 攻略链接。 */
  u?: string;
}

/** 旧 `RATE`：口碑取舍。 */
export interface LegacyRating {
  /** 名称（仅出现在没有对应地点的条目上）。 */
  n?: string;
  /** 评分区间。 */
  s?: string;
  /** 平台与点评量。 */
  p?: string;
  /** 门票。 */
  f?: string;
  /** 建议时长。 */
  t?: string;
  /** 取舍判断。 */
  g?: string;
  /** 口碑依据。 */
  d?: string;
}

/** 旧 `MEALS` 单项。 */
export interface LegacyMealEntry {
  /** 餐次标签（早餐/午餐/晚餐）。 */
  lab: string;
  /** 餐食内容。 */
  x: string;
}

/** 旧 `DAYINFO`：每日安排。 */
export interface LegacyDay {
  /** 日期标题。 */
  t: string;
  /** 地点 key 数组。 */
  p: string[];
  /** 当天餐食概览。 */
  f?: string;
  /** 三段安排（上午/下午/晚上）。 */
  s: string[];
}

/** 旧 `S`：交通段。 */
export interface LegacySegment {
  /** 第几天。 */
  d: number;
  /** 交通方式。 */
  t: string;
  /** 起点 key。 */
  a: string;
  /** 终点 key。 */
  b: string;
  /** 路段名。 */
  m: string;
  /** 怎么坐。 */
  v?: string;
  /** 耗时。 */
  dur?: string;
  /** 费用。 */
  cost?: string;
  /** 特别提醒。 */
  cny?: string;
}

/** 旧 `TRANSIT`：公交/班线明细。 */
export interface LegacyTransit {
  /** 线路/班次。 */
  ln?: string;
  /** 首末班。 */
  tm?: string;
  /** 购票渠道。 */
  tk?: string;
}

/** 旧 `COST`：预算估算项。 */
export interface LegacyCost {
  /** 第几天。 */
  d: number;
  /** 类别。 */
  t: string;
  /** 项目名。 */
  item: string;
  /** 节俭价。 */
  low: number;
  /** 舒适价。 */
  high: number;
  /** 说明。 */
  note?: string;
}

/** 旧格式数据包（8 个对象 + 可选的来源元信息）。 */
export interface LegacyBundle {
  /** 来源元信息（标题、出行人数、年份等，存放在旧 HTML 的非对象区域）。 */
  _source?: { source_file?: string; title?: string; travelers?: number; year?: number; note?: string };
  /** 地点字典。 */
  P: Record<string, LegacyPlace>;
  /** 地点补充。 */
  INFO: Record<string, LegacyInfo>;
  /** 口碑取舍。 */
  RATE: Record<string, LegacyRating>;
  /** 每日餐食。 */
  MEALS: Record<string, LegacyMealEntry[]>;
  /** 每日安排。 */
  DAYINFO: Record<string, LegacyDay>;
  /** 交通段。 */
  S: LegacySegment[];
  /** 公交/班线明细。 */
  TRANSIT: Record<string, LegacyTransit>;
  /** 预算估算。 */
  COST: LegacyCost[];
}

/** 迁移过程中的非致命问题。 */
export interface MigrationIssue {
  /** 错误码。 */
  code: string;
  /** 位置。 */
  location: string;
  /** 中文说明。 */
  message: string;
}

/** 迁移结果。 */
export interface MigrateResult {
  /** 迁移后的行程数据。 */
  data: TripData;
  /** 迁移过程中的问题。 */
  issues: MigrationIssue[];
}

/** 迁移选项。 */
export interface MigrateOptions {
  /** 出行人数（旧格式里没有该字段，需由调用方给出；默认取 `_source.travelers`，再默认 3）。 */
  travelers?: number;
  /** 行程标题。 */
  title?: string;
  /** 年份（用于把 `M/D` 补成完整日期）。 */
  year?: number;
}

/** 餐次标签 → 枚举。 */
const MEAL_LABEL_TO_SLOT: Readonly<Record<string, MealSlot>> = {
  早餐: 'breakfast',
  午早餐: 'lunch',
  午餐: 'lunch',
  午晚餐: 'dinner',
  晚餐: 'dinner',
  早饭: 'breakfast',
  早上: 'breakfast',
  中饭: 'lunch',
  晚饭: 'dinner',
};

/** 餐次顺序（标签无法识别时按顺序兜底）。 */
const MEAL_SLOT_SEQUENCE: readonly MealSlot[] = ['breakfast', 'lunch', 'dinner'];

/** 从标题里解析 `M/D` 与注记（如「2/5 除夕」→ {dateLabel:'2/5', annotation:'除夕'}）。 */
function parseDayHeading(title: string): { dateLabel: string; annotation: string } {
  const head = title.split('·')[0]?.trim() ?? '';
  const parts = head.split(/\s+/);
  const dateLabel = parts[0] ?? '';
  const annotation = parts.slice(1).join(' ');
  return { dateLabel, annotation };
}

/** 把 `2/5` 补成 `2027-02-05`。 */
function toIsoDate(dateLabel: string, year: number): string | undefined {
  const match = /^(\d{1,2})\/(\d{1,2})$/.exec(dateLabel);
  if (!match) return undefined;
  const month = Number.parseInt(match[1] ?? '', 10);
  const day = Number.parseInt(match[2] ?? '', 10);
  if (!Number.isFinite(month) || !Number.isFinite(day)) return undefined;
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** 从文本里提取年份（形如「2027 示例行程」）。 */
export function extractYear(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const match = /(20\d{2})\s*年?/.exec(text);
  if (!match?.[1]) return undefined;
  const year = Number.parseInt(match[1], 10);
  return Number.isFinite(year) ? year : undefined;
}

/**
 * 把旧格式数据迁移为新的 `TripData`。
 */
export function migrateLegacyToTripData(
  legacy: LegacyBundle,
  options: MigrateOptions = {},
): MigrateResult {
  const issues: MigrationIssue[] = [];

  /* ── 1. 地点 ─────────────────────────────────────────── */
  const places: Place[] = [];
  for (const [key, raw] of Object.entries(legacy.P ?? {})) {
    const type = isPlaceType(raw.t) ? raw.t : 'spot';
    if (!isPlaceType(raw.t)) {
      issues.push({
        code: 'ENUM_INVALID_PLACE_TYPE',
        location: `P.${key}.t`,
        message: `地点「${raw.n}」的类型「${raw.t}」非法，已按「景点」处理`,
      });
    }
    const place: Place = { key, name: raw.n ?? key, type };
    if (typeof raw.lat === 'number') place.lat = raw.lat;
    if (typeof raw.lng === 'number') place.lng = raw.lng;
    places.push(place);
  }

  /* ── 2. 地点补充 ─────────────────────────────────────── */
  const placeInfos: Record<string, PlaceInfo> = {};
  for (const [key, raw] of Object.entries(legacy.INFO ?? {})) {
    const info: PlaceInfo = {};
    if (raw.d) info.desc = raw.d;
    if (raw.f) info.food = raw.f;
    if (raw.u) info.guide_url = raw.u;
    placeInfos[key] = info;
  }

  /* ── 3. 口碑 ─────────────────────────────────────────── */
  const ratings: Record<string, PlaceRating> = {};
  for (const [key, raw] of Object.entries(legacy.RATE ?? {})) {
    const rating: PlaceRating = { place_key: key };
    // 旧 RATE.n 是口碑自带的地点名（孤儿口碑没有对应地点时，预检面板要靠它展示与补建）
    if (raw.n) rating.name = raw.n;
    if (raw.s) rating.score = raw.s;
    if (raw.p) rating.platform = raw.p;
    if (raw.f) rating.ticket = raw.f;
    if (raw.t) rating.duration = raw.t;
    if (raw.d) rating.evidence = raw.d;
    if (raw.g) {
      if (isVerdict(raw.g)) rating.verdict = raw.g;
      else {
        issues.push({
          code: 'ENUM_INVALID_VERDICT',
          location: `RATE.${key}.g`,
          message: `口碑「${raw.n ?? key}」的取舍「${raw.g}」不是三值枚举，已丢弃该字段`,
        });
      }
    }
    ratings[key] = rating;
  }

  /* ── 4. 行程日与餐食 ─────────────────────────────────── */
  const days: ItineraryDay[] = [];
  const meals: Record<string, Meal> = {};
  // 年份解析优先级：显式传参 > 标题中的年份 > 样例自带的年份 > 当前年份。
  // 样例自带年份这一档很重要：提交的回归基线若只靠标题反推年份，一旦标题里没有
  // 4 位数字就会回落到墙上时钟，使同一份样例在不同时间/不同调用方产出不同结果。
  const year =
    options.year ??
    extractYear(options.title ?? legacy._source?.title) ??
    legacy._source?.year ??
    new Date().getFullYear();

  const dayKeys = Object.keys(legacy.DAYINFO ?? {}).sort((a, b) => Number(a) - Number(b));
  for (const dayKey of dayKeys) {
    const raw = legacy.DAYINFO[dayKey];
    if (!raw) continue;
    const dayNo = Number(dayKey);
    const heading = parseDayHeading(raw.t ?? '');

    const mealIds: string[] = [];
    const rawMeals = legacy.MEALS?.[dayKey] ?? [];
    rawMeals.forEach((entry, index) => {
      const slot =
        MEAL_LABEL_TO_SLOT[entry.lab ?? ''] ?? MEAL_SLOT_SEQUENCE[index] ?? 'breakfast';
      const id = `m-d${dayNo}-${slot}`;
      if (meals[id]) {
        issues.push({
          code: 'STRUCT_DUPLICATE_MEAL_ID',
          location: `MEALS.${dayKey}[${index}]`,
          message: `第 ${dayNo} 天出现重复餐次「${entry.lab}」，已覆盖`,
        });
      }
      meals[id] = { id, day_no: dayNo, slot, text: entry.x ?? '' };
      mealIds.push(id);
    });

    const slots = {
      morning: raw.s?.[0] ?? '',
      afternoon: raw.s?.[1] ?? '',
      evening: raw.s?.[2] ?? '',
    };

    const day: ItineraryDay = {
      day_no: dayNo,
      title: raw.t ?? `第 ${dayNo} 天`,
      place_keys: [...(raw.p ?? [])],
      slots,
      meal_ids: mealIds,
    };
    const iso = toIsoDate(heading.dateLabel, year);
    if (iso) day.date = iso;
    if (raw.f) day.note = raw.f;
    days.push(day);
  }

  /* ── 5. 交通段 ───────────────────────────────────────── */
  const segments: Segment[] = [];
  const usedIds = new Set<string>();
  (legacy.S ?? []).forEach((raw, index) => {
    const mode: SegmentMode = isSegmentMode(raw.t) ? raw.t : 'city';
    if (!isSegmentMode(raw.t)) {
      issues.push({
        code: 'ENUM_INVALID_SEGMENT_MODE',
        location: `S[${index}].t`,
        message: `第 ${raw.d} 天交通段「${raw.m}」的方式「${raw.t}」非法，已按「市内接驳」处理`,
      });
    }
    let id = `d${raw.d}-${raw.a}>${raw.b}`;
    if (usedIds.has(id)) {
      let suffix = 2;
      while (usedIds.has(`${id}-${suffix}`)) suffix += 1;
      id = `${id}-${suffix}`;
    }
    usedIds.add(id);

    const segment: Segment = {
      id,
      day_no: raw.d,
      mode,
      from_key: raw.a,
      to_key: raw.b,
      name: raw.m ?? '',
    };
    if (raw.v) segment.how = raw.v;
    if (raw.dur) segment.duration = raw.dur;
    if (raw.cost) segment.cost_text = raw.cost;
    if (raw.cny) segment.alert = raw.cny;
    segments.push(segment);
  });

  /* ── 6. 公交/班线明细 ─────────────────────────────────── */
  const transitDetails: Record<string, TransitDetail> = {};
  for (const [ref, raw] of Object.entries(legacy.TRANSIT ?? {})) {
    const detail: TransitDetail = { ref };
    if (raw.ln) detail.line = raw.ln;
    if (raw.tm) detail.first_last = raw.tm;
    if (raw.tk) detail.ticket_channel = raw.tk;
    transitDetails[ref] = detail;
  }

  /* ── 7. 预算估算 ─────────────────────────────────────── */
  const budgetItems: BudgetItem[] = [];
  for (const raw of legacy.COST ?? []) {
    if (!isBudgetCategory(raw.t)) {
      issues.push({
        code: 'ENUM_INVALID_BUDGET_CATEGORY',
        location: `COST[${raw.item}]`,
        message: `预算项「${raw.item}」的类别「${raw.t}」非法，已丢弃`,
      });
      continue;
    }
    const category: BudgetCategory = raw.t;
    const item: BudgetItem = {
      id: `b${budgetItems.length + 1}`,
      day_no: raw.d,
      category,
      item: raw.item ?? '',
      low: raw.low ?? 0,
      high: raw.high ?? raw.low ?? 0,
      count_basis: DEFAULT_COUNT_BASIS[category],
    };
    if (raw.note) item.note = raw.note;
    budgetItems.push(item);
  }

  /* ── 8. 基础信息（日期 / 人数 / 城市序列） ───────────── */
  const travelers = options.travelers ?? legacy._source?.travelers ?? 3;
  const firstDay = days[0];
  const lastDay = days[days.length - 1];
  const dateFrom = firstDay?.date ?? '';
  const dateTo = lastDay?.date ?? '';

  const stayBases = deriveStayBases({
    contract_version: CONTRACT_VERSION,
    renderer_version: RENDERER_VERSION,
    title: '',
    subtitle: '',
    meta: {
      travelers,
      origin: '',
      destinations: [],
      date_from: dateFrom,
      date_to: dateTo,
      days: days.length,
      nights: 0,
    },
    overview: { kpis: [], route: [], decisions: [] },
    stays: [],
    reminders: [],
    days,
    places,
    place_infos: placeInfos,
    ratings,
    meals,
    segments,
    transit_details: transitDetails,
    budget_items: budgetItems,
  });
  const destinations = stayBases
    .map((base) => base.city)
    .filter((city): city is string => Boolean(city));
  const origin = deriveOriginCity(segments) ?? firstDay?.title.split('·')[1]?.trim() ?? '';

  const nights = stayBases.reduce((acc, base) => acc + base.nights, 0);

  /* ── 9. 住宿卡与总览 ─────────────────────────────────── */
  const stays = stayBases.map((base) => {
    const place = places.find((item) => item.key === base.place_key);
    return {
      city: base.city ?? place?.name ?? '未知城市',
      nights: base.nights,
      ...(place ? { hotels: [place.name] } : {}),
    };
  });

  const summary = summarizeBudget(budgetItems, travelers);
  const nightsLabel = stayBases.map((base) => base.nights).join(' + ');
  const citiesLabel = stayBases
    .map((base) => `${base.city ?? ''} ${base.nights}`)
    .join('、');
  const airCount = segments.filter((segment) => segment.mode === 'air').length;
  const roadCount = segments.filter((segment) => segment.mode === 'road').length;

  const overview = {
    kpis: [
      { label: '行程跨度', value: `${days.length} 天 ${nights} 晚` },
      { label: citiesLabel, value: `${nightsLabel} 晚` },
      {
        label: `人均（${travelers} 人同行），节俭版—舒适版`,
        value: `¥${perPerson(summary.low, travelers)}–${perPerson(summary.high, travelers)}`,
      },
      { label: '城际交通', value: `${airCount} 段直飞 + ${roadCount} 段车` },
    ],
    route: [
      { name: places[0]?.name ?? origin, kind: 'origin' as const },
      ...destinations.map((city) => ({ name: city, kind: 'city' as const })),
      { name: places[0]?.name ?? origin, kind: 'home' as const },
    ],
    decisions: [] as string[],
  };

  /* ── 10. 副标题 ──────────────────────────────────────── */
  const firstHeading = firstDay ? parseDayHeading(firstDay.title) : { dateLabel: '', annotation: '' };
  const lastHeading = lastDay ? parseDayHeading(lastDay.title) : { dateLabel: '', annotation: '' };
  const subtitleParts = [`${origin}出发`, `${days.length} 天 ${nights} 晚`];
  if (firstHeading.dateLabel || lastHeading.dateLabel) {
    const range = `${firstHeading.dateLabel}${
      firstHeading.annotation ? `（${firstHeading.annotation}）` : ''
    }—${lastHeading.dateLabel}${lastHeading.annotation ? `（${lastHeading.annotation}）` : ''}`;
    subtitleParts.push(range);
  }
  const subtitle = subtitleParts.join(' · ');

  const title = options.title ?? legacy._source?.title ?? '行程';

  const data: TripData = {
    contract_version: CONTRACT_VERSION,
    renderer_version: RENDERER_VERSION,
    title,
    subtitle,
    meta: {
      travelers,
      origin,
      destinations,
      date_from: dateFrom,
      date_to: dateTo,
      days: days.length,
      nights,
    },
    overview,
    stays,
    reminders: [],
    days,
    places,
    place_infos: placeInfos,
    ratings,
    meals,
    segments,
    transit_details: transitDetails,
    budget_items: budgetItems,
  };

  return { data, issues };
}

/**
 * 便捷入口：只要迁移后的 `TripData`。
 */
export function migrateLegacy(
  legacy: LegacyBundle,
  options: MigrateOptions = {},
): TripData {
  return migrateLegacyToTripData(legacy, options).data;
}
