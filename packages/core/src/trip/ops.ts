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
  type TripEditScope,
} from './types.js';
import { normalizeTripCoords } from './validate.js';
import {
  normalizeTripEditScope,
  scopeAfterAddDay,
  scopeAfterRemoveDay,
  tripOpScopeViolation,
  TripOpScopeError,
} from './scope.js';

export { TripOpScopeError };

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
  /** 可信坐标；null 清除，WGS-84 / BD-09 会在写入时归一为 GCJ-02。 */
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
  | { op: 'setSlotOverview'; day_no: number; slot: TripSlot; text: string }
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
  | { op: 'setExtras'; extras: TripExtra[] }
  | { op: 'replaceDay'; day_no: number; day: TripDay }
  | { op: 'addDay'; day_no?: number; day: TripDay }
  | { op: 'removeDay'; day_no: number }
  | { op: 'reorderDay'; from_day_no: number; to_day_no: number };

function cloneTrip(trip: Trip): Trip {
  return JSON.parse(JSON.stringify(trip)) as Trip;
}

function requireText(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new TripOpError(`${label}不能为空`);
  return value.trim();
}

/** 可选 move.from 必须指向已有地点；返回去空白后的 move。 */
function requireMoveFrom(trip: Trip, move: TripMove | undefined): void {
  if (!move || move.from === undefined) return;
  if (typeof move.from !== 'string' || !move.from.trim()) {
    throw new TripOpError('move.from 不能为空');
  }
  if (!(move.from.trim() in trip.places)) {
    throw new TripOpError(`交通段出发地点不存在：「${move.from}」`);
  }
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
  const used = collectStepIds(trip);
  return allocateStepId(dayNo, used);
}

/** 收集全部天中已使用的步骤 id（整日替换时可排除将被替换的那一天）。 */
function collectStepIds(trip: Trip, excludeDayIndex?: number): Set<string> {
  const used = new Set<string>();
  trip.days.forEach((day, index) => {
    if (index === excludeDayIndex) return;
    for (const step of day.steps) used.add(step.id);
  });
  return used;
}

/** 在 used 集合中分配一个未占用的 `d{dayNo}-{n}` 并登记。 */
function allocateStepId(dayNo: number, used: Set<string>): string {
  for (let n = 1; n < 100000; n += 1) {
    const id = `d${dayNo}-${n}`;
    if (!used.has(id)) {
      used.add(id);
      return id;
    }
  }
  throw new TripOpError('无法分配新的步骤 id');
}

/** 校验并整理整日传入的新天对象（replaceDay/addDay 共用）。 */
function prepareIncomingDay(trip: Trip, raw: TripDay, dayNo: number, used: Set<string>): TripDay {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TripOpError('行程天必须是对象');
  const copy = JSON.parse(JSON.stringify(raw)) as TripDay;
  const title = requireText(copy.title, '当天标题');
  const rawSteps = (copy as { steps?: unknown }).steps;
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) throw new TripOpError('每天至少需要一个步骤');
  const steps: TripStep[] = [];
  for (const rawStep of rawSteps) {
    if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) throw new TripOpError('步骤必须是对象');
    const step = rawStep as TripStep & { id?: unknown; place?: unknown; do?: unknown; slot?: unknown };
    const place = typeof step.place === 'string' ? step.place.trim() : '';
    if (!place || !(place in trip.places)) throw new TripOpError(`步骤引用了不存在的地点「${String(step.place ?? '')}」`);
    requireMoveFrom(trip, step.move);
    const doText = requireText(step.do, '步骤 do');
    let id: string;
    if (step.id !== undefined) {
      if (typeof step.id !== 'string' || !TRIP_STEP_ID_PATTERN.test(step.id)) {
        throw new TripOpError(`步骤 id「${String(step.id)}」不合法`);
      }
      if (used.has(step.id)) throw new TripOpError(`步骤 id「${step.id}」已存在`);
      id = step.id;
      used.add(id);
    } else {
      id = allocateStepId(dayNo, used);
    }
    if (step.slot !== undefined && !(TRIP_SLOTS as readonly string[]).includes(String(step.slot))) {
      throw new TripOpError(`步骤时段不合法：${String(step.slot)}`);
    }
    steps.push({ ...step, id, place, do: doText } as TripStep);
  }
  let meals: TripDay['meals'];
  if (copy.meals !== undefined) {
    if (!copy.meals || typeof copy.meals !== 'object' || Array.isArray(copy.meals)) throw new TripOpError('meals 必须是对象');
    const cleanMeals: Partial<Record<TripMealSlot, TripMeal>> = {};
    for (const [slot, rawMeal] of Object.entries(copy.meals)) {
      if (!(TRIP_MEAL_SLOTS as readonly string[]).includes(slot)) throw new TripOpError('餐食时段只能是 breakfast/lunch/dinner');
      if (!rawMeal || typeof rawMeal !== 'object' || Array.isArray(rawMeal)) throw new TripOpError('餐食必须是对象');
      const meal = rawMeal as TripMeal;
      cleanMeals[slot as TripMealSlot] = { ...meal, text: requireText(meal.text, '餐食 text') };
    }
    if (Object.keys(cleanMeals).length > 0) meals = cleanMeals;
  }
  let night: TripNight | undefined;
  if (copy.night !== undefined && copy.night !== null) {
    if (typeof copy.night !== 'object' || Array.isArray(copy.night)) throw new TripOpError('night 必须是对象');
    night = copy.night;
  }
  const note = typeof copy.note === 'string' && copy.note.trim() ? copy.note.trim() : undefined;
  return {
    title,
    steps,
    ...(meals ? { meals } : {}),
    ...(night ? { night } : {}),
    ...(note ? { note } : {}),
  };
}

