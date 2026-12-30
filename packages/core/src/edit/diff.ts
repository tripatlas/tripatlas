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
  SEGMENT_MODE_LABELS,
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

/** 可定位的行程位置：UI 据此滚动到对应卡片、折叠区或面板，不解析文案。 */
export type DiffTarget =
  | { kind: 'meta' }
  | { kind: 'overview'; part: 'kpis' | 'route' | 'decisions' }
  | { kind: 'stay'; index: number }
  | { kind: 'reminder'; index: number }
  | { kind: 'place'; key: string; openDetails?: boolean }
  | { kind: 'budget'; part: 'item' | 'total'; id?: string }
  | { kind: 'day'; day_no: number; part: 'day' | 'head' | 'slot' | 'note'; slot?: string }
  | { kind: 'segment'; day_no: number; segment_id: string; openDetails?: boolean };

/** 一行变化在改前 / 改后两份行程中的定位目标（新增只有改后，移除只有改前）。 */
export interface DiffTargets {
  before?: DiffTarget;
  after?: DiffTarget;
}

/** 结构化的一行变化（原值 → 新值，或新增/移除）。 */
export interface DiffLine {
  kind: DiffLineKind;
  /** 面向读者的短标签（如「上午」「午餐」「交通 · A → B · 方式」）。 */
  label: string;
  /** 原值（新增时缺省）。 */
  before?: string;
  /** 新值（移除时缺省）。 */
  after?: string;
  /** 可定位的行程位置（用于「看行程」跳转到指定位置）。 */
  targets?: DiffTargets;
}

