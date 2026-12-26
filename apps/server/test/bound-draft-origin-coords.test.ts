/**
 * 已绑定计划临时草稿创建 / 更新坐标走同步命令层，未绑定路径维护 search_text。
 *
 * 回归场景：
 * - 已绑定计划创建草稿解析出发地坐标时不直接 UPDATE plans，而是经 plan.update 写寄存器并物化投影，
 *   计划行 revision 与投影基线一致，后续命令物化不覆盖坐标；
 * - 已绑定计划保存 / 重新解析草稿坐标同样走命令层，寄存器与投影同步推进；
 * - 未绑定计划经草稿或计划更新写入出发地坐标时重算 search_text，不留下过期搜索文本。
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { GeocodeCandidate, GeocodeQuery, PlaceGeocoderPort } from '@tripatlas/core';

import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';
import { seedBoundPlan } from './helpers/boundPlan.js';
import { buildTripV1 } from './helpers/tripV1.js';

interface FakeGeocoder extends PlaceGeocoderPort {
  calls: GeocodeQuery[];
  results: Map<string, GeocodeCandidate>;
}

function createFakeGeocoder(): FakeGeocoder {
  const results = new Map<string, GeocodeCandidate>();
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

interface BaselineView {
  revision: number;
  tokens: Record<string, string>;
  registers: Record<string, { status: string }>;
}

async function readBaseline(harness: Harness, token: string, planId: string): Promise<BaselineView> {
  const res = await harness
    .request()
    .get(`/api/plans/${planId}/sync-commands/baseline`)
    .set('Authorization', `Bearer ${token}`);
  expect(res.status).toBe(200);
  return {
    revision: Number(res.body['revision']),
    tokens: res.body['tokens'] as Record<string, string>,
    registers: res.body['registers'] as Record<string, { status: string }>,
  };
}

async function readPlanRow(
  harness: Harness,
  planId: string,
): Promise<{ originCoords: unknown; revision: number; searchText: string | null }> {
  const { rows } = await harness.db.query<{
    origin_coords_json: string | null;
    revision: number;
    search_text: string | null;
  }>('SELECT origin_coords_json, revision, search_text FROM plans WHERE id = ?', [planId]);
  const row = rows[0];
  return {
    originCoords: row?.origin_coords_json ? (JSON.parse(row.origin_coords_json) as unknown) : null,
    revision: Number(row?.revision ?? 0),
    searchText: row?.search_text ?? null,
  };
}

describe('已绑定草稿出发地坐标走命令层，未绑定路径维护 search_text', () => {
  const harnesses: Harness[] = [];

  afterEach(async () => {
    while (harnesses.length > 0) await harnesses.pop()?.cleanup();
  });

  it('已绑定计划创建草稿解析出发地坐标经 plan.update 寄存器落库，revision 与投影一致且后续物化不覆盖', async () => {
    const geocoder = createFakeGeocoder();
    geocoder.results.set('昆明', { name: '昆明', lat: 25.0406, lng: 102.7122, confidence: 0.96 });
    const harness = await createHarness({ placeGeocoder: geocoder });
    harnesses.push(harness);
    const owner = await registerUser(harness, 'bound-draft-origin@example.com', 'password-123', '拥有者');
    const { planId, ownerMemberId } = await createPlan(harness, owner.token, '已绑定坐标计划');
    await seedBoundPlan(harness, owner.userId, planId, ownerMemberId);

    const before = await readBaseline(harness, owner.token, planId);
    expect(before.tokens['plan/originCoords'] ?? 'absent').toBe('absent');

    const created = await harness
      .request()
      .post(`/api/plans/${planId}/drafts`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        trip: buildTripV1('绑定草稿', { days: 2, origin: '昆明', destination: '大理', spotName: '洱海' }),
        source_channel: 'manual',
      });
    expect(created.status).toBe(201);

    const afterDraft = await readBaseline(harness, owner.token, planId);
    expect(afterDraft.tokens['plan/originCoords'] ?? 'absent').not.toBe('absent');
    expect(afterDraft.registers['plan/originCoords']?.status).toBe('resolved');
    expect(afterDraft.revision).not.toBe(before.revision);

    const rowAfterDraft = await readPlanRow(harness, planId);
    expect(rowAfterDraft.originCoords).toEqual({
      lat: 25.0406,
      lng: 102.7122,
      crs: 'gcj02',
      precision: 'exact',
    });
    // 直接 UPDATE 会递增长度不等于投影 revision；这里必须与命令层基线一致。
    expect(rowAfterDraft.revision).toBe(afterDraft.revision);

    const ops = await harness.db.query<{ op_type: string }>(
      "SELECT op_type FROM sync_ops WHERE plan_id = ? AND op_type = 'plan.update'",
      [planId],
    );
    expect(ops.rows.length).toBe(1);
    const audit = await harness.db.query<{ action: string }>(
      "SELECT action FROM audit_log WHERE target_type = 'plan' AND target_id = ? AND action = 'plan.command.apply'",
      [planId],
    );
    expect(audit.rows.length).toBeGreaterThanOrEqual(1);

    // 后续同步命令重新物化投影后坐标仍保持，revision 继续与基线一致。
    const beforeFollowUp = await readBaseline(harness, owner.token, planId);
    const followUp = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        command: 'plan.update',
        base_revision_id: String(beforeFollowUp.revision),
        base_tokens: { 'plan/originCoords': beforeFollowUp.tokens['plan/originCoords'] ?? 'absent' },
        payload: { notes: '后续备注' },
      });
    expect(followUp.status).toBe(200);
    const afterFollowUp = await readBaseline(harness, owner.token, planId);
    const rowAfterFollowUp = await readPlanRow(harness, planId);
    expect(rowAfterFollowUp.originCoords).toEqual(rowAfterDraft.originCoords);
    expect(rowAfterFollowUp.revision).toBe(afterFollowUp.revision);
  });

  it('已绑定计划保存草稿与重新解析坐标都走命令层，不产生 revision 漂移', async () => {
    const geocoder = createFakeGeocoder();
    const harness = await createHarness({ placeGeocoder: geocoder });
    harnesses.push(harness);
    const owner = await registerUser(harness, 'bound-draft-update@example.com', 'password-123', '拥有者');
    const { planId, ownerMemberId } = await createPlan(harness, owner.token, '已绑定草稿坐标更新');
    await seedBoundPlan(harness, owner.userId, planId, ownerMemberId);

    // 将计划出发地改为内置离线城市库无法解析的地点，先构造未持久化出发地坐标的状态。
    const initial = await readBaseline(harness, owner.token, planId);
    const renamed = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        command: 'plan.update',
        base_revision_id: String(initial.revision),
        base_tokens: { 'plan/origin': initial.tokens['plan/origin'] ?? 'absent' },
        payload: { origin: '测试小镇' },
      });
    expect(renamed.status).toBe(200);
    const afterRename = await readBaseline(harness, owner.token, planId);
    expect(afterRename.tokens['plan/originCoords'] ?? 'absent').toBe('absent');

    const draftTrip = buildTripV1('延迟解析草稿', {
      days: 2,
      origin: '测试小镇',
      destination: '云岭',
      spotName: '古村',
    });
    const created = await harness
      .request()
      .post(`/api/plans/${planId}/drafts`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        trip: draftTrip,
        source_channel: 'manual',
        defer_geocoding: true,
      });
    expect(created.status).toBe(201);
    const draftId = String(created.body['id']);
    expect((await readPlanRow(harness, planId)).originCoords).toBeNull();

    // 保存草稿（PATCH）解析到近似出发地坐标：经 plan.update 写寄存器并物化。
    geocoder.results.set('测试小镇', {
      name: '测试小镇',
      lat: 30.1,
      lng: 120.2,
      precision: 'approximate',
      confidence: 0.9,
    });
    const patched = await harness
      .request()
      .patch(`/api/drafts/${draftId}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ trip: { ...draftTrip, title: '延迟解析草稿（已保存）' } });
    expect(patched.status).toBe(200);

    const afterPatchBaseline = await readBaseline(harness, owner.token, planId);
    const rowAfterPatch = await readPlanRow(harness, planId);
    expect(afterPatchBaseline.registers['plan/originCoords']?.status).toBe('resolved');
    expect(rowAfterPatch.originCoords).toEqual({
      lat: 30.1,
      lng: 120.2,
      crs: 'gcj02',
      precision: 'approximate',
    });
    expect(rowAfterPatch.revision).toBe(afterPatchBaseline.revision);

    // 重新解析近似出发地坐标：精确坐标再次经命令层写入，revision 与基线继续一致。
    geocoder.results.set('测试小镇', {
      name: '测试小镇',
      lat: 30.1234,
      lng: 120.2345,
      confidence: 0.97,
    });
    const resolved = await harness
      .request()
      .post(`/api/drafts/${draftId}/geocode`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ action: 'resolve_approximate' });
    expect(resolved.status).toBe(200);

    const afterResolveBaseline = await readBaseline(harness, owner.token, planId);
    const rowAfterResolve = await readPlanRow(harness, planId);
    expect(rowAfterResolve.originCoords).toEqual({
      lat: 30.1234,
      lng: 120.2345,
      crs: 'gcj02',
      precision: 'exact',
    });
    expect(rowAfterResolve.revision).toBe(afterResolveBaseline.revision);
    expect(afterResolveBaseline.tokens['plan/originCoords'] ?? 'absent').not.toBe('absent');

    const ops = await harness.db.query<{ count: number | string }>(
      "SELECT COUNT(*) AS count FROM sync_ops WHERE plan_id = ? AND op_type = 'plan.update'",
      [planId],
    );
    // 改出发地、保存草稿坐标、重新解析坐标各一条命令。
    expect(Number(ops.rows[0]?.count ?? 0)).toBe(3);
  });

  it('未绑定计划经草稿写入与计划更新出发地坐标时同步维护 search_text', async () => {
    const geocoder = createFakeGeocoder();
    geocoder.results.set('杭州', { name: '杭州', lat: 30.2741, lng: 120.1551, confidence: 0.96 });
    const harness = await createHarness({ placeGeocoder: geocoder });
    harnesses.push(harness);
    const owner = await registerUser(harness, 'unbound-search@example.com', 'password-123', '拥有者');

    const planRes = await harness
      .request()
      .post('/api/plans')
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        name: 'Trip 云南',
        origin: '杭州',
        destinations: ['云岭'],
        notes: '带伞',
        headcount: 2,
      });
    expect(planRes.status).toBe(201);
    const planId = String(planRes.body['id']);

    // 模拟历史行缺少 search_text：草稿解析出发地坐标写计划行时应补齐完整搜索文本。
    await harness.db.exec('UPDATE plans SET search_text = NULL WHERE id = ?', [planId]);
    const created = await harness
      .request()
      .post(`/api/plans/${planId}/drafts`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        trip: buildTripV1('坐标草稿', { days: 2, origin: '杭州', destination: '云岭', spotName: '古村' }),
        source_channel: 'manual',
      });
    expect(created.status).toBe(201);

    const rowAfterDraft = await readPlanRow(harness, planId);
    expect(rowAfterDraft.originCoords).toEqual({
      lat: 30.2741,
      lng: 120.1551,
      crs: 'gcj02',
      precision: 'exact',
    });
    expect(rowAfterDraft.searchText).toBe('trip 云南 杭州 云岭 带伞');
    expect(rowAfterDraft.revision).toBe(1);

    // 未绑定计划仅更新 origin_coords（PATCH）时也重算 search_text。
    await harness.db.exec('UPDATE plans SET search_text = NULL WHERE id = ?', [planId]);
    const patched = await harness
      .request()
      .patch(`/api/plans/${planId}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        origin_coords: { lat: 30.25, lng: 120.16, crs: 'gcj02', precision: 'approximate' },
        revision: rowAfterDraft.revision,
      });
    expect(patched.status).toBe(200);
    const rowAfterPatch = await readPlanRow(harness, planId);
    expect(rowAfterPatch.searchText).toBe('trip 云南 杭州 云岭 带伞');
    expect(rowAfterPatch.originCoords).toEqual({
      lat: 30.25,
      lng: 120.16,
      crs: 'gcj02',
      precision: 'approximate',
    });
  });
});
