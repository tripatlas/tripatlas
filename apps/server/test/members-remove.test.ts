/**
 * 移除成员：未结清余额强提示 + 二次确认。
 * ---------------------------------------------------------------
 * 验收口径：
 * - 目标成员有未结清余额时，无 `?confirm` 的 DELETE → 409 `MEMBER_UNSETTLED_BALANCE`，成员仍 active；
 * - 带 `?confirm=true` → 204，成员不再出现在活跃成员列表；
 * - 成员余额为 0 时无 confirm → 204（保持既有行为）；
 * - 审计写 `plan.member.remove`，并带上余额摘要与 reason。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';

describe('移除成员（未结清余额二次确认）', () => {
  let harness: Harness;
  let ownerToken: string;
  let memberToken: string;

  beforeAll(async () => {
    harness = await createHarness();
    const owner = await registerUser(harness, 'remove-owner@example.com', 'password-123', '拥有者');
    ownerToken = owner.token;
    const member = await registerUser(harness, 'remove-member@example.com', 'password-123', '同行成员');
    memberToken = member.token;
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  /** 建计划并邀请一位参与者加入。 */
  async function planWithParticipant(name: string, displayName = '参与人'): Promise<{
    planId: string;
    ownerMemberId: string;
    memberId: string;
  }> {
    const plan = await createPlan(harness, ownerToken, name);
    const invitation = await harness
      .request()
      .post(`/api/plans/${plan.planId}/members/invitations`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ role: 'participant' });
    expect(invitation.status).toBe(201);
    const accepted = await harness
      .request()
      .post(`/api/invitations/${String(invitation.body['token'])}/accept`)
      .set('Authorization', `Bearer ${memberToken}`)
      .send({ display_name: displayName });
    expect(accepted.status).toBe(200);
    return {
      planId: plan.planId,
      ownerMemberId: plan.ownerMemberId,
      memberId: String(accepted.body['id']),
    };
  }

  /** 读活跃成员列表。 */
  async function listMembers(planId: string): Promise<Array<{ id: string; status: string }>> {
    const response = await harness
      .request()
      .get(`/api/plans/${planId}/members`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(response.status).toBe(200);
    return response.body as Array<{ id: string; status: string }>;
  }

  it('有未结清余额：无 confirm → 409 且成员仍 active；带 confirm → 204 且写入审计', async () => {
    const { planId, ownerMemberId, memberId } = await planWithParticipant('未结清移除');

    const created = await harness
      .request()
      .post(`/api/plans/${planId}/expenses`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        occurred_on: '2027-02-01',
        category: '住宿',
        payment_method: '微信',
        payer_id: ownerMemberId,
        amount: 10000,
        unit_basis: 'per_group',
        split_mode: 'equal',
        participants: [ownerMemberId, memberId],
      });
    expect(created.status).toBe(201);

    const blocked = await harness
      .request()
      .delete(`/api/plans/${planId}/members/${memberId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(blocked.status).toBe(409);
    const error = (blocked.body as { error: { code: string; details: Record<string, unknown>; message: string } }).error;
    expect(error.code).toBe('MEMBER_UNSETTLED_BALANCE');
    expect(error.details['member_id']).toBe(memberId);
    expect(error.details['net']).toBe(-5000);
    expect(error.details['to_pay']).toBe(5000);
    expect(error.details['to_receive']).toBe(0);
    expect(error.message).toContain('未结清');

    const stillActive = await listMembers(planId);
    expect(stillActive.some((item) => item.id === memberId && item.status === 'active')).toBe(true);

    const confirmed = await harness
      .request()
      .delete(`/api/plans/${planId}/members/${memberId}?confirm=true`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(confirmed.status).toBe(204);

    const after = await listMembers(planId);
    expect(after.some((item) => item.id === memberId)).toBe(false);

    const { rows } = await harness.db.query<{
      reason: string | null;
      before_snapshot: string | null;
    }>(
      "SELECT reason, before_snapshot FROM audit_log WHERE action = 'plan.member.remove' AND target_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
      [memberId],
    );
    expect(rows[0]).toBeDefined();
    expect(rows[0]?.reason).toBe('成员尚有未结清余额，已二次确认移除');
    const snapshot = JSON.parse(rows[0]?.before_snapshot ?? '{}') as {
      balance?: { net?: number; to_pay?: number; to_receive?: number };
    };
    expect(snapshot.balance).toEqual({ net: -5000, to_pay: 5000, to_receive: 0 });
  });

  it('余额为 0：无 confirm 直接 204', async () => {
    const { planId, memberId } = await planWithParticipant('零余额移除');

    const response = await harness
      .request()
      .delete(`/api/plans/${planId}/members/${memberId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(response.status).toBe(204);

    const after = await listMembers(planId);
    expect(after.some((item) => item.id === memberId)).toBe(false);
  });

  it.each([
    { balanced: false, complete: true, reason: 'settlement_unbalanced', message: '账单金额未对平' },
    { balanced: true, complete: false, reason: 'settlement_incomplete', message: '结算数据不完整' },
  ])('目标净额为 0 但 $reason：移除须确认并审计', async ({ balanced, complete, reason, message }) => {
    const { planId, ownerMemberId, memberId } = await planWithParticipant(reason);
    const api = harness.request();
    const expense = await api.post(`/api/plans/${planId}/expenses`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        occurred_on: '2027-02-01', category: '住宿', payment_method: '微信', payer_id: ownerMemberId,
        amount: 10000, unit_basis: 'per_group', split_mode: 'equal', participants: [ownerMemberId],
      });
    expect(expense.status).toBe(201);
    if (complete) {
      await harness.db.exec('UPDATE expenses SET shares_json = ? WHERE plan_id = ? AND id = ?', [
        JSON.stringify({ [ownerMemberId]: 8000 }), planId, expense.body.id,
      ]);
    } else {
      await harness.db.exec('UPDATE expenses SET sync_conflict = 1, deleted_at = ? WHERE plan_id = ? AND id = ?', [
        '2027-02-02T00:00:00.000Z', planId, expense.body.id,
      ]);
    }

    const path = `/api/plans/${planId}/members/${memberId}`;
    const blocked = await api.delete(path).set('Authorization', `Bearer ${ownerToken}`);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('MEMBER_UNSETTLED_BALANCE');
    expect(blocked.body.error.details).toEqual({ member_id: memberId, display_name: '参与人', balanced, complete, reason });
    expect(blocked.body.error.message).toContain(message);
    expect(blocked.body.error.message).toContain('请二次确认');
    expect(await listMembers(planId)).toContainEqual(expect.objectContaining({ id: memberId, status: 'active' }));

    const confirmed = await api.delete(`${path}?confirm=true`).set('Authorization', `Bearer ${ownerToken}`);
    expect(confirmed.status).toBe(204);
    expect((await listMembers(planId)).some((item) => item.id === memberId)).toBe(false);
    const { rows } = await harness.db.query<{ reason: string; before_snapshot: string; after_snapshot: string }>(
      "SELECT reason, before_snapshot, after_snapshot FROM audit_log WHERE action = 'plan.member.remove' AND target_id = ?",
      [memberId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.reason).toContain(message);
    expect(rows[0]!.reason).toContain('已二次确认移除');
    expect(JSON.parse(rows[0]!.before_snapshot)).toEqual({
      role: 'participant', display_name: '参与人', settlement: { balanced, complete, reason },
    });
    expect(JSON.parse(rows[0]!.after_snapshot)).toEqual({ status: 'left', untrusted_settlement_confirmed: true });
  });
});