/** 增删/重排天后同步 extras.day；mapDay 返回 null 表示该 extra 随天删除。 */
function mapExtrasDays(trip: Trip, mapDay: (day: number) => number | null): void {
  if (!trip.extras) return;
  const next: TripExtra[] = [];
  for (const extra of trip.extras) {
    if (extra.day === undefined) {
      next.push(extra);
      continue;
    }
    const mapped = mapDay(extra.day);
    if (mapped === null) continue;
    next.push({ ...extra, day: mapped });
  }
  if (next.length > 0) trip.extras = next;
  else delete trip.extras;
}

export function nextMoveMode(mode: TripMoveMode): TripMoveMode {
  const index = TRIP_MOVE_MODES.indexOf(mode);
  return TRIP_MOVE_MODES[(index + 1) % TRIP_MOVE_MODES.length] as TripMoveMode;
}

/** 视图里某步骤地点的显示名。 */
export function displayPlaceName(place: TripPlace | undefined, fallbackId: string): string {
  if (!place) return fallbackId;
  return place.name || fallbackId;
}

function cleanNullable(value: string | null): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/** 改名/改地址/改城市后，已解析坐标失效；仅保留人工锁定（manual）坐标。 */
function invalidateProviderCoords(target: TripPlace): void {
  if (target.coords?.source !== 'manual') delete target.coords;
}

