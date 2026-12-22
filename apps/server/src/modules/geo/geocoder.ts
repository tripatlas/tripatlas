/**
 * 服务端地理编码适配器（可插拔：默认高德 Web 服务，离线/未配置时返回 null）。
 *
 * 安全与稳定性：
 * - 只使用服务端独立 Web 服务 key（与前端地图 JS key / VITE_* 隔离），绝不写日志或错误消息；
 * - 固定官方 HTTPS 主机，不跟随重定向；
 * - 请求超时、有限重试（429/5xx/网络错误/QPS 限流）、最小请求间隔限流、TTL + LRU 内存缓存与可选持久缓存；
 * - 只返回候选，不在适配器里决定唯一性/阈值（由核心 `resolveTripGeometry` 裁决）。
 */
import type {
  GeocodeCandidate,
  GeocodeQuery,
  GeocodeResolveOptions,
  PlaceGeocoderPort,
  TripPlaceType,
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

export interface GeocodeCacheEntry {
  value: GeocodeCandidate[];
  expiresAt: number;
}

export interface GeocodeCacheSetEntry extends GeocodeCacheEntry {
  key: string;
  provider: string;
  updatedAt: number;
}

/** 可选持久缓存存储（SQLite / 内存假实现均可）；读写失败不影响主流程。 */
export interface GeocodeCacheStore {
  get(key: string): GeocodeCacheEntry | null | undefined | Promise<GeocodeCacheEntry | null | undefined>;
  set(entry: GeocodeCacheSetEntry): void | Promise<void>;
  delete?(key: string): void | Promise<void>;
  purgeExpired?(now: number): void | Promise<void>;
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

/** 基础名称匹配度：精确 0.96、包含 0.88、不相关 0.55。 */
function baseNameConfidence(queryKeyword: string, candidateName: string): number {
  const q = normalizeName(queryKeyword);
  const c = normalizeName(candidateName);
  if (!q || !c) return 0.55;
  if (q === c) return 0.96;
  if (q.length >= 2 && c.length >= 2 && (q.includes(c) || c.includes(q))) return 0.88;
  return 0.55;
}

type PoiCategory = 'station' | 'airport' | 'spot' | 'food' | 'hotel' | 'area' | 'other';

interface ScoredPoi {
  candidate: GeocodeCandidate;
  category: PoiCategory | null;
}

/** 次要设施类型码：停车场、售票处。 */
const SECONDARY_PARKING_CODES = new Set(['150904', '150905']);
const SECONDARY_TICKET_CODES = new Set(['070306']);
/** 名称括号内表示次要设施的常见补充说明。 */
const SECONDARY_PAREN_KEYWORDS = [
  '停车场',
  '停车楼',
  '售票处',
  '售票厅',
  '检票口',
  '出入口',
  '卫生间',
  '厕所',
  '地铁站',
  '公交站',
  '航站楼',
  '出发',
  '到达',
  '分店',
  '店',
];
/** 名称本身以次要设施结尾（括号外）的情况。 */
const SECONDARY_SUFFIX_KEYWORDS = [
  '停车场',
  '停车楼',
  '售票处',
  '售票厅',
  '检票口',
  '出入口',
  '卫生间',
  '厕所',
  '地铁站',
  '公交站',
  '航站楼',
];
const SECONDARY_TYPE_PATTERN = /停车场|停车楼|售票处|售票厅|检票口|出入口|卫生间|厕所/;

/**
 * 候选名称是否带「次要设施」补充说明且查询词里并未出现该设施。
 * 例如查询「毛泽东广场」时，「毛泽东广场(公交站)」不应被当作同名主地点。
 */
function isSecondaryFacilityName(queryName: string, candidateName: string): boolean {
  const q = queryName.replace(/\s+/g, '');
  for (const match of candidateName.matchAll(/[（(]([^）)]*)[）)]/g)) {
    const content = (match[1] ?? '').replace(/\s+/g, '');
    if (!content) continue;
    if (q.includes(content)) continue;
    if (SECONDARY_PAREN_KEYWORDS.some((keyword) => content.includes(keyword))) return true;
  }
  const bare = candidateName.replace(/[（(][^）)]*[）)]/g, '').replace(/\s+/g, '');
  for (const keyword of SECONDARY_SUFFIX_KEYWORDS) {
    if (bare.endsWith(keyword) && !q.includes(keyword)) return true;
  }
  return false;
}

