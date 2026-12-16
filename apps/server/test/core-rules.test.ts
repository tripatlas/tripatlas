/**
 * 服务端接入共享核心校验规则的契约测试：
 * - 计划日期区间 / 预算区间；
 * - 账单基础字段（支付方式、币种归一）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';

describe('服务端共享核心校验', () => {
  let harness: Harness;
  let token: string;
  let planId: string;
  let ownerMemberId: string;

  beforeAll(async () => {
    harness = await createHarness();
    const user = await registerUser(harness, 'core-rules@example.com', 'password-123', '规则用户');
    token = user.token;
    const plan = await createPlan(harness, token, '核心规则计划');
    planId = plan.planId;
    ownerMemberId = plan.ownerMemberId;
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  it('创建计划拒绝结束日期早于出发日期', async () => {
    const response = await harness
      .request()
      .post('/api/plans')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: '反向日期', start_date: '2031-05-07', end_date: '2031-05-01' });

    expect(response.status).toBe(400);
    expect(response.body['error']['code']).toBe('VALIDATION_FAILED');
    expect(response.body['error']['details']).toBeTruthy();
  });

  it('更新计划拒绝预算上限低于预算下限', async () => {
    const response = await harness
      .request()
      .patch(`/api/plans/${planId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ budget_low_cents: 300000, budget_high_cents: 100000 });

    expect(response.status).toBe(400);
    expect(response.body['error']['code']).toBe('VALIDATION_FAILED');
    expect(response.body['error']['details']).toBeTruthy();
  });

  it('创建账单复用核心基础校验并归一币种', async () => {
    const invalid = await harness
      .request()
      .post(`/api/plans/${planId}/expenses`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        occurred_on: '2031-05-01',
        category: '城际交通',
        payment_method: '未知方式',
        payer_id: ownerMemberId,
        amount: 100,
        unit_basis: 'per_group',
        split_mode: 'equal',
        participants: [ownerMemberId],
      });
    expect(invalid.status).toBe(400);
    expect(invalid.body['error']['code']).toBe('VALIDATION_FAILED');

    const created = await harness
      .request()
      .post(`/api/plans/${planId}/expenses`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        occurred_on: '2031-05-01',
        category: '城际交通',
        payment_method: '微信',
        payer_id: ownerMemberId,
        amount: 100,
        currency: 'cny',
        unit_basis: 'per_group',
        split_mode: 'equal',
        participants: [ownerMemberId],
      });
    expect(created.status).toBe(201);
    expect(created.body['currency']).toBe('CNY');
  });

  it('接受邀请复用核心成员称呼规则并拒绝超过 40 字的称呼', async () => {
    const invitation = await harness
      .request()
      .post(`/api/plans/${planId}/members/invitations`)
      .set('Authorization', `Bearer ${token}`)
      .send({ role: 'participant' });
    expect(invitation.status).toBe(201);
    const inviteToken = String(invitation.body['token']);

    const invitee = await registerUser(harness, 'invitee-core@example.com', 'password-123', '受邀用户');
    const tooLong = await harness
      .request()
      .post(`/api/invitations/${inviteToken}/accept`)
      .set('Authorization', `Bearer ${invitee.token}`)
      .send({ display_name: '字'.repeat(41) });
    expect(tooLong.status).toBe(400);
    expect(tooLong.body['error']['code']).toBe('VALIDATION_FAILED');
    expect(String(tooLong.body['error']['message'])).toContain('成员称呼不能超过 40 字');

    const accepted = await harness
      .request()
      .post(`/api/invitations/${inviteToken}/accept`)
      .set('Authorization', `Bearer ${invitee.token}`)
      .send({ display_name: `  ${'字'.repeat(40)}  ` });
    expect(accepted.status).toBe(200);
    expect(accepted.body['display_name']).toBe('字'.repeat(40));
  });
});
