/**
 * 坐标参考系纠偏（CRS）测试。
 * ---------------------------------------------------------------
 * 覆盖：
 * - `wgs84ToGcj02` 对已知点（北京天安门）的偏移量级（数百米）；
 * - `gcj02ToWgs84` 往返误差 < 50m；
 * - `normalizePlaceCrs` / `normalizeTripCrs` 的不可变、unknown 原样、已 gcj02 不动。
 */
import { describe, expect, it } from 'vitest';

import {
  bd09ToGcj02,
  gcj02ToWgs84,
  normalizePlaceCrs,
  normalizeTripCrs,
  wgs84ToGcj02,
} from '../../src/geo/index.js';

/**
 * 两点间大圆距离（米），Haversine 公式。
 *
 * @param a 点 A
 * @param b 点 B
 */
function distanceMeters(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371000;
  const toRad = (deg: number): number => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.sin(dLng / 2) ** 2 * Math.cos(lat1) * Math.cos(lat2);
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** 北京天安门（WGS-84 近似值）。 */
const TIANANMEN_WGS = { lat: 39.9075, lng: 116.39723 };

describe('wgs84ToGcj02', () => {
  it('境内已知点偏移在 300–800m 量级', () => {
    const gcj = wgs84ToGcj02(TIANANMEN_WGS.lat, TIANANMEN_WGS.lng);
    const offset = distanceMeters(TIANANMEN_WGS, gcj);
    expect(offset).toBeGreaterThan(300);
    expect(offset).toBeLessThan(800);
    // 偏移方向：GCJ-02 相对 WGS-84 在天安门处为「偏北偏东」
    expect(gcj.lat).toBeGreaterThan(TIANANMEN_WGS.lat);
    expect(gcj.lng).toBeGreaterThan(TIANANMEN_WGS.lng);
  });

  it('境外坐标原样返回（偏移算法在境外无意义）', () => {
    const nyc = { lat: 40.7128, lng: -74.006 };
    const out = wgs84ToGcj02(nyc.lat, nyc.lng);
    expect(out).toEqual(nyc);
  });
});

describe('bd09ToGcj02', () => {
  it('境内已知点按标准本地近似算法纠偏，境外原样返回', () => {
    const bd = { lat: 39.915, lng: 116.404 };
    const out = bd09ToGcj02(bd.lat, bd.lng);
    expect(out.lat).not.toBe(bd.lat);
    expect(out.lng).not.toBe(bd.lng);
    // BD-09 相对 GCJ-02 的偏移量级在数百米以内
    const offset = distanceMeters(bd, out);
    expect(offset).toBeGreaterThan(100);
    expect(offset).toBeLessThan(1500);
    expect(bd09ToGcj02(40.7128, -74.006)).toEqual({ lat: 40.7128, lng: -74.006 });
  });

  it('normalizePlaceCrs / normalizeTripCrs 识别 BD-09 变体并转成 GCJ-02', () => {
    for (const crs of ['BD09', 'bd-09', 'BD_09', 'bd 09']) {
      const place = { key: 'p', name: '点', type: 'spot' as const, lat: 39.915, lng: 116.404, crs };
      const out = normalizePlaceCrs(place);
      const direct = bd09ToGcj02(39.915, 116.404);
      expect(out.crs).toBe('gcj02');
      expect(out.lat).toBeCloseTo(direct.lat, 12);
      expect(out.lng).toBeCloseTo(direct.lng, 12);
    }
    const trip = {
      places: [
        { key: 'b', name: 'B', type: 'spot' as const, lat: 39.915, lng: 116.404, crs: 'BD-09' },
        { key: 'g', name: 'G', type: 'spot' as const, lat: 22.01, lng: 100.8, crs: 'gcj02' as const },
      ],
    };
    const out = normalizeTripCrs(trip);
    expect(out.places[0]!.crs).toBe('gcj02');
    expect(out.places[0]!.lat).not.toBe(39.915);
    expect(out.places[1]!.lat).toBe(22.01);
  });
});

describe('gcj02ToWgs84 往返', () => {
  it('对多个境内点往返误差 < 50m', () => {
    const points = [
      TIANANMEN_WGS,
      { lat: 31.2304, lng: 121.4737 }, // 上海
      { lat: 22.008005, lng: 100.822412 }, // 西双版纳
      { lat: 28.18855, lng: 113.226041 }, // 长沙
    ];
    for (const point of points) {
      const gcj = wgs84ToGcj02(point.lat, point.lng);
      const back = gcj02ToWgs84(gcj.lat, gcj.lng);
      const err = distanceMeters(point, back);
      expect(err).toBeLessThan(50);
    }
  });
});

describe('normalizePlaceCrs', () => {
  it('wgs84 地点被转成 GCJ-02 且 crs 置为 gcj02', () => {
    const place = { key: 'p', name: '点', type: 'spot' as const, lat: 39.9075, lng: 116.39723, crs: 'wgs84' as const };
    const out = normalizePlaceCrs(place);
    expect(out.crs).toBe('gcj02');
    // 坐标确实被换算过（与原始不同）
    expect(out.lat).not.toBe(place.lat);
    expect(out.lng).not.toBe(place.lng);
    // 与直接调用换算函数一致
    const direct = wgs84ToGcj02(place.lat, place.lng);
    expect(out.lat).toBeCloseTo(direct.lat, 12);
    expect(out.lng).toBeCloseTo(direct.lng, 12);
  });

  it('gcj02 地点坐标不动', () => {
    const place = { key: 'p', name: '点', type: 'spot' as const, lat: 22.01, lng: 100.8, crs: 'gcj02' as const };
    const out = normalizePlaceCrs(place);
    expect(out.lat).toBe(place.lat);
    expect(out.lng).toBe(place.lng);
    expect(out.crs).toBe('gcj02');
  });

  it('unknown 地点坐标原样保留（视为 gcj02）', () => {
    const place = { key: 'p', name: '点', type: 'spot' as const, lat: 10, lng: 20, crs: 'unknown' as const };
    const out = normalizePlaceCrs(place);
    expect(out.lat).toBe(10);
    expect(out.lng).toBe(20);
    expect(out.crs).toBe('gcj02');
  });

  it('缺省 crs 视为 gcj02（坐标不动）', () => {
    const place = { key: 'p', name: '点', type: 'spot' as const, lat: 31.2, lng: 121.4 };
    const out = normalizePlaceCrs(place);
    expect(out.lat).toBe(31.2);
    expect(out.lng).toBe(121.4);
    expect(out.crs).toBe('gcj02');
  });

  it('无坐标的地点也能安全处理', () => {
    const place: { key: string; name: string; type: 'spot'; crs: 'wgs84'; lat?: number; lng?: number } = {
      key: 'p',
      name: '点',
      type: 'spot',
      crs: 'wgs84',
    };
    const out = normalizePlaceCrs(place);
    expect(out.lat).toBeUndefined();
    expect(out.lng).toBeUndefined();
    expect(out.crs).toBe('gcj02');
  });

  it('WGS-84 的大小写 / 连接符变体都能识别并转换', () => {
    for (const crs of ['WGS84', 'wgs-84', 'WGS-84', 'wgs_84', 'WGS 84']) {
      const place = { key: 'p', name: '点', type: 'spot' as const, lat: 39.9075, lng: 116.39723, crs };
      const out = normalizePlaceCrs(place);
      expect(out.crs).toBe('gcj02');
      expect(out.lat).not.toBe(place.lat);
      expect(out.lng).not.toBe(place.lng);
    }
  });

  it('GCJ-02 变体不触发转换（坐标原样保留）', () => {
    for (const crs of ['GCJ02', 'gcj-02', 'GCJ-02', 'GCJ_02']) {
      const place = { key: 'p', name: '点', type: 'spot' as const, lat: 22.01, lng: 100.8, crs };
      const out = normalizePlaceCrs(place);
      expect(out.lat).toBe(22.01);
      expect(out.lng).toBe(100.8);
      expect(out.crs).toBe('gcj02');
    }
  });

  it('不修改入参对象', () => {
    const place = { key: 'p', name: '点', type: 'spot' as const, lat: 39.9075, lng: 116.39723, crs: 'wgs84' as const };
    const snapshot = { ...place };
    normalizePlaceCrs(place);
    expect(place).toEqual(snapshot);
  });
});

describe('normalizeTripCrs', () => {
  it('不可变：原行程对象与 places 数组不被修改', () => {
    const trip = {
      places: [
        { key: 'a', name: 'A', type: 'spot' as const, lat: 39.9075, lng: 116.39723, crs: 'wgs84' as const },
        { key: 'b', name: 'B', type: 'spot' as const, lat: 22.01, lng: 100.8, crs: 'gcj02' as const },
      ],
    };
    const placesSnapshot = trip.places.map((p) => ({ ...p }));
    const out = normalizeTripCrs(trip);
    expect(out).not.toBe(trip);
    expect(out.places).not.toBe(trip.places);
    // 原数组与元素未被改动
    expect(trip.places).toEqual(placesSnapshot);
  });

  it('逐地点处理：wgs84 转、gcj02 不动、unknown 原样', () => {
    const trip = {
      places: [
        { key: 'w', name: 'W', type: 'spot' as const, lat: 39.9075, lng: 116.39723, crs: 'wgs84' as const },
        { key: 'g', name: 'G', type: 'spot' as const, lat: 22.01, lng: 100.8, crs: 'gcj02' as const },
        { key: 'u', name: 'U', type: 'spot' as const, lat: 10, lng: 20, crs: 'unknown' as const },
      ],
    };
    const out = normalizeTripCrs(trip);
    expect(out.places[0]!.crs).toBe('gcj02');
    expect(out.places[0]!.lat).not.toBe(39.9075);
    expect(out.places[1]!.lat).toBe(22.01);
    expect(out.places[2]!.lat).toBe(10);
    for (const place of out.places) expect(place.crs).toBe('gcj02');
  });

  it('其余字段原样引用（只换 places 数组）', () => {
    const trip = {
      title: '行程',
      places: [] as Array<{ key: string; name: string; type: 'spot'; lat?: number }>,
    };
    const out = normalizeTripCrs(trip);
    expect(out.title).toBe('行程');
    expect(out.places).toEqual([]);
  });
});
