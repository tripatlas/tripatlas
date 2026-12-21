/**
 * 行程语义操作：UI 就地编辑、AI 局部补丁与同步合并共用的唯一写入语言。
 *
 * 编译出的 TripData 视图是只读的；任何修改都先表达为 TripOp，由 `applyTripOps`
 * 在 v1 真源上确定性执行，再交给编译器重新生成视图。
 */
import {
  TRIP_MEAL_SLOTS,
  TRIP_MOVE_MODE_LABELS,
  TRIP_MOVE_MODES,
  TRIP_PLACE_TYPES,
  TRIP_REMINDER_CATEGORIES,
  TRIP_SLOTS,
  TRIP_STEP_ID_PATTERN,
  type TripCost,
  type TripCoords,
  type TripDay,
  type TripExtra,
  type TripMeal,
  type TripMealSlot,
  type TripMove,
  type TripMoveMode,
  type TripNight,
  type TripPlace,
  type TripPlaceType,
  type TripReminder,
  type TripSlot,
  type TripStep,
  type TripTicket,
  type Trip,
} from './types.js';
import { lookupGazetteer } from './gazetteer.js';
import { normalizeTripCoords } from './validate.js';

/** 操作非法（引用的天/步骤/地点不存在，或空标题等）时抛出。 */
export class TripOpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TripOpError';
  }
}

export interface TripPlaceRatingPatch {
  verdict?: '必去' | '值得去' | '可跳过' | null;
  duration?: string | null;
  evidence?: string | null;
  risk?: string | null;
}

export interface TripPlaceTipsPatch {
  dress?: string | null;
  food?: string | null;
  getting_there?: string | null;
  note?: string | null;
}

/** 地点字段补丁：字符串传 null、嵌套对象传 null 表示删除该字段。 */
export interface TripPlacePatch {
  name?: string;
  type?: TripPlaceType;
  city?: string | null;
  address?: string | null;
  open_note?: string | null;
  /** 可信坐标；null 清除，WGS-84 会在写入时归一为 GCJ-02。 */
  coords?: TripCoords | null;
  ticket?: TripTicket | null;
  rating?: TripPlaceRatingPatch | null;
  tips?: TripPlaceTipsPatch | null;
}

export type TripOp =
  | { op: 'setTitle'; title: string }
  | { op: 'setSummary'; summary: string[] }
  | { op: 'addSummary'; items: string[] }
  | { op: 'setDayTitle'; day_no: number; title: string }
  | { op: 'setSlotText'; day_no: number; slot: TripSlot; text: string }
  | { op: 'setMeal'; day_no: number; slot: TripMealSlot; text: string; cost?: TripCost | null }
  | { op: 'setDayNote'; day_no: number; note: string | null }
  | { op: 'setStepDo'; step_id: string; do: string }
  | { op: 'setStepSlot'; step_id: string; slot: TripSlot | null }
  | {
      op: 'addStep';
      day_no: number;
      /** 插到该步骤之后；缺省/ null 追加到当天末尾。 */
      after_step_id?: string | null;
      step: { id?: string; place: string; do: string; slot?: TripSlot; move?: TripMove };
    }
  | { op: 'removeStep'; step_id: string }
  | { op: 'moveStep'; step_id: string; to_day_no: number; to_index: number }
  | { op: 'setStepMove'; step_id: string; move: TripMove | null }
  | { op: 'setStepMoveMode'; step_id: string; mode: TripMoveMode }
  | { op: 'setPlaceName'; place_id: string; name: string }
  | { op: 'setPlaceCoords'; place_id: string; coords: TripCoords | null }
  | { op: 'updatePlace'; place_id: string; patch: TripPlacePatch }
  | { op: 'upsertPlace'; place_id: string; place: TripPlace; overwrite?: boolean }
  | { op: 'removePlace'; place_id: string }
  | { op: 'setNight'; day_no: number; night: TripNight | null }
  | { op: 'setReminders'; reminders: TripReminder[] }
  | { op: 'addReminder'; reminder: TripReminder }
  | { op: 'setExtras'; extras: TripExtra[] };

function cloneTrip(trip: Trip): Trip {
  return JSON.parse(JSON.stringify(trip)) as Trip;
}

function requireText(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new TripOpError(`${label}不能为空`);
  return value.trim();
}

