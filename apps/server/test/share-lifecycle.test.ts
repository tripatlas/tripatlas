/**
 * 分享与生命周期：
 * - 共享计划（已绑定与未绑定在线共享）软删除时立即撤销全部公开/冻结分享链接，同步绑定与账号成员保持不变；
 * - 恢复后分享链接不自动重新生效，协作与同步绑定不自动回退；
 * - 彻底删除前引用预检：未撤销冻结分享或草稿版本引用阻塞并写失败审计，解除后可清除；
 * - 在线显式分享创建/撤销写审计；未绑定在线共享计划支持 owner 二次确认彻底删除。
 */
import { afterEach, describe, expect, it } from 'vitest';

import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';

const harnesses: Harness[] = [];

async function setup(): Promise<Harness> {
  const harness = await createHarness();
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (harnesses.length > 0) {
    await harnesses.pop()!.cleanup();
  }
});

function auth(token: string): { Authorization: string } {
  return { Authorization: `Bearer ${token}` };
}

async function bindPlan(
  harness: Harness,
  ownerToken: string,
  planId: string,
  ownerMemberId: string,
  title: string,
): Promise<{ deviceToken: string; libraryId: string; epoch: number }> {
  const api = harness.request();
  const issued = await api
    .post('/api/auth/device-credentials')
    .set(auth(ownerToken))
    .send({ label: '生命周期所有者设备' });
  expect(issued.status).toBe(201);
  const deviceToken = String(issued.body.token);
  const manifestHash = `manifest-lifecycle-${planId}`;
  const begin = await api
    .post('/api/sync/v1/bind/begin')
    .set(auth(deviceToken))
    .send({ manifest_hash: manifestHash });
  expect(begin.status).toBe(201);
  const bindingSessionId = String(begin.body.binding_session_id);
  const previewToken = String(begin.body.preview_token);
  const registers: Record<string, unknown> = {
    'plan/title': title,
    'plan/origin': '昆明',
    'plan/destinations': ['大理'],
    'plan/dates': { from: null, to: null },
    'plan/travelers': 2,
    'plan/budget': { minYuan: null, maxYuan: null },
    'plan/preferences': {},
    'plan/accommodationStandard': null,
    'plan/memberRoles': [],
    'plan/notes': null,
    'plan/lifecycle': { deleted: false, deletedAt: null },
    'plan/activeVersionId': null,
    [`member/${ownerMemberId}/profile`]: { displayName: '生命周期所有者', seq: 0 },
    [`member/${ownerMemberId}/role`]: 'owner',
    [`member/${ownerMemberId}/lifecycle`]: { status: 'active' },
  };
  const preview = await api
    .post('/api/sync/v1/bind/preview')
    .set(auth(deviceToken))
    .send({
      binding_session_id: bindingSessionId,
      preview_token: previewToken,
      manifest_hash: manifestHash,
      local_plans: { [planId]: registers },
    });
  expect(preview.status).toBe(200);
  const confirm = await api
    .post('/api/sync/v1/bind/confirm')
    .set(auth(deviceToken))
    .send({
      binding_session_id: bindingSessionId,
      preview_token: previewToken,
      manifest_hash: manifestHash,
      preview_hash: String(preview.body.preview_hash),
    });
  expect(confirm.status).toBe(200);
  return {
    deviceToken,
    libraryId: String(confirm.body.library_id),
    epoch: Number(confirm.body.epoch),
  };
}

async function inviteAndAccept(
  harness: Harness,
  planId: string,
  inviterToken: string,
  inviteeToken: string,
): Promise<string> {
  const api = harness.request();
  const invitation = await api
    .post(`/api/plans/${planId}/members/invitations`)
    .set(auth(inviterToken))
    .send({ role: 'participant', max_uses: 1 });
  expect(invitation.status).toBe(201);
  const accepted = await api
    .post(`/api/invitations/${String(invitation.body.token)}/accept`)
    .set(auth(inviteeToken))
    .send({});
  expect(accepted.status).toBe(200);
  return String(accepted.body.id);
}

async function auditActions(harness: Harness, prefix: string): Promise<string[]> {
  const rows = await harness.db.query<{ action: string }>(
    'SELECT action FROM audit_log WHERE action LIKE ? ORDER BY id ASC',
    [`${prefix}%`],
  );
  return rows.rows.map((row) => row.action);
}

