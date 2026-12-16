/**
 * 行程差异引擎（`diffTrips(before, after)`）。
 * ---------------------------------------------------------------
 * 只产出**结构化差异**，不渲染界面，也不产出 `<ins>/<del>` 之类的 HTML。
 * 服务端草稿评审与 Web 页面共用这一份结果：改了什么、从什么改成什么。
 *
 * 覆盖范围：每天各字段（标题、日期、时段、餐食、备注、地点、交通）、预算明细与合计、
 * 总览、住宿、提醒、地点、地点详情、口碑、公交明细、行程基础信息。
 */

import {
  DAY_SLOT_KEYS,
  DAY_SLOT_LABELS,
  MEAL_SLOTS,
  MEAL_SLOT_LABELS,
  PLACE_TYPE_LABELS,
  SEGMENT_MODE_LABELS,
  isPlaceType,
  isSegmentMode,
} from '../constants/enums.js';
import type {
  BudgetItem,
  Place,
  PlaceInfo,
  PlaceRating,
  Segment,
  StayCard,
  TripData,
} from '../types/index.js';

/** 单条变化的形态。 */
export type DiffLineKind = 'value' | 'added' | 'removed';

/** 结构化的一行变化（原值 → 新值，或新增/移除）。 */
export interface DiffLine {
  kind: DiffLineKind;
  /** 面向读者的短标签（如「上午」「午餐」「交通 · 方式」）。 */
  label: string;
  /** 原值（新增时缺省）。 */
  before?: string;
  /** 新值（移除时缺省）。 */
  after?: string;
}

/** 某一天的变化。 */
export interface DayDiff {
  day_no: number;
  date?: string;
  changed: boolean;
  /** 该天是否只在草稿中存在（新增的一天）。 */
  added: boolean;
  /** 该天是否只在基准中存在（被移除的一天）。 */
  removed: boolean;
  lines: DiffLine[];
}

/** 非按天的一组变化（预算 / 住宿 / 提醒 / 地点 / 口碑等）。 */
export interface TripDiffSection {
  key:
    | 'meta'
    | 'budget'
    | 'overview'
    | 'stays'
    | 'reminders'
    | 'places'
    | 'place_infos'
    | 'ratings'
    | 'transit_details';
  label: string;
  lines: DiffLine[];
}

/** 两份行程的完整结构化差异。 */
export interface TripDiff {
  has_changes: boolean;
  /** 有变化的行程日序号（升序）。 */
  changed_day_nos: number[];
  days: DayDiff[];
  sections: TripDiffSection[];
}

/** 取对象（非数组）。 */
function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** 取数组。 */
function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** 取字符串。 */
function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** 取数字。 */
function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** 两项文本是否不同。 */
function differs(before: string, after: string): boolean {
  return before !== after;
}

function modeLabel(value: unknown): string {
  return isSegmentMode(value) ? SEGMENT_MODE_LABELS[value] : asString(value);
}

function placeTypeLabel(value: unknown): string {
  return isPlaceType(value) ? PLACE_TYPE_LABELS[value] : asString(value);
}

/** 金额区间文本（元）。 */
function rangeText(low: unknown, high: unknown): string {
  return `${asNumber(low)}–${asNumber(high)} 元`;
}

/** 列表并集（保序）。 */
function unionKeys(left: readonly string[], right: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const key of [...left, ...right]) {
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(key);
  }
  return result;
}

/** 地点名称表（key → name）。 */
function placeNameMap(data: Record<string, unknown>): Map<string, string> {
  const map = new Map<string, string>();
  for (const raw of asArray(data['places'])) {
    const place = asRecord(raw);
    const key = asString(place['key']);
    if (key) map.set(key, asString(place['name']) || key);
  }
  return map;
}

/** 地点显示名（取两侧中先出现的名称）。 */
function placeName(key: string, beforeNames: Map<string, string>, afterNames: Map<string, string>): string {
  return afterNames.get(key) || beforeNames.get(key) || key;
}

/** 把差异值压缩成一行可读文本。 */
function joinParts(parts: Array<string | undefined>): string {
  return parts.filter((part): part is string => Boolean(part && part.trim())).join('；');
}

