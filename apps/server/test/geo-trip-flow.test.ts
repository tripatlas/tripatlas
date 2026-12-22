import { afterEach, describe, expect, it } from 'vitest';
import type { GeocodeCandidate, GeocodeQuery, PlaceGeocoderPort } from '@tripatlas/core';

import { createHarness, registerUser, type Harness } from './helpers/harness.js';
import { buildTripV1 } from './helpers/tripV1.js';

function fakeGeocoder(): PlaceGeocoderPort & { calls: GeocodeQuery[] } {
  const calls: GeocodeQuery[] = [];
  return {
    id: 'fixture-geo',
    calls,
    async resolve(query): Promise<GeocodeCandidate[]> {
      calls.push(query);
      if (query.name === '杭州') {
        return [{ name: '杭州', lat: 30.2741, lng: 120.1551, confidence: 0.96, providerId: 'fixture-geo' }];
      }
      if (query.name === '古村') {
        return [{ name: '古村', lat: 24.901, lng: 98.402, confidence: 0.95, providerId: 'fixture-geo' }];
      }
      if (query.name === '云岭古村片区') {
        return [
          {
            name: '云岭古村片区',
            lat: 24.91,
            lng: 98.41,
            precision: 'approximate',
            confidence: 0.9,
            providerId: 'fixture-geo',
          },
        ];
      }
      return [];
    },
  };
}

async function createCoordPlan(harness: Harness, token: string): Promise<string> {
  const response = await harness
    .request()
    .post('/api/plans')
    .set('Authorization', `Bearer ${token}`)
    .send({
      name: '坐标接入行程',
      origin: '杭州',
      destinations: ['云岭'],
      headcount: 2,
      start_date: '2027-02-05',
      end_date: '2027-02-06',
    });
  expect(response.status).toBe(201);
  return String((response.body as Record<string, unknown>)['id']);
}