/** 类型码 / 类型描述是否指向次要设施（停车场、售票处、检票口、出入口、卫生间等）。 */
function isSecondaryFacilityType(queryName: string, typecode: string, type: string): boolean {
  const q = queryName.replace(/\s+/g, '');
  if (SECONDARY_PARKING_CODES.has(typecode) && !q.includes('停车')) return true;
  if (SECONDARY_TICKET_CODES.has(typecode) && !q.includes('售票')) return true;
  const matched = SECONDARY_TYPE_PATTERN.exec(type)?.[0];
  if (matched && !q.includes(matched.slice(0, 2))) return true;
  return false;
}

/** 由高德 POI typecode / type 归类候选主类型；无类型信息返回 null（视为中性，保留基础分）。 */
function classifyPoi(typecode: string, type: string): PoiCategory | null {
  const code = typecode.trim();
  const text = type.trim();
  if (!code && !text) return null;
  if (/^1501/.test(code) || /机场|飞机场/.test(text)) return 'airport';
  if (
    /^150/.test(code) ||
    /交通设施|火车站|高铁站|汽车站|长途汽车|客运站|地铁站|轻轨站|公交站|港口|码头|航站楼/.test(text)
  ) {
    return 'station';
  }
  if (
    /^1102/.test(code) ||
    code === '110105' ||
    /风景名胜|公园广场|景点|城市广场|广场/.test(text)
  ) {
    return 'spot';
  }
  if (/^050/.test(code) || /餐饮|美食街|小吃/.test(text)) return 'food';
  if (/^100/.test(code) || /住宿|酒店|宾馆|旅馆/.test(text)) return 'hotel';
  if (/^190/.test(code) || /行政区|行政|商圈|地名|政府|乡镇|村庄|开发区/.test(text)) return 'area';
  return 'other';
}

/** 候选主类型是否符合查询地点类型（city / area 接受行政区 / 商圈）。 */
function categoryMatches(placeType: TripPlaceType, category: PoiCategory): boolean {
  if (placeType === 'city' || placeType === 'area') return category === 'area';
  return category === placeType;
}

/**
 * POI 评分：精确匹配主类型 0.96、包含 0.88、不相关 0.55；
 * 次要设施封顶 0.7，类型与 placeType 不符封顶 0.55（避免聚合名变体误压过真实查询）。
 */
function scorePoi(
  query: GeocodeQuery,
  keyword: string,
  candidateName: string,
  typecode: string,
  type: string,
): { confidence: number; category: PoiCategory | null } {
  const category = classifyPoi(typecode, type);
  let confidence = baseNameConfidence(keyword, candidateName);
  if (
    isSecondaryFacilityName(query.name, candidateName) ||
    isSecondaryFacilityType(query.name, typecode, type)
  ) {
    confidence = Math.min(confidence, 0.7);
  }
  if (query.placeType && category !== null && !categoryMatches(query.placeType, category)) {
    confidence = Math.min(confidence, 0.55);
  }
  return { confidence, category };
}

function topConfidenceOf(pois: readonly ScoredPoi[]): number {
  let top = 0;
  for (const poi of pois) top = Math.max(top, poi.candidate.confidence ?? 0);
  return top;
}

function hasTiedDifferentType(pois: readonly ScoredPoi[], top: number): boolean {
  const categories = new Set<string>();
  for (const poi of pois) {
    if ((poi.candidate.confidence ?? 0) >= top - 1e-9) categories.add(poi.category ?? 'unknown');
  }
  return categories.size > 1;
}

function toPublicCandidates(pois: readonly ScoredPoi[]): GeocodeCandidate[] {
  return pois.map((poi) => ({ ...poi.candidate }));
}

/** 原始关键词精确且唯一命中的阈值；低于它才尝试去括号 / 去聚合后缀变体。 */
const HIGH_CONFIDENCE_POI = 0.9;
/** 无需地址回退的清晰唯一 POI 阈值。 */
const CLEAR_POI_CONFIDENCE = 0.96;