/** 交通段的一句话描述。 */
function segmentText(segment: Record<string, unknown>, beforeNames: Map<string, string>, afterNames: Map<string, string>): string {
  const from = placeName(asString(segment['from_key']), beforeNames, afterNames);
  const to = placeName(asString(segment['to_key']), beforeNames, afterNames);
  const name = asString(segment['name']);
  const mode = modeLabel(segment['mode']);
  const route = from && to ? `${from} → ${to}` : name || mode;
  return joinParts([route, name && name !== route ? name : '', mode]);
}

/** 比较同一天的标题 / 日期 / 时段 / 地点 / 备注（餐食与交通由调用方追加）。 */
function diffDay(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  beforeNames: Map<string, string>,
  afterNames: Map<string, string>,
): DiffLine[] {
  const lines: DiffLine[] = [];

  const beforeDate = asString(before['date']);
  const afterDate = asString(after['date']);
  if (differs(beforeDate, afterDate)) {
    lines.push({ kind: 'value', label: '日期', before: beforeDate, after: afterDate });
  }

  const beforeTitle = asString(before['title']);
  const afterTitle = asString(after['title']);
  if (differs(beforeTitle, afterTitle)) {
    lines.push({ kind: 'value', label: '标题', before: beforeTitle, after: afterTitle });
  }

  const beforeSlots = asRecord(before['slots']);
  const afterSlots = asRecord(after['slots']);
  for (const key of DAY_SLOT_KEYS) {
    const beforeText = asString(beforeSlots[key]);
    const afterText = asString(afterSlots[key]);
    if (differs(beforeText, afterText)) {
      lines.push({ kind: 'value', label: DAY_SLOT_LABELS[key], before: beforeText, after: afterText });
    }
  }

  const beforeNote = asString(before['note']);
  const afterNote = asString(after['note']);
  if (differs(beforeNote, afterNote)) {
    lines.push({ kind: 'value', label: '备注', before: beforeNote, after: afterNote });
  }

  // 地点集合：按顺序比较 key；新增 / 移除分别成行。
  const beforeKeys = asArray(before['place_keys']).map(asString).filter(Boolean);
  const afterKeys = asArray(after['place_keys']).map(asString).filter(Boolean);
  const addedKeys = afterKeys.filter((key) => !beforeKeys.includes(key));
  const removedKeys = beforeKeys.filter((key) => !afterKeys.includes(key));
  if (addedKeys.length > 0) {
    lines.push({
      kind: 'added',
      label: '新增地点',
      after: addedKeys.map((key) => placeName(key, beforeNames, afterNames)).join('、'),
    });
  }
  if (removedKeys.length > 0) {
    lines.push({
      kind: 'removed',
      label: '移除地点',
      before: removedKeys.map((key) => placeName(key, beforeNames, afterNames)).join('、'),
    });
  }
  if (addedKeys.length === 0 && removedKeys.length === 0 && beforeKeys.join('|') !== afterKeys.join('|')) {
    lines.push({
      kind: 'value',
      label: '地点顺序',
      before: beforeKeys.map((key) => placeName(key, beforeNames, afterNames)).join('、'),
      after: afterKeys.map((key) => placeName(key, beforeNames, afterNames)).join('、'),
    });
  }
  return lines;
}