function applyCoordsValue(target: TripPlace, coords: TripCoords | null, defaultSource?: TripCoords['source']): void {
  if (coords === null) {
    delete target.coords;
    return;
  }
  const normalized = normalizeTripCoords(coords, defaultSource);
  if (!normalized) {
    throw new TripOpError('坐标不合法：需要 lat(-90–90) / lng(-180–180)，crs 为 gcj02 / wgs84 / bd09');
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
      const rawText = String(op.text ?? '').trim();
      if (rawText === '') {
        // 清空该时段：保留结构（步骤不能没有 do），把每个步骤正文置为「自由安排」
        for (const i of indices) (day.steps[i] as TripStep).do = '自由安排';
        return;
      }
      const parts = rawText.split('；').map((part) => part.trim());
      let assigned: string[];
      if (indices.length === 1) {
        // 单个步骤没有分段歧义：整段文案（含自然出现的「；」）都属于该步骤。
        assigned = [rawText];
      } else {
        // 多个步骤必须逐段与步骤一一对应；段数或空段不匹配时明确拒绝，
        // 不再把空段跳过或把旧文案留给未覆盖的步骤（重编译后旧文案会重新拼回末尾）。
        if (parts.length !== indices.length) {
          throw new TripOpError(
            `该时段有 ${indices.length} 个步骤，需用「；」分成 ${indices.length} 段逐段填写（当前 ${parts.length} 段）`,
          );
        }
        if (parts.some((part) => part === '')) {
          throw new TripOpError(`该时段有 ${indices.length} 个步骤，每段步骤正文都不能为空`);
        }
        assigned = parts;
      }
      for (let k = 0; k < indices.length; k += 1) {
        const i = indices[k] as number;
        const step = day.steps[i] as TripStep;
        const raw = (assigned[k] ?? '').trim();
        let text = raw;
        const place = trip.places[step.place];
        const display = displayPlaceName(place, step.place);
        const original = place?.name ?? step.place;
        // 去掉编译器自动补的「（地点名）」后缀，避免重复
        for (const suffix of [`（${display}）`, `（${original}）`]) {
          if (text.endsWith(suffix) && !step.do.includes(display) && !step.do.includes(original)) {
            text = text.slice(0, -suffix.length).trim();
          }
        }
        // 只写了自动后缀时保留原输入，绝不留下空步骤或沿用旧值。
        step.do = text || raw;
      }
      return;
    }
    case 'setSlotOverview': {
      const day = findDay(trip, op.day_no);
      if (!(TRIP_SLOTS as readonly string[]).includes(op.slot)) throw new TripOpError('未知时段');
      const text = typeof op.text === 'string' ? op.text.trim() : '';
      // 空串也是一次显式覆盖：不再回退到步骤文案拼接，而是不显示该时段总览。
      day.slot_overviews = { ...(day.slot_overviews ?? {}), [op.slot]: text };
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
      requireMoveFrom(trip, op.step.move);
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
        requireMoveFrom(trip, op.move);
        step.move = {
          ...op.move,
          ...(typeof op.move.from === 'string' && op.move.from.trim() ? { from: op.move.from.trim() } : {}),
          how: requireText(op.move.how, '交通说明'),
        };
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
        const normalized = normalizeTripCoords(rawCoords, 'manual');
        if (!normalized) {
          throw new TripOpError('坐标不合法：需要 lat(-90–90) / lng(-180–180)，crs 为 gcj02 / wgs84 / bd09');
        }
        coords = normalized;
      }
      trip.places[op.place_id] = { ...rest, name: op.place.name.trim(), ...(coords ? { coords } : {}) };
      return;
    }
    case 'removePlace': {
      if (!(op.place_id in trip.places)) throw new TripOpError(`找不到地点「${op.place_id}」`);
      for (const day of trip.days) {
        if (day.steps.some((s) => s.place === op.place_id || s.move?.from === op.place_id)) {
          throw new TripOpError('该地点仍被步骤引用，先移除步骤');
        }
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
    case 'replaceDay': {
      findDay(trip, op.day_no);
      const index = op.day_no - 1;
      const used = collectStepIds(trip, index);
      trip.days[index] = prepareIncomingDay(trip, op.day, op.day_no, used);
      return;
    }
    case 'addDay': {
      const insertIndex = op.day_no === undefined ? trip.days.length : op.day_no - 1;
      if (!Number.isInteger(insertIndex) || insertIndex < 0 || insertIndex > trip.days.length) {
        throw new TripOpError(`加天位置不合法：第 ${String(op.day_no)} 天（可在 1–${trip.days.length + 1} 之间）`);
      }
      const dayNo = insertIndex + 1;
      const used = collectStepIds(trip);
      const newDay = prepareIncomingDay(trip, op.day, dayNo, used);
      trip.days.splice(insertIndex, 0, newDay);
      mapExtrasDays(trip, (d) => (d >= dayNo ? d + 1 : d));
      return;
    }
    case 'removeDay': {
      if (trip.days.length <= 1) throw new TripOpError('行程至少需要保留 1 天');
      findDay(trip, op.day_no);
      trip.days.splice(op.day_no - 1, 1);
      mapExtrasDays(trip, (d) => (d === op.day_no ? null : d > op.day_no ? d - 1 : d));
      return;
    }
    case 'reorderDay': {
      findDay(trip, op.from_day_no);
      findDay(trip, op.to_day_no);
      const from = op.from_day_no;
      const to = op.to_day_no;
      if (from === to) return;
      const [moved] = trip.days.splice(from - 1, 1);
      if (!moved) throw new TripOpError(`找不到第 ${String(from)} 天`);
      trip.days.splice(to - 1, 0, moved);
      mapExtrasDays(trip, (d) => {
        if (d === from) return to;
        if (from < to && d > from && d <= to) return d - 1;
        if (from > to && d >= to && d < from) return d + 1;
        return d;
      });
      return;
    }
    default: {
      const exhaustive: never = op;
      throw new TripOpError(`未知操作：${JSON.stringify(exhaustive)}`);
    }
  }
}

