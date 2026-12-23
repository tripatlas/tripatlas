/**
 * 账号自有计划自动进入个人同步库：
 * - 首次绑定准备将已有自有在线计划基线化入个人库，协作成员/公开分享/待接受邀请不再阻止入库或作废；
 * - 已有个人库的账号新建计划自动入库；无库账号保持普通线上计划。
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

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

describe('账号自有计划自动入库', () => {
  it('首次绑定自动纳入含协作与公开分享的计划，保留旧邀请并只向成员提供共享副本', async () => {
    const harness = await setup();
    const owner = await registerUser(harness, 'enroll-owner@example.com', 'password-123', '自动入库所有者');
    const member = await registerUser(harness, 'enroll-member@example.com', 'password-123', '自动入库成员');
    const guest = await registerUser(harness, 'enroll-guest@example.com', 'password-123', '待接受成员');
    const { planId } = await createPlan(harness, owner.token, '含协作与分享的计划');
    const api = harness.request();

    // 绑定前：已接受的协作成员、待接受邀请与未撤销公开分享。
    const invitation = await api
      .post(`/api/plans/${planId}/members/invitations`)
      .set(auth(owner.token))
      .send({ role: 'admin', max_uses: 1 });
    expect(invitation.status).toBe(201);
    const memberAccept = await api
      .post(`/api/invitations/${String(invitation.body['token'])}/accept`)
      .set(auth(member.token))
      .send({});
    expect(memberAccept.status).toBe(200);

    const pendingInvitation = await api
      .post(`/api/plans/${planId}/members/invitations`)
      .set(auth(owner.token))
      .send({ role: 'participant', max_uses: 1 });
    expect(pendingInvitation.status).toBe(201);
    const pendingToken = String(pendingInvitation.body['token']);
    const pendingBefore = await harness.db.query<{ expires_at: string }>(
      `SELECT expires_at FROM invitations
        WHERE plan_id = ? AND token_hash = (
          SELECT token_hash FROM invitations WHERE plan_id = ? ORDER BY created_at DESC LIMIT 1
        )`,
      [planId, planId],
    );
    const expiresBefore = String(pendingBefore.rows[0]?.expires_at ?? '');
    expect(expiresBefore.length).toBeGreaterThan(0);

    const share = await api
      .post(`/api/plans/${planId}/share-links`)
      .set(auth(owner.token))
      .send({ mode: 'frozen' });
    expect(share.status, JSON.stringify(share.body)).toBe(201);
    const shareToken = String(share.body['token']);

    const device = await api
      .post('/api/auth/device-credentials')
      .set(auth(owner.token))
      .send({ label: 'owner-device' });
    expect(device.status).toBe(201);
    const deviceToken = String(device.body['token']);

    const begin = await api
      .post('/api/sync/v1/bind/begin')
      .set(auth(deviceToken))
      .send({ manifest_hash: 'auto-enroll-manifest' });
    expect(begin.status).toBe(201);
    expect(Number(begin.body['library_seq'])).toBeGreaterThan(0);
    const bindingSessionId = String(begin.body['binding_session_id']);
    const previewToken = String(begin.body['preview_token']);

    const preview = await api
      .post('/api/sync/v1/bind/preview')
      .set(auth(deviceToken))
      .send({
        binding_session_id: bindingSessionId,
        preview_token: previewToken,
        manifest_hash: 'auto-enroll-manifest',
        local_plans: {},
      });
    expect(preview.status).toBe(200);
    expect(Number(preview.body['stats']['remoteOnlyPlans'])).toBe(1);

    const confirm = await api
      .post('/api/sync/v1/bind/confirm')
      .set(auth(deviceToken))
      .send({
        binding_session_id: bindingSessionId,
        preview_token: previewToken,
        manifest_hash: 'auto-enroll-manifest',
        preview_hash: String(preview.body['preview_hash']),
      });
    expect(confirm.status).toBe(200);
    expect(confirm.body['bound_plan_ids']).toContain(planId);

    // 计划已进入个人库且已有基线操作。
    const binding = await harness.db.query<{ library_id: string }>(
      'SELECT library_id FROM plan_library_bindings WHERE plan_id = ?',
      [planId],
    );
    expect(binding.rows[0]?.library_id).toBe(String(begin.body['library_id']));
    const baselineOps = await harness.db.query<{ count: number | string }>(
      'SELECT COUNT(*) AS count FROM sync_ops WHERE library_id = ? AND plan_id = ?',
      [String(begin.body['library_id']), planId],
    );
    expect(Number(baselineOps.rows[0]?.count ?? 0)).toBeGreaterThan(0);

    // 绑定不再作废旧邀请，公开分享保持有效。
    const pendingAfter = await harness.db.query<{ expires_at: string }>(
      `SELECT expires_at FROM invitations
        WHERE plan_id = ? AND token_hash = (
          SELECT token_hash FROM invitations WHERE plan_id = ? ORDER BY created_at DESC LIMIT 1
        )`,
      [planId, planId],
    );
    expect(String(pendingAfter.rows[0]?.expires_at ?? '')).toBe(expiresBefore);
    const publicShare = await api.get(`/api/public/plans/${shareToken}`);
    expect(publicShare.status).toBe(200);

    const guestAccept = await api
      .post(`/api/invitations/${pendingToken}/accept`)
      .set(auth(guest.token))
      .send({});
    expect(guestAccept.status).toBe(200);

    // 成员共享副本可见；所有者只走个人库，不出现在 /shared 列表。
    const guestDevice = await api
      .post('/api/auth/device-credentials')
      .set(auth(guest.token))
      .send({ label: 'guest-device' });
    expect(guestDevice.status).toBe(201);
    const guestShared = await api
      .get('/api/sync/v1/shared/plans')
      .set(auth(String(guestDevice.body['token'])));
    expect(guestShared.status).toBe(200);
    expect(
      (guestShared.body['plans'] as Array<Record<string, unknown>>).some((item) => item['plan_id'] === planId),
    ).toBe(true);
    const ownerShared = await api.get('/api/sync/v1/shared/plans').set(auth(deviceToken));
    expect(ownerShared.status).toBe(200);
    expect(ownerShared.body['plans']).toEqual([]);
    const planView = await api.get(`/api/plans/${planId}`).set(auth(owner.token));
    expect(planView.status).toBe(200);
    expect(planView.body['sync_bound']).toBe(true);
  });

  it('已有个人库账号新建计划自动入库，无库账号保持未绑定', async () => {
    const harness = await setup();
    const syncedOwner = await registerUser(harness, 'enroll-new@example.com', 'password-123', '已开库账号');
    const freshOwner = await registerUser(harness, 'enroll-fresh@example.com', 'password-123', '未开库账号');
    const api = harness.request();

    const first = await createPlan(harness, syncedOwner.token, '开库计划');
    const device = await api
      .post('/api/auth/device-credentials')
      .set(auth(syncedOwner.token))
      .send({ label: 'synced-device' });
    expect(device.status).toBe(201);
    const deviceToken = String(device.body['token']);
    const begin = await api
      .post('/api/sync/v1/bind/begin')
      .set(auth(deviceToken))
      .send({ manifest_hash: 'new-plan-manifest' });
    expect(begin.status).toBe(201);
    const started = await api
      .post('/api/sync/v1/bind/preview')
      .set(auth(deviceToken))
      .send({
        binding_session_id: String(begin.body['binding_session_id']),
        preview_token: String(begin.body['preview_token']),
        manifest_hash: 'new-plan-manifest',
        local_plans: {},
      });
    expect(started.status).toBe(200);
    const confirmed = await api
      .post('/api/sync/v1/bind/confirm')
      .set(auth(deviceToken))
      .send({
        binding_session_id: String(begin.body['binding_session_id']),
        preview_token: String(begin.body['preview_token']),
        manifest_hash: 'new-plan-manifest',
        preview_hash: String(started.body['preview_hash']),
      });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body['bound_plan_ids']).toContain(first.planId);

    const created = await api
      .post('/api/plans')
      .set(auth(syncedOwner.token))
      .send({ name: '绑定后新建计划', destinations: ['成都'], headcount: 2 });
    expect(created.status).toBe(201);
    expect(created.body['sync_bound']).toBe(true);
    const newPlanId = String(created.body['id']);
    const newBinding = await harness.db.query<{ count: number | string }>(
      'SELECT COUNT(*) AS count FROM plan_library_bindings WHERE plan_id = ?',
      [newPlanId],
    );
    expect(Number(newBinding.rows[0]?.count ?? 0)).toBe(1);
    const newOps = await harness.db.query<{ count: number | string }>(
      'SELECT COUNT(*) AS count FROM sync_ops WHERE plan_id = ? AND op_type = ?',
      [newPlanId, 'baseline'],
    );
    expect(Number(newOps.rows[0]?.count ?? 0)).toBeGreaterThan(0);

    const freshPlan = await api
      .post('/api/plans')
      .set(auth(freshOwner.token))
      .send({ name: '无库账号计划', destinations: ['西安'], headcount: 1 });
    expect(freshPlan.status).toBe(201);
    expect(freshPlan.body['sync_bound']).toBe(false);
    const freshBinding = await harness.db.query<{ count: number | string }>(
      'SELECT COUNT(*) AS count FROM plan_library_bindings WHERE plan_id = ?',
      [String(freshPlan.body['id'])],
    );
    expect(Number(freshBinding.rows[0]?.count ?? 0)).toBe(0);
  });
});
