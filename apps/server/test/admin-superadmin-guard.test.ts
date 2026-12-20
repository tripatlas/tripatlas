/**
 * 回收超级管理员的事务与并发保护：
 * - 目标不是超级管理员时拒绝降级；
 * - 系统只剩两个超管且并发互相回收时，只有一个成功，不会把超管清零。
 */
import { afterEach, describe, expect, it } from 'vitest';

import { createLogger } from '../src/logger.js';
import { AdminRepository } from '../src/modules/admin/repository.js';
import { revokeSuperAdmin, type ActorContext, type AdminServiceDeps } from '../src/modules/admin/service.js';
import { SessionRepository, UserRepository } from '../src/modules/auth/repository.js';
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

function buildDeps(harness: Harness): AdminServiceDeps {
  return {
    db: harness.db,
    admin: new AdminRepository(harness.db),
    users: new UserRepository(harness.db),
    sessions: new SessionRepository(harness.db),
    logger: createLogger({ level: 'error', format: 'json' }),
    config: harness.config,
  };
}

function actorOf(userId: string): ActorContext {
  return {
    userId,
    platformRole: 'super_admin',
    ip: '127.0.0.1',
    userAgent: 'vitest',
    requestId: null,
  };
}

describe('回收超级管理员的逻辑与并发保护', () => {
  it('目标不是超级管理员时拒绝降级且不修改角色', async () => {
    const harness = await setup();
    const admin = await registerUser(harness, 'guard-admin@example.com', 'password-123', '管理员甲');
    await promoteToSuperAdmin(harness, admin.userId);
    const normal = await registerUser(harness, 'guard-user@example.com', 'password-123', '普通用户');

    const deps = buildDeps(harness);
    const error = await revokeSuperAdmin(deps, normal.userId, '误操作', actorOf(admin.userId)).catch(
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({
      status: 409,
      code: 'CONFLICT',
      details: { reason: 'not_super_admin' },
    });
    const row = await harness.db.query<{ platform_role: string }>(
      'SELECT platform_role FROM users WHERE id = ?',
      [normal.userId],
    );
    expect(row.rows[0]?.platform_role).toBe('user');
  });

  it('两个超管并发互相回收：只有一个成功，系统仍保留一个超管', async () => {
    const harness = await setup();
    const a = await registerUser(harness, 'guard-a@example.com', 'password-123', '管理员乙');
    const b = await registerUser(harness, 'guard-b@example.com', 'password-123', '管理员丙');
    await promoteToSuperAdmin(harness, a.userId);
    await promoteToSuperAdmin(harness, b.userId);
    const deps = buildDeps(harness);

    const results = await Promise.allSettled([
      revokeSuperAdmin(deps, b.userId, '并发：甲回收丙', actorOf(a.userId)),
      revokeSuperAdmin(deps, a.userId, '并发：丙回收甲', actorOf(b.userId)),
    ]);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      status: 403,
      code: 'LAST_SUPER_ADMIN_PROTECTED',
    });

    const users = new UserRepository(harness.db);
    expect(await users.countSuperAdmins()).toBe(1);
    const rows = await harness.db.query<{ platform_role: string }>(
      'SELECT platform_role FROM users WHERE id IN (?, ?) ORDER BY id ASC',
      [a.userId, b.userId],
    );
    const roles = rows.rows.map((row) => row.platform_role).sort();
    expect(roles).toEqual(['super_admin', 'user']);
  });
});
