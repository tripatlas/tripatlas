import { describe, expect, it } from 'vitest';

import { createHarness } from './helpers/harness.js';

describe('注册安全：默认注册策略、防邮箱枚举与 IP/设备限流', () => {
  it('未保存注册策略时默认收紧为仅限邀请，开放注册需显式配置', async () => {
    const harness = await createHarness();
    try {
      await harness.db.exec('DELETE FROM platform_registration_policy');
      const policy = await harness.request().get('/api/auth/registration-policy');
      expect(policy.status).toBe(200);
      expect(policy.body).toEqual({
        mode: 'invite_only',
        registration_enabled: true,
        invite_required: true,
        email_verification_required: false,
        password_reset_available: false,
      });

      const rejected = await harness
        .request()
        .post('/api/auth/register')
        .send({ email: 'no-invite@example.com', password: 'password-123', display_name: '无邀请' });
      expect(rejected.status).toBe(403);
      expect(rejected.body.error.code).toBe('FORBIDDEN');
      expect(rejected.body.error.details.reason).toBe('invite_required');
      const users = await harness.db.query<{ total: number }>(
        'SELECT COUNT(*) AS total FROM users WHERE email = ?',
        ['no-invite@example.com'],
      );
      expect(Number(users.rows[0]?.total)).toBe(0);
    } finally {
      await harness.cleanup();
    }
  });

  it('重复邮箱注册返回统一失败文案，不回显邮箱是否已存在且不覆盖原账号', async () => {
    const harness = await createHarness();
    try {
      const email = 'taken@example.com';
      const first = await harness
        .request()
        .post('/api/auth/register')
        .send({ email, password: 'original-password-1', display_name: '先注册' });
      expect(first.status).toBe(201);

      const again = await harness
        .request()
        .post('/api/auth/register')
        .send({ email, password: 'attacker-password-2', display_name: '重复注册' });
      expect(again.status).toBe(409);
      expect(again.body.error.code).toBe('CONFLICT');
      expect(again.body.error.details.reason).toBe('registration_unavailable');
      expect(JSON.stringify(again.body)).not.toContain('已被注册');
      expect(JSON.stringify(again.body)).not.toContain('email_already_exists');
      expect(again.body.error.message).toBe('注册未完成，请稍后重试或直接登录');

      const users = await harness.db.query<{ display_name: string }>(
        'SELECT display_name FROM users WHERE email = ?',
        [email],
      );
      expect(users.rows).toHaveLength(1);
      expect(users.rows[0]?.display_name).toBe('先注册');
      const login = await harness
        .request()
        .post('/api/auth/login')
        .send({ email, password: 'original-password-1' });
      expect(login.status).toBe(200);
    } finally {
      await harness.cleanup();
    }
  });

  it('注册接口按 IP 限流，超限返回 429 RATE_LIMITED', async () => {
    const harness = await createHarness();
    try {
      for (let index = 0; index < 30; index += 1) {
        const invalid = await harness
          .request()
          .post('/api/auth/register')
          .set('X-Device-Id', `ip-limit-device-${index}`)
          .send({ email: 'invalid' });
        expect(invalid.status).toBe(400);
      }
      const limited = await harness
        .request()
        .post('/api/auth/register')
        .set('X-Device-Id', 'ip-limit-device-final')
        .send({ email: 'invalid' });
      expect(limited.status).toBe(429);
      expect(limited.body.error.code).toBe('RATE_LIMITED');
      expect(limited.body.error.message).toContain('注册请求过于频繁');
    } finally {
      await harness.cleanup();
    }
  });

  it('注册接口按设备维度限流，轮换 IP 仍会在同设备超限时拒绝', async () => {
    const harness = await createHarness({
      config: { trustProxy: true, trustedProxyCount: 1 },
    });
    try {
      for (let index = 0; index < 20; index += 1) {
        const invalid = await harness
          .request()
          .post('/api/auth/register')
          .set('X-Forwarded-For', `198.51.100.${index + 1}`)
          .set('X-Device-Id', 'shared-device-id')
          .send({ email: 'invalid' });
        expect(invalid.status).toBe(400);
      }
      const limited = await harness
        .request()
        .post('/api/auth/register')
        .set('X-Forwarded-For', '198.51.100.21')
        .set('X-Device-Id', 'shared-device-id')
        .send({ email: 'invalid' });
      expect(limited.status).toBe(429);
      expect(limited.body.error.code).toBe('RATE_LIMITED');
      expect(limited.body.error.message).toContain('当前设备注册请求过于频繁');
    } finally {
      await harness.cleanup();
    }
  });
});