/** 按天比较（含餐食与交通段）。 */
function diffDays(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  beforeNames: Map<string, string>,
  afterNames: Map<string, string>,
): DayDiff[] {
  const beforeDays = new Map<number, Record<string, unknown>>();
  for (const raw of asArray(before['days'])) {
    const day = asRecord(raw);
    beforeDays.set(asNumber(day['day_no']), day);
  }
  const afterDays = new Map<number, Record<string, unknown>>();
  for (const raw of asArray(after['days'])) {
    const day = asRecord(raw);
    afterDays.set(asNumber(day['day_no']), day);
  }
  const dayNos = [...new Set([...beforeDays.keys(), ...afterDays.keys()])].sort((a, b) => a - b);

  const beforeMeals = asRecord(before['meals']);
  const afterMeals = asRecord(after['meals']);

  const beforeSegments = new Map<number, Segment[]>();
  for (const raw of asArray(before['segments'])) {
    const segment = raw as Segment;
    const dayNo = asNumber(segment?.day_no);
    if (!beforeSegments.has(dayNo)) beforeSegments.set(dayNo, []);
    beforeSegments.get(dayNo)!.push(segment);
  }
  const afterSegments = new Map<number, Segment[]>();
  for (const raw of asArray(after['segments'])) {
    const segment = raw as Segment;
    const dayNo = asNumber(segment?.day_no);
    if (!afterSegments.has(dayNo)) afterSegments.set(dayNo, []);
    afterSegments.get(dayNo)!.push(segment);
  }

  const result: DayDiff[] = [];
  for (const dayNo of dayNos) {
    const beforeDay = beforeDays.get(dayNo);
    const afterDay = afterDays.get(dayNo);
    if (!beforeDay && afterDay) {
      const lines: DiffLine[] = [];
      const title = asString(afterDay['title']);
      lines.push({ kind: 'added', label: '新增一天', after: title || `第 ${dayNo} 天` });
      appendDayMeals(lines, {}, dayMealTextsFrom(afterMeals, afterDay, dayNo), true);
      appendSegmentChanges(lines, [], afterSegments.get(dayNo) ?? [], beforeNames, afterNames);
      result.push({ day_no: dayNo, date: asString(afterDay['date']) || undefined, changed: true, added: true, removed: false, lines });
      continue;
    }
    if (beforeDay && !afterDay) {
      const title = asString(beforeDay['title']);
      result.push({
        day_no: dayNo,
        date: asString(beforeDay['date']) || undefined,
        changed: true,
        added: false,
        removed: true,
        lines: [{ kind: 'removed', label: '删除这一天', before: title || `第 ${dayNo} 天` }],
      });
      continue;
    }
    const lines = diffDay(beforeDay!, afterDay!, beforeNames, afterNames);
    appendDayMeals(lines, dayMealTextsFrom(beforeMeals, beforeDay!, dayNo), dayMealTextsFrom(afterMeals, afterDay!, dayNo), false);
    appendSegmentChanges(lines, beforeSegments.get(dayNo) ?? [], afterSegments.get(dayNo) ?? [], beforeNames, afterNames);
    result.push({
      day_no: dayNo,
      date: asString(afterDay!['date'] || beforeDay!['date']) || undefined,
      changed: lines.length > 0,
      added: false,
      removed: false,
      lines,
    });
  }
  return result;
}

/** 从 TripData.meals 里取某天各餐文本。 */
function dayMealTextsFrom(meals: Record<string, unknown>, day: Record<string, unknown>, dayNo: number): Record<string, string> {
  const result: Record<string, string> = {};
  for (const raw of Object.values(meals)) {
    const meal = asRecord(raw);
    if (asNumber(meal['day_no']) !== dayNo) continue;
    const slot = asString(meal['slot']);
    const id = asString(meal['id']);
    if (slot && id) result[slot] = asString(meal['text']);
  }
  for (const rawId of asArray(day['meal_ids'])) {
    const id = asString(rawId);
    const meal = asRecord(meals[id]);
    if (!meal || (meal['day_no'] !== undefined && asNumber(meal['day_no']) !== dayNo)) continue;
    const slot = asString(meal['slot']);
    if (slot) result[slot] = asString(meal['text']);
  }
  return result;
}

/** 追加餐食变化。 */
function appendDayMeals(lines: DiffLine[], before: Record<string, string>, after: Record<string, string>, addedDay: boolean): void {
  for (const slot of MEAL_SLOTS) {
    const beforeText = before[slot] ?? '';
    const afterText = after[slot] ?? '';
    if (beforeText === afterText) continue;
    if (addedDay) {
      if (afterText) lines.push({ kind: 'added', label: MEAL_SLOT_LABELS[slot], after: afterText });
    } else {
      lines.push({ kind: 'value', label: MEAL_SLOT_LABELS[slot], before: beforeText, after: afterText });
    }
  }
}

const SEGMENT_FIELDS: ReadonlyArray<{ key: keyof Segment; label: string; format: (value: unknown) => string }> = [
  { key: 'mode', label: '方式', format: (value) => modeLabel(value) },
  { key: 'name', label: '名称', format: (value) => asString(value) },
  { key: 'how', label: '怎么坐', format: (value) => asString(value) },
  { key: 'duration', label: '耗时', format: (value) => asString(value) },
  { key: 'cost_text', label: '费用', format: (value) => asString(value) },
  { key: 'alert', label: '提醒', format: (value) => asString(value) },
];

