/**
 * 持久化行程的读写辅助：
 * - 写入前：校验 + 规范化 + 编译（拿只读视图与阶段）
 * - 读取时：把存储的 v1 真源编译成只读 TripData 视图（渲染器 / UI / 导出 / 分享共用）
 */
import { coerceReminderCategories, compileTrip, normalizeTrip, type CompileTripResult } from './compile.js';
import { resolveOriginCoords, resolveTripGeometry, type OfflineAdminCenterLookup, type ResolveReportEntry, type ResolveState } from '../geo/resolve.js';
import { defaultOfflineAdminCenterLookup } from '../geo/offlineAdminCenter.js';
import type { PlaceGeocoderPort } from '../ports/geocoder.js';
import type { Trip, TripCoords } from './types.js';
import { normalizeTripCoords, validateTrip, type TripIssue, type TripPlanContext } from './validate.js';
import { collectTripDiagnostics, type TripDiagnostics } from './diagnostics.js';

/** 判断未知值是否是行程作者态（唯一支持的持久化格式）。 */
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
  const rawOriginCoords =
    p['origin_coords'] !== undefined && p['origin_coords'] !== null
      ? p['origin_coords']
      : typeof p['origin_coords_json'] === 'string' && p['origin_coords_json'].trim()
        ? (() => {
            try {
              return JSON.parse(p['origin_coords_json'] as string) as unknown;
            } catch {
              return null;
            }
          })()
        : null;
  const originCoords = normalizeTripCoords(rawOriginCoords);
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
    ...(originCoords ? { origin_coords: originCoords } : {}),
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
 * 从行程自身推导一个中性的计划上下文（模板 / 无计划归属的草稿展示用）。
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

/** 把输入里的模型坐标提前归一为 source:'ai'（缺省 precision approximate、WGS-84/BD-09 转 GCJ-02）。 */
function coerceModelPlaceCoords(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const record = raw as Record<string, unknown>;
  const places = record['places'];
  if (!places || typeof places !== 'object' || Array.isArray(places)) return raw;
  const nextPlaces: Record<string, unknown> = {};
  for (const [id, value] of Object.entries(places as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      nextPlaces[id] = value;
      continue;
    }
    const place = { ...(value as Record<string, unknown>) };
    if ('coords' in place) {
      const normalized = normalizeTripCoords(place['coords'], 'ai');
      if (normalized) place['coords'] = normalized;
      else delete place['coords'];
    }
    nextPlaces[id] = place;
  }
  return { ...record, places: nextPlaces };
}

export interface StoredTripResult extends CompileTripResult {
  /** 写入前产生的校验问题（读取路径只含 warn）。 */
  validation: TripIssue[];
  /** 统一诊断：校验/编译 issues 去重 + 坐标解析摘要 + 出发地解析状态。 */
  diagnostics: TripDiagnostics;
}

/**
 * 读取持久化的 v1 真源并编译成只读视图。
 * 存储里只允许行程；其它形状（旧格式 / 损坏数据）直接抛错，不做兼容回退。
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
  const compiled = compileTrip(normalized, context);
  return {
    ...compiled,
    validation,
    diagnostics: collectTripDiagnostics({
      validation,
      issues: compiled.issues,
      view: compiled.view,
      origin_coords: context.origin_coords,
    }),
  };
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
  const compiled = compileTrip(normalized, context);
  return {
    ...compiled,
    validation,
    diagnostics: collectTripDiagnostics({
      validation,
      issues: compiled.issues,
      view: compiled.view,
      origin_coords: context.origin_coords,
    }),
  };
}

/** 用基准 v1 应用一组语义操作（读取 → 应用 → 写入前校验编译由上层完成）。 */
export function normalizeStoredTrip(raw: unknown, plan: unknown): Trip {
  const context = tripPlanContextFromPlan(plan);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('行程数据格式无效');
  return normalizeTrip(raw as Trip, context);
}

export interface PrepareStoredTripWithGeometryOptions {
  /** 可插拔地理编码器；缺省/离线不解析，仅保留可信显式坐标。 */
  geocoder?: PlaceGeocoderPort | null;
  /** 是否信任地点已有可信坐标；默认 true。 */
  trustExistingCoords?: boolean;
  /** 是否把模型给出的坐标作为可用坐标保留并标 source:'ai'；默认 false。 */
  modelCoords?: boolean;
  /** 仅对指定地点 key 调用地理编码；缺省处理全部地点。 */
  onlyPlaceKeys?: readonly string[];
  /** 接受唯一候选的最低置信度。 */
  minConfidence?: number;
  signal?: AbortSignal;
  /** 离线行政区中心查询；缺省使用内置中国省市中心点，传 null 可禁用。 */
  offlineAdminCenter?: OfflineAdminCenterLookup | null;
  /** 是否解析出发地坐标；默认 true（已有 origin_coords 时不重复请求）。 */
  resolveOrigin?: boolean;
  /** 是否重新解析地点已有的非手动/导入近似坐标（失败时保留原近似坐标）。 */
  reResolveApproximate?: boolean;
  /** 是否重新解析已有的近似出发地坐标（失败时保留原近似坐标）。 */
  reResolveOrigin?: boolean;
}

