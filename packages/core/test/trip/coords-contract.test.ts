import { describe, expect, it } from 'vitest';
import {
  applyTripOps,
  compileTrip,
  normalizeTrip,
  normalizeTripCoords,
  normalizeCoordsCrs,
  TRIP_JSON_SCHEMA,
  parseTripOutput,
  parseTripPatchValue,
  prepareStoredTrip,
  TripOpError,
  validateTrip,
  type Trip,
} from '../../src/trip/index.js';
import { bd09ToGcj02, wgs84ToGcj02 } from '../../src/geo/crs.js';
import { ZHANGJIAJIE_GOLDEN, ZHANGJIAJIE_PLAN } from '../fixtures/zhangjiajie.js';

function goldenClone(): any {
  return JSON.parse(JSON.stringify(ZHANGJIAJIE_GOLDEN));
}

describe('地点坐标契约、归一与编辑链路', () => {
  it('AI 结构化输出 Schema 允许地点返回 coords', () => {
    const schema = TRIP_JSON_SCHEMA as any;
    const placeSchema = schema.properties.places.additionalProperties;
    expect(placeSchema.additionalProperties).toBe(false);
    expect(placeSchema.properties.coords).toEqual({
      type: 'object',
      additionalProperties: false,
      required: ['lat', 'lng'],
      properties: {
        lat: { type: 'number', minimum: -90, maximum: 90 },
        lng: { type: 'number', minimum: -180, maximum: 180 },
        crs: { type: 'string', enum: ['gcj02', 'wgs84', 'bd09'] },
      },
    });
  });

  it('校验接受合法坐标，非法 lat/lng/crs/precision/source 阻断', () => {
    const valid = goldenClone();
    valid.places.tianmen.coords = { lat: 29.117, lng: 110.479, crs: 'gcj02', precision: 'approximate' };
    expect(validateTrip(valid, ZHANGJIAJIE_PLAN).filter((issue) => issue.severity === 'blocking')).toEqual([]);

    const badLat = goldenClone();
    badLat.places.tianmen.coords = { lat: 91, lng: 110, crs: 'gcj02' };
    expect(
      validateTrip(badLat, ZHANGJIAJIE_PLAN).some(
        (issue) => issue.code === 'TRIP_PLACE_COORDS' && issue.path === 'places.tianmen.coords',
      ),
    ).toBe(true);

    const badCrs = goldenClone();
    badCrs.places.tianmen.coords = { lat: 29, lng: 110, crs: 'bd10' };
    expect(
      validateTrip(badCrs, ZHANGJIAJIE_PLAN).some(
        (issue) => issue.code === 'TRIP_PLACE_COORDS' && issue.path === 'places.tianmen.coords.crs',
      ),
    ).toBe(true);

    const bd09 = goldenClone();
    bd09.places.tianmen.coords = { lat: 29, lng: 110, crs: 'BD-09', source: 'ai' };
    expect(validateTrip(bd09, ZHANGJIAJIE_PLAN).filter((issue) => issue.severity === 'blocking')).toEqual([]);

    const badPrecision = goldenClone();
    badPrecision.places.tianmen.coords = { lat: 29, lng: 110, precision: 'rough' };
    expect(
      validateTrip(badPrecision, ZHANGJIAJIE_PLAN).some(
        (issue) => issue.code === 'TRIP_PLACE_COORDS' && issue.path === 'places.tianmen.coords.precision',
      ),
    ).toBe(true);

    const badSource = goldenClone();
    badSource.places.tianmen.coords = { lat: 29, lng: 110, source: 'unknown' };
    expect(
      validateTrip(badSource, ZHANGJIAJIE_PLAN).some(
        (issue) => issue.code === 'TRIP_PLACE_COORDS' && issue.path === 'places.tianmen.coords.source',
      ),
    ).toBe(true);
  });

  it('归一保留可信坐标并把 WGS-84 一次性转为 GCJ-02', () => {
    const withCoords = goldenClone();
    withCoords.places.tianmen.coords = { lat: 30, lng: 110, crs: 'wgs84', precision: 'approximate' };
    const normalized = normalizeTrip(withCoords, ZHANGJIAJIE_PLAN);
    const expected = wgs84ToGcj02(30, 110);
    const coords = normalized.places.tianmen?.coords;
    expect(coords?.crs).toBe('gcj02');
    expect(coords?.precision).toBe('approximate');
    expect(coords?.lat).toBeCloseTo(expected.lat, 8);
    expect(coords?.lng).toBeCloseTo(expected.lng, 8);
    // 二次归一不得再次纠偏
    const again = normalizeTrip(normalized, ZHANGJIAJIE_PLAN);
    expect(again.places.tianmen?.coords?.lat).toBeCloseTo(coords!.lat, 8);
    expect(again.places.tianmen?.coords?.lng).toBeCloseTo(coords!.lng, 8);
  });

  it('编译优先使用显式可信坐标，并输出对应 precision / geo_status', () => {
    const withCoords = goldenClone();
    withCoords.places.tianmen.coords = { lat: 29.117, lng: 110.479, crs: 'gcj02', precision: 'approximate' };
    withCoords.places['unknown-with-coords'] = {
      name: '不在词典的新地点',
      type: 'spot',
      coords: { lat: 29.2, lng: 110.5, crs: 'gcj02' },
    };
    withCoords.days[3].steps.push({
      id: 'd4-extra',
      place: 'unknown-with-coords',
      slot: 'evening',
      do: '自由活动',
    });
    const prepared = prepareStoredTrip(withCoords, ZHANGJIAJIE_PLAN);
    const tianmen = prepared.view.places.find((place) => place.key === 'tianmen');
    expect(tianmen?.lat).toBeCloseTo(29.117, 6);
    expect(tianmen?.lng).toBeCloseTo(110.479, 6);
    expect(tianmen?.geo_status).toBe('approximate');
    const custom = prepared.view.places.find((place) => place.key === 'unknown-with-coords');
    expect(custom?.lat).toBeCloseTo(29.2, 6);
    expect(custom?.lng).toBeCloseTo(110.5, 6);
    expect(custom?.geo_status).toBe('exact');
    expect(prepared.issues.some((issue) => issue.code === 'TRIP_PLACE_UNRESOLVED' && issue.path.includes('unknown'))).toBe(false);
  });

  it('AI 解析入口保留模型坐标并标记 source:ai（缺省 approximate、WGS-84/BD-09 自动纠偏）', () => {
    const withFakeCoords = goldenClone();
    withFakeCoords.places.tianmen.coords = { lat: 0, lng: 0, crs: 'gcj02' };
    const parsed = parseTripOutput(`\`\`\`json\n${JSON.stringify(withFakeCoords)}\n\`\`\``, {
      plan: ZHANGJIAJIE_PLAN,
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.trip.places.tianmen?.coords).toEqual({
      lat: 0,
      lng: 0,
      crs: 'gcj02',
      precision: 'approximate',
      source: 'ai',
    });
    const tianmen = parsed.view.places.find((place) => place.key === 'tianmen');
    expect(tianmen).toMatchObject({ lat: 0, lng: 0, geo_status: 'approximate', source: 'ai' });

    const withConverted = goldenClone();
    withConverted.places.tianmen.coords = { lat: 30, lng: 110, crs: 'wgs84' };
    const parsedWgs = parseTripOutput(JSON.stringify(withConverted), { plan: ZHANGJIAJIE_PLAN });
    expect(parsedWgs.ok).toBe(true);
    if (parsedWgs.ok) {
      const expected = wgs84ToGcj02(30, 110);
      expect(parsedWgs.trip.places.tianmen?.coords?.lat).toBeCloseTo(expected.lat, 8);
      expect(parsedWgs.trip.places.tianmen?.coords?.lng).toBeCloseTo(expected.lng, 8);
      expect(parsedWgs.trip.places.tianmen?.coords?.source).toBe('ai');
    }
  });

  it('编辑操作支持手动补点、更新与清除，并拒绝非法坐标', () => {
    const base = JSON.parse(JSON.stringify(ZHANGJIAJIE_GOLDEN)) as Trip;
    const manual = applyTripOps(base, [
      { op: 'setPlaceCoords', place_id: 'tianmen', coords: { lat: 29.12, lng: 110.48, crs: 'gcj02', precision: 'exact' } },
    ]);
    expect(manual.places.tianmen?.coords).toMatchObject({
      lat: 29.12,
      lng: 110.48,
      crs: 'gcj02',
      precision: 'exact',
      source: 'manual',
    });

    const viaPatch = applyTripOps(base, [
      { op: 'updatePlace', place_id: 'tianmen', patch: { coords: { lat: 29.2, lng: 110.5, crs: 'gcj02' } } },
    ]);
    expect(viaPatch.places.tianmen?.coords).toMatchObject({ lat: 29.2, lng: 110.5, source: 'manual' });

    const cleared = applyTripOps(manual, [{ op: 'setPlaceCoords', place_id: 'tianmen', coords: null }]);
    expect(cleared.places.tianmen?.coords).toBeUndefined();

    expect(() =>
      applyTripOps(base, [{ op: 'setPlaceCoords', place_id: 'tianmen', coords: { lat: 100, lng: 110, crs: 'gcj02' } }]),
    ).toThrow(TripOpError);
  });

  it('AI 补丁保留模型坐标并作为 source:ai / approximate 归一，拒绝非法坐标', () => {
    const base = JSON.parse(JSON.stringify(ZHANGJIAJIE_GOLDEN)) as Trip;
    const parsed = parseTripPatchValue(
      {
        reply: '继续调整',
        ops: [
          {
            op: 'updatePlace',
            place_id: 'tianmen',
            patch: { address: '新地址', coords: { lat: 29.1, lng: 110.4, crs: 'gcj02' } },
          },
          {
            op: 'setPlaceCoords',
            place_id: 'senlin',
            coords: { lat: 30, lng: 110, crs: 'wgs84' },
          },
          {
            op: 'upsertPlace',
            place_id: 'with-bd09',
            place: { name: '新地点', type: 'spot', coords: { lat: 29, lng: 110, crs: 'bd09' } },
          },
        ],
      },
      { plan: ZHANGJIAJIE_PLAN, base_trip: base },
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.ops.some((op) => op.op === 'setPlaceCoords')).toBe(true);
    expect(parsed.trip.places.tianmen?.address).toBe('新地址');
    expect(parsed.trip.places.tianmen?.coords).toMatchObject({
      lat: 29.1,
      lng: 110.4,
      crs: 'gcj02',
      precision: 'approximate',
      source: 'ai',
    });
    const expected = wgs84ToGcj02(30, 110);
    expect(parsed.trip.places.senlin?.coords?.lat).toBeCloseTo(expected.lat, 8);
    expect(parsed.trip.places.senlin?.coords?.lng).toBeCloseTo(expected.lng, 8);
    expect(parsed.trip.places.senlin?.coords).toMatchObject({ source: 'ai', precision: 'approximate' });
    expect(parsed.trip.places['with-bd09']?.coords).toMatchObject({ crs: 'gcj02', source: 'ai' });
    const tianmen = parsed.view.places.find((place) => place.key === 'tianmen');
    expect(tianmen?.geo_status).toBe('approximate');
    expect(tianmen?.source).toBe('ai');
  });

  it('改名/改地址/改城市使 provider 坐标失效，保留人工锁定坐标', () => {
    const providerBase: Trip = {
      ...goldenClone(),
      places: {
        ...goldenClone().places,
        tianmen: {
          ...goldenClone().places.tianmen,
          coords: { lat: 29.1, lng: 110.4, crs: 'gcj02', precision: 'exact', source: 'provider' },
        },
      },
    };
    const renamed = applyTripOps(providerBase, [{ op: 'setPlaceName', place_id: 'tianmen', name: '天门仙山' }]);
    expect(renamed.places.tianmen?.coords).toBeUndefined();
    const addressChanged = applyTripOps(providerBase, [
      { op: 'updatePlace', place_id: 'tianmen', patch: { address: '新地址' } },
    ]);
    expect(addressChanged.places.tianmen?.coords).toBeUndefined();
    const cityChanged = applyTripOps(providerBase, [
      { op: 'updatePlace', place_id: 'tianmen', patch: { city: '长沙' } },
    ]);
    expect(cityChanged.places.tianmen?.coords).toBeUndefined();
    const sameName = applyTripOps(providerBase, [{ op: 'setPlaceName', place_id: 'tianmen', name: '天门山' }]);
    expect(sameName.places.tianmen?.coords).toBeDefined();

    const manual = applyTripOps(providerBase, [
      { op: 'setPlaceCoords', place_id: 'tianmen', coords: { lat: 29.12, lng: 110.48, crs: 'gcj02' } },
    ]);
    const manualRenamed = applyTripOps(manual, [
      { op: 'setPlaceName', place_id: 'tianmen', name: '天门仙山' },
      { op: 'updatePlace', place_id: 'tianmen', patch: { address: '新地址', city: '长沙' } },
    ]);
    expect(manualRenamed.places.tianmen?.coords).toMatchObject({ lat: 29.12, lng: 110.48, source: 'manual' });
  });

  it('upsertPlace 保留可信坐标并按入口归一 CRS，非法坐标拒绝', () => {
    const base = JSON.parse(JSON.stringify(ZHANGJIAJIE_GOLDEN)) as Trip;
    const added = applyTripOps(base, [
      {
        op: 'upsertPlace',
        place_id: 'coords-place',
        place: {
          name: '带坐标的新地点',
          type: 'spot',
          coords: { lat: 30, lng: 110, crs: 'wgs84' },
        },
      },
    ]);
    const expected = wgs84ToGcj02(30, 110);
    expect(added.places['coords-place']?.coords?.crs).toBe('gcj02');
    expect(added.places['coords-place']?.coords?.lat).toBeCloseTo(expected.lat, 8);
    expect(added.places['coords-place']?.coords?.lng).toBeCloseTo(expected.lng, 8);
    expect(() =>
      applyTripOps(base, [
        {
          op: 'upsertPlace',
          place_id: 'bad-place',
          place: { name: '非法坐标', type: 'spot', coords: { lat: 29, lng: 999, crs: 'gcj02' } },
        },
      ]),
    ).toThrow(TripOpError);
  });

  it('归一化支持 bd09 / 变体，并按来源设置 precision 缺省（ai 默认 approximate）', () => {
    const bd = normalizeTripCoords({ lat: 39.915, lng: 116.404, crs: 'BD_09' }, 'ai');
    expect(bd).not.toBeNull();
    expect(bd?.crs).toBe('gcj02');
    expect(bd?.source).toBe('ai');
    expect(bd?.precision).toBe('approximate');
    const bdExpected = bd09ToGcj02(39.915, 116.404);
    expect(bd?.lat).toBeCloseTo(bdExpected.lat, 8);
    expect(bd?.lng).toBeCloseTo(bdExpected.lng, 8);

    expect(normalizeTripCoords({ lat: 29, lng: 110 }, 'ai')).toMatchObject({
      precision: 'approximate',
      source: 'ai',
    });
    expect(normalizeTripCoords({ lat: 29, lng: 110 }, 'manual')).toMatchObject({
      precision: 'exact',
      source: 'manual',
    });
    expect(normalizeTripCoords({ lat: 29, lng: 110, precision: 'exact' }, 'ai')).toMatchObject({
      precision: 'exact',
      source: 'ai',
    });
    expect(normalizeCoordsCrs('bd-09')).toBe('bd09');
    expect(normalizeCoordsCrs('BD_09')).toBe('bd09');
    expect(normalizeCoordsCrs('wgs84')).toBe('wgs84');
  });

  it('compileTrip 直接接受并保留可信显式坐标，并带出来源', () => {
    const withCoords = goldenClone();
    withCoords.places.tianmen.coords = { lat: 29.12, lng: 110.48, crs: 'gcj02' };
    const result = compileTrip(normalizeTrip(withCoords, ZHANGJIAJIE_PLAN), ZHANGJIAJIE_PLAN);
    const tianmen = result.view.places.find((place) => place.key === 'tianmen');
    expect(tianmen?.lat).toBeCloseTo(29.12, 6);
    expect(tianmen?.lng).toBeCloseTo(110.48, 6);
    expect(tianmen?.geo_status).toBe('exact');
  });
});
