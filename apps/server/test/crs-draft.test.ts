/**
 * 入口 GIS 坐标系归一化（草稿 / 落版本共用）。
 * ---------------------------------------------------------------
 * 验收口径：
 * - 草稿与行程版本入口对显式 WGS-84 的坐标转成 GCJ-02（`crs` 置为 `gcj02`）；
 * - 未声明 / `unknown` / `gcj02` 的坐标原样保留（不按范围猜测）；
 * - 大小写 / 连接符变体（`WGS-84` / `wgs_84` 等）同样识别。
 */
import { wgs84ToGcj02 } from '@tripatlas/shared/geo';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';

/** 构造带地点坐标的最小合法行程载荷。 */
function buildTrip(places: Array<Record<string, unknown>>): Record<string, unknown> {
  return {
    contract_version: '2.0',
    renderer_version: '1.3',
    title: 'CRS 归一化',
    meta: {
      travelers: 2,
      origin: '杭州',
      destinations: ['云南'],
      date_from: '2031-05-01',
      date_to: '2031-05-01',
      days: 1,
      nights: 0,
    },
    overview: { kpis: [], route: [], decisions: [] },
    stays: [],
    reminders: [],
    days: [
      {
        day_no: 1,
        title: 'D1',
        place_keys: places.map((place) => String(place['key'])),
        slots: { morning: '', afternoon: '', evening: '' },
      },
    ],
    places,
    place_infos: {},
    ratings: {},
    meals: {},
    segments: [],
    transit_details: {},
    budget_items: [],
  };
}

/** 取地点数组（按 key 查）。 */
function placeOf(payload: Record<string, unknown>, key: string): Record<string, unknown> {
  const places = payload['places'] as Array<Record<string, unknown>>;
  const place = places.find((item) => item['key'] === key);
  if (!place) throw new Error(`载荷里没有地点 ${key}`);
  return place;
}

describe('入口 CRS 归一化', () => {
  let harness: Harness;
  let ownerToken: string;
  let planId: string;

  beforeAll(async () => {
    harness = await createHarness();
    const owner = await registerUser(harness, 'crs-owner@example.com', 'password-123', '拥有者');
    ownerToken = owner.token;
    const plan = await createPlan(harness, ownerToken, 'CRS 计划');
    planId = plan.planId;
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  it('草稿入口：显式 WGS-84 转换、未标记原样保留', async () => {
    const payload = buildTrip([
      { key: 'p1', name: '天安门', type: 'spot', lat: 39.9075, lng: 116.39723, crs: 'WGS-84' },
      { key: 'p2', name: '上海', type: 'spot', lat: 31.2304, lng: 121.4737 },
      { key: 'p3', name: '西双版纳', type: 'spot', lat: 22.008005, lng: 100.822412, crs: 'gcj02' },
    ]);

    const created = await harness
      .request()
      .post(`/api/plans/${planId}/drafts`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ payload, source_channel: 'ai_mcp' });
    expect(created.status).toBe(201);
    const draftId = String(created.body['id']);

    const detail = await harness
      .request()
      .get(`/api/drafts/${draftId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(detail.status).toBe(200);
    const stored = detail.body['payload'] as Record<string, unknown>;

    const converted = placeOf(stored, 'p1');
    const expected = wgs84ToGcj02(39.9075, 116.39723);
    expect(converted['crs']).toBe('gcj02');
    expect(converted['lat']).toBeCloseTo(expected.lat, 10);
    expect(converted['lng']).toBeCloseTo(expected.lng, 10);

    const unmarked = placeOf(stored, 'p2');
    expect(unmarked['lat']).toBe(31.2304);
    expect(unmarked['lng']).toBe(121.4737);
    expect(unmarked['crs']).toBe('gcj02');

    const gcj = placeOf(stored, 'p3');
    expect(gcj['lat']).toBe(22.008005);
    expect(gcj['lng']).toBe(100.822412);
    expect(gcj['crs']).toBe('gcj02');
  });

  it('落版本入口：显式 WGS-84 转换并写入版本数据', async () => {
    const payload = buildTrip([
      { key: 'p1', name: '天安门', type: 'spot', lat: 39.9075, lng: 116.39723, crs: 'wgs84' },
      { key: 'p2', name: '同行', type: 'spot', lat: 31.2304, lng: 121.4737, crs: 'unknown' },
    ]);

    const created = await harness
      .request()
      .post(`/api/plans/${planId}/itinerary/versions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ payload, source: 'ai' });
    expect(created.status).toBe(201);
    const stored = created.body['data'] as Record<string, unknown>;

    const converted = placeOf(stored, 'p1');
    const expected = wgs84ToGcj02(39.9075, 116.39723);
    expect(converted['crs']).toBe('gcj02');
    expect(converted['lat']).toBeCloseTo(expected.lat, 10);
    expect(converted['lng']).toBeCloseTo(expected.lng, 10);

    const unknown = placeOf(stored, 'p2');
    expect(unknown['lat']).toBe(31.2304);
    expect(unknown['lng']).toBe(121.4737);
    expect(unknown['crs']).toBe('gcj02');
  });
});
