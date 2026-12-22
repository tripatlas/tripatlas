/**
 * AI 局部修改范围（整份 / 某几天）：规范化、范围判定与补丁守卫。
 *
 * - 范围是结构化数据 `TripEditScope`，不是提示词里的自然语言。
 * - `days` 的日号 1 起；规范化后非空、去重、升序。
 * - 守卫在应用补丁时按「当前行程」逐条检查，保证范围外内容与全局字段不被改动。
 */
import type { Trip, TripDay, TripEditScope } from './types.js';
import type { TripIssue } from './validate.js';
import type { TripOp } from './ops.js';

/** 整份行程范围。 */
export const TRIP_EDIT_SCOPE_ALL: TripEditScope = { kind: 'all' };

/** 规范化范围：去重、升序、过滤非法日号；按天列表为空时退化为整份。 */
export function normalizeTripEditScope(scope?: TripEditScope | null): TripEditScope {
  if (!scope || scope.kind !== 'days' || !Array.isArray(scope.day_nos)) return { kind: 'all' };
  const dayNos = [
    ...new Set(
      scope.day_nos
        .map((value) => Number(value))
        .filter((value) => Number.isInteger(value) && value >= 1),
    ),
  ].sort((a, b) => a - b);
  return dayNos.length > 0 ? { kind: 'days', day_nos: dayNos } : { kind: 'all' };
}

/** 是否整份范围。 */
export function isTripEditScopeAll(scope?: TripEditScope | null): boolean {
  return normalizeTripEditScope(scope).kind === 'all';
}

/** 范围内实际存在的日号（1 起、升序）；整份范围返回全部天。 */
export function tripScopeDayNos(trip: Pick<Trip, 'days'>, scope?: TripEditScope | null): number[] {
  const normalized = normalizeTripEditScope(scope);
  if (normalized.kind === 'all') return trip.days.map((_, index) => index + 1);
  return normalized.day_nos.filter((dayNo) => dayNo <= trip.days.length);
}

/** 某一天是否在范围内。 */
export function scopeIncludesDay(scope: TripEditScope | undefined | null, dayNo: number): boolean {
  const normalized = normalizeTripEditScope(scope);
  return normalized.kind === 'all' || normalized.day_nos.includes(dayNo);
}

/** 范围越界错误（区分于普通 op 参数错误，便于调用方归类为范围问题）。 */
export class TripOpScopeError extends Error {
  readonly scope: TripEditScope;
  constructor(message: string, scope: TripEditScope) {
    super(message);
    this.name = 'TripOpScopeError';
    this.scope = scope;
  }
}

const GLOBAL_OPS = new Set(['setTitle', 'setSummary', 'addSummary', 'setReminders', 'addReminder', 'setExtras']);
const DAY_LEVEL_OPS = new Set(['setDayTitle', 'setSlotText', 'setMeal', 'setDayNote', 'addStep', 'setNight', 'replaceDay']);
const ALL_ONLY_DAY_OPS = new Set(['addDay', 'removeDay', 'reorderDay']);
const STEP_OPS = new Set(['setStepDo', 'setStepSlot', 'removeStep', 'setStepMove', 'setStepMoveMode']);
const PLACE_OPS = new Set(['setPlaceName', 'setPlaceCoords', 'updatePlace', 'removePlace', 'upsertPlace']);

/** 某天引用的地点 id（步骤 + 住宿片区/酒店）。 */
export function dayReferencedPlaceIds(day: TripDay): Set<string> {
  const ids = new Set<string>();
  for (const step of day.steps) ids.add(step.place);
  if (day.night) {
    ids.add(day.night.area);
    if (day.night.hotel) ids.add(day.night.hotel);
  }
  return ids;
}

/** 收集范围外天引用的地点 id（用于禁止改到范围外天共享的地点）。 */
function outOfScopeReferencedPlaces(trip: Trip, scope: TripEditScope): Map<string, number> {
  const map = new Map<string, number>();
  if (scope.kind === 'all') return map;
  const scoped = new Set(scope.day_nos);
  trip.days.forEach((day, index) => {
    const dayNo = index + 1;
    if (scoped.has(dayNo)) return;
    for (const id of dayReferencedPlaceIds(day)) {
      if (!map.has(id)) map.set(id, dayNo);
    }
  });
  return map;
}

function findStepDayNo(trip: Trip, stepId: string): number | null {
  for (let index = 0; index < trip.days.length; index += 1) {
    const day = trip.days[index];
    if (day && day.steps.some((step) => step.id === stepId)) return index + 1;
  }
  return null;
}

function daysListText(dayNos: readonly number[]): string {
  return dayNos.map((dayNo) => `第 ${dayNo} 天`).join('、');
}

/**
 * 检查单条 op 是否越出修改范围；合法返回 null，越界返回中文原因。
 * 在每条 op 应用前针对「当前行程」调用（前面的 op 可能已改变天/步骤位置）。
 */