/** 追加交通段变化（按 id 对齐；id 不对应时按描述对齐）。 */
function appendSegmentChanges(
  lines: DiffLine[],
  before: Segment[],
  after: Segment[],
  beforeNames: Map<string, string>,
  afterNames: Map<string, string>,
): void {
  const beforeById = new Map<string, Segment>();
  for (const segment of before) {
    const id = asString(asRecord(segment)['id']);
    if (id) beforeById.set(id, segment);
  }
  const afterById = new Map<string, Segment>();
  for (const segment of after) {
    const id = asString(asRecord(segment)['id']);
    if (id) afterById.set(id, segment);
  }
  const ids = unionKeys([...beforeById.keys()], [...afterById.keys()]);
  for (const id of ids) {
    const prev = beforeById.get(id);
    const next = afterById.get(id);
    if (!prev && next) {
      lines.push({ kind: 'added', label: '新增交通', after: segmentText(asRecord(next), beforeNames, afterNames) });
      continue;
    }
    if (prev && !next) {
      lines.push({ kind: 'removed', label: '移除交通', before: segmentText(asRecord(prev), beforeNames, afterNames) });
      continue;
    }
    if (!prev || !next) continue;
    const prevRecord = asRecord(prev);
    const nextRecord = asRecord(next);
    const segLabel = asString(nextRecord['name']) || `${asString(nextRecord['from_key'])} → ${asString(nextRecord['to_key'])}`;
    for (const field of SEGMENT_FIELDS) {
      const beforeValue = field.format(prevRecord[field.key as string]);
      const afterValue = field.format(nextRecord[field.key as string]);
      if (beforeValue !== afterValue) {
        lines.push({ kind: 'value', label: `交通 · ${field.label}`, before: beforeValue, after: afterValue });
      }
    }
    const beforeRoute = `${asString(prevRecord['from_key'])}|${asString(prevRecord['to_key'])}`;
    const afterRoute = `${asString(nextRecord['from_key'])}|${asString(nextRecord['to_key'])}`;
    if (beforeRoute !== afterRoute) {
      lines.push({
        kind: 'value',
        label: `交通 · ${segLabel} 路线`,
        before: `${placeName(asString(prevRecord['from_key']), beforeNames, afterNames)} → ${placeName(asString(prevRecord['to_key']), beforeNames, afterNames)}`,
        after: `${placeName(asString(nextRecord['from_key']), beforeNames, afterNames)} → ${placeName(asString(nextRecord['to_key']), beforeNames, afterNames)}`,
      });
    }
  }
}

/** 预算项匹配键：优先稳定 `id`，旧数据无 id 时退回「类别|项目名|天」+ 序号。 */
function budgetEntries(data: Record<string, unknown>): Map<string, BudgetItem> {
  const map = new Map<string, BudgetItem>();
  const seen = new Map<string, number>();
  for (const raw of asArray(data['budget_items'])) {
    const item = raw as BudgetItem;
    const id = asString(item.id);
    if (id !== '') {
      map.set(`id:${id}`, item);
      continue;
    }
    const base = `${asString(item.category)}|${asString(item.item)}|${asNumber(item.day_no)}`;
    const index = (seen.get(base) ?? 0) + 1;
    seen.set(base, index);
    map.set(index === 1 ? base : `${base}#${index}`, item);
  }
  return map;
}

function budgetItemLabel(item: BudgetItem): string {
  const day = asNumber(item.day_no) > 0 ? `第 ${asNumber(item.day_no)} 天 · ` : '';
  return `${day}${asString(item.category)} · ${asString(item.item)}`;
}

