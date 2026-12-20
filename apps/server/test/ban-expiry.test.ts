/**
 * 临时封禁到期自动恢复：
 * 登录、会话鉴权（requireAuth）、设备鉴权（requireDeviceCredential）与 ai.txt Bearer
 * 在发现 banned_until 已到期时自动把账号恢复为 active 并同步落库；
 * 永久封禁（banned_until 为空）与未到期临时封禁仍然拒绝。
 */
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createLogger } from '../src/logger.js';
import { requireDeviceCredential } from '../src/middleware/deviceAuth.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { SessionRepository, UserRepository } from '../src/modules/auth/repository.js';
import { DeviceCredentialRepository } from '../src/modules/deviceCredentials/repository.js';
import { createHarness, createPlan, promoteToSuperAdmin, registerUser, type Harness } from './helpers/harness.js';

function buildProbe(harness: Harness): express.Express {
  const probe = express();
  const credentials = new DeviceCredentialRepository(harness.db);
  const users = new UserRepository(harness.db);
  probe.get('/probe', requireDeviceCredential({ users, credentials }), (req, res) => {
    res.status(200).json({ userId: req.user!.id, status: req.user!.status });
  });
  probe.use(errorHandler(createLogger({ level: 'error', format: 'json' })));
  return probe;
}

function minimalTripPayload(): Record<string, unknown> {
  return {
    contract_version: '2.0',
    renderer_version: '1.5',
    title: '封禁到期取材',
    meta: {
      travelers: 1,
      origin: '昆明',
      destinations: ['大理'],
      date_from: '2031-05-01',
      date_to: '2031-05-01',
      days: 1,
      nights: 0,
    },
    overview: { kpis: [], route: [], decisions: [] },
    stays: [],
    reminders: [],
    days: [],
    places: [],
    place_infos: {},
    ratings: {},
    meals: {},
    segments: [],
    transit_details: {},
    budget_items: [],
  };
}