export function tripOpScopeViolation(trip: Trip, op: TripOp, rawScope?: TripEditScope | null): string | null {
  const scope = normalizeTripEditScope(rawScope);
  if (scope.kind === 'all') return null;
  const scopedDays = scope.day_nos;
  const scoped = new Set(scopedDays);
  const scopeLabel = daysListText(scopedDays);
  const name = op.op;

  if (GLOBAL_OPS.has(name)) {
    return `「${name}」是整份行程操作，只在修改范围为整份时可用（当前只改${scopeLabel}）`;
  }
  if (ALL_ONLY_DAY_OPS.has(name)) {
    return `「${name}」会增删或重排天数，只在修改范围为整份时可用（当前只改${scopeLabel}）`;
  }
  if (DAY_LEVEL_OPS.has(name)) {
    const dayNo = (op as { day_no?: unknown }).day_no;
    if (typeof dayNo !== 'number' || !scoped.has(dayNo)) {
      return `第 ${String(dayNo ?? '?')} 天不在修改范围内（当前只改${scopeLabel}）`;
    }
    return null;
  }
  if (STEP_OPS.has(name)) {
    const stepId = (op as { step_id?: unknown }).step_id;
    if (typeof stepId !== 'string') return null;
    const dayNo = findStepDayNo(trip, stepId);
    if (dayNo === null) return null; // 交给 applyOne 报「找不到步骤」
    if (!scoped.has(dayNo)) {
      return `步骤「${stepId}」位于范围外的第 ${dayNo} 天（当前只改${scopeLabel}）`;
    }
    return null;
  }
  if (name === 'moveStep') {
    const move = op as { step_id: string; to_day_no: number };
    const sourceDay = findStepDayNo(trip, move.step_id);
    if (sourceDay !== null && !scoped.has(sourceDay)) {
      return `步骤「${move.step_id}」位于范围外的第 ${sourceDay} 天（当前只改${scopeLabel}）`;
    }
    if (!scoped.has(move.to_day_no)) {
      return `不能把步骤移到范围外的第 ${String(move.to_day_no)} 天（当前只改${scopeLabel}）`;
    }
    return null;
  }
  if (PLACE_OPS.has(name)) {
    const outside = outOfScopeReferencedPlaces(trip, scope);
    if (name === 'upsertPlace') {
      const placeId = (op as { place_id?: unknown; overwrite?: unknown }).place_id;
      if (typeof placeId === 'string' && (op as { overwrite?: unknown }).overwrite === true) {
        const refDay = outside.get(placeId);
        if (refDay !== undefined) {
          return `地点「${placeId}」被范围外的第 ${refDay} 天引用，不能覆盖（当前只改${scopeLabel}）`;
        }
      }
      return null;
    }
    const placeId = (op as { place_id?: unknown }).place_id;
    if (typeof placeId === 'string') {
      const refDay = outside.get(placeId);
      if (refDay !== undefined) {
        return `地点「${placeId}」被范围外的第 ${refDay} 天引用，不能修改（当前只改${scopeLabel}）`;
      }
    }
    return null;
  }
  return null;
}

/** 深度相等（忽略对象 key 顺序）。 */
export function deepEqualValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => deepEqualValue(item, b[index]));
  }
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  const keys = Object.keys(ra);
  if (keys.length !== Object.keys(rb).length) return false;
  return keys.every((key) => Object.prototype.hasOwnProperty.call(rb, key) && deepEqualValue(ra[key], rb[key]));
}

function sameJson(a: unknown, b: unknown): boolean {
  return deepEqualValue(a ?? null, b ?? null);
}

/**
 * 整份行程 JSON 粘贴时的范围校验：按天范围下，范围外天、范围外天引用的地点、
 * 全局字段（标题/决策要点/提醒/额外项）与总天数都不能变。
 */
export function checkTripInEditScope(base: Trip, next: Trip, rawScope?: TripEditScope | null): TripIssue[] {
  const scope = normalizeTripEditScope(rawScope);
  if (scope.kind === 'all') return [];
  const issues: TripIssue[] = [];
  const scopeLabel = daysListText(scope.day_nos);
  const scoped = new Set(scope.day_nos);
  const push = (path: string, message: string): void => {
    issues.push({ severity: 'blocking', code: 'TRIP_SCOPE_VIOLATION', path, message });
  };

  if (next.days.length !== base.days.length) {
    push('days', `当前只允许修改${scopeLabel}，不能改变行程总天数（原 ${base.days.length} 天，新 ${next.days.length} 天）`);
  }
  if (!sameJson(base.title, next.title)) push('title', `当前只允许修改${scopeLabel}，不能修改行程标题`);
  if (!sameJson(base.summary, next.summary)) push('summary', `当前只允许修改${scopeLabel}，不能修改决策要点`);
  if (!sameJson(base.reminders, next.reminders)) push('reminders', `当前只允许修改${scopeLabel}，不能修改提醒`);
  if (!sameJson(base.extras, next.extras)) push('extras', `当前只允许修改${scopeLabel}，不能修改额外费用`);

  const maxDays = Math.max(base.days.length, next.days.length);
  for (let index = 0; index < maxDays; index += 1) {
    const dayNo = index + 1;
    if (scoped.has(dayNo)) continue;
    const before = base.days[index];
    const after = next.days[index];
    if (!before || !after || !deepEqualValue(before, after)) {
      push(`days[${index}]`, `第 ${dayNo} 天不在修改范围内（当前只改${scopeLabel}），内容必须保持不变`);
    }
  }

  // 范围外天引用的地点也不能改（这些地点是共享的）。
  const outsidePlaces = outOfScopeReferencedPlaces(base, scope);
  for (const [placeId, dayNo] of outsidePlaces) {
    const before = base.places[placeId];
    const after = next.places[placeId];
    if (before && (!after || !deepEqualValue(before, after))) {
      push(`places.${placeId}`, `地点「${placeId}」被范围外的第 ${dayNo} 天引用，不能修改（当前只改${scopeLabel}）`);
    }
  }
  return issues;
}