/**
 * 通用 TTL/LRU 缓存包装器（只缓存非空候选；并发调用由 provider 自己限流）。
 * 可注入持久缓存 store（同步或异步实现）；读写失败不影响地理编码主流程。
 * 空结果不缓存：地点名可能写错 / 供应商临时无结果，缓存空数组会让后续修正永远命中空。
 */
export function withGeocodeCache(
  geocoder: PlaceGeocoderPort,
  options: { ttlMs?: number; maxEntries?: number; now?: () => number; store?: GeocodeCacheStore | null } = {},
): PlaceGeocoderPort {
  const ttlMs = options.ttlMs ?? 7 * 24 * 60 * 60 * 1000;
  const maxEntries = options.maxEntries ?? 500;
  const now = options.now ?? (() => Date.now());
  const store = options.store ?? null;
  const cache = new Map<string, GeocodeCacheEntry>();
  const providerId = geocoder.id ?? 'geocoder';
  const baseCallCount = geocoder.getCallCount?.bind(geocoder);

  const cacheKey = (query: GeocodeQuery): string =>
    [
      providerId,
      // v3：行政区地址拼接去重并优先选择市级坐标，旧的错误行政区候选不再复用。
      'v3',
      query.name.trim().toLowerCase().replace(/\s+/g, ' '),
      (query.city ?? '').trim().toLowerCase().replace(/\s+/g, ' '),
      (query.address ?? '').trim().toLowerCase().replace(/\s+/g, ' '),
      query.placeType ?? '',
    ].join('\u0001');

  const remember = (key: string, value: GeocodeCandidate[], expiresAt: number): void => {
    cache.delete(key);
    cache.set(key, { value, expiresAt });
    while (cache.size > maxEntries) {
      const oldest = cache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  };

  return {
    ...(geocoder.id ? { id: geocoder.id } : {}),
    ...(baseCallCount ? { getCallCount: baseCallCount } : {}),
    async resolve(query: GeocodeQuery, resolveOptions?: GeocodeResolveOptions): Promise<GeocodeCandidate[]> {
      if (ttlMs <= 0) return geocoder.resolve(query, resolveOptions);
      const key = cacheKey(query);
      const current = now();
      const memoryHit = cache.get(key);
      if (memoryHit && memoryHit.expiresAt > current) {
        remember(key, memoryHit.value, memoryHit.expiresAt);
        return memoryHit.value.map((candidate) => ({ ...candidate }));
      }
      if (memoryHit) cache.delete(key);
      if (store) {
        try {
          const stored = await store.get(key);
          if (stored && stored.expiresAt > current && Array.isArray(stored.value) && stored.value.length > 0) {
            const value = stored.value.map((candidate) => ({ ...candidate }));
            remember(key, value, stored.expiresAt);
            return value.map((candidate) => ({ ...candidate }));
          }
          if (stored) {
            try {
              await store.delete?.(key);
            } catch {
              /* 清过期缓存失败不影响主流程 */
            }
          }
        } catch {
          /* 持久缓存读取失败时退回内存缓存 / 真实请求 */
        }
      }
      const fresh = await geocoder.resolve(query, resolveOptions);
      const value = fresh.map((candidate) => ({ ...candidate }));
      if (value.length > 0) {
        const expiresAt = current + ttlMs;
        remember(key, value, expiresAt);
        if (store) {
          try {
            await store.set({ key, provider: providerId, value: value.map((candidate) => ({ ...candidate })), expiresAt, updatedAt: current });
          } catch {
            /* 持久缓存写入失败不影响主流程 */
          }
          try {
            await store.purgeExpired?.(current);
          } catch {
            /* 过期清理失败不影响主流程 */
          }
        }
      }
      return value.map((candidate) => ({ ...candidate }));
    },
  };
}

/** 生成由具体到泛化的关键词候选：1. 原始名称；2. 去掉括号补充说明；3. 去掉「XX餐馆聚集区 / 住宿片区 / 周边」等聚合后缀。 */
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

/** 高德 Web 服务地理编码器（POI 搜索优先，按需回退地理编码）。 */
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
  private callCount = 0;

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

  /** 实际向高德发起的 HTTP 请求次数（含重试），供日志与测试断言额度消耗。 */
  getCallCount(): number {
    return this.callCount;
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

  private backoffMs(attempt: number): number {
    return 150 * 2 ** attempt;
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
      let response: Response;
      try {
        response = await this.schedule(() => {
          this.callCount += 1;
          return this.fetchResponse(buildUrl(), signal);
        });
      } catch (error) {
        if (signal?.aborted) throw new Error('地理编码请求已取消');
        lastError = '地理编码服务请求失败';
        if (attempt < this.maxRetries) {
          await this.sleep(this.backoffMs(attempt));
          continue;
        }
        throw error instanceof Error && error.message.includes('取消') ? error : new Error(lastError);
      }
      if (response.status === 429 || response.status >= 500) {
        lastError = '地理编码服务暂不可用';
        if (attempt < this.maxRetries) {
          await this.sleep(this.backoffMs(attempt));
          continue;
        }
        throw new Error(lastError);
      }
      if (!response.ok) throw new Error('地理编码服务请求失败');
      let data: unknown;
      try {
        data = (await response.json()) as unknown;
      } catch {
        lastError = '地理编码服务请求失败';
        if (attempt < this.maxRetries) {
          await this.sleep(this.backoffMs(attempt));
          continue;
        }
        throw new Error(lastError);
      }
      // HTTP 200 但业务状态为 0 且提示 QPS / LIMIT 限流：按可重试处理，不当作永久失败。
      const body = asRecord(data);
      if (
        body &&
        String(body['status'] ?? '') !== '1' &&
        /qps|limit/i.test(textOf(body['info']))
      ) {
        lastError = '地理编码服务触发限流';
        if (attempt < this.maxRetries) {
          await this.sleep(this.backoffMs(attempt));
          continue;
        }
        throw new Error(lastError);
      }
      return data;
    }
    throw new Error(lastError);
  }

  private async searchPoi(
    query: GeocodeQuery,
    keyword: string,
    signal?: AbortSignal,
  ): Promise<ScoredPoi[]> {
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
    const scored: ScoredPoi[] = [];
    for (const raw of pois) {
      const poi = asRecord(raw);
      if (!poi) continue;
      const location = parseAmapLocation(poi['location']);
      if (!location) continue;
      const candidateName = textOf(poi['name']) || keyword;
      const typecode = textOf(poi['typecode']);
      const type = textOf(poi['type']);
      const { confidence, category } = scorePoi(query, keyword, candidateName, typecode, type);
      const formattedAddress = [
        textOf(poi['pname']),
        textOf(poi['cityname']),
        textOf(poi['adname']),
        textOf(poi['address']),
      ]
        .filter((part, index, all) => part !== '' && all.indexOf(part) === index)
        .join('');
      scored.push({
        category,
        candidate: {
          name: candidateName,
          lat: location.lat,
          lng: location.lng,
          crs: 'gcj02',
          precision: 'exact',
          confidence,
          providerId: 'amap',
          ...(formattedAddress ? { formattedAddress } : {}),
        },
      });
    }
    return scored;
  }

  private async geocodeAddress(
    query: GeocodeQuery,
    keyword: string,
    signal?: AbortSignal,
  ): Promise<GeocodeCandidate[]> {
    // 拼接地址时去重：city 与 keyword 相同（如 长沙 / 长沙）时不能拼成「长沙长沙」，
    // 否则高德会把它当成下级区县（长沙县）解析。
    const parts: string[] = [];
    for (const raw of [query.city, query.address, keyword]) {
      const part = raw?.trim();
      if (!part) continue;
      const covered = parts.some((existing) => existing.includes(part));
      if (covered) continue;
      const next = parts.filter((existing) => !part.includes(existing));
      next.push(part);
      parts.length = 0;
      parts.push(...next);
    }
    const address = parts.join('');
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
    const cityLevel = (level: string) =>
      /特别行政区|自治州|地区|盟/.test(level) || /市$/.test(level);
    const areaLevel = (level: string) => /区县|开发区|乡镇|村庄/.test(level);
    const matched: Array<{ candidate: GeocodeCandidate; level: string }> = [];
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
      matched.push({
        level,
        candidate: {
          name: query.name.trim(),
          lat: location.lat,
          lng: location.lng,
          crs: 'gcj02',
          precision: isExactLevel ? 'exact' : 'approximate',
          confidence,
          providerId: 'amap',
          ...(formattedAddress ? { formattedAddress } : {}),
        },
      });
    }
    // 城市查询优先匹配「市 / 自治州 / 地区」级结果，避免拿到区县中心（如 长沙县）。
    // 区域查询优先匹配区县 / 开发区 / 乡镇级结果。
    const preferred =
      query.placeType === 'city'
        ? matched.filter((item) => cityLevel(item.level) && !areaLevel(item.level))
        : query.placeType === 'area'
          ? matched.filter((item) => areaLevel(item.level))
          : [];
    const chosen = preferred.length > 0 ? preferred : matched;
    return chosen.map((item) => item.candidate);
  }

  /**
   * 解析地点候选：
   * 1. 原始名称命中高置信主类型候选时直接采用，不尝试变体；
   * 2. 否则依次尝试去括号 / 去聚合后缀变体；
   * 3. 顶层候选不是清晰唯一（top < 0.96 或同分多个不同类型）或 city/area 查询时，
   *    调用地址地理编码合并候选；city/area 优先采用行政区级 approximate 候选。
   */
  async resolve(query: GeocodeQuery, options?: GeocodeResolveOptions): Promise<GeocodeCandidate[]> {
    const name = query.name.trim();
    if (!name) return [];
    const variants = geocodeKeywordVariants(name);
    const fallbackKeyword = variants[variants.length - 1] ?? name;
    const adminPreferred = query.placeType === 'city' || query.placeType === 'area';
    const signal = options?.signal;

    let best = await this.searchPoi(query, variants[0] ?? name, signal);
    let bestTop = topConfidenceOf(best);
    if (!adminPreferred && bestTop >= CLEAR_POI_CONFIDENCE && !hasTiedDifferentType(best, bestTop)) {
      return toPublicCandidates(best);
    }
    if (bestTop < HIGH_CONFIDENCE_POI) {
      for (const keyword of variants.slice(1)) {
        const scored = await this.searchPoi(query, keyword, signal);
        if (scored.length === 0) continue;
        const top = topConfidenceOf(scored);
        if (top > bestTop) {
          best = scored;
          bestTop = top;
        }
        if (top >= HIGH_CONFIDENCE_POI) break;
      }
    }
    const top = topConfidenceOf(best);
    if (!adminPreferred && top >= CLEAR_POI_CONFIDENCE && !hasTiedDifferentType(best, top)) {
      return toPublicCandidates(best);
    }

    const geocoded = await this.geocodeAddress(query, fallbackKeyword, signal);
    if (adminPreferred) {
      const adminCandidates = geocoded.filter(
        (candidate) => candidate.precision === 'approximate' && (candidate.confidence ?? 0) >= 0.8,
      );
      if (adminCandidates.length > 0) return adminCandidates;
    }
    return [...toPublicCandidates(best), ...geocoded];
  }
}

