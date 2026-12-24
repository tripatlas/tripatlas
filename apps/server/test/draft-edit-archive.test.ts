import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';
import { buildTripV1 } from './helpers/tripV1.js';

async function bindPlan(harness: Harness, planId: string, userId: string): Promise<void> {
  const now = new Date().toISOString();
  await harness.db.exec(
    'INSERT INTO plan_libraries (id, account_user_id, created_at, updated_at) VALUES (?, ?, ?, ?)',
    [`lib_${planId}`, userId, now, now],
  );
  await harness.db.exec(
    `INSERT INTO plan_library_bindings
       (plan_id, library_id, owner_user_id, bound_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [planId, `lib_${planId}`, userId, now, now, now],
  );
}

function trip(): Record<string, unknown> {
  return buildTripV1('云岭小旅程', {
    days: 2,
    origin: '杭州',
    destination: '云岭',
    spotName: '云岭古村',
    nightCost: { low: 400, high: 800 },
  }) as unknown as Record<string, unknown>;
}

describe('bound plan draft editing and archive creation', () => {
  let harness: Harness;
  let token: string;
  let userId: string;

  beforeAll(async () => {
    harness = await createHarness();
    const user = await registerUser(harness, 'owner@example.com', 'password-123', 'Owner');
    token = user.token;
    const row = await harness.db.query<{ id: string }>('SELECT id FROM users WHERE email = ?', [
      'owner@example.com',
    ]);
    userId = row.rows[0]!.id;
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  it('saves draft edits, creates a named archive, and applies the draft on a bound plan', async () => {
    const plan = await createPlan(harness, token, 'Draft save regression');
    const base = trip();
    const created = await harness
      .request()
      .post(`/api/plans/${plan.planId}/itinerary/versions`)
      .set('Authorization', `Bearer ${token}`)
      .send({ payload: base, source: 'import' });
    expect(created.status).toBe(201);

    const draftTrip = structuredClone(base);
    (draftTrip['days'] as Array<Record<string, unknown>>)[0]!['title'] = 'D1 出发（草稿）';
    const draftRes = await harness
      .request()
      .post(`/api/plans/${plan.planId}/drafts`)
      .set('Authorization', `Bearer ${token}`)
      .send({ trip: draftTrip, source_channel: 'manual', base_version_id: created.body.id });
    expect(draftRes.status).toBe(201);
    const draftId = String(draftRes.body.id);

    const edited = structuredClone(draftTrip);
    (edited['days'] as Array<Record<string, unknown>>)[0]!['note'] = '轻松一点';
    await bindPlan(harness, plan.planId, userId);

    const patched = await harness
      .request()
      .patch(`/api/drafts/${draftId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ trip: edited });
    expect(patched.status).toBe(200);

    const preview = await harness
      .request()
      .post(`/api/drafts/${draftId}/apply-preview`)
      .set('Authorization', `Bearer ${token}`)
      .send({});
    expect(preview.status).toBe(200);
    expect(preview.body.identical_to_current).toBe(false);

    const archive = await harness
      .request()
      .post(`/api/plans/${plan.planId}/itinerary/archives`)
      .set('Authorization', `Bearer ${token}`)
      .send({ name: '出发前存档' });
    expect(archive.status).toBe(201);
    expect(archive.body).toMatchObject({ archive_kind: 'named', archive_name: '出发前存档' });

    const listed = await harness
      .request()
      .get(`/api/plans/${plan.planId}/itinerary/archives`)
      .set('Authorization', `Bearer ${token}`);
    expect(listed.status).toBe(200);
    const archives = Array.isArray(listed.body?.archives) ? listed.body.archives : listed.body;
    expect(JSON.stringify(archives)).toContain('出发前存档');

    const applied = await harness
      .request()
      .post(`/api/drafts/${draftId}/apply`)
      .set('Authorization', `Bearer ${token}`)
      .send({});
    expect(applied.status).toBe(200);
    expect(applied.body?.auto_archive_id).toBeTruthy();
    expect(applied.body?.draft?.status).toBe('adopted');

    const afterApply = await harness
      .request()
      .get(`/api/plans/${plan.planId}/itinerary`)
      .set('Authorization', `Bearer ${token}`);
    expect(afterApply.status).toBe(200);
    expect(JSON.stringify(afterApply.body.data)).toContain('D1 出发（草稿）');

    // 立即撤销应用：恢复应用前的自动存档，当前行程回到应用前，并保留刚被替换内容的自动存档。
    const undoApply = await harness
      .request()
      .post(`/api/plans/${plan.planId}/itinerary/archives/${applied.body.auto_archive_id}/restore`)
      .set('Authorization', `Bearer ${token}`)
      .send({});
    expect(undoApply.status).toBe(200);
    expect(undoApply.body?.auto_archive_id).toBeTruthy();
    expect(JSON.stringify(undoApply.body.version.data)).not.toContain('D1 出发（草稿）');
    const afterUndo = await harness
      .request()
      .get(`/api/plans/${plan.planId}/itinerary`)
      .set('Authorization', `Bearer ${token}`);
    expect(afterUndo.status).toBe(200);
    expect(JSON.stringify(afterUndo.body.data)).not.toContain('D1 出发（草稿）');

    // 自动存档保留为命名存档，再删除该命名存档并从列表消失。
    const promoted = await harness
      .request()
      .post(`/api/plans/${plan.planId}/itinerary/archives/${undoApply.body.auto_archive_id}/promote`)
      .set('Authorization', `Bearer ${token}`)
      .send({ name: '撤销前自动留档' });
    expect(promoted.status).toBe(200);
    expect(promoted.body).toMatchObject({
      archive_kind: 'named',
      archive_name: '撤销前自动留档',
    });

    const removed = await harness
      .request()
      .delete(`/api/plans/${plan.planId}/itinerary/archives/${promoted.body.id}`)
      .set('Authorization', `Bearer ${token}`);
    expect(removed.status).toBe(204);
    const listedAfterDelete = await harness
      .request()
      .get(`/api/plans/${plan.planId}/itinerary/archives`)
      .set('Authorization', `Bearer ${token}`);
    expect(listedAfterDelete.status).toBe(200);
    expect(JSON.stringify(listedAfterDelete.body.archives)).not.toContain('撤销前自动留档');
  });

  it('saves consecutive current-itinerary snapshots using the active snapshot as base', async () => {
    const user = await registerUser(harness, 'snapshot@example.com', 'password-123', 'Owner');
    const token2 = user.token;
    const plan = await createPlan(harness, token2, 'Snapshot save regression');
    const base = trip();
    const created = await harness
      .request()
      .post(`/api/plans/${plan.planId}/itinerary/versions`)
      .set('Authorization', `Bearer ${token2}`)
      .send({ payload: base, source: 'import' });
    expect(created.status).toBe(201);

    const first = structuredClone(base);
    (first['days'] as Array<Record<string, unknown>>)[0]!['title'] = 'D1 第一次修改';
    const firstSave = await harness
      .request()
      .post(`/api/plans/${plan.planId}/itinerary/versions`)
      .set('Authorization', `Bearer ${token2}`)
      .send({
        payload: first,
        source: 'manual',
        kind: 'snapshot',
        base_version_id: created.body.id,
        expected_active_version_id: created.body.id,
      });
    expect(firstSave.status).toBe(201);

    const second = structuredClone(base);
    (second['days'] as Array<Record<string, unknown>>)[0]!['title'] = 'D1 第二次修改';
    const secondSave = await harness
      .request()
      .post(`/api/plans/${plan.planId}/itinerary/versions`)
      .set('Authorization', `Bearer ${token2}`)
      .send({
        payload: second,
        source: 'manual',
        kind: 'snapshot',
        base_version_id: firstSave.body.id,
        expected_active_version_id: firstSave.body.id,
      });
    expect(secondSave.status).toBe(201);
    expect(secondSave.body.id).not.toBe(firstSave.body.id);
  });
});