describe('坐标接入 · 草稿/版本/来源持久化', () => {
  const harnesses: Harness[] = [];

  afterEach(async () => {
    while (harnesses.length > 0) await harnesses.pop()?.cleanup();
  });

  it('创建草稿前统一解析地点坐标并按计划持久化出发地坐标', async () => {
    const geocoder = fakeGeocoder();
    const harness = await createHarness({ placeGeocoder: geocoder });
    harnesses.push(harness);
    const owner = await registerUser(harness, 'geo-owner@example.com', 'password-123', '拥有者');
    const planId = await createCoordPlan(harness, owner.token);
    const trip = buildTripV1('坐标草稿', { days: 2, origin: '杭州', destination: '云岭', spotName: '古村' });

    const created = await harness
      .request()
      .post(`/api/plans/${planId}/drafts`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ trip, source_channel: 'manual', client_mutation_id: 'geo-draft-1' });
    expect(created.status).toBe(201);
    const draftId = String((created.body as Record<string, unknown>)['id']);

    const detail = await harness
      .request()
      .get(`/api/drafts/${draftId}`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(detail.status).toBe(200);
    const payload = (detail.body as Record<string, unknown>)['payload'] as {
      places: Array<Record<string, unknown>>;
    };
    const sight = payload.places.find((place) => place['key'] === 'sight');
    const stay = payload.places.find((place) => place['key'] === 'stay');
    const home = payload.places.find((place) => place['key'] === 'home');
    expect(sight).toMatchObject({ lat: 24.901, lng: 98.402, geo_status: 'exact' });
    expect(stay).toMatchObject({ lat: 24.91, lng: 98.41, geo_status: 'approximate' });
    expect(home).toMatchObject({ lat: 30.2741, lng: 120.1551, geo_status: 'exact' });

    const planRow = await harness.db.query<Record<string, unknown>>(
      'SELECT origin_coords_json FROM plans WHERE id = ?',
      [planId],
    );
    expect(JSON.parse(String(planRow.rows[0]?.['origin_coords_json']))).toEqual({
      lat: 30.2741,
      lng: 120.1551,
      crs: 'gcj02',
      precision: 'exact',
    });

    // 草稿采纳：已解析地点坐标被保留；出发地坐标已持久化，不重复请求 provider。
    const originCallsBefore = geocoder.calls.filter((call) => call.name === '杭州').length;
    const adopted = await harness
      .request()
      .post(`/api/drafts/${draftId}/adopt`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ client_mutation_id: 'geo-adopt-1' });
    expect([200, 201]).toContain(adopted.status);
    expect(geocoder.calls.filter((call) => call.name === '杭州').length).toBe(originCallsBefore);
  });

  it('旧版本补全通过派生新版本完成，不原地改写历史 data_json', async () => {
    const currentGeocoder = fakeGeocoder();
    const gateway: PlaceGeocoderPort & { calls: GeocodeQuery[]; enabled: boolean } = {
      id: 'fixture-geo',
      calls: currentGeocoder.calls,
      enabled: false,
      async resolve(query) {
        if (!this.enabled) return [];
        return currentGeocoder.resolve(query);
      },
    };
    const harness = await createHarness({ placeGeocoder: gateway });
    harnesses.push(harness);
    const owner = await registerUser(harness, 'geo-derive@example.com', 'password-123', '拥有者');
    const planId = await createCoordPlan(harness, owner.token);
    const trip = buildTripV1('旧版本行程', { days: 2, origin: '杭州', destination: '云岭', spotName: '古村' });

    const v1Response = await harness
      .request()
      .post(`/api/plans/${planId}/itinerary/versions`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ payload: trip, source: 'import' });
    expect(v1Response.status).toBe(201);
    const v1Id = String((v1Response.body as Record<string, unknown>)['id']);
    const v1Before = await harness.db.query<Record<string, unknown>>(
      'SELECT data_json FROM itinerary_versions WHERE id = ?',
      [v1Id],
    );
    const v1DataBefore = String(v1Before.rows[0]?.['data_json']);

    gateway.enabled = true;
    const derivedResponse = await harness
      .request()
      .post(`/api/plans/${planId}/itinerary/versions`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ payload: trip, source: 'manual', base_version_id: v1Id, note: '补全坐标' });
    expect(derivedResponse.status).toBe(201);
    const derived = derivedResponse.body as Record<string, unknown>;
    expect(derived['id']).not.toBe(v1Id);
    expect(derived['version_no']).toBe(2);
    expect(derived['derived_from_version_id']).toBe(v1Id);
    const derivedPlaces = (derived['data'] as { places: Array<Record<string, unknown>> }).places;
    expect(derivedPlaces.find((place) => place['key'] === 'sight')).toMatchObject({ lat: 24.901 });
    expect(derivedPlaces.find((place) => place['key'] === 'stay')).toMatchObject({ geo_status: 'approximate' });

    const v1After = await harness.db.query<Record<string, unknown>>(
      'SELECT data_json FROM itinerary_versions WHERE id = ?',
      [v1Id],
    );
    expect(String(v1After.rows[0]?.['data_json'])).toBe(v1DataBefore);
    const staleView = await harness
      .request()
      .get(`/api/plans/${planId}/itinerary/versions/${v1Id}`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(staleView.status).toBe(200);
    const staleSight = (staleView.body as { trip: { places: Record<string, { coords?: unknown }> } }).trip.places['sight'];
    expect(staleSight?.coords).toBeUndefined();

    const planRow = await harness.db.query<Record<string, unknown>>(
      'SELECT origin_coords_json FROM plans WHERE id = ?',
      [planId],
    );
    // v1 创建时高德不可用，出发地已按内置城市中心点持久化；派生版本沿用该近似坐标。
    expect(JSON.parse(String(planRow.rows[0]?.['origin_coords_json']))).toEqual({
      lat: 30.24692,
      lng: 120.209789,
      crs: 'gcj02',
      precision: 'approximate',
    });
  });
});