function findDay(trip: Trip, dayNo: number): TripDay {
  if (!Number.isInteger(dayNo) || dayNo < 1 || dayNo > trip.days.length) {
    throw new TripOpError(`找不到第 ${String(dayNo)} 天`);
  }
  return trip.days[dayNo - 1] as TripDay;
}

interface StepLocation {
  day: TripDay;
  dayIndex: number;
  index: number;
  step: TripStep;
}

function findStep(trip: Trip, stepId: string): StepLocation {
  for (let d = 0; d < trip.days.length; d += 1) {
    const day = trip.days[d] as TripDay;
    for (let i = 0; i < day.steps.length; i += 1) {
      const step = day.steps[i] as TripStep;
      if (step.id === stepId) return { day, dayIndex: d, index: i, step };
    }
  }
  throw new TripOpError(`找不到步骤「${stepId}」`);
}

/** 编译器补的隐式接驳段（非真实步骤）。 */
export function isSyntheticSegmentId(segmentId: string): boolean {
  return segmentId.startsWith('__stay-');
}

/** 某天某步骤的生效时段（与编译器缺省规则一致）。 */
export function effectiveStepSlot(day: TripDay, index: number): TripSlot {
  const step = day.steps[index];
  if (step?.slot) return step.slot;
  if (index === 0) return 'morning';
  if (index === day.steps.length - 1) return 'evening';
  return 'afternoon';
}

/** 生成全局唯一的新步骤 id（`d{dayNo}-{n}`）。 */
export function nextStepId(trip: Trip, dayNo: number): string {
  const used = new Set<string>();
  for (const day of trip.days) for (const step of day.steps) used.add(step.id);
  for (let n = 1; n < 100000; n += 1) {
    const id = `d${dayNo}-${n}`;
    if (!used.has(id)) return id;
  }
  throw new TripOpError('无法分配新的步骤 id');
}

export function nextMoveMode(mode: TripMoveMode): TripMoveMode {
  const index = TRIP_MOVE_MODES.indexOf(mode);
  return TRIP_MOVE_MODES[(index + 1) % TRIP_MOVE_MODES.length] as TripMoveMode;
}

/** 视图里某步骤地点的显示名（词典命中用规范名，否则用原名）。 */
export function displayPlaceName(place: TripPlace | undefined, fallbackId: string): string {
  if (!place) return fallbackId;
  const hit = lookupGazetteer(place.name, place.type) ?? lookupGazetteer(place.name);
  return hit?.name ?? place.name;
}

function cleanNullable(value: string | null): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/** 改名/改地址/改城市后，provider / 行政区中心坐标失效；人工与导入显式坐标保留。 */
function invalidateProviderCoords(target: TripPlace): void {
  const source = target.coords?.source;
  if (source === 'provider' || source === 'offline_admin') delete target.coords;
}

function applyCoordsValue(target: TripPlace, coords: TripCoords | null, defaultSource?: TripCoords['source']): void {
  if (coords === null) {
    delete target.coords;
    return;
  }
  const normalized = normalizeTripCoords(coords, defaultSource);
  if (!normalized) {
    throw new TripOpError('坐标不合法：需要 lat(-90–90) / lng(-180–180)，crs 为 gcj02 或 wgs84');
  }
  target.coords = normalized;
}

