import { describe, expect, it } from 'vitest';

import {
  LEDGER_DOMAIN_FIELDS,
  normalizeTripPayloadCrs,
  sanitizeTripPayload,
  TRIP_TOP_LEVEL_FIELDS,
} from '../../src/itinerary/index.js';

describe('itinerary rules', () => {
  it('剥离记账域字段并保留合法行程字段', () => {
    const result = sanitizeTripPayload({
      title: '成都',
      days: [],
      places: [],
      amount: 100,
      expenses: [],
      members: [],
    });
    expect(result.payload).toEqual({ title: '成都', days: [], places: [] });
    expect(result.ledgerFields).toEqual(['amount', 'expenses', 'members']);
    expect(result.unknownFields).toEqual([]);
    for (const field of result.ledgerFields) expect(LEDGER_DOMAIN_FIELDS.has(field)).toBe(true);
  });

  it('拒绝白名单之外的未知顶层字段，但允许全部已知字段', () => {
    const unknown = sanitizeTripPayload({ title: 'x', secret_payload: 1 });
    expect(unknown.unknownFields).toEqual(['secret_payload']);
    expect(unknown.ledgerFields).toEqual([]);
    expect(unknown.payload).toEqual({ title: 'x', secret_payload: 1 });

    const allKnown = Object.fromEntries([...TRIP_TOP_LEVEL_FIELDS].map((key) => [key, null]));
    expect(sanitizeTripPayload(allKnown).unknownFields).toEqual([]);
  });

  it('入口 CRS 归一化：WGS-84 转 GCJ-02，未知坐标系原样保留，且不修改原对象', () => {
    const payload = {
      title: 'x',
      places: [
        { key: 'p1', name: 'A', lat: 30.67, lng: 104.06, crs: 'wgs84' },
        { key: 'p2', name: 'B', lat: 30.67, lng: 104.06, crs: 'unknown' },
      ],
    };
    const snapshot = JSON.parse(JSON.stringify(payload));
    const normalized = normalizeTripPayloadCrs(payload);
    const places = normalized['places'] as { lat: number; lng: number; crs?: string }[];
    expect(places[0]?.lat).not.toBe(30.67);
    expect(places[0]?.crs).toBe('gcj02');
    expect(places[1]?.lat).toBe(30.67);
    expect(places[1]?.lng).toBe(104.06);
    expect(payload).toEqual(snapshot);
    // 非数组 places 原样返回。
    const noPlaces = { title: 'x' };
    expect(normalizeTripPayloadCrs(noPlaces)).toBe(noPlaces);
  });
});
