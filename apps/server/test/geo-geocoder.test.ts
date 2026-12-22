import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveTripGeometry, type GeocodeCandidate, type Trip } from '@tripatlas/core';

import { ConfigError, loadConfig } from '../src/config.js';
import {
  AmapPlaceGeocoder,
  createServerPlaceGeocoder,
  geocodeKeywordVariants,
  withGeocodeCache,
} from '../src/modules/geo/geocoder.js';

const JWT = 'test-jwt-secret-0000000000000000000000000000';
const SECRET = 'test-app-secret-0000000000000000000000000000';

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function tripWithPlace(name: string, type: 'spot' | 'city' | 'area' = 'spot'): Trip {
  return {
    v: 1,
    title: '地理编码测试',
    places: { p1: { name, type, city: '郴州' } },
    days: [{ title: '第一天', steps: [{ id: 's1', place: 'p1', slot: 'morning', do: '游览' }] }],
  };
}

describe('服务端地理编码配置与适配器', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tripatlas-geo-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function baseEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    return {
      NODE_ENV: 'test',
      DATA_DIR: dir,
      JWT_SECRET: JWT,
      SECRET_KEY: SECRET,
      ...extra,
    };
  }

  it('地理编码配置默认离线降级，按 GEOCODING_PROVIDERS 顺序启用并校验非法值', () => {
    const defaults = loadConfig(baseEnv());
    expect(defaults.geocodingProviders).toEqual([]);
    expect(defaults.geocodingAmapKey).toBe('');
    expect(defaults.geocodingTencentKey).toBe('');
    expect(defaults.geocodingTimeoutMs).toBe(5000);
    expect(defaults.geocodingMaxRetries).toBe(1);
    expect(defaults.geocodingMinIntervalMs).toBe(100);
    expect(defaults.geocodingCacheTtlMs).toBe(7 * 24 * 60 * 60 * 1000);
    expect(defaults.geocodingMinConfidence).toBe(0.8);

    const ordered = loadConfig(
      baseEnv({
        GEOCODING_PROVIDERS: ' tencent, amap , TENCENT ',
        GEOCODING_AMAP_KEY: '  server-web-key  ',
        GEOCODING_TENCENT_KEY: '  tencent-key  ',
      }),
    );
    expect(ordered.geocodingProviders).toEqual(['tencent', 'amap']);
    expect(ordered.geocodingAmapKey).toBe('server-web-key');
    expect(ordered.geocodingTencentKey).toBe('tencent-key');

    expect(() =>
      loadConfig(baseEnv({ GEOCODING_PROVIDERS: 'tencent', GEOCODING_AMAP_KEY: 'k' })),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig(baseEnv({ GEOCODING_PROVIDERS: 'amap', GEOCODING_AMAP_KEY: 'k', GEOCODING_TENCENT_KEY: 't' })),
    ).not.toThrow();
    expect(() => loadConfig(baseEnv({ GEOCODING_PROVIDERS: 'unknown' }))).toThrow(ConfigError);
    expect(() => loadConfig(baseEnv({ GEOCODING_TIMEOUT_MS: '50' }))).toThrow(ConfigError);
    expect(() => loadConfig(baseEnv({ GEOCODING_MAX_RETRIES: '9' }))).toThrow(ConfigError);
    expect(() => loadConfig(baseEnv({ GEOCODING_MIN_CONFIDENCE: '1.2' }))).toThrow(ConfigError);
  });

  it('未配置 GEOCODING_PROVIDERS 时返回 null（不阻塞离线运行），多个供应商按顺序主备装配', () => {
    expect(createServerPlaceGeocoder(loadConfig(baseEnv()))).toBeNull();
    expect(
      createServerPlaceGeocoder(loadConfig(baseEnv({ GEOCODING_AMAP_KEY: 'k', GEOCODING_TENCENT_KEY: 't' }))),
    ).toBeNull();
    const amapOnly = createServerPlaceGeocoder(
      loadConfig(baseEnv({ GEOCODING_PROVIDERS: 'amap', GEOCODING_AMAP_KEY: 'k' })),
    );
    expect(amapOnly?.id).toBe('amap');
    const primaryBackup = createServerPlaceGeocoder(
      loadConfig(
        baseEnv({
          GEOCODING_PROVIDERS: 'tencent,amap',
          GEOCODING_AMAP_KEY: 'k',
          GEOCODING_TENCENT_KEY: 't',
        }),
      ),
    );
    expect(primaryBackup?.id).toBe('tencent+amap');
  });

  it('高德 POI 搜索返回候选并可被 resolveTripGeometry 采纳', async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return response({
        status: '1',
        pois: [
          {
            name: '东江湖',
            location: '113.2345,25.6789',
            pname: '湖南省',
            cityname: '郴州市',
            adname: '资兴市',
            address: '东江湖景区',
          },
        ],
      });
    }) as typeof fetch;
    const config = loadConfig(
      baseEnv({ GEOCODING_PROVIDERS: 'amap', GEOCODING_AMAP_KEY: 'server-secret-key', GEOCODING_MIN_INTERVAL_MS: '0' }),
    );
    const geocoder = createServerPlaceGeocoder(config, { fetchImpl })!;
    const result = await resolveTripGeometry(tripWithPlace('东江湖'), geocoder);
    expect(result.report.p1?.state).toBe('exact');
    expect(result.trip.places.p1?.coords).toEqual({
      lat: 25.6789,
      lng: 113.2345,
      crs: 'gcj02',
      precision: 'exact',
      source: 'provider',
    });
    expect(urls).toHaveLength(1);
    const url = new URL(urls[0]!);
    expect(url.origin).toBe('https://restapi.amap.com');
    expect(url.pathname).toBe('/v3/place/text');
    expect(url.searchParams.get('keywords')).toBe('东江湖');
    expect(url.searchParams.get('city')).toBe('郴州');
    expect(url.searchParams.get('key')).toBe('server-secret-key');
  });

  it('POI 无结果时回退地理编码；行政区级别候选标记 approximate', async () => {
    const paths: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      paths.push(url.pathname);
      if (url.pathname === '/v3/place/text') return response({ status: '1', pois: [] });
      return response({
        status: '1',
        geocodes: [
          {
            formatted_address: '湖南省郴州市',
            location: '113.015,25.770',
            level: '市',
          },
        ],
      });
    }) as typeof fetch;
    const config = loadConfig(
      baseEnv({ GEOCODING_PROVIDERS: 'amap', GEOCODING_AMAP_KEY: 'server-secret-key', GEOCODING_MIN_INTERVAL_MS: '0' }),
    );
    const geocoder = createServerPlaceGeocoder(config, { fetchImpl })!;
    const result = await resolveTripGeometry(tripWithPlace('郴州市', 'city'), geocoder);
    expect(paths).toEqual(['/v3/place/text', '/v3/geocode/geo']);
    expect(result.report.p1?.state).toBe('approximate');
    expect(result.trip.places.p1?.coords).toMatchObject({
      lat: 25.77,
      lng: 113.015,
      crs: 'gcj02',
      precision: 'approximate',
    });
  });

  it('城市名与关键词重复时地址去重，并优先选择市级而不是区县坐标', async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      urls.push(url.toString());
      if (url.pathname === '/v3/place/text') return response({ status: '1', pois: [] });
      return response({
        status: '1',
        geocodes: [
          {
            formatted_address: '湖南省长沙市长沙县',
            location: '113.080555,28.246821',
            level: '区县',
          },
          {
            formatted_address: '湖南省长沙市',
            location: '112.938882,28.228304',
            level: '市',
          },
        ],
      });
    }) as typeof fetch;
    const geocoder = new AmapPlaceGeocoder({
      apiKey: 'k',
      minIntervalMs: 0,
      maxRetries: 0,
      fetchImpl,
    });
    const candidates = await geocoder.resolve({ name: '长沙', city: '长沙', placeType: 'city' });
    const geocodeUrl = urls.map((item) => new URL(item)).find((url) => url.pathname === '/v3/geocode/geo');
    expect(geocodeUrl?.searchParams.get('address')).toBe('长沙');
    expect(geocodeUrl?.searchParams.get('city')).toBe('长沙');
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({
      lat: 28.228304,
      lng: 112.938882,
      precision: 'approximate',
      formattedAddress: '湖南省长沙市',
    });
  });

  it('网络/5xx 失败会有限重试；彻底失败时不泄露 key 且核心降级 unresolved', async () => {
    let calls = 0;
    const flaky = (async () => {
      calls += 1;
      if (calls === 1) throw new Error('socket hang up server-secret-key');
      return response({
        status: '1',
        pois: [{ name: '苏仙岭', location: '113.035,25.803' }],
      });
    }) as typeof fetch;
    const config = loadConfig(
      baseEnv({ GEOCODING_PROVIDERS: 'amap', GEOCODING_AMAP_KEY: 'server-secret-key', GEOCODING_MIN_INTERVAL_MS: '0' }),
    );
    const provider = new AmapPlaceGeocoder({
      apiKey: 'server-secret-key',
      maxRetries: 1,
      minIntervalMs: 0,
      fetchImpl: flaky,
      sleep: async () => undefined,
    });
    const candidates = await provider.resolve({ name: '苏仙岭' });
    expect(calls).toBe(2);
    expect(candidates).toHaveLength(1);

    const alwaysFail = (async () => {
      throw new Error('network down server-secret-key');
    }) as typeof fetch;
    const geocoder = createServerPlaceGeocoder(config, {
      fetchImpl: alwaysFail,
      sleep: async () => undefined,
    })!;
    await expect(geocoder.resolve({ name: '苏仙岭' })).rejects.toSatisfy(
      (error: unknown) => error instanceof Error && !error.message.includes('server-secret-key'),
    );
    const result = await resolveTripGeometry(tripWithPlace('苏仙岭'), geocoder);
    expect(result.report.p1?.state).toBe('unresolved');
    expect(result.trip.places.p1?.coords).toBeUndefined();
  });

  it('TTL/LRU 缓存命中时不重复请求，过期后重新请求', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return response({
        status: '1',
        pois: [{ name: '东江湖', location: '113.2345,25.6789' }],
      });
    }) as typeof fetch;
    let now = 1000;
    const config = loadConfig(
      baseEnv({
        GEOCODING_PROVIDERS: 'amap',
        GEOCODING_AMAP_KEY: 'server-secret-key',
        GEOCODING_MIN_INTERVAL_MS: '0',
        GEOCODING_CACHE_TTL_MS: '1000',
      }),
    );
    const geocoder = createServerPlaceGeocoder(config, {
      fetchImpl,
      now: () => now,
    })!;
    const first = await geocoder.resolve({ name: '东江湖', city: '郴州' });
    const second = await geocoder.resolve({ name: ' 东江湖 ', city: '郴州' });
    expect(second).toEqual(first);
    expect(calls).toBe(1);
    now += 1001;
    await geocoder.resolve({ name: '东江湖', city: '郴州' });
    expect(calls).toBe(2);
  });

  it('withGeocodeCache 可独立包装任意 PlaceGeocoderPort 并按查询缓存', async () => {
    let calls = 0;
    const base = {
      id: 'fake',
      async resolve(): Promise<GeocodeCandidate[]> {
        calls += 1;
        return [{ name: 'A', lat: 29, lng: 110, confidence: 0.95 }];
      },
    };
    const cached = withGeocodeCache(base, { ttlMs: 10_000, now: () => 100 });
    await cached.resolve({ name: 'A' });
    await cached.resolve({ name: ' a ' });
    expect(calls).toBe(1);
  });

  it('最小请求间隔触发限流等待', async () => {
    const waits: number[] = [];
    let now = 1000;
    const fetchImpl = (async () => {
      now += 10;
      return response({ status: '1', pois: [] });
    }) as typeof fetch;
    const provider = new AmapPlaceGeocoder({
      apiKey: 'k',
      timeoutMs: 1000,
      maxRetries: 0,
      minIntervalMs: 100,
      fetchImpl,
      now: () => now,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    await provider.resolve({ name: 'A' });
    await provider.resolve({ name: 'B' });
    expect(waits.length).toBeGreaterThanOrEqual(1);
    expect(waits[0]).toBeGreaterThan(0);
  });

  it('关键词变体去掉括号补充说明与聚合描述后缀', () => {
    expect(geocodeKeywordVariants('韶山风味餐馆聚集区（清溪镇）')).toEqual([
      '韶山风味餐馆聚集区（清溪镇）',
      '韶山风味餐馆聚集区',
      '韶山风味餐馆',
      '韶山',
    ]);
    expect(geocodeKeywordVariants('灰汤温泉度假区住宿片区')).toContain('灰汤温泉度假区');
    expect(geocodeKeywordVariants('橘子洲')).toEqual(['橘子洲']);
  });

  it('POI 置信度不足时用泛化关键词回退地址地理编码并与 POI 合并', async () => {
    const calls: Array<{ path: string; keywords: string | null; address: string | null }> = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      calls.push({
        path: url.pathname,
        keywords: url.searchParams.get('keywords'),
        address: url.searchParams.get('address'),
      });
      if (url.pathname === '/v3/place/text') {
        if (url.searchParams.get('keywords') === '云岭风味餐馆聚集区') {
          return response({ status: '1', pois: [{ name: '无关地点', location: '112.9,27.8' }] });
        }
        return response({ status: '1', pois: [] });
      }
      return response({
        status: '1',
        geocodes: [{ formatted_address: '湖南省湘潭市湘潭县', location: '112.95,27.85', level: '区县' }],
      });
    }) as typeof fetch;
    const provider = new AmapPlaceGeocoder({
      apiKey: 'k',
      minIntervalMs: 0,
      maxRetries: 0,
      fetchImpl,
    });
    const candidates = await provider.resolve({ name: '云岭风味餐馆聚集区', city: '湘潭', placeType: 'area' });
    expect(calls.map((call) => call.path)).toEqual([
      '/v3/place/text',
      '/v3/place/text',
      '/v3/place/text',
      '/v3/geocode/geo',
    ]);
    expect(calls[0]?.keywords).toBe('云岭风味餐馆聚集区');
    expect(calls[calls.length - 1]?.address).toBe('湘潭云岭');
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ confidence: 0.82, precision: 'approximate' });

    // 具体景点不接受行政区级回退：只剩低匹配 POI，由核心判未解析。
    const spotCandidates = await provider.resolve({ name: '云岭风味餐馆聚集区', city: '湘潭', placeType: 'spot' });
    expect(spotCandidates).toHaveLength(1);
    expect(spotCandidates[0]?.confidence).toBe(0.55);
  });

  it('空结果不写入缓存，修正后再次查询会重新请求', async () => {
    let calls = 0;
    const base = {
      id: 'empty-fake',
      async resolve(): Promise<GeocodeCandidate[]> {
        calls += 1;
        return calls === 1 ? [] : [{ name: 'A', lat: 29, lng: 110, confidence: 0.95 }];
      },
    };
    const cached = withGeocodeCache(base, { ttlMs: 10_000, now: () => 100 });
    expect(await cached.resolve({ name: 'A' })).toEqual([]);
    const second = await cached.resolve({ name: 'A' });
    expect(second).toHaveLength(1);
    expect(calls).toBe(2);
  });

  it('POI typecode 主类型加权：精确 0.96、包含 0.88、次要设施 / 类型不符降权', async () => {
    const responses: Record<string, unknown[]> = {
      毛泽东广场: [
        { name: '毛泽东广场', location: '112.52,27.91', typecode: '110202', type: '风景名胜;风景名胜;风景名胜' },
        { name: '毛泽东广场(公交站)', location: '112.521,27.911', typecode: '150700', type: '交通设施服务;公交车站;公交车站' },
        { name: '毛泽东广场停车场', location: '112.522,27.912', typecode: '150904', type: '交通设施服务;停车场;停车场' },
      ],
      韶山游客换乘中心: [
        { name: '韶山游客换乘中心站', location: '112.53,27.9', typecode: '150300', type: '交通设施服务;长途汽车站;长途汽车站' },
        { name: '韶山游客换乘中心停车场', location: '112.531,27.901', typecode: '150904', type: '交通设施服务;停车场;停车场' },
      ],
    };
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === '/v3/geocode/geo') return response({ status: '1', geocodes: [] });
      const keyword = url.searchParams.get('keywords') ?? '';
      return response({ status: '1', pois: responses[keyword] ?? [] });
    }) as typeof fetch;
    const provider = new AmapPlaceGeocoder({ apiKey: 'k', minIntervalMs: 0, maxRetries: 0, fetchImpl });

    const square = await provider.resolve({ name: '毛泽东广场', placeType: 'spot' });
    const main = square.find((candidate) => candidate.name === '毛泽东广场');
    const bus = square.find((candidate) => candidate.name.includes('公交站'));
    const parking = square.find((candidate) => candidate.name.includes('停车场'));
    expect(main?.confidence).toBe(0.96);
    expect(bus?.confidence).toBeLessThanOrEqual(0.7);
    expect(parking?.confidence).toBeLessThanOrEqual(0.7);

    const hub = await provider.resolve({ name: '韶山游客换乘中心', placeType: 'station' });
    const hubMain = hub.find((candidate) => candidate.name === '韶山游客换乘中心站');
    const hubParking = hub.find((candidate) => candidate.name.includes('停车场'));
    expect(hubMain?.confidence).toBe(0.88);
    expect(hubParking?.confidence).toBeLessThanOrEqual(0.7);
  });

  it('聚合名变体命中类型不符时不当作 exact', async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === '/v3/geocode/geo') return response({ status: '1', geocodes: [] });
      if (url.searchParams.get('keywords') === '大理古城') {
        return response({
          status: '1',
          pois: [{ name: '大理古城', location: '100.16,25.69', typecode: '110202', type: '风景名胜;风景名胜;风景名胜' }],
        });
      }
      return response({ status: '1', pois: [] });
    }) as typeof fetch;
    const provider = new AmapPlaceGeocoder({ apiKey: 'k', minIntervalMs: 0, maxRetries: 0, fetchImpl });
    const candidates = await provider.resolve({ name: '大理古城本地餐馆', placeType: 'food' });
    expect(candidates.length).toBeGreaterThan(0);
    expect(candidates.every((candidate) => (candidate.confidence ?? 0) <= 0.7)).toBe(true);
  });

  it('地址回退：POI 不清晰时调用 geocode 合并候选并获得兴趣点', async () => {
    const paths: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      paths.push(url.pathname);
      if (url.pathname === '/v3/place/text') return response({ status: '1', pois: [] });
      return response({
        status: '1',
        geocodes: [
          {
            formatted_address: '湖南省湘潭市韶山市滴水洞',
            location: '112.51,27.93',
            level: '兴趣点',
          },
        ],
      });
    }) as typeof fetch;
    const provider = new AmapPlaceGeocoder({ apiKey: 'k', minIntervalMs: 0, maxRetries: 0, fetchImpl });
    const resolved = await resolveTripGeometry(tripWithPlace('滴水洞景区'), provider);
    expect(paths).toEqual(['/v3/place/text', '/v3/geocode/geo']);
    expect(resolved.report.p1?.state).toBe('exact');
    expect(resolved.trip.places.p1?.coords).toMatchObject({ lat: 27.93, lng: 112.51, source: 'provider' });
  });

  it('city/area 优先采用行政区级 geocode 作为 approximate 候选', async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === '/v3/place/text') {
        return response({
          status: '1',
          pois: [{ name: '郴州市', location: '113.2,25.8', typecode: '110202', type: '风景名胜;风景名胜' }],
        });
      }
      return response({
        status: '1',
        geocodes: [{ formatted_address: '湖南省郴州市', location: '113.015,25.77', level: '市' }],
      });
    }) as typeof fetch;
    const provider = new AmapPlaceGeocoder({ apiKey: 'k', minIntervalMs: 0, maxRetries: 0, fetchImpl });
    const city = await provider.resolve({ name: '郴州市', placeType: 'city' });
    expect(city).toHaveLength(1);
    expect(city[0]).toMatchObject({ lat: 25.77, lng: 113.015, precision: 'approximate', confidence: 0.82 });
  });

  it('QPS 限流（HTTP 200 status=0 info 含 QPS/LIMIT）按可重试处理并指数退避', async () => {
    let calls = 0;
    const delays: number[] = [];
    const fetchImpl = (async () => {
      calls += 1;
      if (calls === 1) return response({ status: '0', info: 'USER_KEY_RATE_LIMIT_EXCEEDED:QPS' });
      return response({ status: '1', pois: [{ name: '苏仙岭', location: '113.035,25.803' }] });
    }) as typeof fetch;
    const provider = new AmapPlaceGeocoder({
      apiKey: 'k',
      minIntervalMs: 0,
      maxRetries: 2,
      fetchImpl,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    const candidates = await provider.resolve({ name: '苏仙岭' });
    expect(candidates).toHaveLength(1);
    expect(calls).toBe(2);
    expect(delays).toEqual([150]);
    expect(provider.getCallCount()).toBe(2);

    let failingCalls = 0;
    const failDelays: number[] = [];
    const alwaysLimited = (async () => {
      failingCalls += 1;
      return response({ status: '0', info: 'QPS_LIMIT' });
    }) as typeof fetch;
    const failing = new AmapPlaceGeocoder({
      apiKey: 'server-secret-key',
      minIntervalMs: 0,
      maxRetries: 2,
      fetchImpl: alwaysLimited,
      sleep: async (ms) => {
        failDelays.push(ms);
      },
    });
    await expect(failing.resolve({ name: '苏仙岭' })).rejects.toSatisfy(
      (error: unknown) => error instanceof Error && !error.message.includes('server-secret-key'),
    );
    expect(failingCalls).toBe(3);
    expect(failDelays).toEqual([150, 300]);
    expect(failing.getCallCount()).toBe(3);
  });

  it('withGeocodeCache / createServerPlaceGeocoder 暴露 getCallCount，持久缓存跨实例命中', async () => {
    const store = new Map<string, { value: GeocodeCandidate[]; expiresAt: number }>();
    let now = 1000;
    const cacheStore = {
      get(key: string) {
        return store.get(key) ?? null;
      },
      set(entry: { key: string; value: GeocodeCandidate[]; expiresAt: number }) {
        store.set(entry.key, { value: entry.value, expiresAt: entry.expiresAt });
      },
      delete(key: string) {
        store.delete(key);
      },
    };
    const config = loadConfig(
      baseEnv({ GEOCODING_PROVIDERS: 'amap', GEOCODING_AMAP_KEY: 'server-secret-key', GEOCODING_MIN_INTERVAL_MS: '0' }),
    );
    let callsA = 0;
    let callsB = 0;
    const makeFetch = (counter: () => void) =>
      (async () => {
        counter();
        return response({
          status: '1',
          pois: [{ name: '东江湖', location: '113.2345,25.6789', typecode: '110202', type: '风景名胜;风景名胜' }],
        });
      }) as typeof fetch;

    const geocoderA = createServerPlaceGeocoder(config, {
      fetchImpl: makeFetch(() => {
        callsA += 1;
      }),
      now: () => now,
      cacheStore,
    })!;
    const geocoderB = createServerPlaceGeocoder(config, {
      fetchImpl: makeFetch(() => {
        callsB += 1;
      }),
      now: () => now,
      cacheStore,
    })!;
    expect(geocoderA.getCallCount?.()).toBe(0);
    const first = await geocoderA.resolve({ name: '东江湖', city: '郴州' });
    expect(first).toHaveLength(1);
    expect(callsA).toBe(1);
    expect(geocoderA.getCallCount?.()).toBe(1);

    const second = await geocoderB.resolve({ name: ' 东江湖 ', city: '郴州' });
    expect(second).toEqual(first);
    expect(callsB).toBe(0);
    expect(geocoderB.getCallCount?.()).toBe(0);

    now += 8 * 24 * 60 * 60 * 1000;
    await geocoderB.resolve({ name: '东江湖', city: '郴州' });
    expect(callsB).toBe(1);
    expect(geocoderB.getCallCount?.()).toBe(1);
  });

  it('持久缓存不保存空结果与错误', async () => {
    const store = new Map<string, { value: GeocodeCandidate[]; expiresAt: number }>();
    const cacheStore = {
      get(key: string) {
        return store.get(key) ?? null;
      },
      set(entry: { key: string; value: GeocodeCandidate[]; expiresAt: number }) {
        store.set(entry.key, { value: entry.value, expiresAt: entry.expiresAt });
      },
    };
    let baseCalls = 0;
    const base = {
      id: 'persist-empty',
      async resolve(): Promise<GeocodeCandidate[]> {
        baseCalls += 1;
        return baseCalls === 1 ? [] : [{ name: 'A', lat: 29, lng: 110, confidence: 0.95 }];
      },
    };
    const cached = withGeocodeCache(base, { ttlMs: 10_000, now: () => 100, store: cacheStore });
    expect(await cached.resolve({ name: 'A' })).toEqual([]);
    expect(store.size).toBe(0);
    expect(await cached.resolve({ name: 'A' })).toHaveLength(1);
    expect(baseCalls).toBe(2);
    expect(store.size).toBe(1);
  });

  it('行政区级结果仅对 city/area/food 生效；查询类型参与缓存键', async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === '/v3/place/text') return response({ status: '1', pois: [] });
      return response({
        status: '1',
        geocodes: [{ formatted_address: '湖南省郴州市', location: '113.015,25.770', level: '市' }],
      });
    }) as typeof fetch;
    const cached = withGeocodeCache(
      new AmapPlaceGeocoder({ apiKey: 'k', minIntervalMs: 0, maxRetries: 0, fetchImpl }),
      { ttlMs: 10_000, now: () => 100 },
    );
    const first = await cached.resolve({ name: '郴州', city: '郴州', placeType: 'spot' });
    expect(first).toEqual([]);
    const city = await cached.resolve({ name: '郴州', city: '郴州', placeType: 'city' });
    expect(city).toHaveLength(1);
    expect(city[0]).toMatchObject({ precision: 'approximate', confidence: 0.82 });
    const food = await cached.resolve({ name: '郴州', city: '郴州', placeType: 'food' });
    expect(food).toHaveLength(1);

    // 查询类型参与缓存键：同一名称不同类型分别缓存
    let calls = 0;
    const keyed = withGeocodeCache(
      {
        id: 'typed-fake',
        async resolve(query): Promise<GeocodeCandidate[]> {
          calls += 1;
          return [{ name: query.name, lat: 29, lng: 110, confidence: 0.95 }];
        },
      },
      { ttlMs: 10_000, now: () => 100 },
    );
    await keyed.resolve({ name: 'X', placeType: 'spot' });
    await keyed.resolve({ name: 'X', placeType: 'city' });
    await keyed.resolve({ name: 'X', placeType: 'spot' });
    expect(calls).toBe(2);
  });
});