/** 预算变化（逐项 + 合计）。 */
function diffBudget(before: Record<string, unknown>, after: Record<string, unknown>): DiffLine[] {
  const lines: DiffLine[] = [];
  const beforeItems = budgetEntries(before);
  const afterItems = budgetEntries(after);
  const keys = unionKeys([...beforeItems.keys()], [...afterItems.keys()]);
  for (const key of keys) {
    const prev = beforeItems.get(key);
    const next = afterItems.get(key);
    if (!prev && next) {
      lines.push({ kind: 'added', label: `预算 · ${budgetItemLabel(next)}`, after: rangeText(next.low, next.high) });
      continue;
    }
    if (prev && !next) {
      lines.push({ kind: 'removed', label: `预算 · ${budgetItemLabel(prev)}`, before: rangeText(prev.low, prev.high) });
      continue;
    }
    if (!prev || !next) continue;
    const amountChanged = asNumber(prev.low) !== asNumber(next.low) || asNumber(prev.high) !== asNumber(next.high);
    if (amountChanged) {
      lines.push({
        kind: 'value',
        label: `预算 · ${budgetItemLabel(next)}`,
        before: rangeText(prev.low, prev.high),
        after: rangeText(next.low, next.high),
      });
    }
    const beforeNote = asString(prev.note);
    const afterNote = asString(next.note);
    if (beforeNote !== afterNote) {
      lines.push({ kind: 'value', label: `预算说明 · ${budgetItemLabel(next)}`, before: beforeNote, after: afterNote });
    }
  }
  const totals = (data: Record<string, unknown>): { low: number; high: number } => {
    let low = 0;
    let high = 0;
    for (const raw of asArray(data['budget_items'])) {
      const item = asRecord(raw);
      low += asNumber(item['low']);
      high += asNumber(item['high']);
    }
    return { low, high };
  };
  const prevTotal = totals(before);
  const nextTotal = totals(after);
  if (prevTotal.low !== nextTotal.low || prevTotal.high !== nextTotal.high) {
    lines.push({
      kind: 'value',
      label: '预算合计',
      before: rangeText(prevTotal.low, prevTotal.high),
      after: rangeText(nextTotal.low, nextTotal.high),
    });
  }
  return lines;
}

/** 住宿变化（按城市 + 出现顺序对齐）。 */
function diffStays(before: Record<string, unknown>, after: Record<string, unknown>): DiffLine[] {
  const lines: DiffLine[] = [];
  const keyed = (data: Record<string, unknown>): Map<string, StayCard> => {
    const map = new Map<string, StayCard>();
    const seen = new Map<string, number>();
    for (const raw of asArray(data['stays'])) {
      const stay = raw as StayCard;
      const base = asString(stay.city);
      const index = (seen.get(base) ?? 0) + 1;
      seen.set(base, index);
      map.set(index === 1 ? base : `${base}#${index}`, stay);
    }
    return map;
  };
  const summarize = (stay: StayCard): string =>
    joinParts([
      asNumber(stay.nights) ? `${asNumber(stay.nights)} 晚` : '',
      asString(stay.area),
      asString(stay.price_range),
      asString(stay.reason),
      asArray(stay.hotels).map(asString).filter(Boolean).join('、'),
    ]);
  const beforeStays = keyed(before);
  const afterStays = keyed(after);
  for (const key of unionKeys([...beforeStays.keys()], [...afterStays.keys()])) {
    const prev = beforeStays.get(key);
    const next = afterStays.get(key);
    const label = `住宿 · ${asString((next ?? prev)?.city) || key.split('#')[0]}`;
    if (!prev && next) {
      lines.push({ kind: 'added', label, after: summarize(next) });
    } else if (prev && !next) {
      lines.push({ kind: 'removed', label, before: summarize(prev) });
    } else if (prev && next) {
      const beforeText = summarize(prev);
      const afterText = summarize(next);
      if (beforeText !== afterText) lines.push({ kind: 'value', label, before: beforeText, after: afterText });
    }
  }
  return lines;
}

/** 提醒变化（按分类 + 标题对齐）。 */
function diffReminders(before: Record<string, unknown>, after: Record<string, unknown>): DiffLine[] {
  const lines: DiffLine[] = [];
  const keyed = (data: Record<string, unknown>): Map<string, { category: string; title: string; content: string }> => {
    const map = new Map<string, { category: string; title: string; content: string }>();
    for (const raw of asArray(data['reminders'])) {
      const item = asRecord(raw);
      const category = asString(item['category']);
      const title = asString(item['title']);
      map.set(`${category}|${title}`, { category, title, content: asString(item['content']) });
    }
    return map;
  };
  const beforeMap = keyed(before);
  const afterMap = keyed(after);
  for (const key of unionKeys([...beforeMap.keys()], [...afterMap.keys()])) {
    const prev = beforeMap.get(key);
    const next = afterMap.get(key);
    const label = `提醒 · ${(next ?? prev)?.title || key}`;
    if (!prev && next) lines.push({ kind: 'added', label, after: next.content });
    else if (prev && !next) lines.push({ kind: 'removed', label, before: prev.content });
    else if (prev && next && prev.content !== next.content) {
      lines.push({ kind: 'value', label, before: prev.content, after: next.content });
    }
  }
  return lines;
}

