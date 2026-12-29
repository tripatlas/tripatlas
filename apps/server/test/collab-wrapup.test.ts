/**
 * 多人协作收尾：账号成员链接解绑、主动退出、多设备共享副本鉴权与角色降级拒绝。
 */
import { authorOp, SYNC_MERGE_RULES_VERSION, SYNC_PROTOCOL_VERSION, type SyncOp } from '@tripatlas/sync';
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
    .send({ label: '协作所有者设备' });
  expect(issued.status).toBe(201);
  const deviceToken = String(issued.body.token);
  const manifestHash = `manifest-collab-${planId}`;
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
    [`member/${ownerMemberId}/profile`]: { displayName: '协作所有者', seq: 0 },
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

async function issueDevice(harness: Harness, token: string, label: string): Promise<string> {
  const issued = await harness
    .request()
    .post('/api/auth/device-credentials')
    .set(auth(token))
    .send({ label });
  expect(issued.status).toBe(201);
  return String(issued.body.token);
}

async function inviteAndAccept(
  harness: Harness,
  planId: string,
  inviterToken: string,
  inviteeToken: string,
  role: 'admin' | 'participant',
): Promise<string> {
  const api = harness.request();
  const invitation = await api
    .post(`/api/plans/${planId}/members/invitations`)
    .set(auth(inviterToken))
    .send({ role, max_uses: 1 });
  expect(invitation.status).toBe(201);
  const accepted = await api
    .post(`/api/invitations/${String(invitation.body.token)}/accept`)
    .set(auth(inviteeToken))
    .send({});
  expect(accepted.status).toBe(200);
  return String(accepted.body.id);
}

