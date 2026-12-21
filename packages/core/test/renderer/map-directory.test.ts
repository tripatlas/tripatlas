/**
 * 地图跳转目录：顺序、名称/标签、筛选与坐标可用性。
 */
import { describe, expect, it } from 'vitest';

import { mapDirectory } from '../../src/renderer/index.js';
import { deepClone, loadReferenceTrip } from '../helpers/fixture.js';

describe('地图跳转目录 mapDirectory', () => {
  const trip = loadReferenceTrip();

  it('按天产出交通段与景点条目，交通段带方式标签与起终点名称', () => {
    const entries = mapDirectory(trip);
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.every((entry) => entry.day_no > 0)).toBe(true);
    const segments = entries.filter((entry) => entry.kind === 'segment');
    const spots = entries.filter((entry) => entry.kind === 'spot');
    expect(segments.length).toBeGreaterThan(0);
    expect(spots.length).toBeGreaterThan(0);
    for (const segment of segments) {
      if (segment.kind !== 'segment') continue;
      expect(segment.tag).not.toBe('');
      expect(segment.label).toContain('→');
      expect(trip.segments.some((item) => item.id === segment.segment_id)).toBe(true);
    }
    for (const spot of spots) {
      if (spot.kind !== 'spot') continue;
      const place = trip.places.find((item) => item.key === spot.place_key);
      expect(place).toBeDefined();
      expect(spot.label).toBe(place?.name);
    }
  });

  it('按天筛选只保留当天条目', () => {
    const all = mapDirectory(trip);
    const day2 = mapDirectory(trip, { day_no: 2 });
    expect(day2.length).toBeGreaterThan(0);
    expect(day2.every((entry) => entry.day_no === 2)).toBe(true);
    expect(day2.length).toBeLessThan(all.length);
  });

  it('费用命中日期集合与日期筛选取交集；空数组得到空目录', () => {
    const picked = mapDirectory(trip, { days: [1, 3] });
    expect(picked.length).toBeGreaterThan(0);
    expect(new Set(picked.map((entry) => entry.day_no))).toEqual(new Set([1, 3]));
    expect(mapDirectory(trip, { day_no: 2, days: [1, 3] })).toEqual([]);
    expect(mapDirectory(trip, { days: [] })).toEqual([]);
  });

  it('缺少有效坐标的条目仍保留但标记 has_coords=false', () => {
    const data = deepClone(trip);
    const target = data.places.find((place) => entryHasSpot(data, place.key));
    expect(target).toBeDefined();
    const before = mapDirectory(data).filter(
      (entry) => entry.kind === 'spot' && entry.place_key === target?.key,
    );
    expect(before.length).toBeGreaterThan(0);
    expect(before.every((entry) => entry.has_coords)).toBe(true);

    delete target?.lat;
    const after = mapDirectory(data).filter(
      (entry) => entry.kind === 'spot' && entry.place_key === target?.key,
    );
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((entry) => entry.has_coords === false)).toBe(true);
    expect(after.every((entry) => entry.geo_status === 'unresolved')).toBe(true);
  });

  it('目录条目带 geo_status：精确 / 近似 / 未解析，交通段按两端合成', () => {
    const data = deepClone(trip);
    const spotKey = data.days[0]!.place_keys[0]!;
    const spotEntries = (): ReturnType<typeof mapDirectory> =>
      mapDirectory(data).filter((entry) => entry.kind === 'spot' && entry.place_key === spotKey);
    expect(spotEntries().every((entry) => entry.geo_status === 'exact')).toBe(true);

    const place = data.places.find((item) => item.key === spotKey)!;
    place.geo_status = 'approximate';
    expect(spotEntries().every((entry) => entry.geo_status === 'approximate')).toBe(true);

    const entries = mapDirectory(data);
    const segment = entries.find((entry) => entry.kind === 'segment');
    expect(segment).toBeDefined();
    if (segment && segment.kind === 'segment') {
      const endpointKey = segment.from_key !== spotKey ? segment.from_key : segment.to_key;
      const endpoint = data.places.find((item) => item.key === endpointKey)!;
      endpoint.geo_status = 'approximate';
      const updatedSegment = mapDirectory(data).find(
        (entry) => entry.kind === 'segment' && entry.segment_id === segment.segment_id,
      );
      expect(updatedSegment?.geo_status).toBe('approximate');
      delete endpoint.lat;
      const unresolvedSegment = mapDirectory(data).find(
        (entry) => entry.kind === 'segment' && entry.segment_id === segment.segment_id,
      );
      expect(unresolvedSegment?.has_coords).toBe(false);
      expect(unresolvedSegment?.geo_status).toBe('unresolved');
    }
  });
});

function entryHasSpot(trip: ReturnType<typeof loadReferenceTrip>, key: string): boolean {
  return mapDirectory(trip).some((entry) => entry.kind === 'spot' && entry.place_key === key);
}
