/**
 * 版本语义（查看与生效分离，回退产生新版本）。
 * ---------------------------------------------------------------
 * 验收口径：
 * - 新建版本即生效（「最新 = 生效」），分享页按 `is_active` 取数；
 * - 「设为当前」不原地改标记，而是**落一个新版本**（`source = 'restore'`，`note = 回退自 vN`）；
 * - 删掉当前版本时，剩余的最新版本自动顶上来（不能出现「没有生效版本」）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';

/** 最小可用的 TripData 载荷。 */
function buildPayload(title: string): Record<string, unknown> {
  return {
    contract_version: '2.0',
    renderer_version: '1.5',
    title,
    subtitle: '',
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

describe('版本语义', () => {
  let harness: Harness;
  let ownerToken: string;
  let participantToken: string;
  let planId: string;

  beforeAll(async () => {
    harness = await createHarness();
    const owner = await registerUser(harness, 'owner@example.com', 'password-123', '拥有者');
    ownerToken = owner.token;
    const participant = await registerUser(harness, 'p@example.com', 'password-123', '同行');
    participantToken = participant.token;
    const plan = await createPlan(harness, ownerToken, '版本语义');
    planId = plan.planId;

    const invitation = await harness
      .request()
      .post(`/api/plans/${planId}/members/invitations`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ role: 'participant' });
    await harness
      .request()
      .post(`/api/invitations/${invitation.body['token']}/accept`)
      .set('Authorization', `Bearer ${participantToken}`)
      .send({ display_name: '同行' });
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  /** 建一个版本并返回响应体。 */
  async function createVersion(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await harness
      .request()
      .post(`/api/plans/${planId}/itinerary/versions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send(body);
    expect(response.status).toBe(201);
    return response.body as Record<string, unknown>;
  }

  it('新建版本即生效：is_active = true，且 GET /itinerary 的 active 指向它', async () => {
    const v1 = await createVersion({ payload: buildPayload('第一版'), source: 'import' });
    expect(v1['is_active']).toBe(true);
    expect(v1['note']).toBeNull();

    const detail = await harness
      .request()
      .get(`/api/plans/${planId}/itinerary`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(detail.status).toBe(200);
    expect(detail.body['active']['id']).toBe(v1['id']);
    expect(detail.body['versions']).toHaveLength(1);
  });

  it('回退 = 落一个新版本（source=restore + note 记来源），不是原地改标记', async () => {
    const detail = await harness
      .request()
      .get(`/api/plans/${planId}/itinerary`)
      .set('Authorization', `Bearer ${ownerToken}`);
    const v1 = detail.body['versions'][0] as Record<string, unknown>;
    const v1Id = String(v1['id']);

    // 第二版：内容不同，成为当前
    const v2 = await createVersion({ payload: buildPayload('第二版'), source: 'import' });
    expect(Number(v2['version_no'])).toBe(Number(v1['version_no']) + 1);

    // 「设为当前 v1」= 以 v1 的内容落 v3
    const restored = await createVersion({
      payload: buildPayload('第一版'),
      source: 'restore',
      note: `回退自 v${String(v1['version_no'])}`,
    });
    expect(restored['source']).toBe('restore');
    expect(restored['note']).toBe(`回退自 v${String(v1['version_no'])}`);
    expect(restored['is_active']).toBe(true);

    const after = await harness
      .request()
      .get(`/api/plans/${planId}/itinerary`)
      .set('Authorization', `Bearer ${ownerToken}`);
    // 版本列表多了一条，且旧版本仍然在（没有被覆盖）
    expect(after.body['versions']).toHaveLength(3);
    expect(after.body['active']['id']).toBe(restored['id']);
    const ids = (after.body['versions'] as Array<Record<string, unknown>>).map((row) => row['id']);
    expect(ids).toContain(v1Id);
    // 回退不改旧版本：v1 仍是 inactive 的历史版本
    const v1Row = (after.body['versions'] as Array<Record<string, unknown>>).find(
      (row) => row['id'] === v1Id,
    );
    expect(v1Row?.['is_active']).toBe(false);
  });

  it('删掉当前版本后，剩余的最新版本自动顶上（不会没有生效版本）', async () => {
    const detail = await harness
      .request()
      .get(`/api/plans/${planId}/itinerary`)
      .set('Authorization', `Bearer ${ownerToken}`);
    const activeId = String(detail.body['active']['id']);

    const removed = await harness
      .request()
      .delete(`/api/plans/${planId}/itinerary/versions/${activeId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(removed.status).toBe(204);

    const after = await harness
      .request()
      .get(`/api/plans/${planId}/itinerary`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(after.body['active']).not.toBeNull();
    expect(after.body['active']['id']).not.toBe(activeId);
    expect(after.body['versions']).toHaveLength(2);
  });

  it('participant 不能落回退版本 → 403（itinerary:write）', async () => {
    const response = await harness
      .request()
      .post(`/api/plans/${planId}/itinerary/versions`)
      .set('Authorization', `Bearer ${participantToken}`)
      .send({ payload: buildPayload('越权'), source: 'restore', note: '回退自 v1' });
    expect(response.status).toBe(403);
  });
});