describe('临时封禁到期自动恢复', () => {
  let harness: Harness;
  let adminToken: string;

  beforeAll(async () => {
    harness = await createHarness();
    const admin = await registerUser(harness, 'ban-admin@example.com', 'password-123', '封禁管理员');
    adminToken = admin.token;
    await promoteToSuperAdmin(harness, admin.userId);
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  const userState = async (userId: string): Promise<{ status: string; banned_until: string | null } | undefined> => {
    const { rows } = await harness.db.query<{ status: string; banned_until: string | null }>(
      'SELECT status, banned_until FROM users WHERE id = ?',
      [userId],
    );
    return rows[0];
  };

  it('登录：到期前 403，到期后自动恢复 active 并可登录', async () => {
    const target = await registerUser(harness, 'ban-login@example.com', 'password-123', '登录封禁');
    const future = new Date(Date.now() + 5 * 60_000).toISOString();
    const banned = await harness
      .request()
      .post(`/api/admin/users/${target.userId}/ban`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: '临时封禁', banned_until: future });
    expect(banned.status).toBe(200);

    const blocked = await harness
      .request()
      .post('/api/auth/login')
      .send({ email: 'ban-login@example.com', password: 'password-123' });
    expect(blocked.status).toBe(403);

    const past = new Date(Date.now() - 60_000).toISOString();
    await harness.db.exec('UPDATE users SET banned_until = ? WHERE id = ?', [past, target.userId]);
    const recovered = await harness
      .request()
      .post('/api/auth/login')
      .send({ email: 'ban-login@example.com', password: 'password-123' });
    expect(recovered.status).toBe(200);
    expect(recovered.body['user']['status']).toBe('active');
    expect(await userState(target.userId)).toMatchObject({ status: 'active', banned_until: null });
  });

  it('会话鉴权：到期封禁自动恢复并放行已有会话', async () => {
    const target = await registerUser(harness, 'ban-session@example.com', 'password-123', '会话封禁');
    const future = new Date(Date.now() + 5 * 60_000).toISOString();
    const past = new Date(Date.now() - 60_000).toISOString();
    await harness.db.exec(
      "UPDATE users SET status = 'banned', banned_until = ?, ban_reason = 'test' WHERE id = ?",
      [future, target.userId],
    );
    const blocked = await harness
      .request()
      .get('/api/me')
      .set('Authorization', `Bearer ${target.token}`);
    expect(blocked.status).toBe(403);

    await harness.db.exec('UPDATE users SET banned_until = ? WHERE id = ?', [past, target.userId]);
    const recovered = await harness
      .request()
      .get('/api/me')
      .set('Authorization', `Bearer ${target.token}`);
    expect(recovered.status).toBe(200);
    expect(recovered.body['user']['status']).toBe('active');
    expect(await userState(target.userId)).toMatchObject({ status: 'active', banned_until: null });
  });

  it('设备鉴权：到期封禁自动恢复 active', async () => {
    const target = await registerUser(harness, 'ban-device@example.com', 'password-123', '设备封禁');
    const issued = await harness
      .request()
      .post('/api/auth/device-credentials')
      .set('Authorization', `Bearer ${target.token}`)
      .send({ label: '封禁测试设备' });
    expect(issued.status).toBe(201);
    const deviceToken = String(issued.body['token']);
    const probe = buildProbe(harness);

    const future = new Date(Date.now() + 5 * 60_000).toISOString();
    const past = new Date(Date.now() - 60_000).toISOString();
    await harness.db.exec(
      "UPDATE users SET status = 'banned', banned_until = ?, ban_reason = 'test' WHERE id = ?",
      [future, target.userId],
    );
    const blocked = await request(probe).get('/probe').set('Authorization', `Bearer ${deviceToken}`);
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe('ACCOUNT_BANNED');

    await harness.db.exec('UPDATE users SET banned_until = ? WHERE id = ?', [past, target.userId]);
    const recovered = await request(probe).get('/probe').set('Authorization', `Bearer ${deviceToken}`);
    expect(recovered.status).toBe(200);
    expect(recovered.body.status).toBe('active');
    expect(await userState(target.userId)).toMatchObject({ status: 'active', banned_until: null });
  });

  it('ai.txt Bearer 鉴权：到期封禁自动恢复并可读取', async () => {
    const owner = await registerUser(harness, 'ban-ai@example.com', 'password-123', '取材封禁');
    const plan = await createPlan(harness, owner.token, '封禁取材计划');
    const version = await harness
      .request()
      .post(`/api/plans/${plan.planId}/itinerary/versions`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ payload: minimalTripPayload(), source: 'import' });
    expect(version.status).toBe(201);
    await harness
      .request()
      .post(`/api/plans/${plan.planId}/itinerary/versions/${String(version.body['id'])}/activate`)
      .set('Authorization', `Bearer ${owner.token}`);

    const past = new Date(Date.now() - 60_000).toISOString();
    await harness.db.exec(
      "UPDATE users SET status = 'banned', banned_until = ?, ban_reason = 'test' WHERE id = ?",
      [past, owner.userId],
    );
    const response = await harness
      .request()
      .get(`/plan/${plan.planId}/ai.txt`)
      .set('Authorization', `Bearer ${owner.token}`);
    expect(response.status).toBe(200);
    expect(response.text).toContain('# 行程：封禁到期取材');
    expect(await userState(owner.userId)).toMatchObject({ status: 'active', banned_until: null });
  });

  it('永久封禁不会自动恢复', async () => {
    const target = await registerUser(harness, 'ban-permanent@example.com', 'password-123', '永久封禁');
    await harness.db.exec(
      "UPDATE users SET status = 'banned', banned_until = NULL, ban_reason = 'permanent' WHERE id = ?",
      [target.userId],
    );
    const blocked = await harness
      .request()
      .get('/api/me')
      .set('Authorization', `Bearer ${target.token}`);
    expect(blocked.status).toBe(403);
    expect(await userState(target.userId)).toMatchObject({ status: 'banned', banned_until: null });
  });
});
