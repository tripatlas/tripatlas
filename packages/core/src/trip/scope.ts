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
const DAY_LEVEL_OPS = new Set(['setDayTitle', 'setSlotText', 'setSlotOverview', 'setMeal', 'setDayNote', 'addStep', 'setNight', 'replaceDay']);
const STEP_OPS = new Set(['setStepDo', 'setStepSlot', 'removeStep', 'setStepMove', 'setStepMoveMode']);
const PLACE_OPS = new Set(['setPlaceName', 'setPlaceCoords', 'updatePlace', 'removePlace', 'upsertPlace']);

/** 按天范围插入一天后的新范围：新天自动纳入范围，位于插入位置及之后的原选中天号顺延 +1。 */
export function scopeAfterAddDay(scope: TripEditScope, insertDayNo: number): TripEditScope {
  const normalized = normalizeTripEditScope(scope);
  if (normalized.kind === 'all') return normalized;
  const next = new Set<number>();
  for (const dayNo of normalized.day_nos) next.add(dayNo >= insertDayNo ? dayNo + 1 : dayNo);
  next.add(insertDayNo);
  return { kind: 'days', day_nos: [...next].sort((a, b) => a - b) };
}

/** 按天范围删除一天后的新范围：移除该天，其后天号前移 -1；选中日期全部删完时返回 null（无可继续修改的日期）。 */
export function scopeAfterRemoveDay(scope: TripEditScope, removedDayNo: number): TripEditScope | null {
  const normalized = normalizeTripEditScope(scope);
  if (normalized.kind === 'all') return normalized;
  const dayNos = normalized.day_nos
    .filter((dayNo) => dayNo !== removedDayNo)
    .map((dayNo) => (dayNo > removedDayNo ? dayNo - 1 : dayNo));
  return dayNos.length > 0 ? { kind: 'days', day_nos: [...new Set(dayNos)].sort((a, b) => a - b) } : null;
}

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
  if (name === 'reorderDay') {
    const reorder = op as { from_day_no?: unknown; to_day_no?: unknown };
    const from = reorder.from_day_no;
    const to = reorder.to_day_no;
    if (
      typeof from !== 'number' ||
      typeof to !== 'number' ||
      !Number.isInteger(from) ||
      !Number.isInteger(to) ||
      from === to
    ) {
      return null; // 交给 applyOne 校验越界或按无变化处理
    }
    const low = Math.min(from, to);
    const high = Math.max(from, to);
    for (let dayNo = low; dayNo <= high; dayNo += 1) {
      if (!scoped.has(dayNo)) {
        return `「reorderDay」只能重排完全落在所选日期内的连续几天（当前只改${scopeLabel}，第 ${dayNo} 天不在范围内）`;
      }
    }
    return null;
  }
  if (name === 'addDay') {
    const rawDayNo = (op as { day_no?: unknown }).day_no;
    const insertDayNo = rawDayNo === undefined ? trip.days.length + 1 : rawDayNo;
    if (
      typeof insertDayNo !== 'number' ||
      !Number.isInteger(insertDayNo) ||
      insertDayNo < 1 ||
      insertDayNo > trip.days.length + 1
    ) {
      return null; // 交给 applyOne 报「加天位置不合法」
    }
    if (!scoped.has(insertDayNo) && !scoped.has(insertDayNo - 1)) {
      return `第 ${insertDayNo} 天的插入位置不在修改范围内（当前只改${scopeLabel}，只能在所选日期内或紧邻所选日期之后加一天）`;
    }
    return null;
  }
  if (name === 'removeDay') {
    const dayNo = (op as { day_no?: unknown }).day_no;
    if (typeof dayNo !== 'number' || !scoped.has(dayNo)) {
      return `第 ${String(dayNo ?? '?')} 天不在修改范围内（当前只改${scopeLabel}）`;
    }
    return null;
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

type TripExtraList = NonNullable<Trip['extras']>;

interface ScopeDayMatch {
  /** 每个未选中基准天（1 起）在新行程中的日号（1 起）。 */
  mapping: Map<number, number>;
}

/** 把基准天按“选中 / 未选中”拆成：未选中锚点天，以及它们前后的选中天连续段长度。 */
function scopeAnchorLayout(baseLen: number, scoped: Set<number>) {
  const anchors: number[] = [];
  for (let dayNo = 1; dayNo <= baseLen; dayNo += 1) {
    if (!scoped.has(dayNo)) anchors.push(dayNo);
  }
  if (anchors.length === 0) {
    return { anchors, prefixRun: baseLen, betweenRuns: [] as number[], suffixRun: 0 };
  }
  const betweenRuns: number[] = [];
  for (let index = 0; index < anchors.length - 1; index += 1) {
    betweenRuns.push(anchors[index + 1]! - anchors[index]! - 1);
  }
  const lastAnchor = anchors[anchors.length - 1]!;
  return {
    anchors,
    prefixRun: anchors[0]! - 1,
    betweenRuns,
    suffixRun: baseLen - lastAnchor,
  };
}

/**
 * 按天范围的新旧天对齐：未选中的基准天必须在新行程中按原顺序原样出现；
 * 相邻未选中天之间的选中天区域可被 AI 自由重排、合并或拆成任意天数（以 AI 返回结果为准）。
 * 若末尾选中区域被整体删掉、前一未选中天成为新的最后一天，允许改写它以补上返程交通。
 */
function matchScopeDays(base: Trip, next: Trip, scoped: Set<number>): ScopeDayMatch | null {
  const baseLen = base.days.length;
  const nextLen = next.days.length;
  if (nextLen === 0) return null;
  const { anchors, prefixRun, betweenRuns, suffixRun } = scopeAnchorLayout(baseLen, scoped);
  if (anchors.length === 0) return { mapping: new Map() };
  const anchorMatches = (anchorIndex: number, nextIndex: number): boolean => {
    const anchorDayNo = anchors[anchorIndex]!;
    if (deepEqualValue(base.days[anchorDayNo - 1], next.days[nextIndex])) return true;
    return (
      anchorIndex === anchors.length - 1 &&
      suffixRun > 0 &&
      nextIndex === nextLen - 1
    );
  };
  const firstLayer = new Map<number, number>(); // next 下标 -> 前一个锚点的 next 下标（-1 表示第一个）
  for (let pos = 0; pos < nextLen; pos += 1) {
    if (prefixRun === 0 && pos !== 0) break;
    if (anchorMatches(0, pos)) firstLayer.set(pos, -1);
  }
  if (firstLayer.size === 0) return null;
  const predecessorLayers: Array<Map<number, number>> = [firstLayer];
  for (let anchorIndex = 1; anchorIndex < anchors.length; anchorIndex += 1) {
    const gapSelected = betweenRuns[anchorIndex - 1]!;
    const nextLayer = new Map<number, number>();
    for (const prevPos of predecessorLayers[anchorIndex - 1]!.keys()) {
      if (gapSelected === 0) {
        const pos = prevPos + 1;
        if (pos < nextLen && !nextLayer.has(pos) && anchorMatches(anchorIndex, pos)) {
          nextLayer.set(pos, prevPos);
        }
      } else {
        for (let pos = prevPos + 1; pos < nextLen; pos += 1) {
          if (!nextLayer.has(pos) && anchorMatches(anchorIndex, pos)) nextLayer.set(pos, prevPos);
        }
      }
    }
    if (nextLayer.size === 0) return null;
    predecessorLayers.push(nextLayer);
  }
  let finalPos: number | null = null;
  for (const pos of predecessorLayers[predecessorLayers.length - 1]!.keys()) {
    if (suffixRun === 0 && pos !== nextLen - 1) continue;
    finalPos = pos;
    break;
  }
  if (finalPos === null) return null;
  const mapping = new Map<number, number>();
  let pos = finalPos;
  for (let anchorIndex = anchors.length - 1; anchorIndex >= 0; anchorIndex -= 1) {
    mapping.set(anchors[anchorIndex]!, pos + 1);
    const prev = predecessorLayers[anchorIndex]!.get(pos);
    if (prev !== undefined && prev >= 0) pos = prev;
  }
  return { mapping };
}

/** 额外费用（extras）校验：保留条目顺序与除 day 外的内容；选中日期上的条目可删除或调整 day。 */
function extrasInScopeMatch(base: Trip, next: Trip, scoped: Set<number>, mapping: Map<number, number>): boolean {
  const baseExtras = base.extras ?? [];
  const nextExtras = next.extras ?? [];
  const stripDay = (extra: TripExtraList[number]): Record<string, unknown> => {
    const copy: Record<string, unknown> = { ...extra };
    delete copy['day'];
    return copy;
  };
  const entryMatches = (before: TripExtraList[number], after: TripExtraList[number]): boolean => {
    if (!deepEqualValue(stripDay(before), stripDay(after))) return false;
    if (before.day === undefined) return after.day === undefined;
    if (scoped.has(before.day)) {
      return (
        typeof after.day === 'number' &&
        Number.isInteger(after.day) &&
        after.day >= 1 &&
        after.day <= next.days.length
      );
    }
    const mapped = mapping.get(before.day);
    return mapped !== undefined && after.day === mapped;
  };
  const dp: boolean[][] = Array.from({ length: baseExtras.length + 1 }, () =>
    new Array<boolean>(nextExtras.length + 1).fill(false),
  );
  dp[0]![0] = true;
  for (let i = 0; i <= baseExtras.length; i += 1) {
    for (let j = 0; j <= nextExtras.length; j += 1) {
      if (!dp[i]![j]) continue;
      if (i < baseExtras.length) {
        const extra = baseExtras[i]!;
        if (extra.day !== undefined && scoped.has(extra.day)) dp[i + 1]![j] = true;
        if (j < nextExtras.length && entryMatches(extra, nextExtras[j]!)) dp[i + 1]![j + 1] = true;
      }
    }
  }
  return dp[baseExtras.length]![nextExtras.length] === true;
}

/**
 * 整份行程 JSON 粘贴 / 补丁应用后的范围校验。
 *
 * 按天范围下：
 * - 全局字段（标题/决策要点/提醒）不变；额外费用只能随所选日期调整天数或删除所选日期的条目。
 * - 范围外天（未选中）必须按原顺序原样保留；范围外天引用的地点不能改。
 * - 相邻未选中天之间的选中天区域可被 AI 自由重排、合并或拆成任意天数，不以固定增删天数或条数写死。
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

  if (!sameJson(base.title, next.title)) push('title', `当前只允许修改${scopeLabel}，不能修改行程标题`);
  if (!sameJson(base.summary, next.summary)) push('summary', `当前只允许修改${scopeLabel}，不能修改决策要点`);
  if (!sameJson(base.reminders, next.reminders)) push('reminders', `当前只允许修改${scopeLabel}，不能修改提醒`);

  const baseLen = base.days.length;
  const nextLen = next.days.length;
  if (baseLen === nextLen) {
    // 天数不变：给出精确到哪一天的越界提示；选中天可任意改写。
    let layoutOk = true;
    for (let index = 0; index < baseLen; index += 1) {
      const dayNo = index + 1;
      if (scoped.has(dayNo)) continue;
      if (!deepEqualValue(base.days[index], next.days[index])) {
        layoutOk = false;
        push(`days[${index}]`, `第 ${dayNo} 天不在修改范围内（当前只改${scopeLabel}），内容必须保持不变`);
      }
    }
    if (layoutOk) {
      const identity = new Map<number, number>();
      for (let dayNo = 1; dayNo <= baseLen; dayNo += 1) {
        if (!scoped.has(dayNo)) identity.set(dayNo, dayNo);
      }
      if (!extrasInScopeMatch(base, next, scoped, identity)) {
        push('extras', `当前只允许修改${scopeLabel}，额外费用只能随所选日期调整天数或删除所选日期的条目`);
      }
    }
  } else {
    const match = matchScopeDays(base, next, scoped);
    if (!match) {
      push(
        'days',
        `按天修改只能在${scopeLabel}内重排、合并或拆分天数，范围外天必须按原顺序原样保留`,
      );
    } else if (!extrasInScopeMatch(base, next, scoped, match.mapping)) {
      push('extras', `当前只允许修改${scopeLabel}，额外费用只能随所选日期调整天数或删除所选日期的条目`);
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
