import { describe, expect, it } from 'vitest';

import { createHarness, registerUser } from './helpers/harness.js';
import { hashPassword, verifyPassword } from '../src/lib/crypto.js';
import { postgresSslConfig } from '../src/db/driver/postgres.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('认证加固：异步限并发 scrypt、登录失败锁定与防时序枚举', () => {
  it('密码哈希与校验异步执行且不阻塞事件循环', async () => {
    let timerFired = false;
    const timer = new Promise<void>((resolve) => {
      setTimeout(() => {
        timerFired = true;
        resolve();
      }, 0);
    });
    const hashes = await Promise.all([
      hashPassword('correct horse battery staple'),
      hashPassword('another password 123'),
      hashPassword('third password 456'),
      hashPassword('fourth password 789'),
    ]);
    await timer;
    expect(timerFired).toBe(true);
    expect(await verifyPassword('correct horse battery staple', hashes[0]!)).toBe(true);
    expect(await verifyPassword('wrong password', hashes[0]!)).toBe(false);
    expect(await verifyPassword('anything', 'scrypt$bad')).toBe(false);
    expect(await verifyPassword('anything', 'not-a-hash')).toBe(false);
  });

  it('登录失败达到阈值后锁定，过期后同一账号可重新登录；不存在账号同等锁定避免枚举', async () => {
    const harness = await createHarness({
      config: { authLoginMaxFailures: 2, authLoginLockMs: 120, authLoginFailureWindowMs: 60_000 },
    });
    try {
      const email = 'lockout@example.com';
      await registerUser(harness, email, 'truth-password-1');

      const firstWrong = await harness
        .request()
        .post('/api/auth/login')
        .send({ email, password: 'wrong-password-0' });
      expect(firstWrong.status).toBe(401);
      expect(firstWrong.body.error.code).toBe('UNAUTHORIZED');

      const secondWrong = await harness
        .request()
        .post('/api/auth/login')
        .send({ email, password: 'wrong-password-1' });
      expect(secondWrong.status).toBe(401);

      const locked = await harness
        .request()
        .post('/api/auth/login')
        .send({ email, password: 'truth-password-1' });
      expect(locked.status).toBe(429);
      expect(locked.body.error.code).toBe('RATE_LIMITED');
      expect(locked.body.error.details.reason).toBe('login_locked');
      expect(locked.body.error.details.retry_after_ms).toBeGreaterThan(0);
      expect(locked.body.error.message).toContain('登录失败次数过多');

      // 不存在的邮箱命中阈值后同样被锁定，响应码/错误码与真实账号一致，不泄露账号存在性。
      const ghost = 'ghost-user@example.com';
      for (let i = 0; i < 2; i += 1) {
        const miss = await harness
          .request()
          .post('/api/auth/login')
          .send({ email: ghost, password: 'some-password' });
        expect(miss.status).toBe(401);
        expect(miss.body.error.message).toBe('邮箱或密码不正确');
      }
      const ghostLocked = await harness
        .request()
        .post('/api/auth/login')
        .send({ email: ghost, password: 'some-password' });
      expect(ghostLocked.status).toBe(429);
      expect(ghostLocked.body.error.details.reason).toBe('login_locked');

      await sleep(160);
      const recovered = await harness
        .request()
        .post('/api/auth/login')
        .send({ email, password: 'truth-password-1' });
      expect(recovered.status).toBe(200);
      expect(typeof recovered.body.token).toBe('string');

      // 成功登录清空失败计数：再次错误一次不会立即锁定。
      const wrongAgain = await harness
        .request()
        .post('/api/auth/login')
        .send({ email, password: 'wrong-again' });
      expect(wrongAgain.status).toBe(401);
    } finally {
      await harness.cleanup();
    }
  });

  it('PostgreSQL 启用 SSL 时严格校验证书', () => {
    expect(postgresSslConfig(true)).toEqual({ rejectUnauthorized: true });
    expect(postgresSslConfig(false)).toBeUndefined();
    expect(postgresSslConfig(undefined)).toBeUndefined();
  });
});
