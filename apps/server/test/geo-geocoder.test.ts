import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveTripGeometry, type GeocodeCandidate, type Trip } from '@tripatlas/core';

import { ConfigError, loadConfig } from '../src/config.js';
import {
  AmapPlaceGeocoder,
  createServerPlaceGeocoder,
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

  it('地理编码配置默认离线降级，可显式启用高德并校验非法值', () => {
    const defaults = loadConfig(baseEnv());
    expect(defaults.geocodingProvider).toBe('none');
    expect(defaults.geocodingAmapKey).toBe('');
    expect(defaults.geocodingTimeoutMs).toBe(5000);
    expect(defaults.geocodingMaxRetries).toBe(1);
    expect(defaults.geocodingMinIntervalMs).toBe(100);
    expect(defaults.geocodingCacheTtlMs).toBe(7 * 24 * 60 * 60 * 1000);
    expect(defaults.geocodingMinConfidence).toBe(0.8);

    const keyed = loadConfig(baseEnv({ GEOCODING_AMAP_KEY: '  server-web-key  ' }));
    expect(keyed.geocodingProvider).toBe('amap');
    expect(keyed.geocodingAmapKey).toBe('server-web-key');
    const forcedOff = loadConfig(baseEnv({ GEOCODING_PROVIDER: 'none', GEOCODING_AMAP_KEY: 'server-web-key' }));
    expect(forcedOff.geocodingProvider).toBe('none');

    expect(() => loadConfig(baseEnv({ GEOCODING_TIMEOUT_MS: '50' }))).toThrow(ConfigError);
    expect(() => loadConfig(baseEnv({ GEOCODING_MAX_RETRIES: '9' }))).toThrow(ConfigError);
    expect(() => loadConfig(baseEnv({ GEOCODING_MIN_CONFIDENCE: '1.2' }))).toThrow(ConfigError);
    expect(() => loadConfig(baseEnv({ GEOCODING_PROVIDER: 'unknown' }))).toThrow(ConfigError);
  });

  it('未配置 provider / key 时返回 null（不阻塞离线运行）', () => {
    expect(createServerPlaceGeocoder(loadConfig(baseEnv()))).toBeNull();
    expect(
      createServerPlaceGeocoder(loadConfig(baseEnv({ GEOCODING_PROVIDER: 'none', GEOCODING_AMAP_KEY: 'k' }))),
    ).toBeNull();
    const enabled = createServerPlaceGeocoder(loadConfig(baseEnv({ GEOCODING_AMAP_KEY: 'k' })));
    expect(enabled?.id).toBe('amap');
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
      baseEnv({ GEOCODING_AMAP_KEY: 'server-secret-key', GEOCODING_MIN_INTERVAL_MS: '0' }),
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
      baseEnv({ GEOCODING_AMAP_KEY: 'server-secret-key', GEOCODING_MIN_INTERVAL_MS: '0' }),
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
      baseEnv({ GEOCODING_AMAP_KEY: 'server-secret-key', GEOCODING_MIN_INTERVAL_MS: '0' }),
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
});