/** 同时存在于两侧的目标。 */
function both(target: DiffTarget): DiffTargets {
  return { before: target, after: target };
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

/** 交通段的起终点路线文本。 */
function segmentRoute(
  segment: Record<string, unknown>,
  beforeNames: Map<string, string>,
  afterNames: Map<string, string>,
): string {
  const from = placeName(asString(segment['from_key']), beforeNames, afterNames);
  const to = placeName(asString(segment['to_key']), beforeNames, afterNames);
  return `${from} → ${to}`;
}

/** 交通段的一句话描述。 */
function segmentText(segment: Record<string, unknown>, beforeNames: Map<string, string>, afterNames: Map<string, string>): string {
  const mode = modeLabel(segment['mode']);
  return joinParts([segmentRoute(segment, beforeNames, afterNames), mode]);
}

/** 比较同一天的标题 / 日期 / 时段 / 地点 / 备注（餐食与交通由调用方追加）。 */
function diffDay(
  dayNo: number,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  beforeNames: Map<string, string>,
  afterNames: Map<string, string>,
): DiffLine[] {
  const lines: DiffLine[] = [];
  const headTargets = both({ kind: 'day', day_no: dayNo, part: 'head' });

  const beforeDate = asString(before['date']);
  const afterDate = asString(after['date']);
  if (differs(beforeDate, afterDate)) {
    lines.push({ kind: 'value', label: '日期', before: beforeDate, after: afterDate, targets: headTargets });
  }

  const beforeTitle = asString(before['title']);
  const afterTitle = asString(after['title']);
  if (differs(beforeTitle, afterTitle)) {
    lines.push({ kind: 'value', label: '标题', before: beforeTitle, after: afterTitle, targets: headTargets });
  }

  const beforeSlots = asRecord(before['slots']);
  const afterSlots = asRecord(after['slots']);
  for (const key of DAY_SLOT_KEYS) {
    const beforeText = asString(beforeSlots[key]);
    const afterText = asString(afterSlots[key]);
    if (differs(beforeText, afterText)) {
      lines.push({
        kind: 'value',
        label: DAY_SLOT_LABELS[key],
        before: beforeText,
        after: afterText,
        targets: both({ kind: 'day', day_no: dayNo, part: 'slot', slot: key }),
      });
    }
  }

  const beforeNote = asString(before['note']);
  const afterNote = asString(after['note']);
  if (differs(beforeNote, afterNote)) {
    const target: DiffTarget = { kind: 'day', day_no: dayNo, part: 'note' };
    lines.push({
      kind: 'value',
      label: '备注',
      before: beforeNote,
      after: afterNote,
      targets: {
        ...(beforeNote ? { before: target } : {}),
        ...(afterNote ? { after: target } : {}),
      },
    });
  }

  // 地点集合：按顺序比较 key；新增 / 移除分别成行。
  const beforeKeys = asArray(before['place_keys']).map(asString).filter(Boolean);
  const afterKeys = asArray(after['place_keys']).map(asString).filter(Boolean);
  const addedKeys = afterKeys.filter((key) => !beforeKeys.includes(key));
  const removedKeys = beforeKeys.filter((key) => !afterKeys.includes(key));
  const dayTargets = both({ kind: 'day', day_no: dayNo, part: 'day' });
  if (addedKeys.length > 0) {
    lines.push({
      kind: 'added',
      label: '新增地点',
      after: addedKeys.map((key) => placeName(key, beforeNames, afterNames)).join('、'),
      targets: { after: dayTargets.after! },
    });
  }
  if (removedKeys.length > 0) {
    lines.push({
      kind: 'removed',
      label: '移除地点',
      before: removedKeys.map((key) => placeName(key, beforeNames, afterNames)).join('、'),
      targets: { before: dayTargets.before! },
    });
  }
  if (addedKeys.length === 0 && removedKeys.length === 0 && beforeKeys.join('|') !== afterKeys.join('|')) {
    lines.push({
      kind: 'value',
      label: '地点顺序',
      before: beforeKeys.map((key) => placeName(key, beforeNames, afterNames)).join('、'),
      after: afterKeys.map((key) => placeName(key, beforeNames, afterNames)).join('、'),
      targets: dayTargets,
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
      lines.push({
        kind: 'added',
        label: '新增一天',
        after: title || `第 ${dayNo} 天`,
        targets: { after: { kind: 'day', day_no: dayNo, part: 'day' } },
      });
      appendDayMeals(lines, dayNo, {}, dayMealTextsFrom(afterMeals, afterDay, dayNo), true);
      appendSegmentChanges(lines, dayNo, [], afterSegments.get(dayNo) ?? [], beforeNames, afterNames);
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
        lines: [
          {
            kind: 'removed',
            label: '删除这一天',
            before: title || `第 ${dayNo} 天`,
            targets: { before: { kind: 'day', day_no: dayNo, part: 'day' } },
          },
        ],
      });
      continue;
    }
    const lines = diffDay(dayNo, beforeDay!, afterDay!, beforeNames, afterNames);
    appendDayMeals(lines, dayNo, dayMealTextsFrom(beforeMeals, beforeDay!, dayNo), dayMealTextsFrom(afterMeals, afterDay!, dayNo), false);
    appendSegmentChanges(lines, dayNo, beforeSegments.get(dayNo) ?? [], afterSegments.get(dayNo) ?? [], beforeNames, afterNames);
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
function appendDayMeals(
  lines: DiffLine[],
  dayNo: number,
  before: Record<string, string>,
  after: Record<string, string>,
  addedDay: boolean,
): void {
  for (const slot of MEAL_SLOTS) {
    const beforeText = before[slot] ?? '';
    const afterText = after[slot] ?? '';
    if (beforeText === afterText) continue;
    const target: DiffTarget = { kind: 'day', day_no: dayNo, part: 'slot', slot };
    if (addedDay) {
      if (afterText) {
        lines.push({ kind: 'added', label: MEAL_SLOT_LABELS[slot], after: afterText, targets: { after: target } });
      }
    } else {
      lines.push({
        kind: 'value',
        label: MEAL_SLOT_LABELS[slot],
        before: beforeText,
        after: afterText,
        targets: both(target),
      });
    }
  }
}

const SEGMENT_FIELDS: ReadonlyArray<{
  key: 'mode' | 'how' | 'duration' | 'cost_text' | 'alert';
  label: string;
  format: (value: unknown) => string;
  openDetails?: boolean;
}> = [
  { key: 'mode', label: '方式', format: (value) => modeLabel(value) },
  { key: 'how', label: '怎么坐', format: (value) => asString(value), openDetails: true },
  { key: 'duration', label: '耗时', format: (value) => asString(value) },
  { key: 'cost_text', label: '费用', format: (value) => asString(value) },
  { key: 'alert', label: '提醒', format: (value) => asString(value), openDetails: true },
];

/** 追加交通段变化（按 id 对齐；id 不对应时按描述对齐）。 */
function appendSegmentChanges(
  lines: DiffLine[],
  dayNo: number,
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
      lines.push({
        kind: 'added',
        label: '新增交通',
        after: segmentText(asRecord(next), beforeNames, afterNames),
        targets: { after: { kind: 'segment', day_no: dayNo, segment_id: id, openDetails: true } },
      });
      continue;
    }
    if (prev && !next) {
      lines.push({
        kind: 'removed',
        label: '移除交通',
        before: segmentText(asRecord(prev), beforeNames, afterNames),
        targets: { before: { kind: 'segment', day_no: dayNo, segment_id: id, openDetails: true } },
      });
      continue;
    }
    if (!prev || !next) continue;
    const prevRecord = asRecord(prev);
    const nextRecord = asRecord(next);
    const routeText = segmentRoute(nextRecord, beforeNames, afterNames);
    for (const field of SEGMENT_FIELDS) {
      const beforeValue = field.format(prevRecord[field.key]);
      const afterValue = field.format(nextRecord[field.key]);
      if (beforeValue !== afterValue) {
        lines.push({
          kind: 'value',
          label: `交通 · ${routeText} · ${field.label}`,
          before: beforeValue,
          after: afterValue,
          targets: both({
            kind: 'segment',
            day_no: dayNo,
            segment_id: id,
            ...(field.openDetails ? { openDetails: true } : {}),
          }),
        });
      }
    }
    const beforeRoute = `${asString(prevRecord['from_key'])}|${asString(prevRecord['to_key'])}`;
    const afterRoute = `${asString(nextRecord['from_key'])}|${asString(nextRecord['to_key'])}`;
    if (beforeRoute !== afterRoute) {
      lines.push({
        kind: 'value',
        label: `交通 · ${routeText} · 路线`,
        before: segmentRoute(prevRecord, beforeNames, afterNames),
        after: routeText,
        targets: both({ kind: 'segment', day_no: dayNo, segment_id: id }),
      });
    }
  }
}

