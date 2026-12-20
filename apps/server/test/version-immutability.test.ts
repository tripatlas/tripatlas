/**
 * 版本不可变与 version_id 改造。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';
import { collectPlanPurgeReferences } from '../src/modules/plans/purgePreflight.js';

function buildPayload(title: string): Record<string, unknown> {
  return {
    contract_version: '2.0',
    renderer_version: '1.5',
    title,
    meta: {
      travelers: 2,
      origin: '杭州',
      destinations: ['云岭'],
      date_from: '2031-05-01',
      date_to: '2031-05-02',
      days: 2,
      nights: 1,
    },
    overview: { kpis: [], route: [], decisions: [] },
    stays: [],
    reminders: [],
    days: [],
    places: [],
    place_infos: {},
    ratings: {},
    meals: {},
    segments: {},
    transit_details: {},
    budget_items: [],
  };
}

const MANUAL_PHASES = [
  {
    id: 'ph-manual',
    name: '云岭慢游阶段',
    city: '云岭',
    start_day_no: 1,
    end_day_no: 2,
    source: 'manual',
  },
];

describe('版本不可变与 version_id', () => {
  let harness: Harness;
  let ownerToken: string;

  beforeAll(async () => {
    harness = await createHarness();
    const owner = await registerUser(harness, 'immutable@example.com', 'password-123', '不可变测试');
    ownerToken = owner.token;
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  async function createTripVersion(planId: string, title: string, extra: Record<string, unknown> = {}) {
    const response = await harness
      .request()
      .post(`/api/plans/${planId}/itinerary/versions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ payload: buildPayload(title), source: 'import', import_level: 'L1', ...extra });
    expect(response.status).toBe(201);
    return response.body as Record<string, unknown>;
  }

  it('setPhases 落新派生的版本并切换指针，旧版本内容保持不变，冻结分享不受影响', async () => {
    const { planId } = await createPlan(harness, ownerToken, '阶段派生计划');
    const v1 = await createTripVersion(planId, '第一版');
    const v1Id = String(v1['id']);

    const v1DetailBefore = await harness
      .request()
      .get(`/api/plans/${planId}/itinerary/versions/${v1Id}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(v1DetailBefore.status).toBe(200);

    const frozenLink = await harness
      .request()
      .post(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ mode: 'frozen' });
    expect(frozenLink.status).toBe(201);
    const frozenToken = String(frozenLink.body['token']);

    const latestLink = await harness
      .request()
      .post(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ mode: 'latest' });
    expect(latestLink.status).toBe(201);
    const latestToken = String(latestLink.body['token']);

    const frozenBefore = await harness.request().get(`/api/public/plans/${frozenToken}`);
    expect(frozenBefore.status).toBe(200);
    const latestBefore = await harness.request().get(`/api/public/plans/${latestToken}`);
    expect(latestBefore.status).toBe(200);

    const putPhases = await harness
      .request()
      .put(`/api/plans/${planId}/phases`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ phases: MANUAL_PHASES });
    expect(putPhases.status).toBe(200);
    expect(putPhases.body).toEqual(MANUAL_PHASES);

    const itinerary = await harness
      .request()
      .get(`/api/plans/${planId}/itinerary`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(itinerary.status).toBe(200);
    expect(itinerary.body['versions']).toHaveLength(2);
    const active = itinerary.body['active'] as Record<string, unknown>;
    expect(String(active['id'])).not.toBe(v1Id);
    expect(active['derived_from_version_id']).toBe(v1Id);
    expect(active['version_no']).toBe(Number(v1['version_no']) + 1);
    expect(active['is_active']).toBe(true);
    expect(active['created_by']).toBeTruthy();

    // 旧版本没有被原地改写（阶段与其余内容不变）。
    const v1DetailAfter = await harness
      .request()
      .get(`/api/plans/${planId}/itinerary/versions/${v1Id}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(v1DetailAfter.status).toBe(200);
    expect(v1DetailAfter.body['phases']).toEqual(v1DetailBefore.body['phases']);
    expect(v1DetailAfter.body['data']).toEqual(v1DetailBefore.body['data']);
    expect(v1DetailAfter.body['is_active']).toBe(false);

    // 新版本带着新阶段与复制的数据。
    const activeDetail = await harness
      .request()
      .get(`/api/plans/${planId}/itinerary/versions/${String(active['id'])}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(activeDetail.status).toBe(200);
    expect(activeDetail.body['phases']).toEqual(MANUAL_PHASES);
    expect(activeDetail.body['data']).toEqual(v1DetailBefore.body['data']);

    // 冻结分享仍返回旧版本内容；跟随最新分享读取新版本阶段（缓存按新版本失效）。
    const frozenAfter = await harness.request().get(`/api/public/plans/${frozenToken}`);
    expect(frozenAfter.status).toBe(200);
    expect(frozenAfter.body['itinerary']).toEqual(frozenBefore.body['itinerary']);
    const latestAfter = await harness.request().get(`/api/public/plans/${latestToken}`);
    expect(latestAfter.status).toBe(200);
    expect(latestAfter.body['itinerary']['phases']).toEqual(MANUAL_PHASES);
    expect(JSON.stringify(latestAfter.body['itinerary'])).not.toBe(JSON.stringify(latestBefore.body['itinerary']));
  });

  it('冻结分享按其版本 ID 读取墓碑版本：删除该版本后仍可访问原内容', async () => {
    const { planId } = await createPlan(harness, ownerToken, '冻结墓碑计划');
    const v1 = await createTripVersion(planId, '将被删除的版本');
    const v1Id = String(v1['id']);

    const frozenLink = await harness
      .request()
      .post(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ mode: 'frozen' });
    expect(frozenLink.status).toBe(201);
    const token = String(frozenLink.body['token']);
    const before = await harness.request().get(`/api/public/plans/${token}`);
    expect(before.status).toBe(200);

    const removed = await harness
      .request()
      .delete(`/api/plans/${planId}/itinerary/versions/${v1Id}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(removed.status).toBe(204);

    // 版本行是墓碑而非物理删除；冻结分享仍按 frozen_version_id 读取。
    const row = await harness.db.query<{ deleted_at: string | null }>(
      'SELECT deleted_at FROM itinerary_versions WHERE id = ?',
      [v1Id],
    );
    expect(typeof row.rows[0]?.deleted_at).toBe('string');
    const after = await harness.request().get(`/api/public/plans/${token}`);
    expect(after.status).toBe(200);
    expect(after.body['itinerary']).toEqual(before.body['itinerary']);

    // 常规行程读取看不到墓碑版本，生效指针为空。
    const itinerary = await harness
      .request()
      .get(`/api/plans/${planId}/itinerary`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(itinerary.body['active']).toBeNull();
    expect(itinerary.body['versions']).toEqual([]);
  });

  it('草稿以 base_version_id 为基线：创建、冲突、diff 与采纳派生来源均按版本 ID', async () => {
    const { planId } = await createPlan(harness, ownerToken, '草稿版本 ID 计划');
    const v1 = await createTripVersion(planId, '草稿基准版');
    const v1Id = String(v1['id']);

    const created = await harness
      .request()
      .post(`/api/plans/${planId}/drafts`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        payload: { ...buildPayload('草稿基准版'), title: '草稿改写版' },
        source_channel: 'manual',
        base_version_id: v1Id,
      });
    expect(created.status).toBe(201);
    expect(created.body['base_version_id']).toBe(v1Id);
    expect(Number(created.body['base_version_no'])).toBe(1);
    const draftId = String(created.body['id']);

    const detail = await harness
      .request()
      .get(`/api/drafts/${draftId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(detail.status).toBe(200);
    expect(detail.body['base_version_id']).toBe(v1Id);
    expect(detail.body['conflict']).toBeNull();
    expect(detail.body['diff']).not.toBeNull();

    // 旧字段 base_version_no 不再被接受（严格校验拒绝）；不存在的版本 ID → 409。
    const legacy = await harness
      .request()
      .post(`/api/plans/${planId}/drafts`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        payload: buildPayload('旧字段'),
        source_channel: 'manual',
        base_version_no: 1,
      });
    expect(legacy.status).toBe(400);
    const missing = await harness
      .request()
      .post(`/api/plans/${planId}/drafts`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        payload: buildPayload('不存在基准'),
        source_channel: 'manual',
        base_version_id: 'missing-version-id',
      });
    expect(missing.status).toBe(409);

    // 新版本产生后，草稿基于旧版本 → conflict 按版本 ID 识别。
    const advanced = await createTripVersion(planId, '新的生效版本');
    const conflicted = await harness
      .request()
      .get(`/api/drafts/${draftId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(conflicted.body['conflict']).toEqual({
      base_version_id: v1Id,
      current_version_id: String(advanced['id']),
      base_version_no: 1,
      current_version_no: 2,
    });

    const adopted = await harness
      .request()
      .post(`/api/drafts/${draftId}/adopt`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(adopted.status).toBe(201);
    const version = adopted.body['version'] as Record<string, unknown>;
    expect(version['derived_from_version_id']).toBe(v1Id);
    const adoptedDraft = adopted.body['draft'] as Record<string, unknown>;
    expect(adoptedDraft['adopted_version_id']).toBe(version['id']);
    expect(adoptedDraft['base_version_id']).toBe(v1Id);

    const stored = await harness.db.query<{ base_version_id: string | null; adopted_version_id: string | null }>(
      'SELECT base_version_id, adopted_version_id FROM drafts WHERE id = ?',
      [draftId],
    );
    expect(stored.rows[0]?.base_version_id).toBe(v1Id);
    expect(stored.rows[0]?.adopted_version_id).toBe(version['id']);
  });

  it('版本创建与 AI 编辑生成按 version_id 校验并发指针与基准', async () => {
    const { planId } = await createPlan(harness, ownerToken, '版本指针校验计划');
    const v1 = await createTripVersion(planId, '原始版本');
    const v1Id = String(v1['id']);

    const wrongPointer = await harness
      .request()
      .post(`/api/plans/${planId}/itinerary/versions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        payload: buildPayload('并发冲突版本'),
        source: 'manual',
        expected_active_version_id: 'another-active-id',
      });
    expect(wrongPointer.status).toBe(409);
    expect(wrongPointer.body['error']['details']?.['reason']).toBe('active_version_mismatch');

    const missingBase = await harness
      .request()
      .post(`/api/plans/${planId}/itinerary/versions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        payload: buildPayload('缺基准版本'),
        source: 'manual',
        expected_active_version_id: v1Id,
        base_version_id: 'missing-base-id',
      });
    expect(missingBase.status).toBe(409);

    const withBase = await harness
      .request()
      .post(`/api/plans/${planId}/itinerary/versions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        payload: buildPayload('派生版本'),
        source: 'manual',
        expected_active_version_id: v1Id,
        base_version_id: v1Id,
      });
    expect(withBase.status).toBe(201);
    expect(withBase.body['derived_from_version_id']).toBe(v1Id);

    // AI 编辑模式：错误的 base_version_id 在进入生成队列前即被 409 拒绝。
    const aiWrong = await harness
      .request()
      .post(`/api/plans/${planId}/ai-generations`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        source: 'personal',
        mode: 'edit',
        days: 2,
        base_version_id: v1Id,
        client_mutation_id: 'ai-base-id-mismatch',
      });
    expect(aiWrong.status, JSON.stringify(aiWrong.body)).toBe(409);
    expect(aiWrong.body['error']['details']?.['reason']).toBe('version_mismatch');
    expect(aiWrong.body['error']['details']?.['current_version_id']).toBe(String(withBase.body['id']));
  });

  it('彻底清除前预检：盘点未撤销冻结分享、草稿基线与已采纳引用', async () => {
    const { planId } = await createPlan(harness, ownerToken, '清除预检计划');
    const v1 = await createTripVersion(planId, '预检版本');
    const v1Id = String(v1['id']);

    const frozenLink = await harness
      .request()
      .post(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ mode: 'frozen' });
    expect(frozenLink.status).toBe(201);

    // 未采纳草稿（基准 = v1）
    const pendingDraft = await harness
      .request()
      .post(`/api/plans/${planId}/drafts`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        payload: buildPayload('待采纳'),
        source_channel: 'manual',
        base_version_id: v1Id,
      });
    expect(pendingDraft.status).toBe(201);
    // 已采纳草稿
    const adoptDraft = await harness
      .request()
      .post(`/api/plans/${planId}/drafts`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        payload: buildPayload('将采纳'),
        source_channel: 'manual',
        base_version_id: v1Id,
      });
    expect(adoptDraft.status).toBe(201);
    const adopted = await harness
      .request()
      .post(`/api/drafts/${String(adoptDraft.body['id'])}/adopt`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(adopted.status).toBe(201);

    const refs = await collectPlanPurgeReferences(harness.db, planId);
    expect(refs.frozenShareLinks).toHaveLength(1);
    expect(refs.frozenShareLinks[0]).toMatchObject({ frozen_version_id: v1Id });
    expect(refs.draftBaselines.map((item) => item.id)).toEqual([String(pendingDraft.body['id'])]);
    expect(refs.adoptedVersionRefs.map((item) => item.id)).toEqual([String(adoptDraft.body['id'])]);
    expect(refs.blockers).toBe(3);

    // 撤销冻结分享后不再计入阻塞引用。
    const linkId = String(frozenLink.body['id']);
    const revoke = await harness
      .request()
      .delete(`/api/plans/${planId}/share-links/${linkId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(revoke.status).toBe(204);
    const refsAfter = await collectPlanPurgeReferences(harness.db, planId);
    expect(refsAfter.frozenShareLinks).toHaveLength(0);
    expect(refsAfter.blockers).toBe(2);
  });
});