export interface StoredTripWithGeometryResult extends StoredTripResult {
  /** 按地点 key 的解析报告（exact / approximate / unresolved / ambiguous）。 */
  geometry: Record<string, ResolveReportEntry>;
  /** 本次可持久化到计划侧的出发地坐标（已有或新解析）。 */
  origin_coords: TripCoords | null;
  origin_state: ResolveState;
}

/**
 * 写入前准备（统一坐标管线版）：校验 → 规范化 → provider 解析 -> 编译。
 *
 * - 显式可信坐标优先；AI 生成可传 modelCoords:true 保留模型坐标（source:'ai'）；provider 失败/歧义不阻塞，降级 unresolved；
 * - 出发地坐标优先使用计划已有的 origin_coords，否则调用 provider 解析并回报给宿主持久化；
 * - 不修改入参。
 */
export async function prepareStoredTripWithGeometry(
  raw: unknown,
  plan: unknown,
  options: PrepareStoredTripWithGeometryOptions = {},
): Promise<StoredTripWithGeometryResult> {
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
  // 模型坐标需要在 normalizeTrip 之前按 source:'ai' 归一，避免缺省 precision 被提前固化为 exact。
  const beforeNormalize = options.modelCoords === true ? coerceModelPlaceCoords(coerced) : coerced;
  const normalized = normalizeTrip(beforeNormalize as Trip, context);
  const geocoder = options.geocoder ?? null;
  const offlineAdminCenter =
    options.offlineAdminCenter === undefined ? defaultOfflineAdminCenterLookup : options.offlineAdminCenter;
  const resolved = await resolveTripGeometry(normalized, geocoder, {
    trustExistingCoords: options.trustExistingCoords ?? true,
    modelCoords: options.modelCoords ?? false,
    ...(options.onlyPlaceKeys ? { onlyPlaceKeys: options.onlyPlaceKeys } : {}),
    ...(options.reResolveApproximate !== undefined ? { reResolveApproximate: options.reResolveApproximate } : {}),
    ...(options.minConfidence !== undefined ? { minConfidence: options.minConfidence } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(offlineAdminCenter ? { offlineAdminCenter } : {}),
  });

  let originCoords: TripCoords | null = context.origin_coords ? normalizeTripCoords(context.origin_coords) : null;
  let originState: ResolveState = originCoords
    ? originCoords.precision === 'approximate'
      ? 'approximate'
      : 'exact'
    : 'unresolved';
  const shouldResolveOrigin = !originCoords && options.resolveOrigin !== false;
  const shouldReResolveOrigin =
    originCoords !== null && originCoords.precision === 'approximate' && options.reResolveOrigin === true;
  if (shouldResolveOrigin || shouldReResolveOrigin) {
    const previousOrigin = originCoords;
    const originResult = await resolveOriginCoords(context.origin, geocoder, {
      ...(options.minConfidence !== undefined ? { minConfidence: options.minConfidence } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(offlineAdminCenter ? { offlineAdminCenter } : {}),
    });
    if (originResult.coords) {
      originState = originResult.state;
      originCoords = {
        lat: originResult.coords.lat,
        lng: originResult.coords.lng,
        crs: 'gcj02',
        precision: originResult.coords.precision,
      };
    } else if (shouldReResolveOrigin) {
      // 重新解析未成功时保留原近似出发地。
      originCoords = previousOrigin;
      originState = 'approximate';
    } else {
      originState = originResult.state;
    }
  }
  const compileContext: TripPlanContext = {
    ...context,
    ...(originCoords ? { origin_coords: originCoords } : {}),
  };
  const compiled = compileTrip(resolved.trip, compileContext);
  return {
    ...compiled,
    validation,
    diagnostics: collectTripDiagnostics({
      validation,
      issues: compiled.issues,
      geometry: resolved.report,
      view: compiled.view,
      origin_coords: originCoords,
      origin_state: originState,
    }),
    geometry: resolved.report,
    origin_coords: originCoords,
    origin_state: originState,
  };
}
