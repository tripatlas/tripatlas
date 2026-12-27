/**
 * 地点详情栏的**字段描述器**（属性级编辑的数据侧）。
 * ---------------------------------------------------------------
 * 【为什么字段清单不写在 `.tsx` 里】QA 的同源渲染反证检查
 * （`test/domain/same-source-render-dom.test.tsx`）规定：**渲染层**（`src/components/**`
 * 与 `src/pages/**` 的 `.tsx`）不得直接引用行程正文字段（`score` / `verdict` /
 * `evidence` / `duration` …）—— 那些字段的呈现权属于共享包渲染器，
 * React 侧一旦直接读写它们，就有"另画一套"的滑坡。
 *
 * 所以这里把「口碑/属性字段 → 表单项」的映射放在**不产出 JSX 的 `.ts`** 里：
 * - `.tsx` 只拿到 `{ key, label, testId, value }` 这类**表单描述**，本身不认识行程字段；
 * - 提交时的「文本 → patch」解析（去空白、坐标解析、无变化判定）也在这里，
 * 与 `@tripatlas/core/edit` 的校验口径放在一起，便于单测。
 *
 * 本模块只做**表单 ↔ patch** 的翻译，不写 `TripData`（红线：写入只经共享包纯函数）。
 */

import {
  PLACE_TYPE_LABELS,
  PLACE_TYPES,
  VERDICTS,
} from '@tripatlas/core/constants';
import type { Place, PlaceRating } from '@tripatlas/core/types';
import type { PlaceAttrsPatch, RatingPatch } from '@tripatlas/core/edit';
import type { Trip, TripOp, TripPlace, TripPlacePatch, TripPlaceRatingPatch, TripPlaceType } from '@tripatlas/core';

/** 只读视图的旧地点类型 → 行程地点类型。 */
const LEGACY_TO_TRIP_PLACE_TYPE: Record<string, TripPlaceType> = {
  spot: 'spot',
  food: 'food',
  city: 'city',
  hotel: 'hotel',
  air: 'airport',
  road: 'station',
};

/** 详情栏「地点属性」提交 → 行程 `updatePlace` 操作。 */
export function opForAttrsPatch(trip: Trip, placeId: string, patch: PlaceAttrsPatch): TripOp {
  if (placeId.startsWith('__')) throw new Error('合成地点不可编辑');
  const current = trip.places[placeId];
  if (!current) throw new Error('地点不存在');
  const next: TripPlacePatch = {};
  if (patch.name !== undefined) next.name = patch.name;
  if (patch.type !== undefined) next.type = LEGACY_TO_TRIP_PLACE_TYPE[patch.type] ?? 'spot';
  if ('address' in patch) next.address = patch.address ?? null;
  if ('open_note' in patch) next.open_note = patch.open_note ?? null;
  const tipsPatch: NonNullable<TripPlacePatch['tips']> = {};
  if ('tips_note' in patch) tipsPatch.note = patch.tips_note ?? null;
  if ('getting_there' in patch) tipsPatch.getting_there = patch.getting_there ?? null;
  if ('food' in patch) tipsPatch.food = patch.food ?? null;
  if ('dress' in patch) tipsPatch.dress = patch.dress ?? null;
  if (Object.keys(tipsPatch).length > 0) next.tips = tipsPatch;
  if ('ticket_note' in patch) {
    const note = patch.ticket_note?.trim() ?? '';
    const existing = current.ticket;
    if (note !== '') {
      next.ticket = existing ? { ...existing, note } : { low: 0, high: 0, note };
    } else if (existing && (existing.low > 0 || existing.high > 0 || existing.optional)) {
      const { note: _removed, ...rest } = existing;
      next.ticket = rest;
    } else {
      next.ticket = null;
    }
  }
  const hasLat = Object.prototype.hasOwnProperty.call(patch, 'lat');
  const hasLng = Object.prototype.hasOwnProperty.call(patch, 'lng');
  if (hasLat || hasLng) {
    // 清空任一坐标输入即清除整组坐标；数值坐标与已有另一维合并为人工补点。
    if ((hasLat && patch.lat === undefined) || (hasLng && patch.lng === undefined)) {
      next.coords = null;
    } else {
      const lat = hasLat ? patch.lat : current.coords?.lat;
      const lng = hasLng ? patch.lng : current.coords?.lng;
      if (typeof lat !== 'number' || typeof lng !== 'number') {
        throw new Error('需要同时提供纬度和经度');
      }
      next.coords = { lat, lng, crs: 'gcj02', precision: 'exact', source: 'manual' };
    }
  }
  return { op: 'updatePlace', place_id: placeId, patch: next };
}

