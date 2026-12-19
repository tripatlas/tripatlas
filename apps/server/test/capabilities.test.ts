/**
 * 服务端能力清单与设备凭证兑换账号会话。
 *
 * - `/api/capabilities` 接受账号会话或设备凭证；未绑定本地空间不应依赖该接口。
 * - 计划级能力来自核心权限矩阵，服务端只下发成员角色对应的能力集合。
 * - 设备凭证不能直接调用旧 Web 会话接口，必须先通过 `/api/auth/device-session` 显式兑换。
 */
import { afterEach, describe, expect, it } from 'vitest';

import { createCapabilityProfile } from '@tripatlas/core';
import { capabilitiesOf } from '../src/lib/capabilities.js';
import {
  createHarness,
  createPlan,
  promoteToSuperAdmin,
  registerUser,
  type Harness,
} from './helpers/harness.js';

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

async function issueDevice(harness: Harness, sessionToken: string, label = '手机'): Promise<{ id: string; token: string }> {
  const response = await harness
    .request()
    .post('/api/auth/device-credentials')
    .set('Authorization', `Bearer ${sessionToken}`)
    .send({ label });
  expect(response.status).toBe(201);
  return { id: String(response.body['credential']['id']), token: String(response.body['token']) };
}

describe('服务端能力清单与统一身份', () => {
  it('账号会话获取能力清单：开放能力、账号身份与按角色派生的计划能力', async () => {
    const harness = await setup();
    const owner = await registerUser(harness, 'owner@example.com', 'password-123', '计划拥有者');
    const participant = await registerUser(harness, 'guest@example.com', 'password-123', '同行成员');
    const { planId } = await createPlan(harness, owner.token, '能力清单测试');

    const invitation = await harness
      .request()
      .post(`/api/plans/${planId}/members/invitations`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ role: 'participant' });
    expect(invitation.status).toBe(201);
    const accepted = await harness
      .request()
      .post(`/api/invitations/${String(invitation.body['token'])}/accept`)
      .set('Authorization', `Bearer ${participant.token}`)
      .send({ display_name: '同行成员' });
    expect([200, 201]).toContain(accepted.status);

    const unauthorized = await harness.request().get('/api/capabilities');
    expect(unauthorized.status).toBe(401);

    const ownerManifest = await harness
      .request()
      .get('/api/capabilities')
      .set('Authorization', `Bearer ${owner.token}`);
    expect(ownerManifest.status).toBe(200);
    expect([...ownerManifest.body['features']].sort()).toEqual(
      [...createCapabilityProfile('cloud').features].sort(),
    );
    expect(ownerManifest.body['account']).toEqual({
      id: owner.userId,
      email: 'owner@example.com',
      display_name: '计划拥有者',
      platform_role: 'user',
    });
    const ownerGrant = (ownerManifest.body['plan_capabilities'] as Array<{ plan_id: string; role: string; capabilities: string[] }>).find(
      (grant) => grant.plan_id === planId,
    );
    expect(ownerGrant).toBeDefined();
    expect(ownerGrant?.role).toBe('owner');
    expect([...ownerGrant!.capabilities].sort()).toEqual([...capabilitiesOf('owner')].sort());

    const participantManifest = await harness
      .request()
      .get('/api/capabilities')
      .set('Authorization', `Bearer ${participant.token}`);
    expect(participantManifest.status).toBe(200);
    const participantGrant = (
      participantManifest.body['plan_capabilities'] as Array<{ plan_id: string; role: string; capabilities: string[] }>
    ).find((grant) => grant.plan_id === planId);
    expect(participantGrant?.role).toBe('participant');
    expect([...participantGrant!.capabilities].sort()).toEqual([...capabilitiesOf('participant')].sort());
    expect(participantGrant!.capabilities).not.toContain('plan:delete');
  });

  it('设备凭证可直接读取能力清单并显式兑换账号会话；普通会话不能兑换', async () => {
    const harness = await setup();
    const owner = await registerUser(harness, 'device@example.com');
    const { planId } = await createPlan(harness, owner.token);
    const device = await issueDevice(harness, owner.token);

    const manifest = await harness
      .request()
      .get('/api/capabilities')
      .set('Authorization', `Bearer ${device.token}`);
    expect(manifest.status).toBe(200);
    expect(manifest.body['account']['id']).toBe(owner.userId);
    expect(manifest.body['plan_capabilities'].some((grant: { plan_id: string }) => grant.plan_id === planId)).toBe(true);

    const rejected = await harness
      .request()
      .post('/api/auth/device-session')
      .set('Authorization', `Bearer ${owner.token}`);
    expect(rejected.status).toBe(401);

    const exchanged = await harness
      .request()
      .post('/api/auth/device-session')
      .set('Authorization', `Bearer ${device.token}`);
    expect(exchanged.status).toBe(200);
    const sessionToken = String(exchanged.body['token']);
    expect(sessionToken.startsWith('ttd_')).toBe(false);
    expect(exchanged.body['user']).toMatchObject({ id: owner.userId, email: 'device@example.com' });

    const me = await harness.request().get('/api/me').set('Authorization', `Bearer ${sessionToken}`);
    expect(me.status).toBe(200);
    expect(me.body['user']['id']).toBe(owner.userId);
  });

  it('撤销设备凭证后：能力清单与兑换会话均返回 DEVICE_REVOKED', async () => {
    const harness = await setup();
    const owner = await registerUser(harness, 'revoke@example.com');
    const device = await issueDevice(harness, owner.token);

    const revoke = await harness
      .request()
      .delete(`/api/me/device-credentials/${device.id}`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(revoke.status).toBe(204);

    const manifest = await harness
      .request()
      .get('/api/capabilities')
      .set('Authorization', `Bearer ${device.token}`);
    expect(manifest.status).toBe(403);
    expect(manifest.body['error']['code']).toBe('DEVICE_REVOKED');

    const exchanged = await harness
      .request()
      .post('/api/auth/device-session')
      .set('Authorization', `Bearer ${device.token}`);
    expect(exchanged.status).toBe(403);
    expect(exchanged.body['error']['code']).toBe('DEVICE_REVOKED');
  });

  it('平台角色随账号身份下发（超级管理员能力由账号平台角色决定）', async () => {
    const harness = await setup();
    const admin = await registerUser(harness, 'admin@example.com');
    await promoteToSuperAdmin(harness, admin.userId);
    const response = await harness
      .request()
      .get('/api/capabilities')
      .set('Authorization', `Bearer ${admin.token}`);
    expect(response.status).toBe(200);
    expect(response.body['account']['platform_role']).toBe('super_admin');
  });
});