/**
 * 预算项按语义键匹配：编译时的 `b1…bn` 只是顺序编号，前面某天增删一项就会让后面整体错位；
 * 用类别 + node_key（交通段 step id / 餐食时段 / 门票地点 / 住宿节点）或 extras 的天与序号对齐。
 */
function budgetEntryBaseKey(item: BudgetItem): string {
  const category = asString(item.category);
  const nodeKey = asString(item.node_key).trim();
  if (nodeKey !== '') return `${category}|${nodeKey}`;
  return `${category}|extras|${asNumber(item.day_no)}`;
}

function budgetEntries(data: Record<string, unknown>): Map<string, BudgetItem> {
  const map = new Map<string, BudgetItem>();
  const seen = new Map<string, number>();
  for (const raw of asArray(data['budget_items'])) {
    const item = raw as BudgetItem;
    const base = budgetEntryBaseKey(item);
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    map.set(count === 1 ? base : `${base}#${count}`, item);
  }
  return map;
}

function budgetItemLabel(item: BudgetItem): string {
  const day = asNumber(item.day_no) > 0 ? `第 ${asNumber(item.day_no)} 天 · ` : '';
  return `${day}${asString(item.category)} · ${asString(item.item)}`;
}

/** 预算变化（逐项可见内容 + 合计；内部关联键不进入文案差异）。 */
function diffBudget(before: Record<string, unknown>, after: Record<string, unknown>): DiffLine[] {
  const lines: DiffLine[] = [];
  const beforeItems = budgetEntries(before);
  const afterItems = budgetEntries(after);
  const itemTarget = (id: string): DiffTarget => ({ kind: 'budget', part: 'item', id });
  const keys = unionKeys([...beforeItems.keys()], [...afterItems.keys()]);
  for (const key of keys) {
    const prev = beforeItems.get(key);
    const next = afterItems.get(key);
    if (!prev && next) {
      lines.push({
        kind: 'added',
        label: `预算 · ${budgetItemLabel(next)}`,
        after: rangeText(next.low, next.high),
        targets: { after: itemTarget(next.id) },
      });
      continue;
    }
    if (prev && !next) {
      lines.push({
        kind: 'removed',
        label: `预算 · ${budgetItemLabel(prev)}`,
        before: rangeText(prev.low, prev.high),
        targets: { before: itemTarget(prev.id) },
      });
      continue;
    }
    if (!prev || !next) continue;
    const targets = both(itemTarget(next.id));
    if (budgetItemLabel(prev) !== budgetItemLabel(next)) {
      lines.push({
        kind: 'value',
        label: '预算项归属',
        before: budgetItemLabel(prev),
        after: budgetItemLabel(next),
        targets,
      });
    }
    const amountChanged = asNumber(prev.low) !== asNumber(next.low) || asNumber(prev.high) !== asNumber(next.high);
    if (amountChanged) {
      lines.push({
        kind: 'value',
        label: `预算 · ${budgetItemLabel(next)}`,
        before: rangeText(prev.low, prev.high),
        after: rangeText(next.low, next.high),
        targets,
      });
    }
    const beforeNote = asString(prev.note);
    const afterNote = asString(next.note);
    if (beforeNote !== afterNote) {
      lines.push({ kind: 'value', label: `预算说明 · ${budgetItemLabel(next)}`, before: beforeNote, after: afterNote, targets });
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
      targets: both({ kind: 'budget', part: 'total' }),
    });
  }
  return lines;
}

