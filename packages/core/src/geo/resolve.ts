/**
 * 统一地理编码解析核心用例：
 * - 已有可信坐标（显式导入 / 手动补点 / AI 模型坐标）→ 保留；
 * - 否则按需调用可插拔 PlaceGeocoderPort；
 * - 候选必须唯一且高置信（默认 ≥ 0.8，领先第二名 ≥ 0.15），否则标记 ambiguous / unresolved，绝不猜测；
 * - 仅 city / area 类型可回退离线行政区中心（approximate），不得为具体 POI 伪造坐标；
 * - 入口一次性把 WGS-84 / BD-09 纠偏为 GCJ-02，之后全链路只存 GCJ-02。
 */
import type { Trip, TripCoords, TripCoordsSource, TripPlace, TripPlaceType } from '../trip/types.js';
import { normalizeTripCoords } from '../trip/validate.js';
import type { GeocodeCandidate, GeocodeQuery, PlaceGeocoderPort } from '../ports/geocoder.js';

export const DEFAULT_GEOCODE_MIN_CONFIDENCE = 0.8;
export const DEFAULT_GEOCODE_CONFIDENCE_MARGIN = 0.15;
const DEFAULT_CANDIDATE_CONFIDENCE = 0.5;

export type ResolveState = 'exact' | 'approximate' | 'unresolved' | 'ambiguous';

/** 单个地点的解析结果。 */
export interface ResolveReportEntry {
  state: ResolveState;
  candidate?: GeocodeCandidate;
  candidateCount?: number;
  /** 候选列表（按置信度降序，截断）；供用户手动选择。 */
  candidates?: GeocodeCandidate[];
  /** 地理编码服务调用异常（用于区分“没有结果”和“服务失败”）。 */
  providerFailed?: boolean;
}

/** 行程地点坐标解析结果：`trip` 是新对象（不修改入参），`report` 按地点 key 索引。 */
export interface ResolveTripResult {
  trip: Trip;
  report: Record<string, ResolveReportEntry>;
}

/** 离线行政区中心查询（仅允许 city / area 类型；数据可由宿主以版本化文件/索引提供）。 */
export interface OfflineAdminCenterLookup {
  lookup(input: {
    name: string;
    city?: string;
    type: TripPlaceType;
  }): GeocodeCandidate | null | undefined | Promise<GeocodeCandidate | null | undefined>;
}

export interface ResolveTripGeometryOptions {
  /** 是否信任地点已有的显式坐标；默认 true。传 false 时保留 manual/import/provider/offline_admin/ai 等有来源坐标，无来源坐标视为模型坐标丢弃。 */
  trustExistingCoords?: boolean;
  /**
   * 是否把 AI 模型给出的坐标作为可用坐标保留（默认 false）。
   * 为 true 时：已有合法坐标即使没有 source 也保留，并按 source:'ai' 归一（precision 缺省 approximate，
   * WGS-84 / BD-09 由入口归一为 GCJ-02）；已有显式 source 保持其 source / precision。
   */
  modelCoords?: boolean;
  /** 仅对指定地点 key 调用地理编码；其它地点保持原状（缺坐标仍缺坐标）。缺省处理全部地点。 */
  onlyPlaceKeys?: readonly string[];
  /** 是否重新解析非 manual/import 的近似坐标（失败或歧义时保留原近似坐标并返回候选）。 */
  reResolveApproximate?: boolean;
  /** 接受唯一候选所需的最低置信度；默认 0.8。 */
  minConfidence?: number;
  signal?: AbortSignal;
  offlineAdminCenter?: OfflineAdminCenterLookup;
}

function normalizedConfidence(candidate: GeocodeCandidate): number {
  return typeof candidate.confidence === 'number' && Number.isFinite(candidate.confidence)
    ? candidate.confidence
    : DEFAULT_CANDIDATE_CONFIDENCE;
}