/** 详情栏「口碑」提交 → 行程 `updatePlace` 操作（verdict / duration / evidence / risk）。 */
export function opForRatingPatch(trip: Trip, placeId: string, patch: RatingPatch): TripOp {
  if (!trip.places[placeId]) throw new Error('地点不存在');
  if ('score' in patch || 'platform' in patch || 'ticket' in patch) {
    throw new Error('评分 / 平台 / 门票文本不支持在此处修改');
  }
  const rating: TripPlaceRatingPatch = {};
  if ('verdict' in patch) rating.verdict = patch.verdict ?? null;
  if ('duration' in patch) rating.duration = patch.duration ?? null;
  if ('evidence' in patch) rating.evidence = patch.evidence ?? null;
  if ('risk' in patch) rating.risk = patch.risk ?? null;
  if (Object.keys(rating).length === 0) throw new Error('没有可保存的修改');
  if (rating.evidence != null) rating.evidence = rating.evidence.trim();
  if (rating.risk != null) rating.risk = rating.risk.trim();
  return { op: 'updatePlace', place_id: placeId, patch: { rating } };
}

/** 属性文本字段的 key（含与地点卡片一一对应的贴士/票务说明字段）。 */
export type PlaceAttrFieldKey =
  | 'name'
  | 'lat'
  | 'lng'
  | 'address'
  | 'open_note'
  | 'tips_note'
  | 'getting_there'
  | 'food'
  | 'dress'
  | 'ticket_note';

/** 口碑文本字段的 key。 */
export type PlaceRatingFieldKey = 'score' | 'duration' | 'platform' | 'ticket' | 'evidence' | 'risk';

/** 一个文本表单项的描述（`.tsx` 只按它渲染，不认识底层字段）。 */
export interface EditTextField {
  /** 字段标识（提交时回传给解析函数）。 */
  key: PlaceAttrFieldKey | PlaceRatingFieldKey;
  /** 中文标签。 */
  label: string;
  /** `data-testid`（测试定位用）。 */
  testId: string;
  /** 当前值的文本形式（`undefined` 字段 → 空串）。 */
  value: string;
  /** 占位提示。 */
  placeholder?: string;
}

/** 一个下拉表单项的描述。 */
export interface EditSelectField {
  /** 字段标识。 */
  key: 'type' | 'verdict';
  /** 中文标签。 */
  label: string;
  /** `data-testid`。 */
  testId: string;
  /** 当前值（`verdict` 未判断时为 `''`）。 */
  value: string;
  /** 可选项。 */
  options: Array<{ value: string; label: string }>;
}

/** 详情栏坐标状态：优先读取视图 geo_status，旧数据按是否有有效经纬度推断。 */
export type PlaceGeoStatus = 'exact' | 'approximate' | 'unresolved';

export const PLACE_GEO_STATUS_LABELS: Readonly<Record<PlaceGeoStatus, string>> = {
  exact: '精确',
  approximate: '近似（行政区/片区中心）',
  unresolved: '未定位（可填写经纬度补全）',
};