export interface TencentGeocoderOptions {
  apiKey: string;
  timeoutMs?: number;
  maxRetries?: number;
  minIntervalMs?: number;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

function parseTencentLocation(value: unknown): { lng: number; lat: number } | null {
  const location = asRecord(value);
  if (!location) return null;
  const lat = location['lat'];
  const lng = location['lng'];
  if (typeof lat !== 'number' || typeof lng !== 'number') return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return null;
  }
  return { lat, lng };
}

/** 腾讯位置服务地理编码器（POI 搜索优先，按需回退地理编码；返回 GCJ-02）。 */
export class TencentPlaceGeocoder implements PlaceGeocoderPort {
  readonly id = 'tencent';
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly minIntervalMs: number;
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private queue: Promise<void> = Promise.resolve();
  private lastRequestAt: number | null = null;
  private callCount = 0;

  constructor(options: TencentGeocoderOptions) {
    if (!options.apiKey.trim()) throw new Error('缺少地理编码服务 API Key');
    this.apiKey = options.apiKey.trim();
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.maxRetries = Math.max(0, options.maxRetries ?? 1);
    this.minIntervalMs = Math.max(0, options.minIntervalMs ?? 100);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? (() => Date.now());
  }

  getCallCount(): number {
    return this.callCount;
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

  private backoffMs(attempt: number): number {
    return 150 * 2 ** attempt;
  }

  private async requestJson(path: string, params: Record<string, string>, signal?: AbortSignal): Promise<unknown> {
    const buildUrl = (): URL => {
      const url = new URL(path, 'https://apis.map.qq.com');
      url.searchParams.set('key', this.apiKey);
      for (const [key, value] of Object.entries(params)) {
        if (value !== '') url.searchParams.set(key, value);
      }
      return url;
    };
    let lastError = '地理编码服务请求失败';
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      let response: Response;
      try {
        response = await this.schedule(() => {
          this.callCount += 1;
          return this.fetchResponse(buildUrl(), signal);
        });
      } catch (error) {
        if (signal?.aborted) throw new Error('地理编码请求已取消');
        lastError = '地理编码服务请求失败';
        if (attempt < this.maxRetries) {
          await this.sleep(this.backoffMs(attempt));
          continue;
        }
        throw error instanceof Error && error.message.includes('取消') ? error : new Error(lastError);
      }
      if (response.status === 429 || response.status >= 500) {
        lastError = '地理编码服务暂不可用';
        if (attempt < this.maxRetries) {
          await this.sleep(this.backoffMs(attempt));
          continue;
        }
        throw new Error(lastError);
      }
      if (!response.ok) throw new Error('地理编码服务请求失败');
      let data: unknown;
      try {
        data = (await response.json()) as unknown;
      } catch {
        lastError = '地理编码服务请求失败';
        if (attempt < this.maxRetries) {
          await this.sleep(this.backoffMs(attempt));
          continue;
        }
        throw new Error(lastError);
      }
      const body = asRecord(data);
      const status = Number(body?.['status'] ?? 0);
      if (body && status !== 0) {
        const message = textOf(body['message']);
        if (/qps|frequency|limit|频率|限流|配额|quota|频繁/i.test(message) || status === 120) {
          lastError = '地理编码服务触发限流';
          if (attempt < this.maxRetries) {
            await this.sleep(this.backoffMs(attempt));
            continue;
          }
          throw new Error(lastError);
        }
        if (/无结果|no result/i.test(message)) return data;
        throw new Error('地理编码服务请求失败');
      }
      return data;
    }
    throw new Error(lastError);
  }