describe('多人协作收尾', () => {
  it('未绑定计划：成员解绑账号链接、主动退出（含未结清余额二次确认）与 owner 保护', async () => {
    const harness = await setup();
    const owner = await registerUser(harness, 'wrap-owner@example.com', 'password-123', '所有者');
    const member = await registerUser(harness, 'wrap-member@example.com', 'password-123', '成员');
    const admin = await registerUser(harness, 'wrap-admin@example.com', 'password-123', '管理员');
    const { planId, ownerMemberId } = await createPlan(harness, owner.token, '协作收尾计划');
    const api = harness.request();

    const memberId = await inviteAndAccept(harness, planId, owner.token, member.token, 'participant');
    const adminId = await inviteAndAccept(harness, planId, owner.token, admin.token, 'admin');

    // owner 不能退出，owner 成员不能解绑账号。
    const ownerLeave = await api.post(`/api/plans/${planId}/leave`).set(auth(owner.token)).send({});
    expect(ownerLeave.status).toBe(409);
    expect(ownerLeave.body.error.details.reason).toBe('owner_must_transfer');
    const ownerUnlink = await api
      .post(`/api/plans/${planId}/members/${ownerMemberId}/unlink`)
      .set(auth(owner.token));
    expect(ownerUnlink.status).toBe(403);
    expect(ownerUnlink.body.error.details.reason).toBe('cannot_unlink_owner');

    // 管理员解绑成员账号链接：成员保留为匿名 active 成员，账号立即失去访问权限。
    const unlink = await api
      .post(`/api/plans/${planId}/members/${memberId}/unlink`)
      .set(auth(owner.token));
    expect(unlink.status).toBe(200);
    expect(unlink.body.is_anonymous).toBe(true);
    expect(unlink.body.status).toBe('active');
    const unlinkedRow = await harness.db.query<{ user_id: string | null; status: string }>(
      `SELECT a.user_id, m.status FROM plan_members m
         JOIN plan_member_accounts a ON a.plan_id = m.plan_id AND a.member_id = m.member_id
        WHERE m.plan_id = ? AND m.member_id = ?`,
      [planId, memberId],
    );
    expect(unlinkedRow.rows[0]?.user_id).toBeNull();
    expect(unlinkedRow.rows[0]?.status).toBe('active');
    const memberListAfter = await api.get(`/api/plans/${planId}/members`).set(auth(member.token));
    expect(memberListAfter.status).toBe(403);

    // 未结清余额退出需 confirm=true。
    const expense = await api
      .post(`/api/plans/${planId}/expenses`)
      .set(auth(owner.token))
      .send({
        occurred_on: '2027-03-01',
        category: '住宿',
        payment_method: '微信',
        payer_id: ownerMemberId,
        amount: 12000,
        unit_basis: 'per_group',
        split_mode: 'equal',
        participants: [ownerMemberId, adminId],
        note: '未结清测试',
      });
    expect(expense.status).toBe(201);
    const blockedLeave = await api.post(`/api/plans/${planId}/leave`).set(auth(admin.token)).send({});
    expect(blockedLeave.status).toBe(409);
    expect(blockedLeave.body.error.code).toBe('MEMBER_UNSETTLED_BALANCE');
    const leave = await api
      .post(`/api/plans/${planId}/leave`)
      .set(auth(admin.token))
      .send({ confirm: true });
    expect(leave.status).toBe(204);
    const leftRow = await harness.db.query<{ status: string }>(
      `SELECT m.status FROM plan_members m
         JOIN plan_member_accounts a ON a.plan_id = m.plan_id AND a.member_id = m.member_id
        WHERE m.plan_id = ? AND m.member_id = ?`,
      [planId, adminId],
    );
    expect(leftRow.rows[0]?.status).toBe('left');
    const adminLink = await harness.db.query<{ user_id: string | null }>(
      'SELECT user_id FROM plan_member_accounts WHERE plan_id = ? AND member_id = ?',
      [planId, adminId],
    );
    expect(adminLink.rows[0]?.user_id).toBeNull();
    const me = await api.get('/api/me').set(auth(admin.token));
    expect(me.status).toBe(200);
    expect(
      (me.body.memberships as Array<{ plan_id: string }>).some((item) => item.plan_id === planId),
    ).toBe(false);

    const actions = await harness.db.query<{ action: string }>(
      "SELECT action FROM audit_log WHERE action IN ('plan.member.unlink', 'plan.member.leave') ORDER BY action",
    );
    expect(new Set(actions.rows.map((row) => row.action))).toEqual(
      new Set(['plan.member.unlink', 'plan.member.leave']),
    );
  });

  it.each([
    { balanced: false, complete: true, reason: 'settlement_unbalanced', message: '账单金额未对平' },
    { balanced: true, complete: false, reason: 'settlement_incomplete', message: '结算数据不完整' },
  ])('本人净额为 0 但 $reason：退出须确认并审计', async ({ balanced, complete, reason, message }) => {
    const harness = await setup();
    const owner = await registerUser(harness, 'leave-owner@example.com', 'password-123', '所有者');
    const member = await registerUser(harness, 'leave-member@example.com', 'password-123', '参与成员');
    const { planId, ownerMemberId } = await createPlan(harness, owner.token, reason);
    const memberId = await inviteAndAccept(harness, planId, owner.token, member.token, 'participant');
    const api = harness.request();
    const expense = await api.post(`/api/plans/${planId}/expenses`).set(auth(owner.token)).send({
      occurred_on: '2027-03-01', category: '住宿', payment_method: '微信', payer_id: ownerMemberId,
      amount: 10000, unit_basis: 'per_group', split_mode: 'equal', participants: [ownerMemberId],
    });
    expect(expense.status).toBe(201);
    if (complete) {
      await harness.db.exec('UPDATE expenses SET shares_json = ? WHERE plan_id = ? AND id = ?', [
        JSON.stringify({ [ownerMemberId]: 8000 }), planId, expense.body.id,
      ]);
    } else {
      await harness.db.exec('UPDATE expenses SET sync_conflict = 1 WHERE plan_id = ? AND id = ?', [planId, expense.body.id]);
    }

    const path = `/api/plans/${planId}/leave`;
    const blocked = await api.post(path).set(auth(member.token)).send({ confirm: false });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('MEMBER_UNSETTLED_BALANCE');
    expect(blocked.body.error.details).toEqual({
      member_id: memberId, display_name: '参与成员', balanced, complete, reason,
    });
    expect(blocked.body.error.message).toContain(message);
    expect(blocked.body.error.message).toContain('请二次确认');
    expect((await api.get(`/api/plans/${planId}/members`).set(auth(member.token))).status).toBe(200);

    expect((await api.post(path).set(auth(member.token)).send({ confirm: true })).status).toBe(204);
    expect((await api.get(`/api/plans/${planId}/members`).set(auth(member.token))).status).toBe(403);
    const { rows } = await harness.db.query<{ reason: string; before_snapshot: string; after_snapshot: string }>(
      "SELECT reason, before_snapshot, after_snapshot FROM audit_log WHERE action = 'plan.member.leave' AND target_id = ?",
      [memberId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.reason).toContain(message);
    expect(rows[0]!.reason).toContain('已二次确认退出');
    expect(JSON.parse(rows[0]!.before_snapshot)).toEqual({
      role: 'participant', display_name: '参与成员', settlement: { balanced, complete, reason },
    });
    expect(JSON.parse(rows[0]!.after_snapshot)).toEqual({
      status: 'left', account_linked: false, untrusted_settlement_confirmed: true,
    });
  });

  it('已绑定计划多设备：角色降级即时生效、越权操作被拒绝；退出/解绑走命令层并撤销所有设备共享访问', async () => {
    const harness = await setup();
    const owner = await registerUser(harness, 'bound-owner@example.com', 'password-123', '绑定所有者');
    const collab = await registerUser(harness, 'bound-collab@example.com', 'password-123', '协作成员');
    const { planId, ownerMemberId } = await createPlan(harness, owner.token, '多设备协作计划');
    const api = harness.request();
    const bound = await bindPlan(harness, owner.token, planId, ownerMemberId, '多设备协作计划');

    const collabMemberId = await inviteAndAccept(harness, planId, owner.token, collab.token, 'admin');
    const collabDeviceA = await issueDevice(harness, collab.token, '成员设备 A');
    const collabDeviceB = await issueDevice(harness, collab.token, '成员设备 B');
    const ownerDevice = await issueDevice(harness, owner.token, '所有者设备');

    // 两台成员设备与所有者设备都可以发现共享计划。
    for (const device of [collabDeviceA, collabDeviceB]) {
      const discovered = await api.get('/api/sync/v1/shared/plans').set(auth(device));
      expect(discovered.status).toBe(200);
      const row = (discovered.body.plans as Array<Record<string, unknown>>).find(
        (item) => item.plan_id === planId,
      );
      expect(row?.role).toBe('admin');
    }

    // 所有者降级成员角色：多设备发现立即返回最新角色。
    const demoted = await api
      .patch(`/api/plans/${planId}/members/${collabMemberId}`)
      .set(auth(owner.token))
      .send({ role: 'participant' });
    expect(demoted.status).toBe(200);
    for (const device of [collabDeviceA, collabDeviceB]) {
      const discovered = await api.get('/api/sync/v1/shared/plans').set(auth(device));
      const row = (discovered.body.plans as Array<Record<string, unknown>>).find(
        (item) => item.plan_id === planId,
      );
      expect(row?.role).toBe('participant');
    }

    // 角色降级后，旧的高权限离线操作在共享同步入口按最新成员身份拒绝。
    const snapshotRes = await api
      .get(`/api/sync/v1/shared/plans/${planId}/snapshot`)
      .set(auth(collabDeviceA));
    expect(snapshotRes.status).toBe(200);
    const snapshot = snapshotRes.body.snapshot as {
      knowledge: { frontier: Record<string, number>; sparse: Array<{ replicaId: string; replicaSeq: number }> };
      maxLamport: number;
    };
    const escalationOp: SyncOp = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: bound.libraryId,
      planId,
      replicaId: 'collab-device-a',
      replicaSeq: 1,
      actorMemberId: collabMemberId,
      writes: [{ register: 'member/fake_member/role', value: 'owner' }],
      knowledge: snapshot.knowledge,
      maxLamport: snapshot.maxLamport,
    });
    const pushDenied = await api
      .post(`/api/sync/v1/shared/plans/${planId}/ops`)
      .set(auth(collabDeviceA))
      .send({ ops: [escalationOp] });
    expect(pushDenied.status).toBe(200);
    const result = (pushDenied.body.results as Array<Record<string, unknown>>)[0]!;
    expect(result.status).toBe('rejected_permanent');
    expect(result.code).toBe('FORBIDDEN');

    // 成员主动退出：经 member.leave 命令写入、解绑链接；所有设备发现与快照访问都被拒绝。
    const leave = await api.post(`/api/plans/${planId}/leave`).set(auth(collab.token)).send({});
    expect(leave.status).toBe(204);
    const leaveOp = await harness.db.query<{ op_type: string; actor_member_id: string }>(
      "SELECT op_type, actor_member_id FROM sync_ops WHERE plan_id = ? AND op_type = 'member.leave' ORDER BY library_seq DESC LIMIT 1",
      [planId],
    );
    expect(leaveOp.rows[0]?.op_type).toBe('member.leave');
    expect(leaveOp.rows[0]?.actor_member_id).toBe(collabMemberId);
    const liveLink = await harness.db.query<{ user_id: string | null }>(
      'SELECT user_id FROM plan_member_accounts WHERE plan_id = ? AND member_id = ?',
      [planId, collabMemberId],
    );
    expect(liveLink.rows[0]?.user_id).toBeNull();
    for (const device of [collabDeviceA, collabDeviceB]) {
      const discovered = await api.get('/api/sync/v1/shared/plans').set(auth(device));
      expect(
        (discovered.body.plans as Array<Record<string, unknown>>).some(
          (item) => item.plan_id === planId,
        ),
      ).toBe(false);
      const snapshot = await api
        .get(`/api/sync/v1/shared/plans/${planId}/snapshot`)
        .set(auth(device));
      expect(snapshot.status).toBe(403);
      expect(snapshot.body.error.details.reason).toBe('shared_plan_not_member');
    }
    // 所有者走个人同步库，不能通过共享副本端点访问自己的计划。
    const ownerSnapshot = await api
      .get(`/api/sync/v1/shared/plans/${planId}/snapshot`)
      .set(auth(ownerDevice));
    expect(ownerSnapshot.status).toBe(403);
    expect(ownerSnapshot.body.error.details.reason).toBe('shared_plan_not_member');

    // 再邀请一名成员，所有者解绑其账号链接：成员仍 active 但立即失去共享访问。
    const second = await registerUser(harness, 'bound-second@example.com', 'password-123', '第二成员');
    const secondMemberId = await inviteAndAccept(harness, planId, owner.token, second.token, 'participant');
    const secondDevice = await issueDevice(harness, second.token, '第二成员设备');
    const beforeUnlink = await api.get('/api/sync/v1/shared/plans').set(auth(secondDevice));
    expect(
      (beforeUnlink.body.plans as Array<Record<string, unknown>>).some(
        (item) => item.plan_id === planId,
      ),
    ).toBe(true);
    const unlink = await api
      .post(`/api/plans/${planId}/members/${secondMemberId}/unlink`)
      .set(auth(owner.token));
    expect(unlink.status).toBe(200);
    expect(unlink.body.is_anonymous).toBe(true);
    const afterUnlink = await api
      .get(`/api/sync/v1/shared/plans/${planId}/snapshot`)
      .set(auth(secondDevice));
    expect(afterUnlink.status).toBe(403);
    expect(afterUnlink.body.error.details.reason).toBe('shared_plan_not_member');
    const unlinkOp = await harness.db.query<{ op_type: string }>(
      "SELECT op_type FROM sync_ops WHERE plan_id = ? AND op_type = 'member.unlink' ORDER BY library_seq DESC LIMIT 1",
      [planId],
    );
    expect(unlinkOp.rows[0]?.op_type).toBe('member.unlink');
    const audits = await harness.db.query<{ action: string }>(
      "SELECT DISTINCT action FROM audit_log WHERE action IN ('plan.member.leave', 'plan.member.unlink', 'plan.command.apply')",
    );
    expect(new Set(audits.rows.map((row) => row.action))).toEqual(
      new Set(['plan.member.leave', 'plan.member.unlink', 'plan.command.apply']),
    );
  });
});
