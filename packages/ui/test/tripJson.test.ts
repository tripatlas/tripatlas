import { describe, expect, it } from 'vitest';

import { parseTripV1Json } from '../src/online/lib/tripJson.js';

function tripJson(coords: Record<string, unknown>): string {
  return JSON.stringify({
    v: 1,
    title: '导入坐标测试',
    places: {
      spot: {
        name: '测试地点',
        type: 'spot',
        city: '测试城',
        coords,
      },
    },
    days: [
      {
        title: '第 1 天',
        steps: [{ id: 's1', place: 'spot', slot: 'morning', do: '游览' }],
      },
    ],
  });
}

describe('parseTripV1Json 坐标信任边界', () => {
  it('手动导入的显式坐标强制标记为 import，不能自报 manual', () => {
    const parsed = parseTripV1Json(
      tripJson({ lat: 29.1, lng: 110.5, crs: 'gcj02', precision: 'exact', source: 'manual' }),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.trip.places['spot']?.coords).toEqual({
      lat: 29.1,
      lng: 110.5,
      crs: 'gcj02',
      precision: 'exact',
      source: 'import',
    });
  });

  it('外部 AI 整份 JSON 走 stripCoords 时剥离全部坐标字段', () => {
    const parsed = parseTripV1Json(tripJson({ lat: 29.1, lng: 110.5, crs: 'gcj02', precision: 'exact' }), {
      stripCoords: true,
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const place = parsed.trip.places['spot'] as Record<string, unknown> | undefined;
    expect(place?.['coords']).toBeUndefined();
    expect(place?.['lat']).toBeUndefined();
    expect(place?.['lng']).toBeUndefined();
  });
});