  private async searchPoi(
    query: GeocodeQuery,
    keyword: string,
    signal?: AbortSignal,
  ): Promise<ScoredPoi[]> {
    const city = query.city?.trim();
    const body = asRecord(
      await this.requestJson(
        '/ws/place/v1/search',
        {
          keyword,
          boundary: `region(${city || '全国'},0)`,
          page_size: '5',
          page_index: '1',
        },
        signal,
      ),
    );
    if (!body || Number(body['status'] ?? 0) !== 0) return [];
    const items = Array.isArray(body['data']) ? body['data'] : [];
    const scored: ScoredPoi[] = [];
    for (const raw of items) {
      const item = asRecord(raw);
      if (!item) continue;
      const location = parseTencentLocation(item['location']);
      if (!location) continue;
      const candidateName = textOf(item['title']) || keyword;
      const typeText = [textOf(item['category']), textOf(item['type'])].filter(Boolean).join(' ');
      const { confidence, category } = scorePoi(query, keyword, candidateName, '', typeText);
      const formattedAddress = [
        textOf(item['province']),
        textOf(item['city']),
        textOf(item['district']),
        textOf(item['address']),
      ]
        .filter((part, index, all) => part !== '' && all.indexOf(part) === index)
        .join('');
      scored.push({
        category,
        candidate: {
          name: candidateName,
          lat: location.lat,
          lng: location.lng,
          crs: 'gcj02',
          precision: 'exact',
          confidence,
          providerId: 'tencent',
          ...(formattedAddress ? { formattedAddress } : {}),
        },
      });
    }
    return scored;
  }

