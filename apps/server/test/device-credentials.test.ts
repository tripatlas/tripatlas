/**
 * 设备凭证：签发一次明文、仅存哈希、账号上限、轮换/撤销、封禁与重置口令联动吊销，
 * 以及设备凭证与 Web 会话令牌互不通用。
 */
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';

import { sha256 } from '../src/lib/crypto.js';
import { createLogger } from '../src/logger.js';
import { requireDeviceCredential } from '../src/middleware/deviceAuth.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { SessionRepository, UserRepository } from '../src/modules/auth/repository.js';
import { DeviceCredentialRepository } from '../src/modules/deviceCredentials/repository.js';
import { createHarness, promoteToSuperAdmin, registerUser, type Harness } from './helpers/harness.js';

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

async function issue(harness: Harness, sessionToken: string, label = '手机') {
  const response = await harness
    .request()
    .post('/api/auth/device-credentials')
    .set('Authorization', `Bearer ${sessionToken}`)
    .send({ label });
  return response;
}

function buildProbe(harness: Harness): express.Express {
  const probe = express();
  const credentials = new DeviceCredentialRepository(harness.db);
  const users = new UserRepository(harness.db);
  probe.get('/probe', requireDeviceCredential({ users, credentials }), (req, res) => {
    res.status(200).json({ userId: req.user!.id, credential: req.deviceCredential });
  });
  probe.use(errorHandler(createLogger({ level: 'error', format: 'json' })));
  return probe;
}

