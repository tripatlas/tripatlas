import { beforeEach, describe, expect, it } from 'vitest';

import { createHarness, registerUser } from './helpers/harness.js';
import { resetHandoffRateLimiters } from '../src/modules/auth/handoff.js';

beforeEach(() => {
  resetHandoffRateLimiters();
});

describe('Web → Android 一次性登录移交码', () => {
  it('要求 Web 登录态签发；匿名兑换返回设备凭证且只能消费一次', async () => {
    const harness = await createHarness();
    try {
      const anonymous = await harness.request().post('/api/auth/handoff-codes').send({});
      expect(anonymous.status).toBe(401);

      const { token, userId } = await registerUser(harness, 'handoff@example.com', 'handoff-pass-1');
      const issued = await harness
        .request()
        .post('/api/auth/handoff-codes')
        .set('Authorization', `Bearer ${token}`)
        .send({});
      expect(issued.status).toBe(201);
      expect(issued.body.code).toMatch(/^tth_[A-Za-z0-9_-]{16,}$/);
      expect(issued.body.expires_in_seconds).toBeGreaterThanOrEqual(60);
      expect(issued.body.expires_in_seconds).toBeLessThanOrEqual(120);

      const exchanged = await harness
        .request()
        .post('/api/auth/handoff-codes/exchange')
        .send({ code: issued.body.code });
      expect(exchanged.status).toBe(200);
      expect(exchanged.body.token).toMatch(/^ttd_/);
      expect(exchanged.body.credential.id).toBeTruthy();
      expect(exchanged.body.credential.label).toContain('Android');
      expect(exchanged.body.user.id).toBe(userId);
      expect(exchanged.body.user.email).toBe('handoff@example.com');
      expect(JSON.stringify(exchanged.body)).not.toContain(issued.body.code);

      // 同一代码再次兑换必须失败。
      const replay = await harness
        .request()
        .post('/api/auth/handoff-codes/exchange')
        .send({ code: issued.body.code });
      expect(replay.status).toBe(400);
      expect(replay.body.error.details.reason).toBe('handoff_code_invalid');

      // 换来的设备凭证可以换取在线扩展使用的普通账号会话。
      const session = await harness
        .request()
        .post('/api/auth/device-session')
        .set('Authorization', `Bearer ${exchanged.body.token}`)
        .send({});
      expect(session.status).toBe(200);
      expect(session.body.user.id).toBe(userId);
    } finally {
      await harness.cleanup();
    }
  });

  it('过期或伪造的代码被拒绝，且数据库不保存明文 code', async () => {
    const harness = await createHarness();
    try {
      const { token } = await registerUser(harness, 'handoff-expire@example.com', 'handoff-pass-2');
      const issued = await harness
        .request()
        .post('/api/auth/handoff-codes')
        .set('Authorization', `Bearer ${token}`)
        .send({});
      const code = String(issued.body.code);
      const rows = await harness.db.query<{ code_hash: string }>('SELECT code_hash FROM auth_handoff_codes');
      expect(rows.rows).toHaveLength(1);
      expect(rows.rows[0]?.code_hash).not.toBe(code);
      expect(rows.rows[0]?.code_hash).toMatch(/^[0-9a-f]{64}$/);

      await harness.db.exec('UPDATE auth_handoff_codes SET expires_at = ?', ['2000-01-01T00:00:00.000Z']);
      const expired = await harness
        .request()
        .post('/api/auth/handoff-codes/exchange')
        .send({ code });
      expect(expired.status).toBe(400);

      const forged = await harness
        .request()
        .post('/api/auth/handoff-codes/exchange')
        .send({ code: 'tth_forged_code_1234567890' });
      expect(forged.status).toBe(400);
    } finally {
      await harness.cleanup();
    }
  });
});