  private async geocodeAddress(
    query: GeocodeQuery,
    keyword: string,
    signal?: AbortSignal,
  ): Promise<GeocodeCandidate[]> {
    const parts: string[] = [];
    for (const raw of [query.city, query.address, keyword]) {
      const part = raw?.trim();
      if (!part) continue;
      const covered = parts.some((existing) => existing.includes(part));
      if (covered) continue;
      const next = parts.filter((existing) => !part.includes(existing));
      next.push(part);
      parts.length = 0;
      parts.push(...next);
    }
    const address = parts.join('');
    if (!address) return [];
    const body = asRecord(
      await this.requestJson('/ws/geocoder/v1/', { address }, signal),
    );
    if (!body || Number(body['status'] ?? 0) !== 0) return [];
    const result = asRecord(body['result']);
    if (!result) return [];
    const location = parseTencentLocation(result['location']);
    if (!location) return [];
    const level = Number(result['level'] ?? 0);
    const exactLevel = Number.isFinite(level) && level >= 7;
    const adminLevel = Number.isFinite(level) && level >= 1 && level <= 6;
    if (adminLevel && !allowsAdminApproximate(query)) return [];
    const confidence = exactLevel ? 0.88 : adminLevel ? 0.82 : 0.6;
    const formattedAddress = textOf(result['address']) || (() => {
      const components = asRecord(result['address_components']);
      if (!components) return '';
      return ['province', 'city', 'district', 'street', 'street_number']
        .map((key) => textOf(components[key]))
        .filter(Boolean)
        .join('');
    })();
    if (query.placeType === 'city' && Number.isFinite(level) && level !== 3) return [];
    if (query.placeType === 'area' && Number.isFinite(level) && (level < 4 || level > 6)) return [];
    return [
      {
        name: query.name.trim(),
        lat: location.lat,
        lng: location.lng,
        crs: 'gcj02',
        precision: exactLevel ? 'exact' : 'approximate',
        confidence,
        providerId: 'tencent',
        ...(formattedAddress ? { formattedAddress } : {}),
      },
    ];
  }