describe('设备凭证', () => {
  it('换取时明文只返回一次，服务端只存哈希；列表不泄露哈希与明文', async () => {
    const harness = await setup();
    const { token: sessionToken, userId } = await registerUser(harness, 'a@example.com');

    const issued = await issue(harness, sessionToken, '我的手机');
    expect(issued.status).toBe(201);
    const deviceToken = String(issued.body['token']);
    expect(deviceToken.startsWith('ttd_')).toBe(true);
    expect(issued.body['credential']).toMatchObject({
      label: '我的手机',
      revoked_at: null,
      rotated_from_id: null,
    });
    expect(issued.body['credential']['token_hash']).toBeUndefined();

    const rows = await harness.db.query<{ user_id: string; token_hash: string; token_hint: string }>(
      'SELECT user_id, token_hash, token_hint FROM device_credentials',
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]?.user_id).toBe(userId);
    expect(rows.rows[0]?.token_hash).toBe(sha256(deviceToken));
    expect(rows.rows[0]?.token_hash).not.toContain(deviceToken);

    const list = await harness
      .request()
      .get('/api/me/device-credentials')
      .set('Authorization', `Bearer ${sessionToken}`);
    expect(list.status).toBe(200);
    expect(list.body['items']).toHaveLength(1);
    const serialized = JSON.stringify(list.body);
    expect(serialized).not.toContain(deviceToken);
    expect(serialized).not.toContain(sha256(deviceToken));
  });

  it('Web 会话令牌不能通过设备凭证认证；设备凭证不能调用 Web 会话接口', async () => {
    const harness = await setup();
    const { token: sessionToken } = await registerUser(harness, 'a@example.com');
    const issued = await issue(harness, sessionToken);
    const deviceToken = String(issued.body['token']);
    const probe = buildProbe(harness);

    const byDevice = await request(probe).get('/probe').set('Authorization', `Bearer ${deviceToken}`);
    expect(byDevice.status).toBe(200);
    expect(byDevice.body['credential']).toMatchObject({ userId: byDevice.body['userId'], label: '手机' });

    const bySession = await request(probe).get('/probe').set('Authorization', `Bearer ${sessionToken}`);
    expect(bySession.status).toBe(401);
    expect(bySession.body['error']['code']).toBe('UNAUTHORIZED');

    const onWebApi = await harness
      .request()
      .get('/api/me/device-credentials')
      .set('Authorization', `Bearer ${deviceToken}`);
    expect(onWebApi.status).toBe(401);
    expect(onWebApi.body['error']['code']).toBe('UNAUTHORIZED');

    const unknown = await request(probe).get('/probe').set('Authorization', 'Bearer ttd_unknown');
    expect(unknown.status).toBe(401);
  });

  it('按账号限制有效设备凭证数量，达到上限返回 DEVICE_LIMIT_REACHED', async () => {
    const harness = await setup();
    const { token: sessionToken } = await registerUser(harness, 'a@example.com');
    for (let i = 0; i < harness.config.syncMaxDevicesPerAccount; i += 1) {
      const res = await issue(harness, sessionToken, `设备 ${i}`);
      expect(res.status).toBe(201);
    }
    const exceeded = await issue(harness, sessionToken, '超限设备');
    expect(exceeded.status).toBe(409);
    expect(exceeded.body['error']['code']).toBe('DEVICE_LIMIT_REACHED');
    expect(exceeded.body['error']['details']).toMatchObject({ limit: harness.config.syncMaxDevicesPerAccount });
  });

  it('撤销后旧凭证返回 403 DEVICE_REVOKED，重复撤销 404，不能撤销他人凭证', async () => {
    const harness = await setup();
    const alice = await registerUser(harness, 'alice@example.com');
    const bob = await registerUser(harness, 'bob@example.com');
    const aliceIssued = await issue(harness, alice.token);
    const credentialId = String(aliceIssued.body['credential']['id']);
    const probe = buildProbe(harness);

    const crossRevoke = await harness
      .request()
      .delete(`/api/me/device-credentials/${credentialId}`)
      .set('Authorization', `Bearer ${bob.token}`);
    expect(crossRevoke.status).toBe(404);

    const revoked = await harness
      .request()
      .delete(`/api/me/device-credentials/${credentialId}`)
      .set('Authorization', `Bearer ${alice.token}`);
    expect(revoked.status).toBe(204);

    const probeRes = await request(probe)
      .get('/probe')
      .set('Authorization', `Bearer ${String(aliceIssued.body['token'])}`);
    expect(probeRes.status).toBe(403);
    expect(probeRes.body['error']['code']).toBe('DEVICE_REVOKED');

    const again = await harness
      .request()
      .delete(`/api/me/device-credentials/${credentialId}`)
      .set('Authorization', `Bearer ${alice.token}`);
    expect(again.status).toBe(404);
  });

  it('轮换在同一事务内撤销旧凭证并签发新凭证，旧令牌随即失效', async () => {
    const harness = await setup();
    const { token: sessionToken } = await registerUser(harness, 'a@example.com');
    const first = await issue(harness, sessionToken, '平板');
    const oldId = String(first.body['credential']['id']);
    const oldToken = String(first.body['token']);

    const rotated = await harness
      .request()
      .post(`/api/me/device-credentials/${oldId}/rotate`)
      .set('Authorization', `Bearer ${sessionToken}`);
    expect(rotated.status).toBe(200);
    const newToken = String(rotated.body['token']);
    expect(newToken).not.toBe(oldToken);
    expect(rotated.body['credential']).toMatchObject({ label: '平板', rotated_from_id: oldId, revoked_at: null });
    expect(String(rotated.body['credential']['id'])).not.toBe(oldId);

    const oldRow = await harness.db.query<{ revoked_at: string | null; revoked_reason: string | null }>(
      'SELECT revoked_at, revoked_reason FROM device_credentials WHERE id = ?',
      [oldId],
    );
    expect(oldRow.rows[0]?.revoked_at).not.toBeNull();
    expect(oldRow.rows[0]?.revoked_reason).toBe('rotated');

    const probe = buildProbe(harness);
    const oldProbe = await request(probe).get('/probe').set('Authorization', `Bearer ${oldToken}`);
    expect(oldProbe.status).toBe(403);
    expect(oldProbe.body['error']['code']).toBe('DEVICE_REVOKED');
    const newProbe = await request(probe).get('/probe').set('Authorization', `Bearer ${newToken}`);
    expect(newProbe.status).toBe(200);

    const listed = await harness
      .request()
      .get('/api/me/device-credentials')
      .set('Authorization', `Bearer ${sessionToken}`);
    expect(listed.body['items']).toHaveLength(2);
  });

  it('Web 登出只撤销当前会话，不撤销其他会话与设备凭证', async () => {
    const harness = await setup();
    const { token: firstSession, userId } = await registerUser(harness, 'a@example.com');
    const secondSession = await harness.login('a@example.com', 'password-123');
    const issued = await issue(harness, firstSession);
    const deviceToken = String(issued.body['token']);

    const logout = await harness
      .request()
      .post('/api/auth/logout')
      .set('Authorization', `Bearer ${firstSession}`);
    expect(logout.status).toBe(204);

    const firstMe = await harness.request().get('/api/me').set('Authorization', `Bearer ${firstSession}`);
    expect(firstMe.status).toBe(401);
    const secondMe = await harness.request().get('/api/me').set('Authorization', `Bearer ${secondSession}`);
    expect(secondMe.status).toBe(200);
    expect(secondMe.body['user']['id']).toBe(userId);

    const probe = buildProbe(harness);
    const byDevice = await request(probe).get('/probe').set('Authorization', `Bearer ${deviceToken}`);
    expect(byDevice.status).toBe(200);
  });

  it('封禁与管理员重置口令都会吊销全部会话、设备凭证与 MCP 令牌', async () => {
    const harness = await setup();
    const admin = await registerUser(harness, 'admin@example.com');
    await promoteToSuperAdmin(harness, admin.userId);
    const victim = await registerUser(harness, 'victim@example.com');
    const victimSession2 = await harness.login('victim@example.com', 'password-123');
    const issued = await issue(harness, victim.token);
    const deviceToken = String(issued.body['token']);
    await harness.db.exec(
      `INSERT INTO user_mcp_tokens (id, user_id, token_hash, token_ciphertext, token_hint, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      ['mcp-1', victim.userId, 'mcp-hash-1', 'cipher', 'abcd', new Date().toISOString()],
    );
    const probe = buildProbe(harness);

    const banned = await harness
      .request()
      .post(`/api/admin/users/${victim.userId}/ban`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ reason: '违反平台规则' });
    expect(banned.status).toBe(200);

    const victimMe = await harness.request().get('/api/me').set('Authorization', `Bearer ${victimSession2}`);
    expect(victimMe.status).toBe(401);
    const bannedProbe = await request(probe).get('/probe').set('Authorization', `Bearer ${deviceToken}`);
    expect(bannedProbe.status).toBe(403);
    expect(bannedProbe.body['error']['code']).toBe('DEVICE_REVOKED');

    const deviceRow = await harness.db.query<{ revoked_at: string | null; revoked_reason: string | null }>(
      'SELECT revoked_at, revoked_reason FROM device_credentials WHERE user_id = ?',
      [victim.userId],
    );
    expect(deviceRow.rows[0]?.revoked_at).not.toBeNull();
    expect(deviceRow.rows[0]?.revoked_reason).toBe('account_banned');
    const mcpRow = await harness.db.query<{ revoked_at: string | null }>(
      'SELECT revoked_at FROM user_mcp_tokens WHERE id = ?',
      ['mcp-1'],
    );
    expect(mcpRow.rows[0]?.revoked_at).not.toBeNull();

    // 解封后重新登录，再验证管理员重置口令同样吊销全部凭据。
    await harness.db.exec("UPDATE users SET status = 'active', banned_until = NULL WHERE id = ?", [victim.userId]);
    const freshSession = await harness.login('victim@example.com', 'password-123');
    const secondIssued = await issue(harness, freshSession);
    const secondDeviceToken = String(secondIssued.body['token']);
    await harness.db.exec(
      `INSERT INTO user_mcp_tokens (id, user_id, token_hash, token_ciphertext, token_hint, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      ['mcp-2', victim.userId, 'mcp-hash-2', 'cipher', 'efgh', new Date().toISOString()],
    );

    const reset = await harness
      .request()
      .post(`/api/admin/users/${victim.userId}/password-reset`)
      .set('Authorization', `Bearer ${admin.token}`);
    expect(reset.status).toBe(200);

    const afterResetMe = await harness.request().get('/api/me').set('Authorization', `Bearer ${freshSession}`);
    expect(afterResetMe.status).toBe(401);
    const afterResetProbe = await request(probe)
      .get('/probe')
      .set('Authorization', `Bearer ${secondDeviceToken}`);
    expect(afterResetProbe.status).toBe(403);
    expect(afterResetProbe.body['error']['code']).toBe('DEVICE_REVOKED');
    const mcpRow2 = await harness.db.query<{ revoked_at: string | null }>(
      'SELECT revoked_at FROM user_mcp_tokens WHERE id = ?',
      ['mcp-2'],
    );
    expect(mcpRow2.rows[0]?.revoked_at).not.toBeNull();
    // 仅用于确保 SessionRepository 导出未被摇树误改。
    expect(new SessionRepository(harness.db)).toBeDefined();
  });

  it('设备凭证可自行注销当前设备，不影响同账号会话与其他设备凭证', async () => {
    const harness = await setup();
    const { token: sessionToken, userId } = await registerUser(harness, 'a@example.com');
    const phone = await issue(harness, sessionToken, '手机');
    const tablet = await issue(harness, sessionToken, '平板');
    const phoneToken = String(phone.body['token']);

    const logout = await harness
      .request()
      .post('/api/auth/device-logout')
      .set('Authorization', `Bearer ${phoneToken}`);
    expect(logout.status).toBe(204);

    const again = await harness
      .request()
      .post('/api/auth/device-logout')
      .set('Authorization', `Bearer ${phoneToken}`);
    expect(again.status).toBe(403);
    expect(again.body['error']['code']).toBe('DEVICE_REVOKED');

    const probe = buildProbe(harness);
    const phoneProbe = await request(probe).get('/probe').set('Authorization', `Bearer ${phoneToken}`);
    expect(phoneProbe.status).toBe(403);
    expect(phoneProbe.body['error']['code']).toBe('DEVICE_REVOKED');
    const tabletProbe = await request(probe)
      .get('/probe')
      .set('Authorization', `Bearer ${String(tablet.body['token'])}`);
    expect(tabletProbe.status).toBe(200);

    const me = await harness.request().get('/api/me').set('Authorization', `Bearer ${sessionToken}`);
    expect(me.status).toBe(200);
    const list = await harness
      .request()
      .get('/api/me/device-credentials')
      .set('Authorization', `Bearer ${sessionToken}`);
    expect(list.body['items']).toHaveLength(2);
    const revoked = list.body['items'].find((item: { id: string }) => item.id === phone.body['credential']['id']);
    expect(revoked['revoked_reason']).toBe('user_revoked');
    const audit = await harness.db.query<{ action: string; target_id: string }>(
      "SELECT action, target_id FROM audit_log WHERE action = 'device.revoke' AND target_id = ?",
      [String(phone.body['credential']['id'])],
    );
    expect(audit.rows).toHaveLength(1);
    expect(userId).toBeTruthy();
  });

  it('普通会话令牌不能调用设备注销接口', async () => {
    const harness = await setup();
    const { token: sessionToken } = await registerUser(harness, 'a@example.com');
    const res = await harness
      .request()
      .post('/api/auth/device-logout')
      .set('Authorization', `Bearer ${sessionToken}`);
    expect(res.status).toBe(401);
    expect(res.body['error']['code']).toBe('UNAUTHORIZED');
  });

  it('封禁账号的新设备请求返回 ACCOUNT_BANNED', async () => {
    const harness = await setup();
    const { token: sessionToken, userId } = await registerUser(harness, 'a@example.com');
    const issued = await issue(harness, sessionToken);
    // 直接改库模拟一条仍有效但账号被封禁的凭证。
    await harness.db.exec("UPDATE users SET status = 'banned' WHERE id = ?", [userId]);
    const probe = buildProbe(harness);
    const res = await request(probe)
      .get('/probe')
      .set('Authorization', `Bearer ${String(issued.body['token'])}`);
    expect(res.status).toBe(403);
    expect(res.body['error']['code']).toBe('ACCOUNT_BANNED');
  });
});