function applyPlacePatch(target: TripPlace, patch: TripPlacePatch): void {
  const beforeName = target.name;
  const beforeCity = target.city ?? '';
  const beforeAddress = target.address ?? '';
  if (patch.name !== undefined) target.name = requireText(patch.name, '地点名称');
  if (patch.type !== undefined) {
    if (!(TRIP_PLACE_TYPES as readonly string[]).includes(patch.type)) {
      throw new TripOpError(`不支持的地点类型「${String(patch.type)}」`);
    }
    target.type = patch.type;
  }
  if (patch.city !== undefined) {
    const city = cleanNullable(patch.city);
    if (city) target.city = city;
    else delete target.city;
  }
  if (patch.address !== undefined) {
    const value = cleanNullable(patch.address);
    if (value) target.address = value;
    else delete target.address;
  }
  if (patch.coords !== undefined) {
    applyCoordsValue(target, patch.coords, 'manual');
  } else if (
    target.name !== beforeName ||
    (target.city ?? '') !== beforeCity ||
    (target.address ?? '') !== beforeAddress
  ) {
    invalidateProviderCoords(target);
  }
  if (patch.open_note !== undefined) {
    const value = cleanNullable(patch.open_note);
    if (value) target.open_note = value;
    else delete target.open_note;
  }
  if (patch.ticket !== undefined) {
    if (patch.ticket === null) delete target.ticket;
    else {
      target.ticket = {
        low: patch.ticket.low,
        high: patch.ticket.high,
        ...(patch.ticket.basis ? { basis: patch.ticket.basis } : {}),
        ...(patch.ticket.note?.trim() ? { note: patch.ticket.note.trim() } : {}),
        ...(patch.ticket.optional ? { optional: true } : {}),
      };
    }
  }
  if (patch.rating !== undefined) {
    const current = target.rating ?? {};
    if (patch.rating === null) {
      delete target.rating;
    } else {
      const next: NonNullable<TripPlace['rating']> = { ...current };
      for (const key of ['verdict', 'duration', 'evidence', 'risk'] as const) {
        if (patch.rating[key] !== undefined) {
          const value = patch.rating[key];
          if (value === null || value === '') delete next[key];
          else (next as Record<string, unknown>)[key] = typeof value === 'string' ? value.trim() : value;
        }
      }
      if (Object.keys(next).length > 0) target.rating = next;
      else delete target.rating;
    }
  }
  if (patch.tips !== undefined) {
    if (patch.tips === null) delete target.tips;
    else {
      const next: NonNullable<TripPlace['tips']> = { ...(target.tips ?? {}) };
      for (const key of ['dress', 'food', 'getting_there', 'note'] as const) {
        if (patch.tips[key] !== undefined) {
          const value = patch.tips[key];
          const cleaned = typeof value === 'string' ? value.trim() : '';
          if (cleaned) next[key] = cleaned;
          else delete next[key];
        }
      }
      if (Object.keys(next).length > 0) target.tips = next;
      else delete target.tips;
    }
  }
}