export function placeGeoStatus(place: Place): PlaceGeoStatus {
  if (place.geo_status === 'approximate' || place.geo_status === 'unresolved') return place.geo_status;
  if (place.geo_status === 'exact') return 'exact';
  const lat = place.lat;
  const lng = place.lng;
  if (typeof lat === 'number' && Number.isFinite(lat) && typeof lng === 'number' && Number.isFinite(lng)) {
    return 'exact';
  }
  return 'unresolved';
}

/** 数字字段的解析结果：`undefined` = 删除该字段，`null` = 输入非法（不提交）。 */
export type ParsedNumber = number | undefined | null;

/**
 * 把数字文本解析成可提交的值。
 *
 * @param text 用户输入
 * @returns 数字 / `undefined`（空串 = 删除该字段）/ `null`（非法输入）
 */
export function parseNumberField(text: string): ParsedNumber {
  const trimmed = text.trim();
  if (trimmed === '') return undefined;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

/**
 * 地点属性的文本表单项。
 *
 * @param place 地点
 * @returns 表单项（名称 / 纬度 / 经度 / 地址 / 开放说明）
 */
export function placeAttrTextFields(place: Place): EditTextField[] {
  return [
    { key: 'name', label: '名称', testId: 'place-attr-name', value: place.name },
    {
      key: 'lat',
      label: '纬度（GCJ-02）',
      testId: 'place-attr-lat',
      value: typeof place.lat === 'number' ? String(place.lat) : '',
      placeholder: '如 29.1171',
    },
    {
      key: 'lng',
      label: '经度（GCJ-02）',
      testId: 'place-attr-lng',
      value: typeof place.lng === 'number' ? String(place.lng) : '',
      placeholder: '如 110.4792',
    },
    { key: 'address', label: '地址', testId: 'place-attr-address', value: place.address ?? '' },
    {
      key: 'open_note',
      label: '开放说明',
      testId: 'place-attr-open-note',
      value: place.open_note ?? '',
      placeholder: '如 8:00–18:30',
    },
  ];
}

/** 详情栏坐标输入的两个描述器（纬度 / 经度）。 */
export function placeCoordTextFields(place: Place): [EditTextField, EditTextField] {
  const fields = placeAttrTextFields(place);
  const lat = fields.find((field) => field.key === 'lat') as EditTextField;
  const lng = fields.find((field) => field.key === 'lng') as EditTextField;
  return [lat, lng];
}

/**
 * 口碑的文本表单项（行程只保留判断类字段：时长 / 取舍依据）。
 *
 * @param rating 口碑条目（可缺省）
 * @returns 表单项
 */
export function placeRatingTextFields(rating?: PlaceRating): EditTextField[] {
  return [
    { key: 'duration', label: '建议时长', testId: 'place-rating-duration', value: rating?.duration ?? '' },
    { key: 'evidence', label: '口碑依据', testId: 'place-rating-evidence', value: rating?.evidence ?? '' },
    { key: 'risk', label: '注意事项', testId: 'place-rating-risk', value: rating?.risk_flag ?? '' },
  ];
}

/**
 * 与地点卡片一一对应的贴士 / 票务说明表单项（原始行程地点为真源）。
 * 标签与每日地点行、地图弹窗的字段名保持一致：看点 / 怎么到 / 吃什么 / 着装 / 票务说明。
 */
export function placeTipsTextFields(place?: TripPlace | null): EditTextField[] {
  return [
    { key: 'tips_note', label: '看点', testId: 'place-tips-note', value: place?.tips?.note ?? '' },
    {
      key: 'getting_there',
      label: '怎么到',
      testId: 'place-tips-getting-there',
      value: place?.tips?.getting_there ?? '',
    },
    { key: 'food', label: '吃什么', testId: 'place-tips-food', value: place?.tips?.food ?? '' },
    { key: 'dress', label: '着装', testId: 'place-tips-dress', value: place?.tips?.dress ?? '' },
    {
      key: 'ticket_note',
      label: '票务说明',
      testId: 'place-ticket-note',
      value: place?.ticket?.note ?? '',
    },
  ];
}

/** 把贴士/票务说明表单项的一次提交翻译成 `PlaceAttrsPatch`；无变化返回 null。 */
export function toTipsPatch(key: string, text: string, place?: TripPlace | null): PlaceAttrsPatch | null {
  const trimmed = text.trim();
  const next = trimmed === '' ? undefined : text;
  switch (key) {
    case 'tips_note':
      return next === (place?.tips?.note || undefined) ? null : { tips_note: next };
    case 'getting_there':
      return next === (place?.tips?.getting_there || undefined) ? null : { getting_there: next };
    case 'food':
      return next === (place?.tips?.food || undefined) ? null : { food: next };
    case 'dress':
      return next === (place?.tips?.dress || undefined) ? null : { dress: next };
    case 'ticket_note':
      return next === (place?.ticket?.note || undefined) ? null : { ticket_note: next };
    default:
      return null;
  }
}

/**
 * 地点类型下拉项。
 *
 * @returns 6 种地点类型（中文标签）
 */
export function placeTypeOptions(): Array<{ value: string; label: string }> {
  return PLACE_TYPES.map((type) => ({ value: type, label: PLACE_TYPE_LABELS[type] }));
}

/**
 * 取舍下拉项（三值 + 「未判断」）。
 *
 * @returns 选项（`''` = 删除该字段）
 */
export function verdictOptions(): Array<{ value: string; label: string }> {
  return [{ value: '', label: '未判断' }, ...VERDICTS.map((verdict) => ({ value: verdict, label: verdict }))];
}

/**
 * 地点类型下拉的当前值描述。
 *
 * @param place 地点
 * @returns 下拉表单项
 */
export function placeTypeField(place: Place): EditSelectField {
  return {
    key: 'type',
    label: '类型',
    testId: 'place-attr-type',
    value: place.type,
    options: placeTypeOptions(),
  };
}

/**
 * 取舍下拉的当前值描述。
 *
 * @param rating 口碑条目（可缺省）
 * @returns 下拉表单项
 */
export function ratingVerdictField(rating?: PlaceRating): EditSelectField {
  return {
    key: 'verdict',
    label: '取舍',
    testId: 'place-rating-verdict',
    value: rating?.verdict ?? '',
    options: verdictOptions(),
  };
}

/** 详情栏字段提交的去向：地点属性 / 贴士票务 / 口碑。 */
export type PlacePanelTarget = 'attrs' | 'tips' | 'rating';

/** 详情栏字段卡片的强调语气（注意事项沿用行程的提醒配色）。 */
export type PlacePanelTone = 'warn';

/** 分组内的文本字段卡片。 */
export interface PlacePanelTextField {
  kind: 'text';
  target: PlacePanelTarget;
  field: EditTextField;
  tone?: PlacePanelTone;
}

/** 分组内的下拉字段卡片。 */
export interface PlacePanelSelectField {
  kind: 'select';
  target: 'attrs' | 'rating';
  field: EditSelectField;
  tone?: PlacePanelTone;
}

/** 地点详情栏的一张字段卡片。 */
export type PlacePanelField = PlacePanelTextField | PlacePanelSelectField;

/** 详情栏分组标识：概览 + 与地点卡片一致的三组详情。 */
export type PlacePanelSectionKey = 'overview' | 'info' | 'tips' | 'rating';

/** 地点详情栏的字段分组。 */
export interface PlacePanelSection {
  key: PlacePanelSectionKey;
  title: string;
  fields: PlacePanelField[];
}

/** 从既有字段描述器里按 key 取字段（缺失说明描述器被改坏，直接报错）。 */
function requireTextField(fields: EditTextField[], key: EditTextField['key']): EditTextField {
  const field = fields.find((item) => item.key === key);
  if (!field) throw new Error(`缺少地点字段描述：${key}`);
  return field;
}

/** 所有地点类型都展示的核心字段（名称 / 取舍 / 类型 / 建议时长 / 地址 / 怎么到 / 注意事项 / 口碑依据）。 */
const CORE_PANEL_FIELD_KEYS: ReadonlySet<string> = new Set([
  'name',
  'verdict',
  'type',
  'duration',
  'address',
  'getting_there',
  'risk',
  'evidence',
]);

/**
 * 各地点类型的专属字段（只在为空时精简；已有内容的字段始终保留，避免旧数据变得不可编辑）。
 * - 景点：看点 / 吃什么 / 着装 / 票务说明 / 开放说明；
 * - 餐厅：开放说明（营业时间）/ 吃什么；
 * - 住宿：开放说明（入住退房）；
 * - 机场 / 车站：开放说明 / 票务说明；
 * - 城市 / 片区：看点 / 吃什么。
 */
const EXTRA_PANEL_FIELD_KEYS: Readonly<Record<TripPlaceType, ReadonlyArray<string>>> = {
  spot: ['open_note', 'tips_note', 'food', 'dress', 'ticket_note'],
  food: ['open_note', 'food'],
  hotel: ['open_note'],
  airport: ['open_note', 'ticket_note'],
  station: ['open_note', 'ticket_note'],
  city: ['tips_note', 'food'],
  area: ['tips_note', 'food'],
};

/**
 * 当前地点用于决定字段精简的语义类型。
 * 优先用 `place_type`（能区分机场 / 车站 / 片区），旧数据回退到 6 类 `Place.type`。
 */
function panelPlaceType(place: Place): TripPlaceType {
  if (place.place_type) return place.place_type;
  switch (place.type) {
    case 'food':
      return 'food';
    case 'hotel':
      return 'hotel';
    case 'air':
      return 'airport';
    case 'road':
      return 'station';
    case 'city':
      return 'city';
    default:
      return 'spot';
  }
}

/** 字段在详情栏是否展示：核心字段 / 本类型专属字段 / 已有内容的字段。 */
function panelFieldVisible(item: PlacePanelField, extras: ReadonlySet<string>): boolean {
  const key = item.field.key;
  if (CORE_PANEL_FIELD_KEYS.has(key) || extras.has(key)) return true;
  return item.field.value.trim() !== '';
}

/**
 * 地点详情栏的分组与字段顺序（数据侧）。
 *
 * 顺序 = 每日行程地点卡片的阅读顺序：
 * 标题行（名称 → 取舍 → 类型 → 建议时长）→ 实用信息（地址 → 开放说明）
 * → 看点与贴士（看点 → 怎么到 → 吃什么 → 着装 → 票务说明 → 注意事项）→ 口碑依据。
 * 每个字段自带提交去向，`.tsx` 只按描述器渲染，不按字段 key 自行路由。
 *
 * 字段按地点类型精简：核心字段始终出现；类型专属字段为空时省略；
 * 已有内容的字段无论类型都保留，避免旧数据变得不可编辑。
 *
 * @param place 地点（视图）
 * @param rating 口碑条目（可缺省）
 * @param rawPlace 原始行程地点（贴士 / 票务说明的真源）
 * @returns 分组列表
 */
export function placePanelSections(
  place: Place,
  rating?: PlaceRating,
  rawPlace?: TripPlace | null,
): PlacePanelSection[] {
  const attrs = placeAttrTextFields(place);
  const ratings = placeRatingTextFields(rating);
  const tips = placeTipsTextFields(rawPlace);
  const extras = new Set<string>(EXTRA_PANEL_FIELD_KEYS[panelPlaceType(place)] ?? []);
  const text = (target: PlacePanelTarget, field: EditTextField, tone?: PlacePanelTone): PlacePanelTextField => ({
    kind: 'text',
    target,
    field,
    ...(tone ? { tone } : {}),
  });
  const sections: PlacePanelSection[] = [
    {
      key: 'overview',
      title: '概览',
      fields: [
        text('attrs', requireTextField(attrs, 'name')),
        { kind: 'select', target: 'rating', field: ratingVerdictField(rating) },
        { kind: 'select', target: 'attrs', field: placeTypeField(place) },
        text('rating', requireTextField(ratings, 'duration')),
      ],
    },
    {
      key: 'info',
      title: '实用信息',
      fields: [
        text('attrs', requireTextField(attrs, 'address')),
        text('attrs', requireTextField(attrs, 'open_note')),
      ],
    },
    {
      key: 'tips',
      title: '看点与贴士',
      fields: [
        text('tips', requireTextField(tips, 'tips_note')),
        text('tips', requireTextField(tips, 'getting_there')),
        text('tips', requireTextField(tips, 'food')),
        text('tips', requireTextField(tips, 'dress')),
        text('tips', requireTextField(tips, 'ticket_note')),
        text('rating', requireTextField(ratings, 'risk'), 'warn'),
      ],
    },
    {
      key: 'rating',
      title: '口碑依据',
      fields: [text('rating', requireTextField(ratings, 'evidence'))],
    },
  ];
  return sections.map((section) => ({
    ...section,
    fields: section.fields.filter((item) => panelFieldVisible(item, extras)),
  }));
}

/**
 * 把「属性表单项的一次提交」翻译成 `PlaceAttrsPatch`。
 *
 * @param key 字段
 * @param text 用户输入的文本
 * @param place 当前地点（用于判断"其实没变"）
 * @returns 要提交的 patch；无变化 / 非法输入 / 名称为空时返回 `null`（不提交）
 */
export function toAttrsPatch(key: string, text: string, place: Place): PlaceAttrsPatch | null {
  switch (key) {
    case 'name': {
      const name = text.trim();
      if (name === '' || name === place.name) return null;
      return { name };
    }
    case 'address': {
      const address = text.trim() === '' ? undefined : text;
      if (address === place.address) return null;
      return { address };
    }
    case 'open_note': {
      const openNote = text.trim() === '' ? undefined : text;
      if (openNote === place.open_note) return null;
      return { open_note: openNote };
    }
    case 'lat':
    case 'lng': {
      const trimmed = text.trim();
      if (trimmed === '') {
        if (place.lat === undefined && place.lng === undefined) return null;
        return { lat: undefined, lng: undefined };
      }
      const value = parseNumberField(trimmed);
      if (value === null || value === undefined) return null;
      const lat = key === 'lat' ? value : place.lat;
      const lng = key === 'lng' ? value : place.lng;
      if (typeof lat !== 'number' || typeof lng !== 'number') return null;
      if (lat === place.lat && lng === place.lng) return null;
      return { lat, lng };
    }
    case 'type': {
      if (text === '' || text === place.type) return null;
      return { type: text as Place['type'] };
    }
    default:
      return null;
  }
}

/**
 * 把「口碑表单项的一次提交」翻译成 `RatingPatch`。
 *
 * @param key 字段
 * @param text 用户输入的文本
 * @param rating 当前口碑（可缺省）
 * @returns 要提交的 patch；无变化时返回 `null`
 */
export function toRatingPatch(key: string, text: string, rating?: PlaceRating): RatingPatch | null {
  if (key === 'verdict') {
    const current = rating?.verdict ?? '';
    if (text === current) return null;
    return { verdict: text === '' ? undefined : (text as NonNullable<PlaceRating['verdict']>) };
  }

  const trimmed = text.trim();
  const next = trimmed === '' ? undefined : text;

  switch (key) {
    case 'duration':
      return next === rating?.duration ? null : { duration: next };
    case 'evidence':
      return next === rating?.evidence ? null : { evidence: next };
    case 'risk':
      return next === rating?.risk_flag ? null : { risk: next };
    default:
      return null;
  }
}
