/**
 * 服务端行程坐标解析辅助：统一调用核心 `prepareStoredTripWithGeometry`，
 * 并把出发地坐标按计划持久化到 `plans.origin_coords_json`（不原地改历史版本）。
 */
import {
  normalizeTripCoords,
  prepareStoredTripWithGeometry,
  type PlaceGeocoderPort,
  type StoredTripWithGeometryResult,
  type TripCoords,
} from '@tripatlas/core';

export interface GeometryServiceDeps {
  plans: { updateOriginCoords(planId: string, coords: { lat: number; lng: number; crs: 'gcj02'; precision?: 'exact' | 'approximate' } | null): Promise<void> };
  /** 可插拔地理编码器；离线/未配置为 null（显式坐标仍保留）。 */
  placeGeocoder?: PlaceGeocoderPort | null;
  /** 与配置 GEOCODING_MIN_CONFIDENCE 对齐；缺省由核心用 0.8。 */
  geocodingMinConfidence?: number;
}

export interface ResolveTripGeometryForPlanOptions {
  trustExistingCoords?: boolean;
  /** 是否把模型坐标作为可用坐标保留并标 source:'ai'。 */
  modelCoords?: boolean;
  /** 仅对指定地点 key 调用地理编码；缺省处理全部地点。 */
  onlyPlaceKeys?: readonly string[];
  /** 是否重新解析非 manual/import 的近似坐标。 */
  reResolveApproximate?: boolean;
  /** 是否解析出发地坐标；默认 true。 */
  resolveOrigin?: boolean;
  /** 是否重新解析已近似出发地坐标。 */
  reResolveOrigin?: boolean;
  signal?: AbortSignal;
}

/** plan 可以是 PlanRow（origin_coords_json）或内存 Plan（origin_coords）。 */
function existingOriginCoords(plan: unknown): ReturnType<typeof normalizeTripCoords> {
  if (!plan || typeof plan !== 'object') return null;
  const record = plan as Record<string, unknown>;
  if (record['origin_coords'] !== undefined) return normalizeTripCoords(record['origin_coords']);
  if (typeof record['origin_coords_json'] === 'string' && record['origin_coords_json'].trim()) {
    try {
      return normalizeTripCoords(JSON.parse(record['origin_coords_json']) as unknown);
    } catch {
      return null;
    }
  }
  return null;
}

export async function prepareTripWithPlanGeometry(
  deps: GeometryServiceDeps,
  plan: unknown,
  rawTrip: unknown,
  options: ResolveTripGeometryForPlanOptions = {},
): Promise<StoredTripWithGeometryResult> {
  return prepareStoredTripWithGeometry(rawTrip, plan, {
    geocoder: deps.placeGeocoder ?? null,
    trustExistingCoords: options.trustExistingCoords ?? true,
    ...(options.modelCoords !== undefined ? { modelCoords: options.modelCoords } : {}),
    ...(options.onlyPlaceKeys ? { onlyPlaceKeys: options.onlyPlaceKeys } : {}),
    ...(options.reResolveApproximate !== undefined ? { reResolveApproximate: options.reResolveApproximate } : {}),
    ...(options.resolveOrigin !== undefined ? { resolveOrigin: options.resolveOrigin } : {}),
    ...(options.reResolveOrigin !== undefined ? { reResolveOrigin: options.reResolveOrigin } : {}),
    ...(deps.geocodingMinConfidence !== undefined ? { minConfidence: deps.geocodingMinConfidence } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

/**
 * 在调用方事务内持久化本次解析到的出发地坐标（与写入草稿/版本同事务，失败一起回滚）。
 * 已有相同坐标时不写库、不递增 revision。
 */
export async function persistPreparedOriginCoords(
  deps: Pick<GeometryServiceDeps, 'plans'>,
  plan: unknown,
  coords: TripCoords | null,
): Promise<void> {
  if (!coords) return;
  const planId = plan && typeof plan === 'object' ? (plan as { id?: unknown }).id : undefined;
  if (typeof planId !== 'string') return;
  const previous = existingOriginCoords(plan);
  const changed =
    !previous ||
    previous.lat !== coords.lat ||
    previous.lng !== coords.lng ||
    (previous.precision ?? 'exact') !== (coords.precision ?? 'exact');
  if (changed) {
    await deps.plans.updateOriginCoords(planId, {
      lat: coords.lat,
      lng: coords.lng,
      crs: 'gcj02',
      precision: coords.precision,
    });
  }
}