function applyOne(trip: Trip, op: TripOp): void {
  switch (op.op) {
    case 'setTitle': {
      trip.title = requireText(op.title, '行程标题');
      return;
    }
    case 'setSummary': {
      const summary = (Array.isArray(op.summary) ? op.summary : [])
        .map((line) => (typeof line === 'string' ? line.trim() : ''))
        .filter(Boolean);
      if (summary.length > 0) trip.summary = summary;
      else delete trip.summary;
      return;
    }
    case 'addSummary': {
      const items = (Array.isArray(op.items) ? op.items : [])
        .map((line) => (typeof line === 'string' ? line.trim() : ''))
        .filter(Boolean);
      if (items.length === 0) throw new TripOpError('新增要点不能为空');
      const existing = trip.summary ?? [];
      trip.summary = [...existing, ...items.filter((line) => !existing.includes(line))];
      return;
    }
    case 'setDayTitle': {
      findDay(trip, op.day_no).title = requireText(op.title, '当天标题');
      return;
    }
    case 'setSlotText': {
      const day = findDay(trip, op.day_no);
      if (!(TRIP_SLOTS as readonly string[]).includes(op.slot)) throw new TripOpError('未知时段');
      const indices: number[] = [];
      for (let i = 0; i < day.steps.length; i += 1) {
        if (effectiveStepSlot(day, i) === op.slot) indices.push(i);
      }
      if (indices.length === 0) return;
      const parts = String(op.text ?? '')
        .split('；')
        .map((part) => part.trim());
      if (parts.length === 1 && parts[0] === '') {
        // 清空该时段：保留结构（步骤不能没有 do），把每个步骤正文置为「自由安排」
        for (const i of indices) (day.steps[i] as TripStep).do = '自由安排';
        return;
      }
      const assigned: string[] = [];
      for (let k = 0; k < indices.length; k += 1) {
        const raw = (k < parts.length ? parts[k] : parts[parts.length - 1]) ?? '';
        assigned.push(raw);
      }
      // 多出来的片段并入最后一个步骤
      if (parts.length > indices.length) {
        const extra = parts.slice(indices.length - 1).join('；');
        assigned[assigned.length - 1] = extra;
      }
      for (let k = 0; k < indices.length; k += 1) {
        const i = indices[k] as number;
        const step = day.steps[i] as TripStep;
        let text = (assigned[k] ?? '').trim();
        const place = trip.places[step.place];
        const display = displayPlaceName(place, step.place);
        const original = place?.name ?? step.place;
        // 去掉编译器自动补的「（地点名）」后缀，避免重复
        for (const suffix of [`（${display}）`, `（${original}）`]) {
          if (text.endsWith(suffix) && !step.do.includes(display) && !step.do.includes(original)) {
            text = text.slice(0, -suffix.length).trim();
          }
        }
        if (text) step.do = text;
      }
      return;
    }
    case 'setMeal': {
      const day = findDay(trip, op.day_no);
      if (!(TRIP_MEAL_SLOTS as readonly string[]).includes(op.slot)) throw new TripOpError('未知餐次');
      const text = typeof op.text === 'string' ? op.text.trim() : '';
      const current = day.meals?.[op.slot];
      if (!text) {
        if (day.meals) {
          delete day.meals[op.slot];
          if (Object.keys(day.meals).length === 0) delete day.meals;
        }
        return;
      }
      const next: TripMeal = { text };
      if (op.cost !== undefined) {
        if (op.cost !== null) next.cost = op.cost;
      } else if (current?.cost) {
        next.cost = current.cost;
      }
      day.meals = { ...(day.meals ?? {}), [op.slot]: next };
      return;
    }
    case 'setDayNote': {
      const day = findDay(trip, op.day_no);
      const note = cleanNullable(op.note);
      if (note) day.note = note;
      else delete day.note;
      return;
    }
    case 'setStepDo': {
      const { step } = findStep(trip, op.step_id);
      step.do = requireText(op.do, '步骤正文');
      return;
    }
    case 'setStepSlot': {
      const { step } = findStep(trip, op.step_id);
      if (op.slot === null) delete step.slot;
      else if ((TRIP_SLOTS as readonly string[]).includes(op.slot)) step.slot = op.slot;
      else throw new TripOpError('未知时段');
      return;
    }
    case 'addStep': {
      const day = findDay(trip, op.day_no);
      if (!op.step || typeof op.step.place !== 'string' || !(op.step.place in trip.places)) {
        throw new TripOpError('新增步骤引用了不存在的地点');
      }
      const id = op.step.id ?? nextStepId(trip, op.day_no);
      if (!TRIP_STEP_ID_PATTERN.test(id)) throw new TripOpError(`步骤 id「${id}」格式不合法`);
      for (const d of trip.days) {
        if (d.steps.some((s) => s.id === id)) throw new TripOpError(`步骤 id「${id}」已存在`);
      }
      const step: TripStep = {
        id,
        place: op.step.place,
        do: requireText(op.step.do, '步骤正文'),
        ...(op.step.slot ? { slot: op.step.slot } : {}),
        ...(op.step.move ? { move: op.step.move } : {}),
      };
      if (op.after_step_id) {
        const loc = findStep(trip, op.after_step_id);
        const targetDay = day;
        if (loc.day !== targetDay) throw new TripOpError('after_step_id 不在目标天内');
        targetDay.steps.splice(loc.index + 1, 0, step);
      } else {
        day.steps.push(step);
      }
      return;
    }
    case 'removeStep': {
      const loc = findStep(trip, op.step_id);
      if (loc.day.steps.length <= 1) throw new TripOpError('每天至少保留一个步骤');
      loc.day.steps.splice(loc.index, 1);
      return;
    }
    case 'moveStep': {
      const loc = findStep(trip, op.step_id);
      const targetDay = findDay(trip, op.to_day_no);
      loc.day.steps.splice(loc.index, 1);
      const max = targetDay.steps.length;
      const index = Math.max(0, Math.min(Number.isInteger(op.to_index) ? op.to_index : max, max));
      targetDay.steps.splice(index, 0, loc.step);
      return;
    }
    case 'setStepMove': {
      const { step } = findStep(trip, op.step_id);
      if (op.move === null) delete step.move;
      else {
        if (!(TRIP_MOVE_MODES as readonly string[]).includes(op.move.mode)) throw new TripOpError('未知交通方式');
        step.move = { ...op.move, how: requireText(op.move.how, '交通说明') };
      }
      return;
    }
    case 'setStepMoveMode': {
      const { step } = findStep(trip, op.step_id);
      if (!(TRIP_MOVE_MODES as readonly string[]).includes(op.mode)) throw new TripOpError('未知交通方式');
      if (step.move) {
        step.move = { ...step.move, mode: op.mode, how: op.mode === step.move.mode ? step.move.how : TRIP_MOVE_MODE_LABELS[op.mode] };
      } else {
        step.move = { mode: op.mode, how: TRIP_MOVE_MODE_LABELS[op.mode] };
      }
      return;
    }
    case 'setPlaceName': {
      const place = trip.places[op.place_id];
      if (!place) throw new TripOpError(`找不到地点「${op.place_id}」`);
      const nextName = requireText(op.name, '地点名称');
      if (nextName !== place.name) {
        place.name = nextName;
        invalidateProviderCoords(place);
      }
      return;
    }
    case 'setPlaceCoords': {
      const place = trip.places[op.place_id];
      if (!place) throw new TripOpError(`找不到地点「${op.place_id}」`);
      applyCoordsValue(place, op.coords, 'manual');
      return;
    }
    case 'updatePlace': {
      const place = trip.places[op.place_id];
      if (!place) throw new TripOpError(`找不到地点「${op.place_id}」`);
      applyPlacePatch(place, op.patch ?? {});
      return;
    }
    case 'upsertPlace': {
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(op.place_id)) throw new TripOpError('地点 id 格式不合法');
      if (trip.places[op.place_id] && !op.overwrite) throw new TripOpError(`地点「${op.place_id}」已存在`);
      if (!op.place || typeof op.place.name !== 'string' || !op.place.name.trim()) throw new TripOpError('地点名称不能为空');
      if (!(TRIP_PLACE_TYPES as readonly string[]).includes(op.place.type)) throw new TripOpError('不支持的地点类型');
      const { coords: rawCoords, ...rest } = op.place;
      let coords: TripCoords | undefined;
      if (rawCoords !== undefined) {
        const normalized = normalizeTripCoords(rawCoords);
        if (!normalized) {
          throw new TripOpError('坐标不合法：需要 lat(-90–90) / lng(-180–180)，crs 为 gcj02 或 wgs84');
        }
        coords = normalized;
      }
      trip.places[op.place_id] = { ...rest, name: op.place.name.trim(), ...(coords ? { coords } : {}) };
      return;
    }
    case 'removePlace': {
      if (!(op.place_id in trip.places)) throw new TripOpError(`找不到地点「${op.place_id}」`);
      for (const day of trip.days) {
        if (day.steps.some((s) => s.place === op.place_id)) throw new TripOpError('该地点仍被步骤引用，先移除步骤');
        if (day.night && (day.night.area === op.place_id || day.night.hotel === op.place_id)) {
          throw new TripOpError('该地点仍被住宿引用，先调整当晚住宿');
        }
      }
      delete trip.places[op.place_id];
      return;
    }
    case 'setNight': {
      const day = findDay(trip, op.day_no);
      if (op.night === null) delete day.night;
      else day.night = op.night;
      return;
    }
    case 'setReminders': {
      for (const reminder of op.reminders) {
        const text =
          reminder && typeof reminder === 'object' && typeof reminder.text === 'string' ? reminder.text.trim() : '';
        const category = reminder && typeof reminder === 'object' ? reminder.category : undefined;
        if (!text) throw new TripOpError('提醒内容不能为空');
        if (!(TRIP_REMINDER_CATEGORIES as readonly string[]).includes(String(category))) {
          throw new TripOpError(`提醒类别必须是：${TRIP_REMINDER_CATEGORIES.join('、')}`);
        }
      }
      trip.reminders = op.reminders;
      return;
    }
    case 'addReminder': {
      const reminder = op.reminder;
      const text = reminder && typeof reminder === 'object' && typeof reminder.text === 'string' ? reminder.text.trim() : '';
      if (!text) throw new TripOpError('提醒内容不能为空');
      const category = reminder && typeof reminder === 'object' ? reminder.category : undefined;
      if (!(TRIP_REMINDER_CATEGORIES as readonly string[]).includes(String(category))) {
        throw new TripOpError(`提醒类别必须是：${TRIP_REMINDER_CATEGORIES.join('、')}`);
      }
      const existing = trip.reminders ?? [];
      if (existing.some((item) => item.text === text)) return;
      trip.reminders = [...existing, { category: category as TripReminder['category'], text }];
      return;
    }
    case 'setExtras': {
      if (op.extras.length > 0) trip.extras = op.extras;
      else delete trip.extras;
      return;
    }
    default: {
      const exhaustive: never = op;
      throw new TripOpError(`未知操作：${JSON.stringify(exhaustive)}`);
    }
  }
}