  async resolve(query: GeocodeQuery, options?: GeocodeResolveOptions): Promise<GeocodeCandidate[]> {
    const name = query.name.trim();
    if (!name) return [];
    const variants = geocodeKeywordVariants(name);
    const fallbackKeyword = variants[variants.length - 1] ?? name;
    const adminPreferred = query.placeType === 'city' || query.placeType === 'area';
    const signal = options?.signal;

    let best = await this.searchPoi(query, variants[0] ?? name, signal);
    let bestTop = topConfidenceOf(best);
    if (!adminPreferred && bestTop >= CLEAR_POI_CONFIDENCE && !hasTiedDifferentType(best, bestTop)) {
      return toPublicCandidates(best);
    }
    if (bestTop < HIGH_CONFIDENCE_POI) {
      for (const keyword of variants.slice(1)) {
        const scored = await this.searchPoi(query, keyword, signal);
        if (scored.length === 0) continue;
        const top = topConfidenceOf(scored);
        if (top > bestTop) {
          best = scored;
          bestTop = top;
        }
        if (top >= HIGH_CONFIDENCE_POI) break;
      }
    }
    const top = topConfidenceOf(best);
    if (!adminPreferred && top >= CLEAR_POI_CONFIDENCE && !hasTiedDifferentType(best, top)) {
      return toPublicCandidates(best);
    }
    const geocoded = await this.geocodeAddress(query, fallbackKeyword, signal);
    if (adminPreferred) {
      const adminCandidates = geocoded.filter(
        (candidate) => candidate.precision === 'approximate' && (candidate.confidence ?? 0) >= 0.8,
      );
      if (adminCandidates.length > 0) return adminCandidates;
    }
    return [...toPublicCandidates(best), ...geocoded];
  }
}

function candidateConfidence(candidate: GeocodeCandidate): number {
  const confidence = candidate.confidence;
  return typeof confidence === 'number' && Number.isFinite(confidence) ? confidence : 0.5;
}

function candidateDistanceMeters(a: GeocodeCandidate, b: GeocodeCandidate): number {
  const latRad = (((a.lat + b.lat) / 2) * Math.PI) / 180;
  const dy = (a.lat - b.lat) * 110_540;
  const dx = (a.lng - b.lng) * 111_320 * Math.cos(latRad);
  return Math.sqrt(dx * dx + dy * dy);
}

