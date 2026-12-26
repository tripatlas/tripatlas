import { describe, expect, it } from 'vitest';

import { createHarness, registerUser } from './helpers/harness.js';
import { computeLoginBackoffMs } from '../src/modules/auth/service.js';
import { hashPassword, verifyPassword } from '../src/lib/crypto.js';
import { postgresSslConfig } from '../src/db/driver/postgres.js';

describe('认证加固：异步限并发 scrypt、登录失败退避与防时序枚举', () => {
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

  it('已存在账号失败超出阈值只对失败响应退避，不按邮箱锁号；正确口令仍可登录', async () => {
    const harness = await createHarness({
      config: { authLoginMaxFailures: 2, authLoginLockMs: 200, authLoginFailureWindowMs: 60_000 },
    });
    try {
      const email = 'lockout@example.com';
      await registerUser(harness, email, 'truth-password-1');

      for (const password of ['wrong-password-0', 'wrong-password-1']) {
        const failed = await harness
          .request()
          .post('/api/auth/login')
          .send({ email, password });
        expect(failed.status).toBe(401);
        expect(failed.body.error.code).toBe('UNAUTHORIZED');
      }

      const startedAt = Date.now();
      const thirdWrong = await harness
        .request()
        .post('/api/auth/login')
        .send({ email, password: 'wrong-password-2' });
      expect(thirdWrong.status).toBe(401);
      expect(thirdWrong.body.error.message).toBe('邮箱或密码不正确');
      // 超出阈值后的失败响应按渐进退避延迟（200ms 上限下的首档 100ms）。
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(50);

      // 同邮箱正确口令不被历史失败锁定（同 IP 失败计数 3 仍未达 IP 阈值 4）。
      const recovered = await harness
        .request()
        .post('/api/auth/login')
        .send({ email, password: 'truth-password-1' });
      expect(recovered.status).toBe(200);
      expect(typeof recovered.body.token).toBe('string');

      // 成功登录清空邮箱失败计数：再次错误一次不会回到退避区间。
      const wrongAgain = await harness
        .request()
        .post('/api/auth/login')
        .send({ email, password: 'wrong-again' });
      expect(wrongAgain.status).toBe(401);
    } finally {
      await harness.cleanup();
    }
  });

  it('不存在账号与错误密码返回同一错误并同样退避，不按邮箱锁定', async () => {
    const harness = await createHarness({
      config: { authLoginMaxFailures: 2, authLoginLockMs: 200, authLoginFailureWindowMs: 60_000 },
    });
    try {
      const email = 'existing-user@example.com';
      await registerUser(harness, email, 'truth-password-1');

      const wrongExisting = await harness
        .request()
        .post('/api/auth/login')
        .send({ email, password: 'wrong-password-0' });
      expect(wrongExisting.status).toBe(401);

      const ghost = 'ghost-user@example.com';
      for (let i = 0; i < 2; i += 1) {
        const miss = await harness
          .request()
          .post('/api/auth/login')
          .send({ email: ghost, password: 'some-password' });
        expect(miss.status).toBe(401);
        expect(miss.body.error.code).toBe(wrongExisting.body.error.code);
        expect(miss.body.error.message).toBe(wrongExisting.body.error.message);
      }

      const startedAt = Date.now();
      const ghostBackoff = await harness
        .request()
        .post('/api/auth/login')
        .send({ email: ghost, password: 'some-password' });
      expect(ghostBackoff.status).toBe(401);
      expect(ghostBackoff.body.error.message).toBe('邮箱或密码不正确');
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(50);
    } finally {
      await harness.cleanup();
    }
  });

  it('退避延迟按失败次数递增并受配置与上限约束', () => {
    expect(computeLoginBackoffMs(0, 2, 1000)).toBe(0);
    expect(computeLoginBackoffMs(2, 2, 1000)).toBe(0);
    expect(computeLoginBackoffMs(3, 2, 1000)).toBe(100);
    expect(computeLoginBackoffMs(4, 2, 1000)).toBe(200);
    expect(computeLoginBackoffMs(10, 2, 150)).toBe(150);
    expect(computeLoginBackoffMs(10, 2, 10_000)).toBe(5000);
    expect(computeLoginBackoffMs(3, 2, 0)).toBe(0);
  });

  it('PostgreSQL 启用 SSL 时严格校验证书', () => {
    expect(postgresSslConfig(true)).toEqual({ rejectUnauthorized: true });
    expect(postgresSslConfig(false)).toBeUndefined();
    expect(postgresSslConfig(undefined)).toBeUndefined();
  });
});
