/**
 * 已绑定计划的存档写命令与草稿应用命令：
 * - 存档创建 / 恢复 / 保留 / 删除与草稿「应用」必须走命令层，不能直写 SQL 生效指针；
 * - 恢复存档或应用草稿后，后续手动编辑保存（version.create snapshot）不得再误报 active_version_mismatch。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';
import { buildBoundPayload, seedBoundPlan } from './helpers/boundPlan.js';
import { buildTripV1 } from './helpers/tripV1.js';

interface Baseline {
  revision: number;
  tokens: Record<string, string>;
}

async function readBaseline(harness: Harness, token: string, planId: string): Promise<Baseline> {
  const res = await harness
    .request()
    .get(`/api/plans/${planId}/sync-commands/baseline`)
    .set('Authorization', `Bearer ${token}`);
  expect(res.status).toBe(200);
  return { revision: Number(res.body['revision']), tokens: res.body['tokens'] as Record<string, string> };
}

async function readItinerary(harness: Harness, token: string, planId: string) {
  const res = await harness
    .request()
    .get(`/api/plans/${planId}/itinerary`)
    .set('Authorization', `Bearer ${token}`);
  expect(res.status).toBe(200);
  return res.body as { active: { id: string; kind: string } | null; trip: { days: unknown[] } | null };
}

async function readActiveId(harness: Harness, token: string, planId: string): Promise<string> {
  const { active } = await readItinerary(harness, token, planId);
  expect(active?.id).toBeTruthy();
  return String(active!.id);
}

describe('已绑定计划 · 存档与草稿应用命令', () => {
  let harness: Harness;
  let ownerToken: string;
  let ownerUserId: string;

  beforeAll(async () => {
    harness = await createHarness();
    const owner = await registerUser(harness, 'bound-archive@example.com', 'password-123', '存档命令用户');
    ownerToken = owner.token;
    ownerUserId = owner.userId;
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  async function readPlan(planId: string) {
    const res = await harness
      .request()
      .get(`/api/plans/${planId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(res.status).toBe(200);
    return res.body as Record<string, unknown>;
  }

  async function updateDates(planId: string, dates: { start_date: string; end_date: string }) {
    const before = await readBaseline(harness, ownerToken, planId);
    const updated = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ command: 'plan.update', base_revision_id: String(before.revision), payload: { dates } });
    expect(updated.status).toBe(200);
  }

  async function setupBoundPlanWithVersion(name: string, explicitDays?: number) {
    const { planId, ownerMemberId } = await createPlan(harness, ownerToken, name);
    if (explicitDays !== undefined) {
      await harness.db.exec('UPDATE plans SET days = ? WHERE id = ?', [explicitDays, planId]);
    }
    await seedBoundPlan(harness, ownerUserId, planId, ownerMemberId);
    const initial = await readBaseline(harness, ownerToken, planId);
    const created = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'version.create',
        base_revision_id: String(initial.revision),
        base_tokens: { 'plan/activeVersionId': initial.tokens['plan/activeVersionId'] ?? 'absent' },
        payload: {
          payload: buildBoundPayload('初版行程'),
          expected_active_version_id: null,
          base_version_id: null,
          source: 'manual',
          import_level: 'L0',
        },
      });
    expect(created.status).toBe(200);
    return { planId, ownerMemberId, version1: String(created.body['version_id']) };
  }

  it('恢复存档走命令层并同步生效指针，后续手动编辑保存不再 409', async () => {
    const { planId, version1 } = await setupBoundPlanWithVersion('存档恢复一致性');

    const beforeCreate = await readBaseline(harness, ownerToken, planId);
    const createdArchive = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'archive.create',
        base_revision_id: String(beforeCreate.revision),
        payload: { name: '出发前定稿', note: '确认过的版本' },
      });
    expect(createdArchive.status).toBe(200);
    const archiveId = String(createdArchive.body['version_id']);

    const list = await harness
      .request()
      .get(`/api/plans/${planId}/itinerary/archives`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(list.status).toBe(200);
    const archives = list.body['archives'] as Array<{ id: string; archive_kind: string; archive_name: string }>;
    expect(archives.some((item) => item.id === archiveId && item.archive_kind === 'named')).toBe(true);

    const beforeRestore = await readBaseline(harness, ownerToken, planId);
    const restored = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'archive.restore',
        base_revision_id: String(beforeRestore.revision),
        base_tokens: { 'plan/activeVersionId': beforeRestore.tokens['plan/activeVersionId'] ?? 'absent' },
        payload: { archive_id: archiveId, expected_active_version_id: version1 },
      });
    expect(restored.status).toBe(200);
    const restoredVersionId = String(restored.body['version_id']);
    expect(restored.body['auto_archive_id']).toBeTruthy();

    // 旧表投影的生效指针与命令层保持一致。
    expect(await readActiveId(harness, ownerToken, planId)).toBe(restoredVersionId);

    // 恢复后手动编辑保存（快照）：携带刚读到的 active id 不应再报 active_version_mismatch。
    const beforeEdit = await readBaseline(harness, ownerToken, planId);
    const edited = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'version.create',
        base_revision_id: String(beforeEdit.revision),
        base_tokens: { 'plan/activeVersionId': beforeEdit.tokens['plan/activeVersionId'] ?? 'absent' },
        payload: {
          payload: buildTripV1('恢复后手改', { days: 2, origin: '昆明', destination: '大理' }),
          expected_active_version_id: restoredVersionId,
          base_version_id: restoredVersionId,
          source: 'manual',
          kind: 'snapshot',
        },
      });
    expect(edited.status).toBe(200);
    const editedVersionId = String(edited.body['version_id']);
    expect(await readActiveId(harness, ownerToken, planId)).toBe(editedVersionId);

    // 保留自动存档为命名存档并删除命名存档。
    const autoArchiveId = String(restored.body['auto_archive_id']);
    const beforePromote = await readBaseline(harness, ownerToken, planId);
    const promoted = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'archive.promote',
        base_revision_id: String(beforePromote.revision),
        payload: { archive_id: autoArchiveId, name: '保留的自动存档' },
      });
    expect(promoted.status).toBe(200);

    const beforeDelete = await readBaseline(harness, ownerToken, planId);
    const deleted = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'archive.delete',
        base_revision_id: String(beforeDelete.revision),
        payload: { archive_id: archiveId },
      });
    expect(deleted.status).toBe(200);
    const afterDelete = await harness
      .request()
      .get(`/api/plans/${planId}/itinerary/archives`)
      .set('Authorization', `Bearer ${ownerToken}`);
    const remaining = afterDelete.body['archives'] as Array<{ id: string }>;
    expect(remaining.some((item) => item.id === archiveId)).toBe(false);

    // 已绑定计划不允许绕过命令层直接写存档与草稿应用路由。
    const directRestore = await harness
      .request()
      .post(`/api/plans/${planId}/itinerary/archives/${archiveId}/restore`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({});
    expect(directRestore.status).toBe(403);
    expect(directRestore.body['error']['code']).toBe('PLAN_BOUND_COMMAND_ONLY');
  });

  it('无日期计划应用草稿增加天数但不补日期，生成自动存档且后续手动编辑保存成功', async () => {
    const { planId, version1 } = await setupBoundPlanWithVersion('草稿应用一致性');

    const draftRes = await harness
      .request()
      .post(`/api/plans/${planId}/drafts`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        trip: buildTripV1('草稿改版', { days: 3, origin: '昆明', destination: '大理' }),
        source_channel: 'manual',
        base_version_id: version1,
      });
    expect(draftRes.status).toBe(201);
    const draftId = String(draftRes.body['id']);

    const directApply = await harness
      .request()
      .post(`/api/drafts/${draftId}/apply`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({});
    expect(directApply.status).toBe(403);
    expect(directApply.body['error']['code']).toBe('PLAN_BOUND_COMMAND_ONLY');

    const beforeApply = await readBaseline(harness, ownerToken, planId);
    const applied = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'draft.adopt',
        base_revision_id: String(beforeApply.revision),
        base_tokens: { 'plan/activeVersionId': beforeApply.tokens['plan/activeVersionId'] ?? 'absent' },
        payload: {
          draft_id: draftId,
          mode: 'apply',
          expected_active_version_id: version1,
        },
      });
    expect(applied.status).toBe(200);
    const appliedVersionId = String(applied.body['version_id']);
    expect(applied.body['auto_archive_id']).toBeTruthy();
    const itinerary = await readItinerary(harness, ownerToken, planId);
    expect(itinerary.active).toMatchObject({ id: appliedVersionId });
    expect(itinerary.trip?.days).toHaveLength(3);
    expect(await readPlan(planId)).toMatchObject({ start_date: null, end_date: null, days: null });
    const afterApply = await readBaseline(harness, ownerToken, planId);
    expect(afterApply.tokens['plan/dates']).toBe(beforeApply.tokens['plan/dates']);

    const draftView = await harness
      .request()
      .get(`/api/drafts/${draftId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(draftView.status).toBe(200);
    expect(draftView.body['status']).toBe('adopted');

    // 应用后继续手动编辑：使用最新 active id 保存快照必须成功。
    const edited = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'version.create',
        base_revision_id: String(afterApply.revision),
        base_tokens: { 'plan/activeVersionId': afterApply.tokens['plan/activeVersionId'] ?? 'absent' },
        payload: {
          payload: buildTripV1('应用后再手改', { days: 3, origin: '昆明', destination: '大理' }),
          expected_active_version_id: appliedVersionId,
          base_version_id: appliedVersionId,
          source: 'manual',
          kind: 'snapshot',
        },
      });
    expect(edited.status).toBe(200);
    expect(await readActiveId(harness, ownerToken, planId)).toBe(String(edited.body['version_id']));
  });

  it.each([
    {
      mode: 'adopt', kind: 'version', days: 1, explicitDays: 2,
      concurrentDates: null, expected: { start_date: '2031-05-30', end_date: '2031-05-30', days: 1 },
    },
    {
      mode: 'apply', kind: 'snapshot', days: 3, explicitDays: null,
      concurrentDates: { start_date: '2031-05-31', end_date: '2031-06-01' },
      expected: { start_date: '2031-05-31', end_date: '2031-06-02', days: null },
    },
    {
      mode: 'adopt', kind: 'version', days: 2, explicitDays: null,
      concurrentDates: null, expected: { start_date: '2031-05-30', end_date: '2031-06-03', days: null },
    },
  ])('$mode 为 $days 天：仅在天数变化时调整返回日期，重试保留同一回执', async ({
    mode, kind, days, explicitDays, concurrentDates, expected,
  }) => {
    const dates = { start_date: '2031-05-30', end_date: days === 2 ? '2031-06-03' : '2031-05-31' };
    const { planId, version1 } = await setupBoundPlanWithVersion(`草稿日期同步 ${mode}`, explicitDays ?? undefined);
    await updateDates(planId, dates);
    const draft = await harness
      .request()
      .post(`/api/plans/${planId}/drafts`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        trip: buildTripV1('调整天数后的行程', { days, origin: '昆明', destination: '大理' }),
        source_channel: 'manual',
        base_version_id: version1,
      });
    expect(draft.status).toBe(201);
    expect(await readPlan(planId)).toMatchObject({ ...dates, days: explicitDays });

    const before = await readBaseline(harness, ownerToken, planId);
    const draftId = String(draft.body['id']);
    const submit = (baseline: Baseline) => harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Idempotency-Key', `draft-dates-${draftId}`)
      .send({
        command: 'draft.adopt',
        base_revision_id: String(baseline.revision),
        base_tokens: {
          'plan/activeVersionId': baseline.tokens['plan/activeVersionId'],
          'plan/dates': baseline.tokens['plan/dates'],
        },
        payload: { draft_id: draftId, mode, expected_active_version_id: version1 },
      });

    let refreshed = before;
    if (concurrentDates) {
      await updateDates(planId, concurrentDates);
      const stale = await submit(before);
      expect(stale.status).toBe(409);
      expect(stale.body['error']).toMatchObject({
        code: 'CONFLICT',
        details: { reason: 'baseline_token_mismatch', register: 'plan/dates' },
      });
      expect(await readActiveId(harness, ownerToken, planId)).toBe(version1);
      expect(await readPlan(planId)).toMatchObject(concurrentDates);
      refreshed = await readBaseline(harness, ownerToken, planId);
    }

    const first = await submit(refreshed);
    expect(first.status).toBe(200);
    const versionId = first.body['version_id'];
    expect(versionId).not.toBe(version1);
    const after = await readBaseline(harness, ownerToken, planId);

    const replay = await submit(refreshed);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(first.body);
    expect(await readBaseline(harness, ownerToken, planId)).toEqual(after);

    const itinerary = await readItinerary(harness, ownerToken, planId);
    expect(itinerary.active).toMatchObject({ id: versionId, kind });
    expect(itinerary.trip?.days).toHaveLength(days);
    expect(await readPlan(planId)).toMatchObject({ ...expected, revision: after.revision });
    if (days === 2) expect(after.tokens['plan/dates']).toBe(refreshed.tokens['plan/dates']);
    else expect(after.tokens['plan/dates']).not.toBe(refreshed.tokens['plan/dates']);
  });
});