/** 住宿变化（按城市 + 出现顺序对齐）。 */
function diffStays(before: Record<string, unknown>, after: Record<string, unknown>): DiffLine[] {
  const lines: DiffLine[] = [];
  const keyed = (data: Record<string, unknown>): Map<string, { stay: StayCard; index: number }> => {
    const map = new Map<string, { stay: StayCard; index: number }>();
    const seen = new Map<string, number>();
    asArray(data['stays']).forEach((raw, index) => {
      const stay = raw as StayCard;
      const base = asString(stay.city);
      const count = (seen.get(base) ?? 0) + 1;
      seen.set(base, count);
      map.set(count === 1 ? base : `${base}#${count}`, { stay, index });
    });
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
    const prevEntry = beforeStays.get(key);
    const nextEntry = afterStays.get(key);
    const prev = prevEntry?.stay;
    const next = nextEntry?.stay;
    const label = `住宿 · ${asString((next ?? prev)?.city) || key.split('#')[0]}`;
    if (!prevEntry && nextEntry) {
      lines.push({
        kind: 'added',
        label,
        after: summarize(nextEntry.stay),
        targets: { after: { kind: 'stay', index: nextEntry.index } },
      });
    } else if (prevEntry && !nextEntry) {
      lines.push({
        kind: 'removed',
        label,
        before: summarize(prevEntry.stay),
        targets: { before: { kind: 'stay', index: prevEntry.index } },
      });
    } else if (prevEntry && nextEntry) {
      const beforeText = summarize(prevEntry.stay);
      const afterText = summarize(nextEntry.stay);
      if (beforeText !== afterText) {
        lines.push({
          kind: 'value',
          label,
          before: beforeText,
          after: afterText,
          targets: {
            before: { kind: 'stay', index: prevEntry.index },
            after: { kind: 'stay', index: nextEntry.index },
          },
        });
      }
    }
  }
  return lines;
}