/**
 * 对 v1 真源依次应用一组语义操作，返回新的 v1（不修改入参）。
 * 遇非法操作抛 TripOpError；传 scope 时每条操作应用前按当前行程检查范围，越界抛 TripOpScopeError。
 */
export function applyTripOps(trip: Trip, ops: TripOp[], options?: { scope?: TripEditScope }): Trip {
  if (!Array.isArray(ops)) throw new TripOpError('ops 必须是数组');
  const scope = options?.scope ? normalizeTripEditScope(options.scope) : null;
  const next = cloneTrip(trip);
  /**
   * 按天范围下，addDay / removeDay 会改变天号：动态维护“当前仍属于所选日期”的日号集合，
   * 让新增天可继续编辑、后续选中天随插入/删除顺延，而范围外天始终不允许被修改。
   */
  let effectiveScope: TripEditScope | null = scope;
  for (let index = 0; index < ops.length; index += 1) {
    const op = ops[index];
    if (!op || typeof op !== 'object' || typeof (op as { op?: unknown }).op !== 'string') {
      throw new TripOpError('操作必须是带 op 字段的对象');
    }
    if (scope) {
      if (effectiveScope === null) {
        throw new TripOpScopeError(
          `第 ${index + 1} 条操作：所选日期已从行程中删除，没有可继续修改的日期`,
          scope,
        );
      }
      const violation = tripOpScopeViolation(next, op, effectiveScope);
      if (violation) throw new TripOpScopeError(`第 ${index + 1} 条操作：${violation}`, scope);
      if (scope.kind === 'days' && effectiveScope.kind === 'days') {
        if (op.op === 'addDay') {
          const insertDayNo =
            typeof op.day_no === 'number' ? op.day_no : next.days.length + 1;
          applyOne(next, op);
          effectiveScope = scopeAfterAddDay(effectiveScope, insertDayNo);
          continue;
        }
        if (op.op === 'removeDay') {
          const removedDayNo = op.day_no;
          const wasLastDay = removedDayNo === next.days.length;
          applyOne(next, op);
          let nextScope = scopeAfterRemoveDay(effectiveScope, removedDayNo);
          if (wasLastDay && next.days.length > 0) {
            // 删掉最后一天后，新的最后一天必须能补上返程交通，因此临时纳入可修改范围。
            const newLastDayNo = next.days.length;
            if (nextScope === null) {
              nextScope = { kind: 'days', day_nos: [newLastDayNo] };
            } else if (
              nextScope.kind === 'days' &&
              !nextScope.day_nos.includes(newLastDayNo)
            ) {
              nextScope = {
                kind: 'days',
                day_nos: [...nextScope.day_nos, newLastDayNo].sort((a, b) => a - b),
              };
            }
          }
          effectiveScope = nextScope;
          continue;
        }
      }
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
    // 时段总览是可自由编辑（含留空）的一段描述，只改总览、不改各步骤正文。
    return [{ op: 'setSlotOverview', day_no: dayNo, slot, text }];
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

const SLOT_DISPLAY_RANK: Record<TripSlot, number> = { morning: 0, afternoon: 1, evening: 2 };

interface DisplayStepEntry {
  step: TripStep;
  index: number;
  slot: TripSlot;
}

/**
 * 按渲染器的展示顺序列出当天步骤：时段优先（上午 → 下午 → 晚上），同时段内按步骤顺序。
 * 编译器的 timeline 正是按时段排序输出，所以拖拽 / 重排必须用这份顺序，而不是 `day.steps` 的裸顺序。
 */
function displayOrderedSteps(day: TripDay): DisplayStepEntry[] {
  return day.steps
    .map((step, index) => ({ step, index, slot: effectiveStepSlot(day, index) }))
    .sort((a, b) => SLOT_DISPLAY_RANK[a.slot] - SLOT_DISPLAY_RANK[b.slot] || a.index - b.index);
}

/**
 * 把靠位置推断时段的步骤固定为显式时段。
 * 移动 / 删除 / 插入步骤会改变索引，若不固定，原本「最后一个 = 晚上 / 第一个 = 上午」的步骤
 * 会被动跳到别的时段（表现为地点突然从原时段消失）。pin 之后重排只影响位置。
 */
function pinImplicitSlots(day: TripDay): TripOp[] {
  const ops: TripOp[] = [];
  day.steps.forEach((step, index) => {
    if (step.slot === undefined) {
      ops.push({ op: 'setStepSlot', step_id: step.id, slot: effectiveStepSlot(day, index) });
    }
  });
  return ops;
}

/** 拖拽调整当天地点顺序（按展示顺序的索引）：把第 fromIndex 个地点移到第 toIndex 个地点位置。 */
export function opsForReorderPlace(trip: Trip, dayNo: number, fromIndex: number, toIndex: number): TripOp[] {
  const day = findDay(trip, dayNo);
  const keys: string[] = [];
  for (const entry of displayOrderedSteps(day)) {
    if (entry.step.place in trip.places && !keys.includes(entry.step.place)) keys.push(entry.step.place);
  }
  if (fromIndex === toIndex) return [];
  const fromKey = keys[fromIndex];
  const toKey = keys[toIndex];
  if (!fromKey || !toKey) throw new TripOpError('拖拽位置无效');
  return reorderPlaceKeys(trip, dayNo, fromKey, toKey);
}

/**
 * 按地点 key 重排当天顺序：把 fromKey 的首个步骤移到 targetKey 当前所在的展示位置
 * （向上拖 → 落在 targetKey 之前；向下拖 → 落在 targetKey 之后）。
 * 以稳定 key 定位，避免渲染器插入的合成地点（如起点 `__origin`）让 DOM 序号错位。
 */
export function opsForReorderPlaceByKey(trip: Trip, dayNo: number, fromKey: string, targetKey: string): TripOp[] {
  const day = findDay(trip, dayNo);
  const keys = displayOrderedSteps(day)
    .map((entry) => entry.step.place)
    .filter((key, index, list) => key in trip.places && list.indexOf(key) === index);
  if (fromKey === targetKey) return [];
  if (!keys.includes(fromKey) || !keys.includes(targetKey)) throw new TripOpError('拖拽位置无效');
  return reorderPlaceKeys(trip, dayNo, fromKey, targetKey);
}

function reorderPlaceKeys(trip: Trip, dayNo: number, fromKey: string, toKey: string): TripOp[] {
  const day = findDay(trip, dayNo);
  const ordered = displayOrderedSteps(day);
  const fromEntry = ordered.find((entry) => entry.step.place === fromKey);
  const toEntry = ordered.find((entry) => entry.step.place === toKey);
  if (!fromEntry || !toEntry) throw new TripOpError('拖拽地点不在当天');
  const fromDisplay = ordered.indexOf(fromEntry);
  const toDisplay = ordered.indexOf(toEntry);
  if (fromDisplay === toDisplay) return [];
  const ops: TripOp[] = pinImplicitSlots(day);
  // moveStep 语义：先移除再插入。目标位置按移除后的数组换算，向上拖落在目标之前、向下拖落在目标之后。
  const targetAfterRemoval = toEntry.index - (fromEntry.index < toEntry.index ? 1 : 0);
  const toIndex = fromDisplay < toDisplay ? targetAfterRemoval + 1 : targetAfterRemoval;
  ops.push({ op: 'moveStep', step_id: fromEntry.step.id, to_day_no: dayNo, to_index: toIndex });
  // 时间轴按 slot 排序：跨时段拖动时同步移动步骤的时段，否则界面顺序不会变化。
  if (fromEntry.slot !== toEntry.slot) {
    ops.push({ op: 'setStepSlot', step_id: fromEntry.step.id, slot: toEntry.slot });
  }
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
  // 固定出发日剩余步骤（以及被移动步骤）的时段，避免移除后索引变化让别的步骤漂移到别的时段。
  return [
    ...pinImplicitSlots(fromDay),
    { op: 'moveStep', step_id: step.id, to_day_no: toDayNo, to_index: targetDay.steps.length },
  ];
}

/**
 * 按展示顺序列出当天属于真实地点的步骤（排除合成接驳 / 合成住宿等以 `__` 开头的地点）。
 * 与编译器时间轴一致，供「相邻地点间加交通」「添加地点后找位置」等界面逻辑使用。
 */
export function orderedRealSteps(trip: Trip, dayNo: number): TripStep[] {
  const day = findDay(trip, dayNo);
  return displayOrderedSteps(day)
    .map((entry) => entry.step)
    .filter((step) => step.place in trip.places && !step.place.startsWith('__'));
}

/**
 * 往某天新增一个地点步骤（若地点不存在则先创建）。
 *
 * 落点规则：时段为晚上或未指定时，插在当天最后一家住宿之前（住宿是日程锚点，景点应排在入住前）；
 * 上午 / 下午则按展示顺序落在所属时段末尾。不会自动生成交通段，地点之间的交通由用户显式添加。
 * 会先固定其余步骤的隐式时段，避免插入导致别的步骤漂移到别的时段。
 */
export function opsForAddPlaceToDay(
  trip: Trip,
  dayNo: number,
  input: { placeId?: string; name: string; type?: TripPlaceType; city?: string; slot?: TripSlot },
): TripOp[] {
  const day = findDay(trip, dayNo);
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
  ops.push(...pinImplicitSlots(day));
  const wantsBeforeStay = input.slot === undefined || input.slot === 'evening';
  let stayIndex = -1;
  if (wantsBeforeStay) {
    day.steps.forEach((step, index) => {
      if (trip.places[step.place]?.type === 'hotel') stayIndex = index;
    });
  }
  const stepId = nextStepId(trip, dayNo);
  ops.push({
    op: 'addStep',
    day_no: dayNo,
    step: { id: stepId, place: placeId, do: `游览${name}`, ...(input.slot ? { slot: input.slot } : {}) },
  });
  const appendedIndex = day.steps.length;
  if (stayIndex >= 0 && stayIndex !== appendedIndex) {
    ops.push({ op: 'moveStep', step_id: stepId, to_day_no: dayNo, to_index: stayIndex });
  }
  return ops;
}

/** 从某天移除一个地点的全部步骤。 */
export function opsForRemovePlaceFromDay(trip: Trip, dayNo: number, placeKey: string): TripOp[] {
  const day = findDay(trip, dayNo);
  const steps = day.steps.filter((s) => s.place === placeKey);
  if (steps.length === 0) throw new TripOpError('该地点不在当天');
  if (steps.length >= day.steps.length) throw new TripOpError('每天至少保留一个步骤');
  // 先固定剩余步骤的时段，避免删除后索引变化造成隐式时段漂移。
  const ops: TripOp[] = pinImplicitSlots(day);
  for (const step of steps) ops.push({ op: 'removeStep', step_id: step.id });
  return ops;
}

/**
 * 移除某个真实步骤的到达交通（只删 move，保留地点步骤本身）。
 * 隐式接驳段由编译器生成，不能直接移除；步骤本来没有 move 时返回空操作列表。
 */
export function opsForRemoveSegmentMove(trip: Trip, segmentId: string): TripOp[] {
  if (isSyntheticSegmentId(segmentId)) throw new TripOpError('接驳段由编译器生成，不能直接移除');
  const loc = findStep(trip, segmentId);
  if (!loc.step.move) return [];
  return [{ op: 'setStepMove', step_id: segmentId, move: null }];
}

/**
 * 把某个真实步骤的交通方式切到指定方式（隐式接驳段不可切换）。
 *
 * 用户手写的「怎么走」（不等于上一方式的默认名）会保留；只有当它是空的或仍是
 * 上一方式的默认说明时，才替换成新方式的默认名，避免自定义说明被静默覆盖。
 * 已是目标方式时返回空操作列表。
 */
export function opsForSetSegmentMode(trip: Trip, segmentId: string, mode: TripMoveMode): TripOp[] {
  if (isSyntheticSegmentId(segmentId)) throw new TripOpError('接驳段由编译器生成，不能直接切换交通方式');
  if (!TRIP_MOVE_MODES.includes(mode)) throw new TripOpError('未知交通方式');
  const loc = findStep(trip, segmentId);
  const previous = loc.step.move;
  if (previous?.mode === mode) return [];
  const previousHow = previous?.how?.trim() ?? '';
  const keepCustomHow = previousHow !== '' && previousHow !== TRIP_MOVE_MODE_LABELS[previous!.mode];
  const next: TripMove = {
    ...(previous ?? { mode, how: '' }),
    mode,
    how: keepCustomHow ? previous!.how : TRIP_MOVE_MODE_LABELS[mode],
  };
  return [{ op: 'setStepMove', step_id: segmentId, move: next }];
}

/**
 * 循环切换某个真实步骤的交通方式（隐式接驳段不可切换）。
 *
 * 卡片上的方式标签是「快速档位切换」：每次切换把默认说明同步成新方式（与 v1 行为一致），
 * 这样标签文案（由方式 + 说明推导）不会因残留上一种方式的说明而错位。
 * 需要保留自定义说明时走详情面板的下拉（{@link opsForSetSegmentMode}）。
 */
export function opsForCycleSegmentMode(trip: Trip, segmentId: string): TripOp[] {
  if (isSyntheticSegmentId(segmentId)) throw new TripOpError('接驳段由编译器生成，不能直接切换交通方式');
  const loc = findStep(trip, segmentId);
  const current = loc.step.move?.mode ?? 'walk';
  return [{ op: 'setStepMoveMode', step_id: segmentId, mode: nextMoveMode(current) }];
}

/** 交通段详情可改字段；显式传 `undefined` 表示清除该可选字段。 */
export interface SegmentMovePatch {
  mode?: TripMoveMode;
  from?: string;
  how?: string;
  duration_min?: number;
  cost?: TripCost;
  category?: TripMove['category'];
  line?: string;
  first_last?: string;
  ticket_channel?: string;
  alert?: string;
}

/**
 * 编辑某个真实步骤的到达交通信息（保留未传字段，显式 `undefined` 清除）。
 * 隐式接驳段由编译器生成，不能直接编辑。
 */
export function opsForUpdateSegmentMove(
  trip: Trip,
  segmentId: string,
  patch: SegmentMovePatch,
): TripOp[] {
  if (isSyntheticSegmentId(segmentId)) throw new TripOpError('接驳段由编译器生成，不能直接编辑');
  const loc = findStep(trip, segmentId);
  const previous = loc.step.move;
  const has = (key: keyof SegmentMovePatch): boolean => Object.prototype.hasOwnProperty.call(patch, key);
  const pick = <K extends keyof SegmentMovePatch>(key: K, fallback: SegmentMovePatch[K]): SegmentMovePatch[K] =>
    has(key) ? patch[key] : fallback;
  const mode = patch.mode ?? previous?.mode ?? 'walk';
  if (!TRIP_MOVE_MODES.includes(mode)) throw new TripOpError('未知交通方式');
  const modeChanged = patch.mode !== undefined && previous?.mode !== patch.mode;
  const rawHow =
    patch.how !== undefined
      ? patch.how
      : modeChanged
        ? TRIP_MOVE_MODE_LABELS[mode]
        : previous?.how ?? TRIP_MOVE_MODE_LABELS[mode];
  const how = requireText(rawHow, '交通说明');
  const text = (key: 'from' | 'line' | 'first_last' | 'ticket_channel' | 'alert'): string | undefined => {
    const value = pick(key, previous?.[key]);
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed === '' ? undefined : trimmed;
  };
  const duration = pick('duration_min', previous?.duration_min);
  const cost = pick('cost', previous?.cost);
  const category = pick('category', previous?.category);
  const from = text('from');
  const line = text('line');
  const firstLast = text('first_last');
  const ticketChannel = text('ticket_channel');
  const alert = text('alert');
  const next: TripMove = {
    mode,
    how,
    ...(from ? { from } : {}),
    ...(typeof duration === 'number' && Number.isFinite(duration) && duration >= 0
      ? { duration_min: duration }
      : {}),
    ...(cost ? { cost } : {}),
    ...(category ? { category } : {}),
    ...(line ? { line } : {}),
    ...(firstLast ? { first_last: firstLast } : {}),
    ...(ticketChannel ? { ticket_channel: ticketChannel } : {}),
    ...(alert ? { alert } : {}),
  };
  return [{ op: 'setStepMove', step_id: segmentId, move: next }];
}
