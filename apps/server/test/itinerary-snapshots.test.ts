/**
 * 未封存快照（B2 两层模型）在线直连路由语义。
 * - 快照不占版本号、不进版本列表，但 active 指针可指向它并携带当前内容；
 * - 改回基线内容不新增快照，直接回到基线版本；
 * - 同内容快照/编号版本不重复生成；封存同内容快照生成下一个编号版本并派生自基线。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';
import { buildTripV1 } from './helpers/tripV1.js';

function buildPayload(title: string): Record<string, unknown> {
  return buildTripV1(title, { days: 2, origin: '杭州', destination: '云岭' }) as unknown as Record<string, unknown>;
}

describe('未封存快照语义', () => {
  let harness: Harness;
  let token: string;
  let planId: string;

  beforeAll(async () => {
    harness = await createHarness();
    const owner = await registerUser(harness, 'snapshot@example.com', 'password-123', '拥有者');
    token = owner.token;
    planId = (await createPlan(harness, token, '快照语义')).planId;
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  async function postVersion(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await harness
      .request()
      .post(`/api/plans/${planId}/itinerary/versions`)
      .set('Authorization', `Bearer ${token}`)
      .send(body);
    expect(response.status).toBe(201);
    return response.body as Record<string, unknown>;
  }

  async function getItinerary(): Promise<Record<string, unknown>> {
    const response = await harness
      .request()
      .get(`/api/plans/${planId}/itinerary`)
      .set('Authorization', `Bearer ${token}`);
    expect(response.status).toBe(200);
    return response.body as Record<string, unknown>;
  }

  it('快照不占版本号且不进版本列表，但作为当前内容生效', async () => {
    const v1 = await postVersion({ payload: buildPayload('第一版'), source: 'import' });
    const v2 = await postVersion({ payload: buildPayload('第二版'), source: 'import' });
    expect(v2['version_no']).toBe(2);

    const snapshot = await postVersion({
      payload: buildPayload('未封存修改'),
      kind: 'snapshot',
      source: 'manual',
      base_version_id: v2['id'],
      expected_active_version_id: v2['id'],
    });
    expect(snapshot['kind']).toBe('snapshot');
    expect(snapshot['version_no']).toBe(0);
    expect(snapshot['derived_from_version_id']).toBe(v2['id']);

    const itinerary = await getItinerary();
    expect((itinerary['versions'] as Array<Record<string, unknown>>).map((v) => v['id'])).toEqual([
      v2['id'],
      v1['id'],
    ]);
    expect((itinerary['active'] as Record<string, unknown>)['id']).toBe(snapshot['id']);
    expect((itinerary['active'] as Record<string, unknown>)['kind']).toBe('snapshot');
    expect((itinerary['trip'] as Record<string, unknown>)['title']).toBe('未封存修改');

    // 同内容快照不重复落行。
    const again = await postVersion({
      payload: buildPayload('未封存修改'),
      kind: 'snapshot',
      base_version_id: snapshot['id'],
      expected_active_version_id: snapshot['id'],
    });
    expect(again['id']).toBe(snapshot['id']);

    // 改回基线内容：不新增快照，直接回到基线。
    const reverted = await postVersion({
      payload: buildPayload('第二版'),
      kind: 'snapshot',
      base_version_id: snapshot['id'],
      expected_active_version_id: snapshot['id'],
    });
    expect(reverted['id']).toBe(v2['id']);
    expect((await getItinerary())['active']).toMatchObject({ id: v2['id'], kind: 'version' });
  });

  it('封存同内容快照生成编号版本并派生自基线；同内容编号版本不重复生成', async () => {
    const before = await getItinerary();
    const baseline = before['active'] as Record<string, unknown>;
    const snapshot = await postVersion({
      payload: buildPayload('待封存'),
      kind: 'snapshot',
      base_version_id: baseline['id'],
      expected_active_version_id: baseline['id'],
    });
    const sealed = await postVersion({
      payload: buildPayload('待封存'),
      source: 'manual',
      base_version_id: snapshot['id'],
      expected_active_version_id: snapshot['id'],
    });
    expect(sealed['kind']).toBe('version');
    expect(sealed['version_no']).toBe(3);
    expect(sealed['derived_from_version_id']).toBe(baseline['id']);

    const noop = await postVersion({
      payload: buildPayload('待封存'),
      source: 'manual',
      expected_active_version_id: sealed['id'],
    });
    expect(noop['id']).toBe(sealed['id']);
    const itinerary = await getItinerary();
    expect(itinerary['versions']).toHaveLength(3);
    expect((itinerary['active'] as Record<string, unknown>)['id']).toBe(sealed['id']);
  });
});