/** 归一候选（非法坐标丢弃；WGS-84 一次性转 GCJ-02；缺省 precision=exact）。 */
function normalizeCandidate(raw: GeocodeCandidate): GeocodeCandidate | null {
  if (!raw || typeof raw !== 'object') return null;
  const coords = normalizeTripCoords({
    lat: raw.lat,
    lng: raw.lng,
    ...(raw.crs !== undefined ? { crs: raw.crs } : {}),
    ...(raw.precision !== undefined ? { precision: raw.precision } : {}),
  });
  if (!coords) return null;
  return {
    ...raw,
    name: typeof raw.name === 'string' ? raw.name : '',
    lat: coords.lat,
    lng: coords.lng,
    crs: 'gcj02',
    precision: coords.precision ?? 'exact',
  };
}

function rankCandidates(rawCandidates: readonly GeocodeCandidate[]): GeocodeCandidate[] {
  return rawCandidates
    .map((candidate) => normalizeCandidate(candidate))
    .filter((candidate): candidate is GeocodeCandidate => candidate !== null)
    .sort((a, b) => normalizedConfidence(b) - normalizedConfidence(a));
}

/** 同一地点的聚合半径（米）：同名 / 主副 POI 相距很近时视为同一落点，避免误判歧义。 */
const SAME_SITE_RADIUS_METERS = 500;

/** 两点球面距离近似（GCJ-02 局部平面足够用于同站判定）。 */
function distanceMeters(a: GeocodeCandidate, b: GeocodeCandidate): number {
  const latRad = ((a.lat + b.lat) / 2) * (Math.PI / 180);
  const dy = (a.lat - b.lat) * 110_540;
  const dx = (a.lng - b.lng) * 111_320 * Math.cos(latRad);
  return Math.sqrt(dx * dx + dy * dy);
}

function isSameSite(a: GeocodeCandidate, b: GeocodeCandidate): boolean {
  return distanceMeters(a, b) <= SAME_SITE_RADIUS_METERS;
}

/**
 * 顶尖候选必须过阈值，且与「不在同一落点」的次优候选拉开差距。
 * 同一地点的主 POI / 入口 / 售票处常常同名或名字包含、坐标相距几百米，
 * 之前会被当成两个候选误判为 ambiguous；这里先按落点归并再比较。
 */
function clearWinner(
  candidates: readonly GeocodeCandidate[],
  minConfidence: number,
): GeocodeCandidate | undefined {
  const first = candidates[0];
  if (!first) return undefined;
  const firstConfidence = normalizedConfidence(first);
  if (firstConfidence < minConfidence) return undefined;
  const rival = candidates.slice(1).find((candidate) => !isSameSite(first, candidate));
  if (rival && firstConfidence - normalizedConfidence(rival) < DEFAULT_GEOCODE_CONFIDENCE_MARGIN) {
    return undefined;
  }
  return first;
}

/**
 * 从单个地点的候选列表中选出「清晰胜出」的候选；供批量地点解析复用同样的阈值与落点归并规则。
 */
export function selectClearGeocodeCandidate(
  rawCandidates: readonly GeocodeCandidate[],
  minConfidence: number = DEFAULT_GEOCODE_MIN_CONFIDENCE,
): { winner: GeocodeCandidate | null; candidates: GeocodeCandidate[] } {
  const candidates = rankCandidates(rawCandidates);
  return { winner: clearWinner(candidates, minConfidence) ?? null, candidates };
}

function toAppliedCoords(
  candidate: GeocodeCandidate,
  source: TripCoordsSource,
): NonNullable<TripPlace['coords']> {
  return {
    lat: candidate.lat,
    lng: candidate.lng,
    crs: 'gcj02',
    precision: candidate.precision ?? 'exact',
    source,
  };
}

/**
 * 解析整份行程的所有地点坐标。
 *
 * 不修改入参；返回带解析坐标的新 trip 与按地点 key 的解析报告。
 * provider 异常不抛出，该地点降级 unresolved /（仅 city/area）离线近似。
 */