describe('分享与计划生命周期', () => {
  it('已绑定共享计划：软删除撤销冻结分享但保留绑定/成员；恢复不自动重开分享；彻底删除前预检阻塞', async () => {
    const harness = await setup();
    const owner = await registerUser(harness, 'life-owner@example.com', 'password-123', '生命周期所有者');
    const member = await registerUser(harness, 'life-member@example.com', 'password-123', '协作成员');
    const { planId, ownerMemberId } = await createPlan(harness, owner.token, '已绑定共享生命周期');
    const bound = await bindPlan(harness, owner.token, planId, ownerMemberId, '已绑定共享生命周期');
    const memberId = await inviteAndAccept(harness, planId, owner.token, member.token);
    const api = harness.request();

    // 冻结分享显式创建：写审计且不改变同步绑定。
    const frozen = await api
      .post(`/api/plans/${planId}/share-links`)
      .set(auth(owner.token))
      .send({ mode: 'frozen' });
    expect(frozen.status, JSON.stringify(frozen.body)).toBe(201);
    const linkId = String(frozen.body.id);
    const token = String(frozen.body.token);
    expect((await api.get(`/api/public/plans/${token}`)).status).toBe(200);
    expect(await auditActions(harness, 'plan.share_link.create')).toHaveLength(1);

    // 取得基线后通过命令层软删除计划。
    const baseline1 = await api
      .get(`/api/plans/${planId}/sync-commands/baseline`)
      .set(auth(owner.token));
    expect(baseline1.status).toBe(200);
    const deleted = await api
      .post(`/api/plans/${planId}/sync-commands`)
      .set(auth(owner.token))
      .send({ command: 'plan.delete', base_revision_id: String(baseline1.body.revision) });
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    expect(deleted.body.deleted).toBe(true);
    expect(Number(deleted.body.revoked_share_links)).toBe(1);

    // 冻结分享立即撤销，公开访问失效；绑定与成员仍保留，未自动回退成在线专用。
    const gone = await api.get(`/api/public/plans/${token}`);
    expect(gone.status).toBe(410);
    expect(gone.body.error.code).toBe('LINK_REVOKED');
    const bindingRow = await harness.db.query<{ library_id: string }>(
      'SELECT library_id FROM plan_library_bindings WHERE plan_id = ?',
      [planId],
    );
    expect(bindingRow.rows[0]?.library_id).toBe(bound.libraryId);
    const memberRow = await harness.db.query<{ status: string }>(
      'SELECT status FROM plan_members WHERE plan_id = ? AND member_id = ?',
      [planId, memberId],
    );
    expect(memberRow.rows[0]?.status).toBe('active');
    expect(await auditActions(harness, 'plan.lifecycle.delete')).toHaveLength(1);

    // 命令层恢复：绑定/成员保持，撤销的分享链接不会自动恢复。
    const baseline2 = await api
      .get(`/api/plans/${planId}/sync-commands/baseline`)
      .set(auth(owner.token));
    expect(baseline2.status).toBe(200);
    const restored = await api
      .post(`/api/plans/${planId}/sync-commands`)
      .set(auth(owner.token))
      .send({ command: 'plan.restore', base_revision_id: String(baseline2.body.revision) });
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(restored.body.deleted).toBe(false);
    expect((await api.get(`/api/public/plans/${token}`)).status).toBe(410);
    const planRow = await harness.db.query<{ deleted_at: string | null }>(
      'SELECT deleted_at FROM plans WHERE id = ?',
      [planId],
    );
    expect(planRow.rows[0]?.deleted_at).toBeNull();
    expect(await auditActions(harness, 'plan.lifecycle.restore')).toHaveLength(1);

    // 真正撤销记录后再次撤销幂等，不重复写撤销审计。
    const revoke = await api.delete(`/api/plans/${planId}/share-links/${linkId}`).set(auth(owner.token));
    expect(revoke.status).toBe(204);
    const revokeAgain = await api.delete(`/api/plans/${planId}/share-links/${linkId}`).set(auth(owner.token));
    expect(revokeAgain.status).toBe(204);
    // 该链接已在软删除时自动撤销，显式撤销幂等且不重复写撤销审计。
    expect(await auditActions(harness, 'plan.share_link.revoke')).toHaveLength(0);

    // 引用预检：未处理草稿基线引用时彻底删除被拒绝并写失败审计。
    const now = new Date().toISOString();
    const expires = new Date(Date.now() + 86_400_000).toISOString();
    await harness.db.exec(
      `INSERT INTO drafts (id, plan_id, version_no, base_version_id, payload, issues, source_channel, status, created_by, created_at, expires_at, updated_at, writer_id)
       VALUES (?, ?, 1, 'itin_lifecycle_ref', '{}', '[]', 'import', 'pending', ?, ?, ?, ?, 'server')`,
      ['draft_lifecycle_blocker', planId, owner.userId, now, expires, now],
    );
    const blocked = await api
      .post(`/api/plans/${planId}/sync-commands/purge`)
      .set(auth(owner.token))
      .send({ confirm: true, confirm_plan_id: planId });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.details.reason).toBe('purge_references_unresolved');
    expect(Number(blocked.body.error.details.draft_baselines)).toBe(1);
    expect(
      (await harness.db.query('SELECT id FROM plans WHERE id = ?', [planId])).rows,
    ).toHaveLength(1);
    const failedAudit = await harness.db.query<{ result: string; reason: string }>(
      "SELECT result, reason FROM audit_log WHERE action = 'plan.purge' ORDER BY id DESC LIMIT 1",
    );
    expect(failedAudit.rows[0]).toEqual({ result: 'failed', reason: 'purge_references_unresolved' });

    // 解除草稿引用后统一在线 purge 路由委托库级清除并成功。
    await harness.db.exec('DELETE FROM drafts WHERE id = ?', ['draft_lifecycle_blocker']);
    const purged = await api
      .post(`/api/plans/${planId}/purge`)
      .set(auth(owner.token))
      .send({ confirm_plan_id: planId });
    expect(purged.status, JSON.stringify(purged.body)).toBe(200);
    expect(purged.body.purged).toBe(true);
    expect(String(purged.body.library_id)).toBe(bound.libraryId);
    expect(Number(purged.body.epoch)).toBeGreaterThan(bound.epoch);
    const purgeAudits = await harness.db.query<{ result: string; reason: string }>(
      "SELECT result, reason FROM audit_log WHERE action = 'plan.purge' ORDER BY created_at ASC",
    );
    expect(purgeAudits.rows).toContainEqual({ result: 'success', reason: 'owner_purge' });
  });

  it('未绑定在线共享计划：软删除撤销分享、恢复不重开；owner 二次确认彻底删除前需先撤销冻结分享', async () => {
    const harness = await setup();
    const owner = await registerUser(harness, 'online-owner@example.com', 'password-123', '在线所有者');
    const member = await registerUser(harness, 'online-member@example.com', 'password-123', '在线成员');
    const { planId } = await createPlan(harness, owner.token, '在线共享计划');
    const memberId = await inviteAndAccept(harness, planId, owner.token, member.token);
    const api = harness.request();

    const frozen = await api
      .post(`/api/plans/${planId}/share-links`)
      .set(auth(owner.token))
      .send({ mode: 'frozen' });
    expect(frozen.status, JSON.stringify(frozen.body)).toBe(201);
    const token = String(frozen.body.token);
    const linkId = String(frozen.body.id);

    // 非 owner 不能彻底删除。
    const forbidden = await api
      .post(`/api/plans/${planId}/purge`)
      .set(auth(member.token))
      .send({ confirm_plan_id: planId });
    expect(forbidden.status).toBe(403);

    // 软删除撤销冻结分享；计划进入回收站；成员仍保留，恢复后分享不自动重开。
    const deleted = await api.delete(`/api/plans/${planId}`).set(auth(owner.token));
    expect(deleted.status).toBe(204);
    expect((await api.get(`/api/public/plans/${token}`)).status).toBe(410);
    const restored = await api.post(`/api/plans/${planId}/restore`).set(auth(owner.token));
    expect(restored.status).toBe(200);
    expect(restored.body.deleted_at).toBeNull();
    expect((await api.get(`/api/public/plans/${token}`)).status).toBe(410);
    const stillMember = await harness.db.query<{ status: string }>(
      'SELECT status FROM plan_members WHERE plan_id = ? AND member_id = ?',
      [planId, memberId],
    );
    expect(stillMember.rows[0]?.status).toBe('active');

    // 再创建一条未撤销冻结分享：彻底删除被预检阻塞并写失败审计。
    const second = await api
      .post(`/api/plans/${planId}/share-links`)
      .set(auth(owner.token))
      .send({ mode: 'frozen' });
    expect(second.status).toBe(201);
    const secondId = String(second.body.id);
    const blocked = await api
      .post(`/api/plans/${planId}/purge`)
      .set(auth(owner.token))
      .send({ confirm_plan_id: planId });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.details.reason).toBe('purge_references_unresolved');
    expect(Number(blocked.body.error.details.frozen_share_links)).toBe(1);
    expect((await harness.db.query('SELECT id FROM plans WHERE id = ?', [planId])).rows).toHaveLength(1);

    // 显式撤销冻结分享后才允许彻底删除。
    const revoke = await api.delete(`/api/plans/${planId}/share-links/${secondId}`).set(auth(owner.token));
    expect(revoke.status).toBe(204);
    const confirmMismatch = await api
      .post(`/api/plans/${planId}/purge`)
      .set(auth(owner.token))
      .send({ confirm_plan_id: 'other_plan' });
    expect(confirmMismatch.status).toBe(400);
    const purged = await api
      .post(`/api/plans/${planId}/purge`)
      .set(auth(owner.token))
      .send({ confirm_plan_id: planId });
    expect(purged.status, JSON.stringify(purged.body)).toBe(200);
    expect(purged.body).toMatchObject({ plan_id: planId, purged: true, library_id: null });
    expect((await harness.db.query('SELECT id FROM plans WHERE id = ?', [planId])).rows).toHaveLength(0);
    expect(
      (await harness.db.query('SELECT id FROM share_links WHERE plan_id = ?', [planId])).rows,
    ).toHaveLength(0);
    expect(
      (await harness.db.query('SELECT member_id FROM plan_members WHERE plan_id = ?', [planId])).rows,
    ).toHaveLength(0);
    const audits = await auditActions(harness, 'plan.');
    expect(audits).toContain('plan.share_link.create');
    expect(audits).toContain('plan.share_link.revoke');
    expect(audits).toContain('plan.lifecycle.delete');
    expect(audits).toContain('plan.lifecycle.restore');
    expect(audits).toContain('plan.purge');
    void linkId;
  });
});
