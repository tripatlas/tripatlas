import { describe, expect, it } from 'vitest';

import { createHarness, registerUser } from './helpers/harness.js';
import { hashPassword, SCRYPT_MAX_CONCURRENCY, SCRYPT_MAX_QUEUE } from '../src/lib/crypto.js';

describe('认证限流与 scrypt 过载快速失败', () => {
  it('scrypt 等待队列有上限，过载时快速返回 429 RATE_LIMITED', async () => {
    const overflow = 4;
    const total = SCRYPT_MAX_CONCURRENCY + SCRYPT_MAX_QUEUE + overflow;
    const results = await Promise.allSettled(
      Array.from({ length: total }, (_, index) => hashPassword(`overload-password-${index}`)),
    );
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(fulfilled).toHaveLength(SCRYPT_MAX_CONCURRENCY + SCRYPT_MAX_QUEUE);
    expect(rejected).toHaveLength(overflow);
    for (const result of rejected) {
      expect(result.status).toBe('rejected');
      if (result.status !== 'rejected') continue;
      const error = result.reason as {
        status?: number;
        code?: string;
        details?: { reason?: string };
        message?: string;
      };
      expect(error.status).toBe(429);
      expect(error.code).toBe('RATE_LIMITED');
      expect(error.details?.reason).toBe('scrypt_overloaded');
      expect(error.message).toContain('服务器繁忙');
    }
    // 过载请求失败后不泄漏并发名额，后续哈希仍可正常完成。
    expect(typeof (await hashPassword('after-overload'))).toBe('string');
  });

  it('同一 IP 轮换随机邮箱无法绕过登录限制（IP 维度锁定）', async () => {
    const harness = await createHarness({
      config: { authLoginMaxFailures: 1, authLoginLockMs: 500, authLoginFailureWindowMs: 60_000 },
    });
    try {
      for (const index of [1, 2]) {
        const failed = await harness
          .request()
          .post('/api/auth/login')
          .send({ email: `random-${index}@example.com`, password: 'wrong-password' });
        expect(failed.status).toBe(401);
      }
      const limited = await harness
        .request()
        .post('/api/auth/login')
        .send({ email: 'random-3@example.com', password: 'wrong-password' });
      expect(limited.status).toBe(429);
      expect(limited.body.error.code).toBe('RATE_LIMITED');
      expect(limited.body.error.details.reason).toBe('login_locked');
      expect(limited.body.error.details.scope).toBe('ip');
      expect(limited.body.error.details.retry_after_ms).toBeGreaterThan(0);
    } finally {
      await harness.cleanup();
    }
  });

  it('分布式多 IP 轮换随机邮箱达到阈值后触发全局登录锁定', async () => {
    const harness = await createHarness({
      config: {
        authLoginMaxFailures: 1,
        authLoginLockMs: 500,
        authLoginFailureWindowMs: 60_000,
        trustProxy: true,
        trustedProxyCount: 1,
      },
    });
    try {
      for (let index = 0; index < 10; index += 1) {
        const failed = await harness
          .request()
          .post('/api/auth/login')
          .set('X-Forwarded-For', `198.51.100.${index + 1}`)
          .send({ email: `distributed-${index}@example.com`, password: 'wrong-password' });
        expect(failed.status).toBe(401);
      }
      const limited = await harness
        .request()
        .post('/api/auth/login')
        .set('X-Forwarded-For', '198.51.100.11')
        .send({ email: 'distributed-11@example.com', password: 'wrong-password' });
      expect(limited.status).toBe(429);
      expect(limited.body.error.code).toBe('RATE_LIMITED');
      expect(limited.body.error.details.reason).toBe('login_locked');
      expect(limited.body.error.details.scope).toBe('global');
    } finally {
      await harness.cleanup();
    }
  });

  it('攻击者连续输错密码不能锁定受害者邮箱，受害者换 IP 仍可正常登录', async () => {
    const harness = await createHarness({
      config: {
        authLoginMaxFailures: 2,
        authLoginLockMs: 5000,
        authLoginFailureWindowMs: 60_000,
        trustProxy: true,
        trustedProxyCount: 1,
      },
    });
    try {
      const email = 'victim@example.com';
      await registerUser(harness, email, 'victim-password-123');
      for (let index = 0; index < 2; index += 1) {
        const failed = await harness
          .request()
          .post('/api/auth/login')
          .set('X-Forwarded-For', '203.0.113.10')
          .send({ email, password: `attacker-guess-${index}` });
        expect(failed.status).toBe(401);
      }
      const recovered = await harness
        .request()
        .post('/api/auth/login')
        .set('X-Forwarded-For', '203.0.113.20')
        .send({ email, password: 'victim-password-123' });
      expect(recovered.status).toBe(200);
      expect(typeof recovered.body.token).toBe('string');
    } finally {
      await harness.cleanup();
    }
  });

  it('登录与公开密码重置消费路由按 IP 限流', async () => {
    const harness = await createHarness();
    try {
      for (let index = 0; index < 60; index += 1) {
        const invalid = await harness
          .request()
          .post('/api/auth/login')
          .send({ email: 'not-an-email' });
        expect(invalid.status).toBe(400);
      }
      const limitedLogin = await harness
        .request()
        .post('/api/auth/login')
        .send({ email: 'not-an-email' });
      expect(limitedLogin.status).toBe(429);
      expect(limitedLogin.body.error.code).toBe('RATE_LIMITED');
    } finally {
      await harness.cleanup();
    }

    const resetHarness = await createHarness();
    try {
      for (let index = 0; index < 30; index += 1) {
        const invalid = await resetHarness
          .request()
          .post('/api/admin/password-reset/consume')
          .send({ reset_token: 'placeholder', new_password: 'short' });
        expect(invalid.status).toBe(400);
      }
      const limitedReset = await resetHarness
        .request()
        .post('/api/admin/password-reset/consume')
        .send({ reset_token: 'placeholder', new_password: 'short' });
      expect(limitedReset.status).toBe(429);
      expect(limitedReset.body.error.code).toBe('RATE_LIMITED');
    } finally {
      await resetHarness.cleanup();
    }
  });
});