export async function resolveTripGeometry(
  trip: Trip,
  geocoder: PlaceGeocoderPort | null,
  options: ResolveTripGeometryOptions = {},
): Promise<ResolveTripResult> {
  const trustExisting = options.trustExistingCoords ?? true;
  const modelCoords = options.modelCoords === true;
  const onlyKeys = options.onlyPlaceKeys ? new Set(options.onlyPlaceKeys) : null;
  const minConfidence = options.minConfidence ?? DEFAULT_GEOCODE_MIN_CONFIDENCE;
  const nextPlaces: Record<string, TripPlace> = {};
  const report: Record<string, ResolveReportEntry> = {};

  for (const [id, place] of Object.entries(trip.places)) {
    const existing = modelCoords
      ? normalizeTripCoords(place.coords, 'ai')
      : normalizeTripCoords(place.coords);
    const reResolveable =
      options.reResolveApproximate === true &&
      existing !== null &&
      existing.precision === 'approximate' &&
      existing.source !== 'manual' &&
      existing.source !== 'import';
    const keepExisting =
      existing !== null && !reResolveable && (modelCoords || trustExisting || existing.source !== undefined);
    if (keepExisting) {
      nextPlaces[id] = { ...place, coords: existing };
      const candidate: GeocodeCandidate = {
        name: place.name,
        lat: existing.lat,
        lng: existing.lng,
        crs: 'gcj02',
        precision: existing.precision ?? 'exact',
      };
      report[id] = {
        state: existing.precision === 'approximate' ? 'approximate' : 'exact',
        candidate,
        candidateCount: 1,
      };
      continue;
    }

    if (onlyKeys && !onlyKeys.has(id)) {
      // 不在本次解析范围内的地点保持原状，不触发地理编码。
      nextPlaces[id] = { ...place };
      if (existing) {
        const candidate: GeocodeCandidate = {
          name: place.name,
          lat: existing.lat,
          lng: existing.lng,
          crs: 'gcj02',
          precision: existing.precision ?? 'exact',
        };
        report[id] = {
          state: existing.precision === 'approximate' ? 'approximate' : 'exact',
          candidate,
          candidateCount: 1,
        };
      } else {
        report[id] = { state: 'unresolved', candidateCount: 0 };
      }
      continue;
    }

    let rawCandidates: GeocodeCandidate[] = [];
    let providerFailed = false;
    if (geocoder) {
      const query: GeocodeQuery = {
        name: place.name,
        ...(place.city ? { city: place.city } : {}),
        ...(place.address ? { address: place.address } : {}),
        placeType: place.type,
      };
      try {
        const resolved = await geocoder.resolve(query, options.signal ? { signal: options.signal } : undefined);
        rawCandidates = Array.isArray(resolved) ? resolved : [];
      } catch {
        providerFailed = true;
        rawCandidates = [];
      }
    }
    const candidates = rankCandidates(rawCandidates).map((candidate) => ({
      ...candidate,
      ...(!candidate.providerId && geocoder?.id ? { providerId: geocoder.id } : {}),
    }));
    const winner = clearWinner(candidates, minConfidence);
    if (winner) {
      nextPlaces[id] = { ...place, coords: toAppliedCoords(winner, 'provider') };
      const providers = candidates.slice(0, 5);
      report[id] = {
        state: (winner.precision ?? 'exact') === 'approximate' ? 'approximate' : 'exact',
        candidate: winner,
        candidateCount: candidates.length,
        candidates: providers,
      };
      continue;
    }

    // 仅 city / area 可由离线行政区中心给出近似坐标（具体 POI 不伪造精确点）。
    if ((place.type === 'city' || place.type === 'area') && options.offlineAdminCenter) {
      let approxRaw: GeocodeCandidate | null | undefined;
      try {
        approxRaw = await options.offlineAdminCenter.lookup({
          name: place.name,
          ...(place.city ? { city: place.city } : {}),
          type: place.type,
        });
      } catch {
        approxRaw = undefined;
      }
      const approx = approxRaw ? normalizeCandidate(approxRaw) : null;
      if (approx) {
        nextPlaces[id] = {
          ...place,
          coords: toAppliedCoords({ ...approx, precision: approx.precision ?? 'approximate' }, 'offline_admin'),
        };
        report[id] = {
          state: 'approximate',
          candidate: { ...approx, precision: approx.precision ?? 'approximate' },
          candidateCount: candidates.length,
          candidates: candidates.slice(0, 5),
        };
        continue;
      }
    }

    if (reResolveable && existing) {
      // 重新解析近似坐标失败或歧义时保留原近似坐标，同时返回候选供人工选择。
      nextPlaces[id] = { ...place, coords: existing };
      const nearby = candidates.slice(0, 5);
      report[id] = providerFailed
        ? { state: 'unresolved', candidateCount: 0, candidates: [], providerFailed: true }
        : candidates.length > 1
          ? { state: 'ambiguous', candidateCount: candidates.length, candidates: nearby }
          : { state: 'unresolved', candidateCount: candidates.length, candidates: nearby };
      continue;
    }

    const copy: TripPlace = { ...place };
    delete copy.coords;
    nextPlaces[id] = copy;
    const nearby = candidates.slice(0, 5);
    report[id] = providerFailed
      ? { state: 'unresolved', candidateCount: 0, candidates: [], providerFailed: true }
      : candidates.length > 1
        ? { state: 'ambiguous', candidateCount: candidates.length, candidates: nearby }
        : { state: 'unresolved', candidateCount: candidates.length, candidates: nearby };
  }

  return { trip: { ...trip, places: nextPlaces }, report };
}