/** 总览变化。 */
function diffOverview(before: Record<string, unknown>, after: Record<string, unknown>): DiffLine[] {
  const lines: DiffLine[] = [];
  const prev = asRecord(before['overview']);
  const next = asRecord(after['overview']);
  const mapKpis = (record: Record<string, unknown>): Map<string, string> => {
    const map = new Map<string, string>();
    for (const raw of asArray(record['kpis'])) {
      const kpi = asRecord(raw);
      const label = asString(kpi['label']);
      const value = joinParts([asString(kpi['value']), asString(kpi['hint'])]);
      if (label) map.set(label, value);
    }
    return map;
  };
  const prevKpis = mapKpis(prev);
  const nextKpis = mapKpis(next);
  for (const key of unionKeys([...prevKpis.keys()], [...nextKpis.keys()])) {
    const beforeValue = prevKpis.get(key) ?? '';
    const afterValue = nextKpis.get(key) ?? '';
    if (beforeValue === afterValue) continue;
    lines.push({
      kind: !beforeValue ? 'added' : !afterValue ? 'removed' : 'value',
      label: `总览 · ${key}`,
      ...(beforeValue ? { before: beforeValue } : {}),
      ...(afterValue ? { after: afterValue } : {}),
    });
  }
  const routeText = (record: Record<string, unknown>): string =>
    asArray(record['route'])
      .map((raw) => asString(asRecord(raw)['name']))
      .filter(Boolean)
      .join(' → ');
  const prevRoute = routeText(prev);
  const nextRoute = routeText(next);
  if (prevRoute !== nextRoute) {
    lines.push({ kind: 'value', label: '总览 · 路线', before: prevRoute, after: nextRoute });
  }
  const decisionText = (record: Record<string, unknown>): string =>
    asArray(record['decisions']).map(asString).filter(Boolean).join('\n');
  const prevDecisions = decisionText(prev);
  const nextDecisions = decisionText(next);
  if (prevDecisions !== nextDecisions) {
    lines.push({ kind: 'value', label: '总览 · 决策说明', before: prevDecisions, after: nextDecisions });
  }
  return lines;
}

/** 地点字典变化（按 key 对齐）。 */
function diffPlaces(beforeNames: Map<string, string>, afterNames: Map<string, string>, before: Record<string, unknown>, after: Record<string, unknown>): DiffLine[] {
  const lines: DiffLine[] = [];
  const keyed = (data: Record<string, unknown>): Map<string, Place> => {
    const map = new Map<string, Place>();
    for (const raw of asArray(data['places'])) {
      const place = raw as Place;
      const key = asString(place.key);
      if (key) map.set(key, place);
    }
    return map;
  };
  const summarize = (place: Place): string =>
    joinParts([
      asString(place.name),
      placeTypeLabel(place.type),
      asString(place.address),
      asString(place.open_note),
    ]);
  const prevMap = keyed(before);
  const nextMap = keyed(after);
  for (const key of unionKeys([...prevMap.keys()], [...nextMap.keys()])) {
    const prevPlace = prevMap.get(key);
    const nextPlace = nextMap.get(key);
    const label = `地点 · ${placeName(key, beforeNames, afterNames)}`;
    if (!prevPlace && nextPlace) lines.push({ kind: 'added', label, after: summarize(nextPlace) });
    else if (prevPlace && !nextPlace) lines.push({ kind: 'removed', label, before: summarize(prevPlace) });
    else if (prevPlace && nextPlace) {
      const beforeText = summarize(prevPlace);
      const afterText = summarize(nextPlace);
      if (beforeText !== afterText) lines.push({ kind: 'value', label, before: beforeText, after: afterText });
    }
  }
  return lines;
}