describe('主备地理编码', () => {
  it('腾讯为主返回唯一候选时不请求高德；腾讯无结果时按顺序回退高德', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tripatlas-geo-order-'));
    try {
      const config = loadConfig({
        NODE_ENV: 'test',
        DATA_DIR: dir,
        JWT_SECRET: JWT,
        SECRET_KEY: SECRET,
        GEOCODING_PROVIDERS: 'tencent,amap',
        GEOCODING_AMAP_KEY: 'amap-key',
        GEOCODING_TENCENT_KEY: 'tencent-key',
        GEOCODING_MAX_RETRIES: '0',
        GEOCODING_MIN_INTERVAL_MS: '0',
      });
      const primaryHosts: string[] = [];
      const primary = createServerPlaceGeocoder(config, {
        fetchImpl: async (input) => {
          primaryHosts.push(new URL(String(input)).host);
          return response({
            status: 0,
            data: [
              {
                title: '东江湖旅游区',
                address: '东江湖景区',
                province: '湖南省',
                city: '郴州市',
                district: '资兴市',
                location: { lat: 25.6789, lng: 113.2345 },
                category: '风景名胜',
              },
            ],
          });
        },
      });
      const primaryResult = await primary!.resolve({ name: '东江湖', city: '郴州', placeType: 'spot' });
      expect(primaryResult[0]).toMatchObject({
        providerId: 'tencent',
        crs: 'gcj02',
      });
      expect(primaryHosts.every((host) => host === 'apis.map.qq.com')).toBe(true);

      const hosts: string[] = [];
      const fallback = createServerPlaceGeocoder(config, {
        fetchImpl: async (input) => {
          const host = new URL(String(input)).host;
          hosts.push(host);
          if (host === 'apis.map.qq.com') {
            return response({ status: 0, data: [] });
          }
          return response({
            status: '1',
            pois: [
              {
                name: '东江湖',
                location: '113.2345,25.6789',
                pname: '湖南省',
                cityname: '郴州市',
                adname: '资兴市',
                address: '东江湖景区',
              },
            ],
          });
        },
      });
      const result = await fallback!.resolve({ name: '东江湖', city: '郴州', placeType: 'spot' });
      expect(hosts[0]).toBe('apis.map.qq.com');
      expect(hosts).toContain('restapi.amap.com');
      expect(result.find((item) => item.providerId === 'amap')).toBeTruthy();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
