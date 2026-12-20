/**
 * 管理员密码重置闭环：
 * - 管理员发起重置返回一次性 reset_token（仅本次响应返回，不落审计/明文库）；
 * - 公开消费端点校验过期、一次性与并发，成功后更新密码并吊销既有凭据；
 * - 旧令牌在重新发起重置后失效。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { sha256 } from '../src/lib/crypto.js';
import { createHarness, promoteToSuperAdmin, registerUser, type Harness } from './helpers/harness.js';

describe('管理员密码重置闭环', () => {
  let harness: Harness;
  let adminToken: string;

  beforeAll(async () => {
    harness = await createHarness();
    const admin = await registerUser(harness, 'reset-admin@example.com', 'password-123', '重置管理员');
    adminToken = admin.token;
    await promoteToSuperAdmin(harness, admin.userId);
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  const issueReset = async (userId: string): Promise<{ token: string; body: Record<string, unknown> }> => {
    const response = await harness
      .request()
      .post(`/api/admin/users/${userId}/password-reset`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(response.status).toBe(200);
    return { token: String(response.body['reset_token'] ?? ''), body: response.body };
  };

  const consume = (resetToken: string, newPassword: string) =>
    harness.request().post('/api/admin/password-reset/consume').send({
      reset_token: resetToken,
      new_password: newPassword,
    });

  const loginStatus = async (email: string, password: string): Promise<number> => {
    const response = await harness.request().post('/api/auth/login').send({ email, password });
    return response.status;
  };

  it('返回一次性令牌且不泄露到审计/库，消费后旧密码失效、新密码可登录', async () => {
    const target = await registerUser(harness, 'reset-1@example.com', 'old-password-123', '重置甲');
    const reset = await issueReset(target.userId);
    expect(reset.body['reset_sent']).toBe(true);
    expect(reset.body['expires_in']).toBe(1800);
    expect(reset.token.length).toBeGreaterThanOrEqual(20);

    const stored = await harness.db.query<{ token_hash: string; used_at: string | null }>(
      'SELECT token_hash, used_at FROM password_resets WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 1',
      [target.userId],
    );
    expect(stored.rows[0]?.token_hash).toBe(sha256(reset.token));
    expect(stored.rows[0]?.token_hash).not.toContain(reset.token);
    expect(stored.rows[0]?.used_at).toBeNull();

    const audit = await harness.db.query<{ after_snapshot: string | null; payload_summary: string | null }>(
      "SELECT after_snapshot, payload_summary FROM audit_log WHERE action = 'platform.user.password_reset' ORDER BY created_at DESC, id DESC LIMIT 1",
    );
    expect(String(audit.rows[0]?.after_snapshot ?? '')).not.toContain(reset.token);
    expect(String(audit.rows[0]?.payload_summary ?? '')).not.toContain(reset.token);

    // 发起重置即吊销既有会话。
    const oldSession = await harness
      .request()
      .get('/api/me')
      .set('Authorization', `Bearer ${target.token}`);
    expect(oldSession.status).toBe(401);

    const consumed = await consume(reset.token, 'new-password-456');
    expect(consumed.status).toBe(200);
    expect(consumed.body['reset']).toBe(true);

    expect(await loginStatus('reset-1@example.com', 'old-password-123')).toBe(401);
    expect(await loginStatus('reset-1@example.com', 'new-password-456')).toBe(200);

    // 一次性：同一令牌再次消费被拒绝，密码不被覆盖。
    const replay = await consume(reset.token, 'another-password-789');
    expect(replay.status).toBe(400);
    expect((replay.body as { error: { details: { reason: string } } }).error.details.reason).toBe('reset_token_invalid');
    expect(await loginStatus('reset-1@example.com', 'new-password-456')).toBe(200);
    expect(await loginStatus('reset-1@example.com', 'another-password-789')).toBe(401);
  });

  it('过期令牌、未知令牌与过短新密码被拒绝且不改密码', async () => {
    const target = await registerUser(harness, 'reset-2@example.com', 'old-password-123', '重置乙');
    const reset = await issueReset(target.userId);
    await harness.db.exec(
      "UPDATE password_resets SET expires_at = '2000-01-01T00:00:00.000Z' WHERE token_hash = ?",
      [sha256(reset.token)],
    );
    const expired = await consume(reset.token, 'new-password-456');
    expect(expired.status).toBe(400);
    expect((expired.body as { error: { details: { reason: string } } }).error.details.reason).toBe('reset_token_invalid');
    expect(await loginStatus('reset-2@example.com', 'old-password-123')).toBe(200);

    const unknown = await consume('definitely-not-a-valid-reset-token', 'new-password-456');
    expect(unknown.status).toBe(400);

    const fresh = await issueReset(target.userId);
    const short = await consume(fresh.token, 'short');
    expect(short.status).toBe(400);
    expect(await loginStatus('reset-2@example.com', 'old-password-123')).toBe(200);
  });

  it('重新发起重置会作废旧令牌', async () => {
    const target = await registerUser(harness, 'reset-3@example.com', 'old-password-123', '重置丙');
    const first = await issueReset(target.userId);
    const second = await issueReset(target.userId);
    expect(second.token).not.toBe(first.token);

    const oldToken = await consume(first.token, 'new-password-old');
    expect(oldToken.status).toBe(400);
    const current = await consume(second.token, 'new-password-456');
    expect(current.status).toBe(200);
    expect(await loginStatus('reset-3@example.com', 'new-password-456')).toBe(200);
  });

  it('并发消费同一令牌只有一个请求成功', async () => {
    const target = await registerUser(harness, 'reset-4@example.com', 'old-password-123', '重置丁');
    const reset = await issueReset(target.userId);

    const [a, b] = await Promise.all([
      consume(reset.token, 'concurrent-password-a'),
      consume(reset.token, 'concurrent-password-b'),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 400]);
    const winnerPassword = a.status === 200 ? 'concurrent-password-a' : 'concurrent-password-b';
    const loserPassword = a.status === 200 ? 'concurrent-password-b' : 'concurrent-password-a';
    expect(await loginStatus('reset-4@example.com', winnerPassword)).toBe(200);
    expect(await loginStatus('reset-4@example.com', loserPassword)).toBe(401);

    const used = await harness.db.query<{ used_at: string | null }>(
      'SELECT used_at FROM password_resets WHERE token_hash = ?',
      [sha256(reset.token)],
    );
    expect(used.rows[0]?.used_at).not.toBeNull();
  });
});
