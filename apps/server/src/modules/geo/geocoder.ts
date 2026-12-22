/**
 * 服务端地理编码适配器（可插拔：默认高德 Web 服务，离线/未配置时返回 null）。
 *
 * 安全与稳定性：
 * - 只使用服务端独立 Web 服务 key（与前端地图 JS key / VITE_* 隔离），绝不写日志或错误消息；
 * - 固定官方 HTTPS 主机，不跟随重定向；
 * - 请求超时、有限重试（429/5xx/网络错误）、最小请求间隔限流、TTL + LRU 内存缓存；
 * - 只返回候选，不在适配器里决定唯一性/阈值（由核心 `resolveTripGeometry` 裁决）。
 */
import type {
  GeocodeCandidate,
  GeocodeQuery,
  GeocodeResolveOptions,
  PlaceGeocoderPort,
} from '@tripatlas/core';

import type { Config } from '../../config.js';

type FetchLike = typeof fetch;

export interface AmapGeocoderOptions {
  apiKey: string;
  timeoutMs?: number;
  maxRetries?: number;
  minIntervalMs?: number;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 解析高德 location 字段 "lng,lat"。 */
function parseAmapLocation(value: unknown): { lng: number; lat: number } | null {
  if (typeof value !== 'string') return null;
  const match = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(value);
  if (!match) return null;
  const lng = Number(match[1]);
  const lat = Number(match[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return null;
  }
  return { lat, lng };
}

function normalizeName(value: string): string {
  return value
    .toLowerCase()
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/[\s·,，。;；:：、-]+/g, '');
}

/** POI 名称匹配度（仅供候选排序；同分多候选仍会被核心判为 ambiguous）。 */
function scoreName(queryName: string, candidateName: string): number {
  const q = normalizeName(queryName);
  const c = normalizeName(candidateName);
  if (!q || !c) return 0.5;
  if (q === c) return 0.96;
  if (q.length >= 2 && c.length >= 2 && (q.includes(c) || c.includes(q))) return 0.88;
  return 0.55;
}

/**
 * 通用 TTL/LRU 缓存包装器（只缓存非空候选；并发调用由 provider 自己限流）。
 *
 * 空结果不缓存：地点名可能写错 / 供应商临时无结果，缓存空数组会让后续修正永远命中空。
 */
export function withGeocodeCache(
  geocoder: PlaceGeocoderPort,
  options: { ttlMs?: number; maxEntries?: number; now?: () => number } = {},
): PlaceGeocoderPort {
  const ttlMs = options.ttlMs ?? 7 * 24 * 60 * 60 * 1000;
  const maxEntries = options.maxEntries ?? 500;
  const now = options.now ?? (() => Date.now());
  const cache = new Map<string, { expiresAt: number; value: GeocodeCandidate[] }>();
  const providerId = geocoder.id ?? 'geocoder';

  const cacheKey = (query: GeocodeQuery): string =>
    [
      providerId,
      'v2',
      query.name.trim().toLowerCase().replace(/\s+/g, ' '),
      (query.city ?? '').trim().toLowerCase().replace(/\s+/g, ' '),
      (query.address ?? '').trim().toLowerCase().replace(/\s+/g, ' '),
      query.placeType ?? '',
    ].join('\u0001');

  return {
    ...(geocoder.id ? { id: geocoder.id } : {}),
    async resolve(query: GeocodeQuery, resolveOptions?: GeocodeResolveOptions): Promise<GeocodeCandidate[]> {
      if (ttlMs <= 0) return geocoder.resolve(query, resolveOptions);
      const key = cacheKey(query);
      const hit = cache.get(key);
      const current = now();
      if (hit && hit.expiresAt > current) {
        // LRU：命中后刷新次序
        cache.delete(key);
        cache.set(key, hit);
        return hit.value.map((candidate) => ({ ...candidate }));
      }
      if (hit) cache.delete(key);
      const fresh = await geocoder.resolve(query, resolveOptions);
      const value = fresh.map((candidate) => ({ ...candidate }));
      if (value.length > 0) {
        cache.set(key, { expiresAt: current + ttlMs, value });
        while (cache.size > maxEntries) {
          const oldest = cache.keys().next().value as string | undefined;
          if (oldest === undefined) break;
          cache.delete(oldest);
        }
      }
      return value.map((candidate) => ({ ...candidate }));
    },
  };
}

/** POI 搜索结果达到该匹配度才视为可用，否则继续尝试泛化关键词并回退地址地理编码。 */
const USABLE_POI_CONFIDENCE = 0.88;

/**
 * 生成由具体到泛化的关键词候选：
 * 1. 原始名称；
 * 2. 去掉括号补充说明；
 * 3. 去掉「XX餐馆聚集区 / 住宿片区 / 周边」等 AI 常编造的聚合描述后缀。
 */
export function geocodeKeywordVariants(name: string): string[] {
  const out: string[] = [];
  const push = (value: string): void => {
    const trimmed = value.trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  };
  push(name);
  const withoutParens = name.replace(/[（(][^）)]*[）)]/g, '').trim();
  push(withoutParens);
  let current = withoutParens;
  for (let i = 0; i < 4; i += 1) {
    const next = current
      .replace(/(聚集区|聚集地|片区|区域|一带|周边|附近|风味餐馆|本地餐馆|餐馆|美食|小吃|住宿|酒店|民宿|餐饮|购物)$/, '')
      .trim();
    if (next === current) break;
    current = next;
    if (current.length >= 2) push(current);
  }
  return out;
}