/** 对 v1 真源依次应用一组语义操作，返回新的 v1（不修改入参）。遇非法操作抛 TripOpError。 */
export function applyTripOps(trip: Trip, ops: TripOp[]): Trip {
  if (!Array.isArray(ops)) throw new TripOpError('ops 必须是数组');
  const next = cloneTrip(trip);
  for (const op of ops) {
    if (!op || typeof op !== 'object' || typeof (op as { op?: unknown }).op !== 'string') {
      throw new TripOpError('操作必须是带 op 字段的对象');
    }
    applyOne(next, op);
  }
  return next;
}

/* ────────────────────────── UI 编辑动作 → v1 操作 ────────────────────────── */

/** 把渲染器锚点（data-eid）的文字编辑翻译成 v1 操作。 */
export function opsForTextEdit(trip: Trip, eid: string, text: string): TripOp[] {
  if (eid.startsWith('seg:')) throw new TripOpError('交通方式请通过交通段操作修改，不支持文字编辑');
  if (!eid.startsWith('day:')) throw new TripOpError(`无法识别的锚点：${eid}`);
  const parts = eid.slice(4).split(':');
  const dayNo = Number(parts[0]);
  if (!Number.isInteger(dayNo) || dayNo < 1) throw new TripOpError(`无法识别的锚点：${eid}`);
  const day = findDay(trip, dayNo);
  const head = parts[1];
  if (head === 'title' && parts.length === 2) {
    if (!text.trim()) throw new TripOpError('当日标题不能为空');
    return [{ op: 'setDayTitle', day_no: dayNo, title: text }];
  }
  if (head === 'slot' && parts.length === 3) {
    const slot = parts[2] as TripSlot;
    if (!(TRIP_SLOTS as readonly string[]).includes(slot)) throw new TripOpError(`无法识别的锚点：${eid}`);
    return [{ op: 'setSlotText', day_no: dayNo, slot, text }];
  }
  if (head === 'meal' && parts.length === 3) {
    const slot = parts[2] as TripMealSlot;
    if (!(TRIP_MEAL_SLOTS as readonly string[]).includes(slot)) throw new TripOpError(`无法识别的锚点：${eid}`);
    return [{ op: 'setMeal', day_no: dayNo, slot, text }];
  }
  if (head === 'note' && parts.length === 2) {
    return [{ op: 'setDayNote', day_no: dayNo, note: text.trim() ? text : null }];
  }
  if (head === 'spot' && parts.length >= 3) {
    const placeKey = parts.slice(2).join(':');
    if (!(placeKey in trip.places)) throw new TripOpError(`找不到地点：${placeKey}`);
    if (!text.trim()) throw new TripOpError('地点名称不能为空');
    return [{ op: 'setPlaceName', place_id: placeKey, name: text }];
  }
  if (head === undefined && day) throw new TripOpError('日卡片容器不支持文字编辑');
  throw new TripOpError(`无法识别的锚点：${eid}`);
}

