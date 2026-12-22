import { describe, expect, it } from 'vitest';
import {
  bd09ToGcj02,
  resolveOriginCoords,
  resolveTripGeometry,
  wgs84ToGcj02,
  type GeocodeCandidate,
  type GeocodeQuery,
  type PlaceGeocoderPort,
} from '../../src/geo/index.js';
import type { Trip, TripPlace } from '../../src/trip/types.js';

function place(overrides: Partial<TripPlace> = {}): TripPlace {
  return { name: '测试地点', type: 'spot', ...overrides };
}

function tripWith(places: Record<string, TripPlace>): Trip {
  return {
    v: 1,
    title: '坐标解析测试',
    places,
    days: [{ title: '第一天', steps: [{ id: 's1', place: Object.keys(places)[0]!, slot: 'morning', do: '游览' }] }],
  };
}

function fakeGeocoder(
  handler: (query: GeocodeQuery) => GeocodeCandidate[] | Promise<GeocodeCandidate[]>,
): PlaceGeocoderPort & { calls: GeocodeQuery[] } {
  const calls: GeocodeQuery[] = [];
  return {
    id: 'fake',
    calls,
    async resolve(query) {
      calls.push(query);
      return handler(query);
    },
  };
}

describe('统一地理编码核心用例', () => {
  it('信任已有坐标时归一保留（WGS-84 只转一次），不调用 provider', async () => {
    const geocoder = fakeGeocoder(() => [{ name: '不应命中', lat: 1, lng: 1, confidence: 0.99 }]);
    const trip = tripWith({
      a: place({
        name: '已有坐标地点',
        coords: { lat: 30, lng: 110, crs: 'wgs84', precision: 'approximate', source: 'manual' },
      }),
    });
    const result = await resolveTripGeometry(trip, geocoder);
    const expected = wgs84ToGcj02(30, 110);
    expect(geocoder.calls).toHaveLength(0);
    expect(result.trip.places.a?.coords).toMatchObject({
      lat: expect.closeTo(expected.lat, 8),
      lng: expect.closeTo(expected.lng, 8),
      crs: 'gcj02',
      precision: 'approximate',
      source: 'manual',
    });
    expect(result.report.a?.state).toBe('approximate');
    expect(result.report.a?.candidateCount).toBe(1);
    // 入参不被修改
    expect(trip.places.a?.coords?.crs).toBe('wgs84');
  });

  it('trustExistingCoords=false 时 provider 覆盖已有模型坐标；无 provider 则剥离', async () => {
    const trip = tripWith({
      a: place({ name: '天门山', coords: { lat: 0, lng: 0, crs: 'gcj02' } }),
    });
    const geocoder = fakeGeocoder(() => [
      { name: '天门山', lat: 29.053, lng: 110.478, confidence: 0.96, providerId: 'fixture' },
    ]);
    const overridden = await resolveTripGeometry(trip, geocoder, { trustExistingCoords: false });
    expect(overridden.trip.places.a?.coords).toEqual({
      lat: 29.053,
      lng: 110.478,
      crs: 'gcj02',
      precision: 'exact',
      source: 'provider',
    });
    expect(overridden.report.a?.state).toBe('exact');
    expect(overridden.report.a?.candidate?.providerId).toBe('fixture');

    const offline = await resolveTripGeometry(trip, null, { trustExistingCoords: false });
    expect(offline.trip.places.a?.coords).toBeUndefined();
    expect(offline.report.a?.state).toBe('unresolved');
  });

  it('trustExistingCoords=false 保留有来源的已有坐标（manual/provider/import），仅忽略无来源模型坐标', async () => {
    const geocoder = fakeGeocoder(() => []);
    const trip = tripWith({
      manual: place({ coords: { lat: 30, lng: 110, crs: 'gcj02', source: 'manual' } }),
      provider: place({ coords: { lat: 29, lng: 110, crs: 'gcj02', source: 'provider' } }),
      imported: place({ coords: { lat: 28, lng: 111, crs: 'gcj02', source: 'import' } }),
      model: place({ coords: { lat: 0, lng: 0, crs: 'gcj02' } }),
    });
    const result = await resolveTripGeometry(trip, geocoder, { trustExistingCoords: false });
    expect(result.trip.places.manual?.coords).toMatchObject({ lat: 30, lng: 110, source: 'manual' });
    expect(result.trip.places.provider?.coords).toMatchObject({ lat: 29, lng: 110, source: 'provider' });
    expect(result.trip.places.imported?.coords).toMatchObject({ lat: 28, lng: 111, source: 'import' });
    expect(result.trip.places.model?.coords).toBeUndefined();
    expect(result.report.model?.state).toBe('unresolved');
  });

  it('modelCoords=true 保留模型坐标并归一 source:ai，只有缺坐标地点调用 geocoder', async () => {
    const geocoder = fakeGeocoder((query) => [
      { name: query.name, lat: 25.1, lng: 113.1, confidence: 0.96, providerId: 'fixture' },
    ]);
    const trip = tripWith({
      gcj: place({ name: 'gcj 地点', coords: { lat: 29.1, lng: 110.1, crs: 'gcj02' } }),
      wgs: place({ name: 'wgs 地点', coords: { lat: 30, lng: 110, crs: 'wgs84' } }),
      bd: place({ name: 'bd 地点', coords: { lat: 39.915, lng: 116.404, crs: 'bd09', precision: 'exact' } }),
      manual: place({ name: 'manual 地点', coords: { lat: 29, lng: 111, crs: 'gcj02', source: 'manual' } }),
      missing: place({ name: '缺坐标地点' }),
    });
    const result = await resolveTripGeometry(trip, geocoder, { modelCoords: true, trustExistingCoords: false });
    expect(geocoder.calls.map((call) => call.name)).toEqual(['缺坐标地点']);
    expect(result.trip.places.gcj?.coords).toEqual({
      lat: 29.1,
      lng: 110.1,
      crs: 'gcj02',
      precision: 'approximate',
      source: 'ai',
    });
    const wgsExpected = wgs84ToGcj02(30, 110);
    expect(result.trip.places.wgs?.coords).toMatchObject({
      lat: expect.closeTo(wgsExpected.lat, 8),
      lng: expect.closeTo(wgsExpected.lng, 8),
      crs: 'gcj02',
      precision: 'approximate',
      source: 'ai',
    });
    const bdExpected = bd09ToGcj02(39.915, 116.404);
    expect(result.trip.places.bd?.coords).toMatchObject({
      lat: expect.closeTo(bdExpected.lat, 8),
      lng: expect.closeTo(bdExpected.lng, 8),
      crs: 'gcj02',
      precision: 'exact',
      source: 'ai',
    });
    expect(result.trip.places.manual?.coords).toEqual({
      lat: 29,
      lng: 111,
      crs: 'gcj02',
      precision: 'exact',
      source: 'manual',
    });
    expect(result.trip.places.missing?.coords).toMatchObject({ lat: 25.1, lng: 113.1, source: 'provider' });
    expect(result.report.gcj?.state).toBe('approximate');
    expect(result.report.wgs?.state).toBe('approximate');
    expect(result.report.bd?.state).toBe('exact');
    expect(result.report.manual?.state).toBe('exact');
    expect(result.report.missing?.state).toBe('exact');
  });

  it('onlyPlaceKeys 只对指定地点调用 geocoder，其余缺失地点保持缺失', async () => {
    const geocoder = fakeGeocoder((query) => [
      { name: query.name, lat: 24.9, lng: 98.4, confidence: 0.96, providerId: 'fixture' },
    ]);
    const trip = tripWith({
      keep: place({ name: '已有 AI 坐标', coords: { lat: 24.8, lng: 98.3, crs: 'gcj02', source: 'ai' } }),
      target: place({ name: '目标地点' }),
      other: place({ name: '其它缺失地点' }),
    });
    const result = await resolveTripGeometry(trip, geocoder, {
      onlyPlaceKeys: ['target'],
      trustExistingCoords: true,
    });
    expect(geocoder.calls.map((call) => call.name)).toEqual(['目标地点']);
    expect(result.trip.places.target?.coords).toMatchObject({ lat: 24.9, lng: 98.4, source: 'provider' });
    expect(result.trip.places.keep?.coords).toMatchObject({ lat: 24.8, lng: 98.3, source: 'ai' });
    expect(result.trip.places.other?.coords).toBeUndefined();
    expect(result.report.other?.state).toBe('unresolved');
  });

  it('唯一高置信候选才采纳，并一次性转换 WGS-84 候选坐标', async () => {
    const geocoder = fakeGeocoder((query) => {
      expect(query).toEqual({ name: '东江湖', city: '郴州', address: '资兴市', placeType: 'spot' });
      return [
        { name: '东江湖', lat: 30, lng: 110, crs: 'wgs84', confidence: 0.95 },
        { name: '东江湖游客中心', lat: 25.9, lng: 113.1, confidence: 0.6 },
      ];
    });
    const result = await resolveTripGeometry(
      tripWith({ a: place({ name: '东江湖', city: '郴州', address: '资兴市' }) }),
      geocoder,
    );
    const expected = wgs84ToGcj02(30, 110);
    expect(result.trip.places.a?.coords?.lat).toBeCloseTo(expected.lat, 8);
    expect(result.trip.places.a?.coords?.lng).toBeCloseTo(expected.lng, 8);
    expect(result.trip.places.a?.coords?.crs).toBe('gcj02');
    expect(result.report.a).toMatchObject({ state: 'exact', candidateCount: 2 });
  });

  it('同一落点附近（500m 内）的同名 / 主副 POI 归并，不误判为歧义；远处竞争者仍判歧义', async () => {
    const sameSite = await resolveTripGeometry(
      tripWith({ a: place({ name: '毛泽东同志故居' }) }),
      fakeGeocoder(() => [
        { name: '毛泽东同志故居', lat: 27.9105, lng: 112.5266, confidence: 0.96 },
        { name: '毛泽东同志故居景区', lat: 27.9111, lng: 112.527, confidence: 0.88 },
      ]),
    );
    expect(sameSite.report.a?.state).toBe('exact');
    expect(sameSite.report.a?.candidateCount).toBe(2);
    expect(sameSite.trip.places.a?.coords).toMatchObject({ lat: 27.9105, lng: 112.5266, source: 'provider' });

    const distant = await resolveTripGeometry(
      tripWith({ a: place({ name: '古城' }) }),
      fakeGeocoder(() => [
        { name: '古城', lat: 29.1, lng: 110.1, confidence: 0.96 },
        { name: '古城景区', lat: 29.11, lng: 110.1, confidence: 0.88 },
      ]),
    );
    expect(distant.report.a?.state).toBe('ambiguous');
    expect(distant.trip.places.a?.coords).toBeUndefined();
  });

  it('置信度不足或领先差距不足 → ambiguous / unresolved，不猜坐标', async () => {
    const ambiguous = await resolveTripGeometry(
      tripWith({ a: place({ name: '古城' }) }),
      fakeGeocoder(() => [
        { name: '古城 A', lat: 29.1, lng: 110.1, confidence: 0.9 },
        { name: '古城 B', lat: 29.2, lng: 110.2, confidence: 0.85 },
      ]),
    );
    expect(ambiguous.report.a?.state).toBe('ambiguous');
    expect(ambiguous.report.a?.candidateCount).toBe(2);
    expect(ambiguous.trip.places.a?.coords).toBeUndefined();

    const low = await resolveTripGeometry(
      tripWith({ a: place({ name: '低置信地点' }) }),
      fakeGeocoder(() => [{ name: '低置信地点', lat: 29.1, lng: 110.1, confidence: 0.7 }]),
    );
    expect(low.report.a?.state).toBe('unresolved');
    expect(low.trip.places.a?.coords).toBeUndefined();

    const missingConfidence = await resolveTripGeometry(
      tripWith({ a: place({ name: '无置信度地点' }) }),
      fakeGeocoder(() => [{ name: '无置信度地点', lat: 29.1, lng: 110.1 }]),
    );
    expect(missingConfidence.report.a?.state).toBe('unresolved');
  });

  it('provider 返回 approximate 精确度时如实标记，异常不抛出并降级 unresolved', async () => {
    const approximate = await resolveTripGeometry(
      tripWith({ a: place({ name: '某片区', type: 'area' }) }),
      fakeGeocoder(() => [{ name: '某片区', lat: 29.1, lng: 110.1, precision: 'approximate', confidence: 0.9 }]),
    );
    expect(approximate.report.a?.state).toBe('approximate');
    expect(approximate.trip.places.a?.coords?.precision).toBe('approximate');

    const failing = fakeGeocoder(() => {
      throw new Error('network down secret-key-should-not-leak');
    });
    const failed = await resolveTripGeometry(tripWith({ a: place({ name: '任何地点' }) }), failing);
    expect(failed.report.a?.state).toBe('unresolved');
    expect(failed.trip.places.a?.coords).toBeUndefined();
  });

  it('离线行政区中心只用于 city/area 且标记 approximate；具体 POI 不伪造坐标', async () => {
    const calls: string[] = [];
    const offlineAdminCenter = {
      lookup(input: { name: string; city?: string; type: string }) {
        calls.push(`${input.type}:${input.name}`);
        return { name: input.name, lat: 29.117, lng: 110.479, precision: 'approximate' as const };
      },
    };
    const trip = tripWith({
      city: place({ name: '张家界', type: 'city' }),
      area: place({ name: '武陵源区', type: 'area' }),
      spot: place({ name: '天门山', type: 'spot' }),
    });
    const result = await resolveTripGeometry(trip, null, { offlineAdminCenter });
    expect(result.report.city?.state).toBe('approximate');
    expect(result.trip.places.city?.coords).toMatchObject({ lat: 29.117, lng: 110.479, precision: 'approximate' });
    expect(result.report.area?.state).toBe('approximate');
    expect(result.report.spot?.state).toBe('unresolved');
    expect(result.trip.places.spot?.coords).toBeUndefined();
    expect(calls).toEqual(['city:张家界', 'area:武陵源区']);
  });

  it('resolveOriginCoords 采用同一 provider 与消歧规则', async () => {
    const good = fakeGeocoder((query) => {
      expect(query.name).toBe('长沙市');
      expect(query.placeType).toBe('city');
      return [{ name: '长沙', lat: 28.2282, lng: 112.9388, confidence: 0.95 }];
    });
    const resolved = await resolveOriginCoords(' 长沙市 ', good);
    expect(resolved.state).toBe('exact');
    expect(resolved.coords).toEqual({ lat: 28.2282, lng: 112.9388, crs: 'gcj02', precision: 'exact', source: 'provider' });

    const ambiguous = await resolveOriginCoords(
      '长沙',
      fakeGeocoder(() => [
        { name: '长沙', lat: 28.2, lng: 112.9, confidence: 0.9 },
        { name: '长沙县', lat: 28.3, lng: 113.0, confidence: 0.85 },
      ]),
    );
    expect(ambiguous).toEqual({ state: 'ambiguous' });
    expect(await resolveOriginCoords('长沙', null)).toEqual({ state: 'unresolved' });
    expect((await resolveOriginCoords('   ', good)).state).toBe('unresolved');
  });
});