export interface ResolveOriginOptions {
  minConfidence?: number;
  signal?: AbortSignal;
  /** 出发地可回退离线行政区中心（标记 approximate / source:'offline_admin'）。 */
  offlineAdminCenter?: OfflineAdminCenterLookup;
}

/**
 * 解析计划出发地坐标（plan.origin_coords 写入计划侧）。
 * 优先使用地理编码器唯一高置信候选；否则回退离线行政区中心（城市中心点近似）。
 */
export async function resolveOriginCoords(
  origin: string,
  geocoder: PlaceGeocoderPort | null,
  options: ResolveOriginOptions = {},
): Promise<{
  coords?: TripCoords;
  state: ResolveState;
}> {
  const name = origin.trim();
  if (!name) return { state: 'unresolved' };
  const minConfidence = options.minConfidence ?? DEFAULT_GEOCODE_MIN_CONFIDENCE;
  let rawCandidates: GeocodeCandidate[] = [];
  let providerFailed = false;
  if (geocoder) {
    try {
      const resolved = await geocoder.resolve(
        { name, placeType: 'city' },
        options.signal ? { signal: options.signal } : undefined,
      );
      rawCandidates = Array.isArray(resolved) ? resolved : [];
    } catch {
      providerFailed = true;
      rawCandidates = [];
    }
  }
  const candidates = rankCandidates(rawCandidates);
  const winner = clearWinner(candidates, minConfidence);
  if (winner) {
    const precision = winner.precision ?? 'exact';
    return {
      coords: { lat: winner.lat, lng: winner.lng, crs: 'gcj02', precision, source: 'provider' },
      state: precision === 'approximate' ? 'approximate' : 'exact',
    };
  }
  if (options.offlineAdminCenter) {
    let approxRaw: GeocodeCandidate | null | undefined;
    try {
      approxRaw = await options.offlineAdminCenter.lookup({ name, type: 'city' });
    } catch {
      approxRaw = undefined;
    }
    const approx = approxRaw
      ? normalizeCandidate({ ...approxRaw, precision: approxRaw.precision ?? 'approximate' })
      : null;
    if (approx) {
      return {
        coords: { lat: approx.lat, lng: approx.lng, crs: 'gcj02', precision: 'approximate', source: 'offline_admin' },
        state: 'approximate',
      };
    }
  }
  if (providerFailed) return { state: 'unresolved' };
  return { state: candidates.length > 1 ? 'ambiguous' : 'unresolved' };
}