/** 当天按步骤顺序去重后的地点 key 列表（与编译视图 place_keys 一致）。 */
export function dayPlaceKeys(day: TripDay): string[] {
  const keys: string[] = [];
  for (const step of day.steps) if (!keys.includes(step.place)) keys.push(step.place);
  return keys;
}

/** 拖拽调整当天地点顺序：把第 fromIndex 个地点的首个步骤移到第 toIndex 个地点位置。 */
export function opsForReorderPlace(trip: Trip, dayNo: number, fromIndex: number, toIndex: number): TripOp[] {
  const day = findDay(trip, dayNo);
  const keys = dayPlaceKeys(day).filter((key) => key in trip.places);
  if (fromIndex === toIndex) return [];
  const fromKey = keys[fromIndex];
  const toKey = keys[toIndex];
  if (!fromKey || !toKey) throw new TripOpError('拖拽位置无效');
  const fromStepIndex = day.steps.findIndex((s) => s.place === fromKey);
  const toStepIndex = day.steps.findIndex((s) => s.place === toKey);
  if (fromStepIndex < 0 || toStepIndex < 0) throw new TripOpError('拖拽地点不在当天');
  const step = day.steps[fromStepIndex] as TripStep;
  const fromSlot = effectiveStepSlot(day, fromStepIndex);
  const targetSlot = effectiveStepSlot(day, toStepIndex);
  let target = toStepIndex;
  if (fromStepIndex < toStepIndex) target -= 1;
  if (toIndex > fromIndex) target += 1;
  const ops: TripOp[] = [{ op: 'moveStep', step_id: step.id, to_day_no: dayNo, to_index: target }];
  // 时间轴按 slot 排序：跨时段拖动时同步移动步骤的时段，否则界面顺序不会变化。
  if (fromSlot !== targetSlot) ops.push({ op: 'setStepSlot', step_id: step.id, slot: targetSlot });
  return ops;
}

