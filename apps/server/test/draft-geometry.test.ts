/**
 * 草稿几何写入：手动标点、清除坐标与重新解析。
 * ---------------------------------------------------------------
 * 验收口径：
 * - `set_coords` 写入 manual 坐标并重算提示（对应未定位告警消失），不触发地理编码请求；
 * - `resolve` 重新解析 provider 坐标，保留 manual / import 等有来源坐标，未配置解析器时安全空转；
 * - 非待确认、过期、无权限、地点不存在均明确拒绝；审计记录 `draft.geocode`。
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { GeocodeCandidate, GeocodeQuery, PlaceGeocoderPort } from '@tripatlas/core';

import { createHarness, registerUser, type Harness } from './helpers/harness.js';
import { buildTripV1 } from './helpers/tripV1.js';

interface FakeGeocoder extends PlaceGeocoderPort {
  calls: GeocodeQuery[];
  results: Map<string, GeocodeCandidate>;
}

function createFakeGeocoder(): FakeGeocoder {
  const results = new Map<string, GeocodeCandidate>();
  results.set('杭州', { name: '杭州', lat: 30.2741, lng: 120.1551, confidence: 0.96 });
  results.set('古村', { name: '古村', lat: 24.901, lng: 98.402, confidence: 0.95 });
  const calls: GeocodeQuery[] = [];
  return {
    id: 'fixture-geo',
    calls,
    results,
    async resolve(query) {
      calls.push(query);
      const hit = results.get(query.name);
      return hit ? [{ ...hit }] : [];
    },
  };
}

async function createPlanAndDraft(
  harness: Harness,
  token: string,
  options: {
    tripOrigin?: string;
    trip?: Record<string, unknown>;
    draftBody?: Record<string, unknown>;
  } = {},
): Promise<{ planId: string; draftId: string }> {
  const plan = await harness
    .request()
    .post('/api/plans')
    .set('Authorization', `Bearer ${token}`)
    .send({
      name: '草稿坐标测试',
      origin: options.tripOrigin ?? '杭州',
      destinations: ['云岭'],
      headcount: 2,
      start_date: '2027-02-05',
      end_date: '2027-02-06',
    });
  expect(plan.status).toBe(201);
  const planId = String((plan.body as Record<string, unknown>)['id']);
  const trip =
    options.trip ?? buildTripV1('坐标草稿', { days: 2, origin: '杭州', destination: '云岭', spotName: '古村' });
  const created = await harness
    .request()
    .post(`/api/plans/${planId}/drafts`)
    .set('Authorization', `Bearer ${token}`)
    .send({ trip, source_channel: 'manual', ...(options.draftBody ?? {}) });
  expect(created.status).toBe(201);
  return { planId, draftId: String((created.body as Record<string, unknown>)['id']) };
}

async function persistOriginCoords(harness: Harness, planId: string): Promise<void> {
  await harness.db.exec('UPDATE plans SET origin_coords_json = ? WHERE id = ?', [
    JSON.stringify({ lat: 30.2741, lng: 120.1551, crs: 'gcj02', precision: 'exact' }),
    planId,
  ]);
}

function tripWithAiCoords(): Record<string, unknown> {
  const trip = buildTripV1('AI 坐标草稿', { days: 2, origin: '杭州', destination: '云岭', spotName: '古村' });
  const places = (trip as unknown as { places: Record<string, Record<string, unknown>> }).places;
  places['sight']!.coords = { lat: 24.901, lng: 98.402, crs: 'gcj02' };
  places['home']!.coords = { lat: 30.2741, lng: 120.1551, crs: 'gcj02' };
  return trip as unknown as Record<string, unknown>;
}

function draftTripCoords(body: unknown, key: string): Record<string, unknown> | undefined {
  return (
    body as { trip: { places: Record<string, { coords?: Record<string, unknown> }> } }
  ).trip.places[key]?.coords;
}

function placesOf(body: unknown): Array<Record<string, unknown>> {
  return ((body as { payload: { places: Array<Record<string, unknown>> } }).payload.places ?? []);
}

function placeOf(body: unknown, key: string): Record<string, unknown> | undefined {
  return placesOf(body).find((place) => place['key'] === key);
}

function issueCodes(body: unknown): string[] {
  return ((body as { issues: Array<{ code: string }> }).issues ?? []).map((issue) => issue.code);
}

describe('草稿几何：标点与重新解析', () => {
  const harnesses: Harness[] = [];

  afterEach(async () => {
    while (harnesses.length > 0) await harnesses.pop()?.cleanup();
  });

  it('set_coords 写入 manual 坐标并清除未定位告警，clear_coords 再恢复未定位', async () => {
    const geocoder = createFakeGeocoder();
    const harness = await createHarness({ placeGeocoder: geocoder });
    harnesses.push(harness);
    const owner = await registerUser(harness, 'geo-set@example.com', 'password-123', '拥有者');
    const { draftId } = await createPlanAndDraft(harness, owner.token);
    const beforeCalls = geocoder.calls.length;

    const before = await harness
      .request()
      .get(`/api/drafts/${draftId}`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(before.status).toBe(200);
    expect(placeOf(before.body, 'sight')).toMatchObject({ lat: 24.901, lng: 98.402, geo_status: 'exact' });
    expect(placeOf(before.body, 'stay')).toMatchObject({ geo_status: 'unresolved' });
    expect(issueCodes(before.body)).toContain('TRIP_PLACE_UNRESOLVED');

    const set = await harness
      .request()
      .post(`/api/drafts/${draftId}/geocode`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ action: 'set_coords', place_key: 'stay', lat: 24.911, lng: 98.411 });
    expect(set.status).toBe(200);
    expect(placeOf(set.body, 'stay')).toMatchObject({ lat: 24.911, lng: 98.411, geo_status: 'exact' });
    expect(
      (set.body as { trip: { places: Record<string, { coords?: Record<string, unknown> }> } }).trip.places['stay']
        ?.coords,
    ).toEqual({ lat: 24.911, lng: 98.411, crs: 'gcj02', precision: 'exact', source: 'manual' });
    expect(issueCodes(set.body)).not.toContain('TRIP_PLACE_UNRESOLVED');
    expect(geocoder.calls.length).toBe(beforeCalls);
    const setReport = (set.body as { geometry_report: { action: string; summary: Record<string, number>; places: Array<Record<string, unknown>> } }).geometry_report;
    expect(setReport.action).toBe('set_coords');
    expect(setReport.summary.manual).toBe(1);
    expect(setReport.places.find((place) => place.place_key === 'stay')).toMatchObject({
      outcome: 'manual',
      attempted: false,
      lat: 24.911,
      lng: 98.411,
      source: 'manual',
    });

    const cleared = await harness
      .request()
      .post(`/api/drafts/${draftId}/geocode`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ action: 'clear_coords', place_key: 'stay' });
    expect(cleared.status).toBe(200);
    expect(placeOf(cleared.body, 'stay')).toMatchObject({ geo_status: 'unresolved' });
    expect(
      (cleared.body as { trip: { places: Record<string, { coords?: unknown }> } }).trip.places['stay']?.coords,
    ).toBeUndefined();
    expect(issueCodes(cleared.body)).toContain('TRIP_PLACE_UNRESOLVED');
    expect(geocoder.calls.length).toBe(beforeCalls);
    const clearedReport = (cleared.body as { geometry_report: { summary: Record<string, number>; places: Array<Record<string, unknown>> } }).geometry_report;
    expect(clearedReport.summary.cleared).toBe(1);
    expect(clearedReport.places.find((place) => place.place_key === 'stay')).toMatchObject({
      outcome: 'cleared',
      attempted: false,
    });

    const missing = await harness
      .request()
      .post(`/api/drafts/${draftId}/geocode`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ action: 'set_coords', place_key: 'ghost', lat: 24.9, lng: 98.4 });
    expect(missing.status).toBe(400);
    expect(String(missing.body.error.message)).toContain('草稿里没有地点');

    const invalidLat = await harness
      .request()
      .post(`/api/drafts/${draftId}/geocode`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ action: 'set_coords', place_key: 'stay', lat: 91, lng: 98.4 });
    expect(invalidLat.status).toBe(400);
  });

  it('未列入日程的遗留地点不进入在线解析、报告与提示项', async () => {
    const geocoder = createFakeGeocoder();
    const harness = await createHarness({ placeGeocoder: geocoder });
    harnesses.push(harness);
    const owner = await registerUser(harness, 'geo-unreferenced@example.com', 'password-123', '拥有者');
    const trip = buildTripV1('坐标草稿', { days: 2, origin: '杭州', destination: '云岭', spotName: '古村' }) as unknown as {
      places: Record<string, Record<string, unknown>>;
    };
    trip.places['wuzhen-ghost'] = { name: '乌镇镇', type: 'area', city: '桐乡' };
    const { draftId } = await createPlanAndDraft(harness, owner.token, {
      trip: trip as unknown as Record<string, unknown>,
    });
    const callsBefore = geocoder.calls.length;

    const resolved = await harness
      .request()
      .post(`/api/drafts/${draftId}/geocode`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ action: 'resolve' });
    expect(resolved.status).toBe(200);
    const report = (resolved.body as {
      geometry_report: { places: Array<{ place_key: string; outcome: string }> };
      payload: { places: Array<{ key: string }> };
    }).geometry_report;
    expect(report.places.some((place) => place.place_key === 'wuzhen-ghost')).toBe(false);
    expect(placeOf(resolved.body, 'wuzhen-ghost')?.geo_status).toBe('unresolved');
    expect(geocoder.calls.slice(callsBefore).some((call) => call.name === '乌镇镇')).toBe(false);
    const ghostIssues = (
      resolved.body as { issues: Array<{ path?: string; message?: string }> }
    ).issues.filter((issue) => issue.path?.includes('wuzhen-ghost') || issue.message?.includes('乌镇镇'));
    expect(ghostIssues).toEqual([]);
  });

  it('resolve 重新解析 provider 坐标、保留手动坐标并记录审计', async () => {
    const geocoder = createFakeGeocoder();
    const harness = await createHarness({ placeGeocoder: geocoder });
    harnesses.push(harness);
    const owner = await registerUser(harness, 'geo-resolve@example.com', 'password-123', '拥有者');
    const { draftId } = await createPlanAndDraft(harness, owner.token);

    const manual = await harness
      .request()
      .post(`/api/drafts/${draftId}/geocode`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ action: 'set_coords', place_key: 'stay', lat: 24.911, lng: 98.411 });
    expect(manual.status).toBe(200);

    await harness
      .request()
      .post(`/api/drafts/${draftId}/geocode`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ action: 'clear_coords', place_key: 'sight' });

    // 清空后重新解析：只对缺失坐标调用高德；供应商结果变化后采用新结果，手动坐标不被覆盖。
    geocoder.results.set('古村', { name: '古村', lat: 24.9025, lng: 98.4035, confidence: 0.97 });
    geocoder.results.set('云岭古村片区', { name: '云岭古村片区', lat: 24.92, lng: 98.42, confidence: 0.9 });
    const callsBefore = geocoder.calls.length;

    const resolved = await harness
      .request()
      .post(`/api/drafts/${draftId}/geocode`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ action: 'resolve' });
    expect(resolved.status).toBe(200);
    expect(placeOf(resolved.body, 'sight')).toMatchObject({ lat: 24.9025, lng: 98.4035, geo_status: 'exact' });
    expect(placeOf(resolved.body, 'stay')).toMatchObject({ lat: 24.911, lng: 98.411 });
    expect(
      (resolved.body as { trip: { places: Record<string, { coords?: Record<string, unknown> }> } }).trip.places['stay']
        ?.coords?.source,
    ).toBe('manual');
    expect(placeOf(resolved.body, 'home')).toMatchObject({ lat: 30.2741, lng: 120.1551 });
    const newCalls = geocoder.calls.slice(callsBefore).map((call) => call.name);
    expect(newCalls).toEqual(['古村']);
    const resolvedReport = (resolved.body as { geometry_report: { action: string; summary: Record<string, number>; places: Array<Record<string, unknown>> } }).geometry_report;
    expect(resolvedReport.action).toBe('resolve');
    expect(resolvedReport.places.find((place) => place.place_key === 'sight')).toMatchObject({
      outcome: 'resolved',
      attempted: true,
      lat: 24.9025,
      lng: 98.4035,
      source: 'provider',
    });
    expect(resolvedReport.places.find((place) => place.place_key === 'stay')).toMatchObject({
      outcome: 'kept',
      attempted: false,
    });
    expect(resolvedReport.summary.resolved).toBeGreaterThanOrEqual(1);
    expect(resolvedReport.summary.kept).toBeGreaterThanOrEqual(1);

    const audit = await harness.db.query<Record<string, unknown>>(
      "SELECT action, target_id FROM audit_log WHERE action = 'draft.geocode' AND target_id = ?",
      [draftId],
    );
    expect(audit.rows.length).toBeGreaterThanOrEqual(2);
  });

  it('AI 草稿 model_coords + defer_geocoding 不调用高德并保留 ai 坐标；resolve 只为缺失点调用', async () => {
    const geocoder = createFakeGeocoder();
    const harness = await createHarness({ placeGeocoder: geocoder });
    harnesses.push(harness);
    const owner = await registerUser(harness, 'geo-ai@example.com', 'password-123', '拥有者');
    const { planId, draftId } = await createPlanAndDraft(harness, owner.token, {
      trip: tripWithAiCoords(),
      draftBody: { source_channel: 'platform_ai', model_coords: true, defer_geocoding: true },
    });
    expect(geocoder.calls).toHaveLength(0);

    const detail = await harness
      .request()
      .get(`/api/drafts/${draftId}`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(detail.status).toBe(200);
    expect(draftTripCoords(detail.body, 'sight')).toMatchObject({
      lat: 24.901,
      lng: 98.402,
      crs: 'gcj02',
      precision: 'approximate',
      source: 'ai',
    });
    expect(draftTripCoords(detail.body, 'home')).toMatchObject({ source: 'ai', precision: 'approximate' });
    expect(placeOf(detail.body, 'sight')).toMatchObject({ geo_status: 'approximate', source: 'ai' });
    expect(placeOf(detail.body, 'stay')).toMatchObject({ geo_status: 'unresolved' });

    await persistOriginCoords(harness, planId);
    geocoder.results.set('古村', { name: '古村', lat: 24.99, lng: 98.49, confidence: 0.97 });
    geocoder.results.set('云岭古村片区', { name: '云岭古村片区', lat: 24.91, lng: 98.41, confidence: 0.95 });
    const resolved = await harness
      .request()
      .post(`/api/drafts/${draftId}/geocode`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ action: 'resolve' });
    expect(resolved.status).toBe(200);
    expect(geocoder.calls.map((call) => call.name)).toEqual(['云岭古村片区']);
    expect(draftTripCoords(resolved.body, 'sight')).toMatchObject({
      lat: 24.901,
      lng: 98.402,
      source: 'ai',
    });
    expect(draftTripCoords(resolved.body, 'stay')).toMatchObject({
      lat: 24.91,
      lng: 98.41,
      source: 'provider',
    });
  });

  it('resolve_place 只解析目标地点，保留 manual / import 与其他已有坐标', async () => {
    const geocoder = createFakeGeocoder();
    const harness = await createHarness({ placeGeocoder: geocoder });
    harnesses.push(harness);
    const owner = await registerUser(harness, 'geo-place@example.com', 'password-123', '拥有者');
    const trip = tripWithAiCoords();
    (trip as unknown as { places: Record<string, Record<string, unknown>> }).places['extra'] = {
      name: '待补全地点',
      type: 'spot',
      city: '云岭',
    };
    const { planId, draftId } = await createPlanAndDraft(harness, owner.token, {
      trip,
      draftBody: { source_channel: 'platform_ai', model_coords: true, defer_geocoding: true },
    });
    expect(geocoder.calls).toHaveLength(0);
    await persistOriginCoords(harness, planId);
    geocoder.results.set('古村', { name: '古村', lat: 24.903, lng: 98.404, confidence: 0.97 });
    geocoder.results.set('云岭古村片区', { name: '云岭古村片区', lat: 24.91, lng: 98.41, confidence: 0.95 });
    geocoder.results.set('待补全地点', { name: '待补全地点', lat: 24.5, lng: 98.5, confidence: 0.95 });

    const resolvedStay = await harness
      .request()
      .post(`/api/drafts/${draftId}/geocode`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ action: 'resolve_place', place_key: 'stay' });
    expect(resolvedStay.status).toBe(200);
    expect(geocoder.calls.map((call) => call.name)).toEqual(['云岭古村片区']);
    expect(draftTripCoords(resolvedStay.body, 'stay')).toMatchObject({ lat: 24.91, lng: 98.41 });
    expect(draftTripCoords(resolvedStay.body, 'sight')).toMatchObject({ lat: 24.901, lng: 98.402, source: 'ai' });
    expect(draftTripCoords(resolvedStay.body, 'extra')).toBeUndefined();

    await harness
      .request()
      .post(`/api/drafts/${draftId}/geocode`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ action: 'set_coords', place_key: 'stay', lat: 24.911, lng: 98.411 });
    const callsBeforeManual = geocoder.calls.length;
    const keepManual = await harness
      .request()
      .post(`/api/drafts/${draftId}/geocode`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ action: 'resolve_place', place_key: 'stay' });
    expect(keepManual.status).toBe(200);
    expect(geocoder.calls.length).toBe(callsBeforeManual);
    expect(draftTripCoords(keepManual.body, 'stay')).toEqual({
      lat: 24.911,
      lng: 98.411,
      crs: 'gcj02',
      precision: 'exact',
      source: 'manual',
    });
    const keepManualReport = (keepManual.body as { geometry_report: { place_key: string; places: Array<Record<string, unknown>> } }).geometry_report;
    expect(keepManualReport.place_key).toBe('stay');
    expect(keepManualReport.places.find((place) => place.place_key === 'stay')).toMatchObject({
      outcome: 'kept',
      attempted: false,
      source: 'manual',
    });

    const callsBeforeSight = geocoder.calls.length;
    const resolvedSight = await harness
      .request()
      .post(`/api/drafts/${draftId}/geocode`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ action: 'resolve_place', place_key: 'sight' });
    expect(resolvedSight.status).toBe(200);
    expect(geocoder.calls.slice(callsBeforeSight).map((call) => call.name)).toEqual(['古村']);
    expect(draftTripCoords(resolvedSight.body, 'sight')).toMatchObject({
      lat: 24.903,
      lng: 98.404,
      source: 'provider',
    });
    expect(draftTripCoords(resolvedSight.body, 'stay')).toMatchObject({ lat: 24.911, source: 'manual' });
    expect(draftTripCoords(resolvedSight.body, 'home')).toMatchObject({ lat: 30.2741, source: 'ai' });
    expect(draftTripCoords(resolvedSight.body, 'extra')).toBeUndefined();

    const missing = await harness
      .request()
      .post(`/api/drafts/${draftId}/geocode`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ action: 'resolve_place', place_key: 'ghost' });
    expect(missing.status).toBe(400);
    expect(String(missing.body.error.message)).toContain('草稿里没有地点');
  });

  it('未配置地理编码器时 resolve 安全空转；无权限 403、已处理 409、过期 410', async () => {
    const harness = await createHarness();
    harnesses.push(harness);
    const owner = await registerUser(harness, 'geo-off@example.com', 'password-123', '拥有者');
    const participant = await registerUser(harness, 'geo-guest@example.com', 'password-123', '同行');
    const { draftId } = await createPlanAndDraft(harness, owner.token);

    const noProvider = await harness
      .request()
      .post(`/api/drafts/${draftId}/geocode`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ action: 'resolve' });
    expect(noProvider.status).toBe(200);
    expect(placeOf(noProvider.body, 'stay')).toMatchObject({ geo_status: 'unresolved' });
    const noProviderReport = (noProvider.body as { geometry_report: { summary: Record<string, number>; places: Array<Record<string, unknown>> } }).geometry_report;
    expect(noProviderReport.places.find((place) => place.place_key === 'stay')).toMatchObject({
      outcome: 'unresolved',
      attempted: true,
    });

    const forbidden = await harness
      .request()
      .post(`/api/drafts/${draftId}/geocode`)
      .set('Authorization', `Bearer ${participant.token}`)
      .send({ action: 'set_coords', place_key: 'stay', lat: 24.9, lng: 98.4 });
    // 草稿只属于作者本人：非作者的成员一律按不存在处理，不泄露草稿内容与存在性。
  expect(forbidden.status).toBe(404);

    await harness.db.exec('UPDATE drafts SET expires_at = ? WHERE id = ?', [
      new Date(Date.now() - 24 * 3600 * 1000).toISOString(),
      draftId,
    ]);
    const expired = await harness
      .request()
      .post(`/api/drafts/${draftId}/geocode`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ action: 'set_coords', place_key: 'stay', lat: 24.9, lng: 98.4 });
    expect(expired.status).toBe(410);

    // 未过期的另一份草稿：采纳后不可再改坐标。
    const second = await createPlanAndDraft(harness, owner.token);
    const adopted = await harness
      .request()
      .post(`/api/drafts/${second.draftId}/adopt`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(adopted.status).toBe(201);
    const notPending = await harness
      .request()
      .post(`/api/drafts/${second.draftId}/geocode`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ action: 'resolve' });
    expect(notPending.status).toBe(409);
    expect(String(notPending.body.error.message)).toContain('待确认的草稿');
  });
});