const PLACE_INFO_FIELDS: ReadonlyArray<{ key: keyof PlaceInfo; label: string }> = [
  { key: 'desc', label: '描述' },
  { key: 'food', label: '吃什么' },
  { key: 'guide_url', label: '攻略链接' },
  { key: 'ticket_note', label: '门票说明' },
  { key: 'dress_note', label: '着装提示' },
];

/** 地点补充信息变化。 */
function diffPlaceInfos(before: Record<string, unknown>, after: Record<string, unknown>, beforeNames: Map<string, string>, afterNames: Map<string, string>): DiffLine[] {
  const lines: DiffLine[] = [];
  const prevMap = asRecord(before['place_infos']);
  const nextMap = asRecord(after['place_infos']);
  const keys = unionKeys(Object.keys(prevMap), Object.keys(nextMap));
  for (const key of keys) {
    const prev = asRecord(prevMap[key]);
    const next = asRecord(nextMap[key]);
    const name = placeName(key, beforeNames, afterNames);
    for (const field of PLACE_INFO_FIELDS) {
      const beforeText = asString(prev[field.key as string]);
      const afterText = asString(next[field.key as string]);
      if (beforeText === afterText) continue;
      lines.push({
        kind: !beforeText ? 'added' : !afterText ? 'removed' : 'value',
        label: `地点详情 · ${name} · ${field.label}`,
        ...(beforeText ? { before: beforeText } : {}),
        ...(afterText ? { after: afterText } : {}),
      });
    }
  }
  return lines;
}

const RATING_FIELDS: ReadonlyArray<{ key: keyof PlaceRating; label: string }> = [
  { key: 'score', label: '评分' },
  { key: 'platform', label: '平台' },
  { key: 'ticket', label: '门票' },
  { key: 'duration', label: '建议时长' },
  { key: 'verdict', label: '取舍' },
  { key: 'evidence', label: '依据' },
  { key: 'risk_flag', label: '风险提示' },
];

/** 口碑变化。 */
function diffRatings(before: Record<string, unknown>, after: Record<string, unknown>, beforeNames: Map<string, string>, afterNames: Map<string, string>): DiffLine[] {
  const lines: DiffLine[] = [];
  const prevMap = asRecord(before['ratings']);
  const nextMap = asRecord(after['ratings']);
  for (const key of unionKeys(Object.keys(prevMap), Object.keys(nextMap))) {
    const prev = asRecord(prevMap[key]);
    const next = asRecord(nextMap[key]);
    const name = placeName(key, beforeNames, afterNames);
    for (const field of RATING_FIELDS) {
      const beforeText = asString(prev[field.key as string]);
      const afterText = asString(next[field.key as string]);
      if (beforeText === afterText) continue;
      lines.push({
        kind: !beforeText ? 'added' : !afterText ? 'removed' : 'value',
        label: `口碑 · ${name} · ${field.label}`,
        ...(beforeText ? { before: beforeText } : {}),
        ...(afterText ? { after: afterText } : {}),
      });
    }
  }
  return lines;
}

/** 公交/班线明细变化。 */
function diffTransit(before: Record<string, unknown>, after: Record<string, unknown>): DiffLine[] {
  const lines: DiffLine[] = [];
  const prevMap = asRecord(before['transit_details']);
  const nextMap = asRecord(after['transit_details']);
  const fields: ReadonlyArray<{ key: string; label: string }> = [
    { key: 'line', label: '线路' },
    { key: 'first_last', label: '首末班' },
    { key: 'ticket_channel', label: '购票渠道' },
  ];
  for (const ref of unionKeys(Object.keys(prevMap), Object.keys(nextMap))) {
    const prev = asRecord(prevMap[ref]);
    const next = asRecord(nextMap[ref]);
    for (const field of fields) {
      const beforeText = asString(prev[field.key]);
      const afterText = asString(next[field.key]);
      if (beforeText === afterText) continue;
      lines.push({
        kind: !beforeText ? 'added' : !afterText ? 'removed' : 'value',
        label: `公交明细 · ${ref} · ${field.label}`,
        ...(beforeText ? { before: beforeText } : {}),
        ...(afterText ? { after: afterText } : {}),
      });
    }
  }
  return lines;
}