/** 把某天的一个地点（其首个步骤）移动到另一天末尾。 */
export function opsForMovePlaceToDay(trip: Trip, fromDayNo: number, placeKey: string, toDayNo: number): TripOp[] {
  const fromDay = findDay(trip, fromDayNo);
  findDay(trip, toDayNo);
  if (fromDayNo === toDayNo) return [];
  const step = fromDay.steps.find((s) => s.place === placeKey);
  if (!step) throw new TripOpError('该地点不在当天');
  if (fromDay.steps.length <= 1) throw new TripOpError('每天至少保留一个步骤');
  const targetDay = findDay(trip, toDayNo);
  return [{ op: 'moveStep', step_id: step.id, to_day_no: toDayNo, to_index: targetDay.steps.length }];
}

/** 往某天末尾新增一个地点步骤（若地点不存在则先创建）。 */
export function opsForAddPlaceToDay(
  trip: Trip,
  dayNo: number,
  input: { placeId?: string; name: string; type?: TripPlaceType; city?: string },
): TripOp[] {
  findDay(trip, dayNo);
  const name = requireText(input.name, '地点名称');
  let placeId = input.placeId?.trim();
  if (!placeId) {
    const existing = Object.entries(trip.places).find(([, p]) => p.name === name);
    if (existing) placeId = existing[0];
  }
  if (!placeId) {
    let n = Object.keys(trip.places).length + 1;
    while (`place-${n}` in trip.places) n += 1;
    placeId = `place-${n}`;
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(placeId)) throw new TripOpError('地点 id 格式不合法');
  const ops: TripOp[] = [];
  if (!(placeId in trip.places)) {
    ops.push({
      op: 'upsertPlace',
      place_id: placeId,
      place: { name, type: input.type ?? 'spot', ...(input.city ? { city: input.city } : {}) },
    });
  }
  ops.push({ op: 'addStep', day_no: dayNo, step: { place: placeId, do: `游览${name}` } });
  return ops;
}

/** 从某天移除一个地点的全部步骤。 */
export function opsForRemovePlaceFromDay(trip: Trip, dayNo: number, placeKey: string): TripOp[] {
  const day = findDay(trip, dayNo);
  const steps = day.steps.filter((s) => s.place === placeKey);
  if (steps.length === 0) throw new TripOpError('该地点不在当天');
  if (steps.length >= day.steps.length) throw new TripOpError('每天至少保留一个步骤');
  return steps.map((step) => ({ op: 'removeStep' as const, step_id: step.id }));
}

/** 循环切换某个真实步骤的交通方式（隐式接驳段不可切换）。 */
export function opsForCycleSegmentMode(trip: Trip, segmentId: string): TripOp[] {
  if (isSyntheticSegmentId(segmentId)) throw new TripOpError('接驳段由编译器生成，不能直接切换交通方式');
  const loc = findStep(trip, segmentId);
  const current = loc.step.move?.mode ?? 'walk';
  return [{ op: 'setStepMoveMode', step_id: segmentId, mode: nextMoveMode(current) }];
}