/** 提醒变化（按分类 + 出现顺序对齐；同分类多条不再靠标题区分）。 */
function diffReminders(before: Record<string, unknown>, after: Record<string, unknown>): DiffLine[] {
  const lines: DiffLine[] = [];
  type Entry = { category: string; content: string; index: number; ordinal: number };
  const keyed = (data: Record<string, unknown>): Map<string, Entry> => {
    const map = new Map<string, Entry>();
    const seen = new Map<string, number>();
    asArray(data['reminders']).forEach((raw, index) => {
      const item = asRecord(raw);
      const category = asString(item['category']);
      const ordinal = (seen.get(category) ?? 0) + 1;
      seen.set(category, ordinal);
      map.set(`${category}|${ordinal}`, { category, content: asString(item['content']), index, ordinal });
    });
    return map;
  };
  const beforeMap = keyed(before);
  const afterMap = keyed(after);
  for (const key of unionKeys([...beforeMap.keys()], [...afterMap.keys()])) {
    const prev = beforeMap.get(key);
    const next = afterMap.get(key);
    const sample = (next ?? prev)!;
    const label = `提醒 · ${sample.category || '未分类'}${sample.ordinal > 1 ? `（第 ${sample.ordinal} 条）` : ''}`;
    if (!prev && next) {
      lines.push({ kind: 'added', label, after: next.content, targets: { after: { kind: 'reminder', index: next.index } } });
    } else if (prev && !next) {
      lines.push({ kind: 'removed', label, before: prev.content, targets: { before: { kind: 'reminder', index: prev.index } } });
    } else if (prev && next && prev.content !== next.content) {
      lines.push({
        kind: 'value',
        label,
        before: prev.content,
        after: next.content,
        targets: {
          before: { kind: 'reminder', index: prev.index },
          after: { kind: 'reminder', index: next.index },
        },
      });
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
      targets: both({ kind: 'overview', part: 'kpis' }),
    });
  }
  const routeText = (record: Record<string, unknown>): string =>
    asArray(record['route'])
      .map((raw) => {
        const node = asRecord(raw);
        const name = asString(node['name']);
        const kind = asString(node['kind']);
        if (!name) return '';
        if (kind === 'origin') return `${name}（起点）`;
        if (kind === 'home') return `${name}（返程）`;
        return name;
      })
      .filter(Boolean)
      .join(' → ');
  const prevRoute = routeText(prev);
  const nextRoute = routeText(next);
  if (prevRoute !== nextRoute) {
    lines.push({
      kind: 'value',
      label: '总览 · 路线',
      before: prevRoute,
      after: nextRoute,
      targets: both({ kind: 'overview', part: 'route' }),
    });
  }
  const decisionText = (record: Record<string, unknown>): string =>
    asArray(record['decisions']).map(asString).filter(Boolean).join('\n');
  const prevDecisions = decisionText(prev);
  const nextDecisions = decisionText(next);
  if (prevDecisions !== nextDecisions) {
    lines.push({
      kind: 'value',
      label: '总览 · 决策说明',
      before: prevDecisions,
      after: nextDecisions,
      targets: both({ kind: 'overview', part: 'decisions' }),
    });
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
  // 只比较会在行程里展示的内容；type / 坐标 / 坐标系属于地图结构字段，不进文案差异。
  const summarize = (place: Place): string =>
    joinParts([asString(place.name), asString(place.address), asString(place.open_note)]);
  const prevMap = keyed(before);
  const nextMap = keyed(after);
  for (const key of unionKeys([...prevMap.keys()], [...nextMap.keys()])) {
    const prevPlace = prevMap.get(key);
    const nextPlace = nextMap.get(key);
    const label = `地点 · ${placeName(key, beforeNames, afterNames)}`;
    if (!prevPlace && nextPlace) {
      lines.push({
        kind: 'added',
        label,
        after: summarize(nextPlace),
        targets: { after: { kind: 'place', key, openDetails: true } },
      });
    } else if (prevPlace && !nextPlace) {
      lines.push({
        kind: 'removed',
        label,
        before: summarize(prevPlace),
        targets: { before: { kind: 'place', key, openDetails: true } },
      });
    } else if (prevPlace && nextPlace) {
      const beforeText = summarize(prevPlace);
      const afterText = summarize(nextPlace);
      if (beforeText !== afterText) {
        lines.push({
          kind: 'value',
          label,
          before: beforeText,
          after: afterText,
          targets: both({ kind: 'place', key, openDetails: true }),
        });
      }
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
      const target: DiffTarget = { kind: 'place', key, openDetails: true };
      const targets: DiffTargets =
        !beforeText ? { after: target } : !afterText ? { before: target } : both(target);
      lines.push({
        kind: !beforeText ? 'added' : !afterText ? 'removed' : 'value',
        label: `地点详情 · ${name} · ${field.label}`,
        ...(beforeText ? { before: beforeText } : {}),
        ...(afterText ? { after: afterText } : {}),
        targets,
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
      const target: DiffTarget = { kind: 'place', key, openDetails: true };
      const targets: DiffTargets =
        !beforeText ? { after: target } : !afterText ? { before: target } : both(target);
      lines.push({
        kind: !beforeText ? 'added' : !afterText ? 'removed' : 'value',
        label: `口碑 · ${name} · ${field.label}`,
        ...(beforeText ? { before: beforeText } : {}),
        ...(afterText ? { after: afterText } : {}),
        targets,
      });
    }
  }
  return lines;
}

/** 解析公交明细 ref 对应的交通段。 */
function segmentOfRef(data: Record<string, unknown>, ref: string): Segment | undefined {
  const match = /^(\d+)\|(.+)>(.+)$/.exec(ref);
  if (!match) return undefined;
  const dayNo = Number(match[1]);
  const fromKey = match[2];
  const toKey = match[3];
  return (asArray(data['segments']) as Segment[]).find(
    (segment) => segment.day_no === dayNo && segment.from_key === fromKey && segment.to_key === toKey,
  );
}

/** 公交/班线明细变化（label 使用日期与路线名，不再暴露内部 ref）。 */
function diffTransit(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  beforeNames: Map<string, string>,
  afterNames: Map<string, string>,
): DiffLine[] {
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
    const prevSegment = segmentOfRef(before, ref);
    const nextSegment = segmentOfRef(after, ref);
    const match = /^(\d+)\|(.+)>(.+)$/.exec(ref);
    const refLabel = match
      ? `第 ${Number(match[1])} 天 · ${placeName(match[2] ?? '', beforeNames, afterNames)} → ${placeName(match[3] ?? '', beforeNames, afterNames)}`
      : ref;
    const targets: DiffTargets = {
      ...(prevSegment
        ? {
            before: {
              kind: 'segment' as const,
              day_no: prevSegment.day_no,
              segment_id: prevSegment.id,
              openDetails: true,
            },
          }
        : {}),
      ...(nextSegment
        ? {
            after: {
              kind: 'segment' as const,
              day_no: nextSegment.day_no,
              segment_id: nextSegment.id,
              openDetails: true,
            },
          }
        : {}),
    };
    const hasTargets = Boolean(targets.before || targets.after);
    for (const field of fields) {
      const beforeText = asString(prev[field.key]);
      const afterText = asString(next[field.key]);
      if (beforeText === afterText) continue;
      const line: DiffLine = {
        kind: !beforeText ? 'added' : !afterText ? 'removed' : 'value',
        label: `公交明细 · ${refLabel} · ${field.label}`,
        ...(beforeText ? { before: beforeText } : {}),
        ...(afterText ? { after: afterText } : {}),
      };
      if (hasTargets) line.targets = targets;
      lines.push(line);
    }
  }
  return lines;
}

/** 行程基础信息变化（标题与 meta；头部摘要由 meta 生成，不再比较副标题）。 */
function diffMeta(before: Record<string, unknown>, after: Record<string, unknown>): DiffLine[] {
  const lines: DiffLine[] = [];
  const compare = (label: string, beforeText: string, afterText: string): void => {
    if (beforeText !== afterText) {
      lines.push({ kind: 'value', label, before: beforeText, after: afterText, targets: both({ kind: 'meta' }) });
    }
  };
  compare('行程标题', asString(before['title']), asString(after['title']));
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
    { key: 'transit_details', label: '公交明细', lines: diffTransit(beforeData, afterData, beforeNames, afterNames) },
    { key: 'budget', label: '预算', lines: diffBudget(beforeData, afterData) },
  ].filter((section) => section.lines.length > 0) as TripDiffSection[];

  const hasChanges = changedDayNos.length > 0 || sections.length > 0;
  return { has_changes: hasChanges, changed_day_nos: changedDayNos, days, sections };
}
