/**
 * 持久化 Trip v1 的读写辅助：
 * - 写入前：校验 + 规范化 + 编译（拿只读视图与阶段）
 * - 读取时：把存储的 v1 真源编译成只读 TripData 视图（渲染器 / UI / 导出 / 分享共用）
 */
import { coerceReminderCategories, compileTrip, normalizeTrip, type CompileTripResult } from './compile.js';
import type { Trip } from './types.js';
import { validateTrip, type TripIssue, type TripPlanContext } from './validate.js';

/** 判断未知值是否是 Trip v1 作者态（唯一支持的持久化格式）。 */
export function isTripV1(raw: unknown): raw is Trip {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const record = raw as Record<string, unknown>;
  return (
    record['v'] === 1 &&
    typeof record['title'] === 'string' &&
    Array.isArray(record['days']) &&
    record['places'] !== null &&
    typeof record['places'] === 'object' &&
    !Array.isArray(record['places'])
  );
}

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (Array.isArray(parsed)) return parsed.filter((v): v is string => typeof v === 'string');
    } catch {
      return [];
    }
  }
  return [];
}

function positiveNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  }
  return undefined;
}

function nullableNumber(...values: unknown[]): number | null {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  }
  return null;
}

function diffDays(from: string | undefined, to: string | undefined): number | undefined {
  if (!from || !to) return undefined;
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return undefined;
  return Math.round((b - a) / 86400000) + 1;
}

/**
 * 把各层不同的计划形状（在线 PlanView、本地 camelCase Plan、AI 快照）归一成 TripPlanContext。
 * 只读可识别的字段，不修改入参。
 */
export function tripPlanContextFromPlan(plan: unknown): TripPlanContext {
  const p = (plan && typeof plan === 'object' ? plan : {}) as Record<string, unknown>;
  const dateFrom =
    typeof p['date_from'] === 'string' ? p['date_from'] : typeof p['start_date'] === 'string' ? p['start_date'] : undefined;
  const dateTo =
    typeof p['date_to'] === 'string' ? p['date_to'] : typeof p['end_date'] === 'string' ? p['end_date'] : undefined;
  const days =
    positiveNumber(p['days']) ?? diffDays(dateFrom, dateTo) ?? 0;
  const lowCents = nullableNumber(p['budget_low_cents']);
  const highCents = nullableNumber(p['budget_high_cents']);
  const budgetMin = nullableNumber(p['budget_min_yuan'], p['budget_min'], lowCents !== null ? lowCents / 100 : null);
  const budgetMax = nullableNumber(p['budget_max_yuan'], p['budget_max'], highCents !== null ? highCents / 100 : null);
  const preferences = p['preferences'];
  const prefTags =
    preferences && typeof preferences === 'object' && !Array.isArray(preferences)
      ? asStringArray((preferences as Record<string, unknown>)['tags'])
      : asStringArray(preferences);
  const title =
    (typeof p['title'] === 'string' && p['title']) ||
    (typeof p['name'] === 'string' && p['name']) ||
    '行程';
  const origin =
    (typeof p['origin'] === 'string' && p['origin']) ||
    (typeof p['origin_city'] === 'string' && p['origin_city']) ||
    '';
  const destinations = asStringArray(p['destinations'] ?? p['destinations_json']);
  const travelers = positiveNumber(p['travelers'], p['headcount']) ?? 1;
  return {
    title,
    origin,
    destinations,
    ...(dateFrom ? { date_from: dateFrom } : {}),
    ...(dateTo ? { date_to: dateTo } : {}),
    days,
    travelers,
    budget_min_yuan: budgetMin,
    budget_max_yuan: budgetMax,
    preferences: prefTags,
    member_roles: asStringArray(p['member_roles'] ?? p['roles'] ?? p['roles_json']),
    accommodation_standard:
      typeof p['accommodation_standard'] === 'string' ? p['accommodation_standard'] : '',
    must_visit: asStringArray(p['must_visit'] ?? p['must_visit_json']),
    avoid: asStringArray(p['avoid'] ?? p['avoid_json']),
    special_needs: typeof p['special_needs'] === 'string' ? p['special_needs'] : '',
    notes: typeof p['notes'] === 'string' ? p['notes'] : '',
  } as TripPlanContext;
}

/**
 * 从 Trip v1 自身推导一个中性的计划上下文（模板 / 无计划归属的草稿展示用）。
 * 天数取 days.length，出发地留空（回程校验只要求有返程交通步骤）。
 */
export function tripPlanContextFromTrip(trip: Trip): TripPlanContext {
  // 出发地取末日返程城际交通（rail/air）的终点，而不是首步地点（首步通常是目的地景点）。
  let origin = '';
  const lastSteps = trip.days[trip.days.length - 1]?.steps ?? [];
  for (let index = lastSteps.length - 1; index >= 0; index -= 1) {
    const step = lastSteps[index];
    const move = step?.move;
    if (!move || (move.mode !== 'air' && move.mode !== 'rail')) continue;
    const place = trip.places[step.place];
    const name = place ? place.city || place.name : '';
    if (name) {
      origin = name;
      break;
    }
  }
  if (!origin) {
    const firstPlace = trip.days[0]?.steps[0]?.place;
    origin = (firstPlace && trip.places[firstPlace]?.city) || '';
  }
  return {
    title: trip.title,
    origin,
    destinations: [],
    days: trip.days.length,
    travelers: 1,
  } as TripPlanContext;
}

export interface StoredTripResult extends CompileTripResult {
  /** 写入前产生的校验问题（读取路径只含 warn）。 */
  validation: TripIssue[];
}

/**
 * 读取持久化的 v1 真源并编译成只读视图。
 * 存储里只允许 Trip v1；其它形状（旧格式 / 损坏数据）直接抛错，不做兼容回退。
 */
export function compileStoredTrip(raw: unknown, plan: unknown): StoredTripResult {
  const context = tripPlanContextFromPlan(plan);
  if (!isTripV1(raw)) {
    throw new Error('行程数据格式无效，无法读取');
  }
  const coerced = coerceReminderCategories(raw);
  const validation = validateTrip(coerced, context);
  const blocking = validation.filter((issue) => issue.severity === 'blocking');
  if (blocking.length > 0) {
    throw new Error(`行程数据校验未通过：${blocking.slice(0, 2).map((i) => `${i.path}：${i.message}`).join('；')}`);
  }
  const normalized = normalizeTrip(coerced, context);
  return { ...compileTrip(normalized, context), validation };
}

/** 写入前准备：校验（blocking 抛错）→ 规范化 → 编译。 */
export function prepareStoredTrip(raw: unknown, plan: unknown): StoredTripResult {
  const context = tripPlanContextFromPlan(plan);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('行程数据格式无效');
  }
  const coerced = coerceReminderCategories(raw);
  const validation = validateTrip(coerced, context);
  const blocking = validation.filter((issue) => issue.severity === 'blocking');
  if (blocking.length > 0) {
    throw new Error(`行程校验未通过：${blocking.slice(0, 3).map((i) => `${i.path}：${i.message}`).join('；')}`);
  }
  const normalized = normalizeTrip(coerced as Trip, context);
  return { ...compileTrip(normalized, context), validation };
}

/** 用基准 v1 应用一组语义操作（读取 → 应用 → 写入前校验编译由上层完成）。 */
export function normalizeStoredTrip(raw: unknown, plan: unknown): Trip {
  const context = tripPlanContextFromPlan(plan);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('行程数据格式无效');
  return normalizeTrip(raw as Trip, context);
}
