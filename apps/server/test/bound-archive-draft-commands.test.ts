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

async function readActiveId(harness: Harness, token: string, planId: string): Promise<string> {
  const res = await harness
    .request()
    .get(`/api/plans/${planId}/itinerary`)
    .set('Authorization', `Bearer ${token}`);
  expect(res.status).toBe(200);
  const active = res.body['active'] as { id?: string } | null;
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

  async function setupBoundPlanWithVersion(name: string) {
    const { planId, ownerMemberId } = await createPlan(harness, ownerToken, name);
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

  it('应用草稿（mode=apply）走命令层并生成自动存档，后续手动编辑保存不再 409', async () => {
    const { planId, version1 } = await setupBoundPlanWithVersion('草稿应用一致性');

    const draftRes = await harness
      .request()
      .post(`/api/plans/${planId}/drafts`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        trip: buildTripV1('草稿改版', { days: 2, origin: '昆明', destination: '大理' }),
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
    expect(await readActiveId(harness, ownerToken, planId)).toBe(appliedVersionId);

    const draftView = await harness
      .request()
      .get(`/api/drafts/${draftId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(draftView.status).toBe(200);
    expect(draftView.body['status']).toBe('adopted');

    // 应用后继续手动编辑：使用最新 active id 保存快照必须成功。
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
          payload: buildTripV1('应用后再手改', { days: 2, origin: '昆明', destination: '大理' }),
          expected_active_version_id: appliedVersionId,
          base_version_id: appliedVersionId,
          source: 'manual',
          kind: 'snapshot',
        },
      });
    expect(edited.status).toBe(200);
    expect(await readActiveId(harness, ownerToken, planId)).toBe(String(edited.body['version_id']));
  });
});