/** 行政区级结果可否作为近似坐标：仅城市 / 区域 / 餐饮聚集片区与未指定类型的查询。 */
function allowsAdminApproximate(query: GeocodeQuery): boolean {
  return (
    query.placeType === undefined ||
    query.placeType === 'city' ||
    query.placeType === 'area' ||
    query.placeType === 'food'
  );
}

/** 高德 Web 服务地理编码器（POI 搜索优先，无结果回退地理编码）。 */
export class AmapPlaceGeocoder implements PlaceGeocoderPort {
  readonly id = 'amap';
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly minIntervalMs: number;
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private queue: Promise<void> = Promise.resolve();
  private lastRequestAt: number | null = null;

  constructor(options: AmapGeocoderOptions) {
    if (!options.apiKey.trim()) throw new Error('缺少地理编码服务 API Key');
    this.apiKey = options.apiKey.trim();
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.maxRetries = Math.max(0, options.maxRetries ?? 1);
    this.minIntervalMs = Math.max(0, options.minIntervalMs ?? 100);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? (() => Date.now());
  }

  private async schedule<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      if (this.minIntervalMs > 0 && this.lastRequestAt !== null) {
        const wait = this.minIntervalMs - (this.now() - this.lastRequestAt);
        if (wait > 0) await this.sleep(wait);
      }
      this.lastRequestAt = this.now();
      return task();
    });
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async fetchResponse(url: URL, signal?: AbortSignal): Promise<Response> {
    const controller = new AbortController();
    const onExternalAbort = (): void => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchImpl(url.toString(), {
        method: 'GET',
        redirect: 'manual',
        headers: { accept: 'application/json' },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  private async requestJson(path: string, params: Record<string, string>, signal?: AbortSignal): Promise<unknown> {
    const buildUrl = (): URL => {
      const url = new URL(path, 'https://restapi.amap.com');
      url.searchParams.set('key', this.apiKey);
      for (const [key, value] of Object.entries(params)) {
        if (value !== '') url.searchParams.set(key, value);
      }
      return url;
    };
    let lastError = '地理编码服务请求失败';
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      try {
        const response = await this.schedule(() => this.fetchResponse(buildUrl(), signal));
        if (response.status === 429 || response.status >= 500) {
          lastError = '地理编码服务暂不可用';
          if (attempt < this.maxRetries) {
            await this.sleep(150 * (attempt + 1));
            continue;
          }
          throw new Error(lastError);
        }
        if (!response.ok) throw new Error('地理编码服务请求失败');
        return (await response.json()) as unknown;
      } catch (error) {
        if (signal?.aborted) throw new Error('地理编码请求已取消');
        if (error instanceof Error && error.message === '地理编码服务请求失败') throw error;
        lastError = '地理编码服务请求失败';
        if (attempt < this.maxRetries) {
          await this.sleep(150 * (attempt + 1));
          continue;
        }
      }
    }
    throw new Error(lastError);
  }

  private async searchPoi(
    query: GeocodeQuery,
    keyword: string,
    signal?: AbortSignal,
  ): Promise<GeocodeCandidate[]> {
    const body = asRecord(
      await this.requestJson(
        '/v3/place/text',
        {
          keywords: keyword,
          ...(query.city?.trim() ? { city: query.city.trim(), citylimit: 'true' } : {}),
          offset: '5',
          page: '1',
          extensions: 'base',
        },
        signal,
      ),
    );
    if (!body || String(body['status'] ?? '') !== '1') return [];
    const pois = Array.isArray(body['pois']) ? body['pois'] : [];
    const candidates: GeocodeCandidate[] = [];
    for (const raw of pois) {
      const poi = asRecord(raw);
      if (!poi) continue;
      const location = parseAmapLocation(poi['location']);
      if (!location) continue;
      const candidateName = textOf(poi['name']) || keyword;
      const formattedAddress = [
        textOf(poi['pname']),
        textOf(poi['cityname']),
        textOf(poi['adname']),
        textOf(poi['address']),
      ]
        .filter((part, index, all) => part !== '' && all.indexOf(part) === index)
        .join('');
      candidates.push({
        name: candidateName,
        lat: location.lat,
        lng: location.lng,
        crs: 'gcj02',
        precision: 'exact',
        confidence: scoreName(keyword, candidateName),
        providerId: 'amap',
        ...(formattedAddress ? { formattedAddress } : {}),
      });
    }
    return candidates;
  }

  private async geocodeAddress(
    query: GeocodeQuery,
    keyword: string,
    signal?: AbortSignal,
  ): Promise<GeocodeCandidate[]> {
    const address = [query.city?.trim(), query.address?.trim(), keyword.trim()].filter(Boolean).join('');
    if (!address) return [];
    const body = asRecord(
      await this.requestJson(
        '/v3/geocode/geo',
        {
          address,
          ...(query.city?.trim() ? { city: query.city.trim() } : {}),
        },
        signal,
      ),
    );
    if (!body || String(body['status'] ?? '') !== '1') return [];
    const geocodes = Array.isArray(body['geocodes']) ? body['geocodes'] : [];
    const allowAdmin = allowsAdminApproximate(query);
    const candidates: GeocodeCandidate[] = [];
    for (const raw of geocodes) {
      const geocode = asRecord(raw);
      if (!geocode) continue;
      const location = parseAmapLocation(geocode['location']);
      if (!location) continue;
      const level = textOf(geocode['level']);
      const isExactLevel = /兴趣点|门牌号|道路|交叉路口|热点商圈/.test(level);
      const isAdminLevel = /省|市|区县|乡镇|开发区|村庄/.test(level);
      // 具体 POI 不接受「省 / 市 / 区县」级结果，避免把整座城市的中心当成景点坐标。
      if (isAdminLevel && !isExactLevel && !allowAdmin) continue;
      const confidence = isExactLevel ? 0.88 : isAdminLevel ? 0.82 : 0.6;
      const formattedAddress = textOf(geocode['formatted_address']);
      candidates.push({
        name: query.name.trim(),
        lat: location.lat,
        lng: location.lng,
        crs: 'gcj02',
        precision: isExactLevel ? 'exact' : 'approximate',
        confidence,
        providerId: 'amap',
        ...(formattedAddress ? { formattedAddress } : {}),
      });
    }
    return candidates;
  }

  /**
   * 解析地点候选：
   * 1. 依次用「原始名 → 去括号 → 去聚合描述后缀」搜索 POI，命中高匹配度即返回；
   * 2. 否则用地名最泛化的关键词做地址地理编码兜底，并与 POI 候选合并交给核心裁决。
   */
  async resolve(query: GeocodeQuery, options?: GeocodeResolveOptions): Promise<GeocodeCandidate[]> {
    const name = query.name.trim();
    if (!name) return [];
    const variants = geocodeKeywordVariants(name);
    let bestPois: GeocodeCandidate[] = [];
    let bestConfidence = 0;
    for (const keyword of variants) {
      const pois = await this.searchPoi(query, keyword, options?.signal);
      if (pois.length === 0) continue;
      const top = Math.max(...pois.map((candidate) => candidate.confidence ?? 0));
      if (top > bestConfidence) {
        bestConfidence = top;
        bestPois = pois;
      }
      if (top >= USABLE_POI_CONFIDENCE) return pois;
    }
    const fallbackKeyword = variants[variants.length - 1] ?? name;
    const geocoded = await this.geocodeAddress(query, fallbackKeyword, options?.signal);
    return [...bestPois, ...geocoded];
  }
}

export interface ServerGeocoderOverrides {
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * 按服务端配置装配地理编码器：未配置 provider/key 时返回 null（离线降级，不阻塞）。
 */
export function createServerPlaceGeocoder(
  config: Config,
  overrides: ServerGeocoderOverrides = {},
): PlaceGeocoderPort | null {
  if (config.geocodingProvider !== 'amap' || !config.geocodingAmapKey.trim()) return null;
  const amap = new AmapPlaceGeocoder({
    apiKey: config.geocodingAmapKey,
    timeoutMs: config.geocodingTimeoutMs,
    maxRetries: config.geocodingMaxRetries,
    minIntervalMs: config.geocodingMinIntervalMs,
    ...(overrides.fetchImpl ? { fetchImpl: overrides.fetchImpl } : {}),
    ...(overrides.sleep ? { sleep: overrides.sleep } : {}),
    ...(overrides.now ? { now: overrides.now } : {}),
  });
  return withGeocodeCache(amap, {
    ttlMs: config.geocodingCacheTtlMs,
    ...(overrides.now ? { now: overrides.now } : {}),
  });
}