/** 行程基础信息变化（标题、副标题、meta）。 */
function diffMeta(before: Record<string, unknown>, after: Record<string, unknown>): DiffLine[] {
  const lines: DiffLine[] = [];
  const compare = (label: string, beforeText: string, afterText: string): void => {
    if (beforeText !== afterText) lines.push({ kind: 'value', label, before: beforeText, after: afterText });
  };
  compare('行程标题', asString(before['title']), asString(after['title']));
  compare('副标题', asString(before['subtitle']), asString(after['subtitle']));
  const prevMeta = asRecord(before['meta']);
  const nextMeta = asRecord(after['meta']);
  compare('出发地', asString(prevMeta['origin']), asString(nextMeta['origin']));
  compare(
    '目的地',
    asArray(prevMeta['destinations']).map(asString).filter(Boolean).join('、'),
    asArray(nextMeta['destinations']).map(asString).filter(Boolean).join('、'),
  );
  compare('出发日期', asString(prevMeta['date_from']), asString(nextMeta['date_from']));
  compare('返回日期', asString(prevMeta['date_to']), asString(nextMeta['date_to']));
  compare('出行人数', String(asNumber(prevMeta['travelers'])), String(asNumber(nextMeta['travelers'])));
  compare('总天数', String(asNumber(prevMeta['days'])), String(asNumber(nextMeta['days'])));
  compare('总晚数', String(asNumber(prevMeta['nights'])), String(asNumber(nextMeta['nights'])));
  return lines;
}

/**
 * 把结构化差异压成一句话，供工具返回或列表摘要使用。
 *
 * @param diff `diffTrips` 的结果
 * @returns 中文摘要（没有变化时明确说明无变化）
 */
export function summarizeTripDiff(diff: TripDiff | null | undefined): string {
  if (!diff) return '没有可对比的旧版本';
  if (!diff.has_changes) return '与基准版本一致，没有变化';
  const lines = diff.days.reduce((total, day) => total + day.lines.length, 0) +
    diff.sections.reduce((total, section) => total + section.lines.length, 0);
  const parts: string[] = [];
  if (diff.changed_day_nos.length > 0) parts.push(`第 ${diff.changed_day_nos.join('、')} 天有改动`);
  const sectionLabels = diff.sections.map((section) => section.label);
  if (sectionLabels.length > 0) parts.push(`涉及${sectionLabels.join('、')}`);
  return `${parts.join('；')}（共 ${lines} 处变化）`;
}

/**
 * 对比两份行程数据，产出结构化差异。
 *
 * @param before 基准行程（改前）
 * @param after 草稿行程（改后）
 * @returns 结构化差异；两边完全一致时 `has_changes === false`
 */
export function diffTrips(before: TripData | Record<string, unknown>, after: TripData | Record<string, unknown>): TripDiff {
  const beforeData = asRecord(before);
  const afterData = asRecord(after);
  const beforeNames = placeNameMap(beforeData);
  const afterNames = placeNameMap(afterData);

  const days = diffDays(beforeData, afterData, beforeNames, afterNames);
  const changedDayNos = days.filter((day) => day.changed).map((day) => day.day_no);

  const sections: TripDiffSection[] = [
    { key: 'meta', label: '行程信息', lines: diffMeta(beforeData, afterData) },
    { key: 'overview', label: '总览', lines: diffOverview(beforeData, afterData) },
    { key: 'stays', label: '住宿', lines: diffStays(beforeData, afterData) },
    { key: 'reminders', label: '特别提醒', lines: diffReminders(beforeData, afterData) },
    { key: 'places', label: '地点', lines: diffPlaces(beforeNames, afterNames, beforeData, afterData) },
    { key: 'place_infos', label: '地点详情', lines: diffPlaceInfos(beforeData, afterData, beforeNames, afterNames) },
    { key: 'ratings', label: '口碑', lines: diffRatings(beforeData, afterData, beforeNames, afterNames) },
    { key: 'transit_details', label: '公交明细', lines: diffTransit(beforeData, afterData) },
    { key: 'budget', label: '预算', lines: diffBudget(beforeData, afterData) },
  ].filter((section) => section.lines.length > 0) as TripDiffSection[];

  const hasChanges = changedDayNos.length > 0 || sections.length > 0;
  return { has_changes: hasChanges, changed_day_nos: changedDayNos, days, sections };
}