/** 主备模式判定：主供应商有明确唯一高置信候选才算成功，否则切到备用。 */
function hasClearCandidate(candidates: readonly GeocodeCandidate[], minConfidence: number): boolean {
  if (candidates.length === 0) return false;
  const ranked = [...candidates].sort((a, b) => candidateConfidence(b) - candidateConfidence(a));
  const first = ranked[0]!;
  const firstConfidence = candidateConfidence(first);
  if (firstConfidence < minConfidence) return false;
  const rival = ranked.slice(1).find((candidate) => candidateDistanceMeters(first, candidate) > 500);
  if (rival && firstConfidence - candidateConfidence(rival) < 0.15) return false;
  return true;
}

/** 多供应商主备调度器：按顺序查询，主供应商无明确结果/失败/歧义时降级到下一个。 */
export class PrimaryBackupPlaceGeocoder implements PlaceGeocoderPort {
  readonly id: string;
  private readonly providers: PlaceGeocoderPort[];
  private readonly minConfidence: number;

  constructor(providers: PlaceGeocoderPort[], minConfidence = 0.8) {
    if (providers.length === 0) throw new Error('缺少地理编码供应商');
    this.providers = providers;
    this.minConfidence = minConfidence;
    this.id = providers.map((provider) => provider.id ?? 'geocoder').join('+');
  }

  getCallCount(): number {
    return this.providers.reduce((sum, provider) => sum + (provider.getCallCount?.() ?? 0), 0);
  }

  async resolve(query: GeocodeQuery, options?: GeocodeResolveOptions): Promise<GeocodeCandidate[]> {
    let lastError: unknown = null;
    let lastNonEmpty: GeocodeCandidate[] = [];
    for (const provider of this.providers) {
      try {
        const candidates = await provider.resolve(query, options);
        if (candidates.length > 0) {
          lastNonEmpty = candidates;
          if (hasClearCandidate(candidates, this.minConfidence)) return candidates;
        }
      } catch (error) {
        if (options?.signal?.aborted) throw error;
        lastError = error;
      }
    }
    if (lastNonEmpty.length > 0) return lastNonEmpty;
    if (lastError) throw lastError;
    return [];
  }
}

export interface ServerGeocoderOverrides {
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** 可选的持久缓存存储（由 createApp 注入基于数据库的实现）。 */
  cacheStore?: GeocodeCacheStore | null;
}

/**
 * 按服务端配置装配地理编码器：按 GEOCODING_PROVIDERS 顺序建立主备链；
 * 未配置任何 provider/key 时返回 null（离线降级，不阻塞）。
 */
export function createServerPlaceGeocoder(
  config: Config,
  overrides: ServerGeocoderOverrides = {},
): PlaceGeocoderPort | null {
  const cacheOptions = {
    ttlMs: config.geocodingCacheTtlMs,
    ...(overrides.now ? { now: overrides.now } : {}),
    ...(overrides.cacheStore ? { store: overrides.cacheStore } : {}),
  };
  const common = {
    timeoutMs: config.geocodingTimeoutMs,
    maxRetries: config.geocodingMaxRetries,
    minIntervalMs: config.geocodingMinIntervalMs,
    ...(overrides.fetchImpl ? { fetchImpl: overrides.fetchImpl } : {}),
    ...(overrides.sleep ? { sleep: overrides.sleep } : {}),
    ...(overrides.now ? { now: overrides.now } : {}),
  };
  const providers: PlaceGeocoderPort[] = [];
  for (const providerId of config.geocodingProviders) {
    if (providerId === 'amap') {
      providers.push(withGeocodeCache(new AmapPlaceGeocoder({ apiKey: config.geocodingAmapKey, ...common }), cacheOptions));
    } else {
      providers.push(
        withGeocodeCache(new TencentPlaceGeocoder({ apiKey: config.geocodingTencentKey, ...common }), cacheOptions),
      );
    }
  }
  if (providers.length === 0) return null;
  if (providers.length === 1) return providers[0]!;
  return new PrimaryBackupPlaceGeocoder(providers, config.geocodingMinConfidence);
}
