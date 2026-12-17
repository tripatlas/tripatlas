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
  });
});

function entryHasSpot(trip: ReturnType<typeof loadReferenceTrip>, key: string): boolean {
  return mapDirectory(trip).some((entry) => entry.kind === 'spot' && entry.place_key === key);
}
