/**
 * 超管白名单启动同步：按来源区分授予，移除名单内的白名单来源超管，
 * 手动授予 / DEFAULT_ADMIN 超管不受影响，且始终保护最后一个超级管理员。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createLogger } from '../src/logger.js';
import { AdminRepository } from '../src/modules/admin/repository.js';
import { syncSuperAdminWhitelist } from '../src/modules/admin/service.js';
import { SessionRepository, UserRepository } from '../src/modules/auth/repository.js';
import { ensureDefaultAdmin } from '../src/modules/auth/seedAdmin.js';
import { createHarness, registerUser, type Harness } from './helpers/harness.js';

describe('超管白名单启动同步', () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await createHarness();
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  function makeDeps() {
    const users = new UserRepository(harness.db);
    const sessions = new SessionRepository(harness.db);
    return {
      deps: {
        db: harness.db,
        admin: new AdminRepository(harness.db),
        users,
        sessions,
        logger: createLogger({ level: 'error', format: 'json' }),
        config: { adminBreakGlassTtlMinutes: 15 },
      },
      users,
      sessions,
    };
  }

  async function roleOf(email: string): Promise<string | null> {
    const user = await new UserRepository(harness.db).findByEmail(email);
    return user?.platform_role ?? null;
  }

  it('白名单授予已有账号超管并写来源审计，重复执行幂等', async () => {
    await registerUser(harness, 'white-a@example.com', 'password-123', '白名单甲');
    await registerUser(harness, 'white-b@example.com', 'password-123', '白名单乙');
    await registerUser(harness, 'other@example.com', 'password-123', '普通用户');
    const { deps } = makeDeps();

    const first = await syncSuperAdminWhitelist(deps, [
      ' White-A@Example.com ',
      'white-b@example.com',
      'missing@example.com',
    ]);
    expect(first).toEqual({ granted: 2, revoked: 0, lastSuperAdminProtected: 0 });
    expect(await roleOf('white-a@example.com')).toBe('super_admin');
    expect(await roleOf('white-b@example.com')).toBe('super_admin');
    expect(await roleOf('other@example.com')).toBe('user');

    const audits = await harness.db.query<{ after_snapshot: string }>(
      "SELECT after_snapshot FROM audit_log WHERE action = 'platform.user.grant_superadmin' AND result = 'success'",
    );
    expect(audits.rows).toHaveLength(2);
    for (const row of audits.rows) {
      expect(JSON.parse(row.after_snapshot)).toMatchObject({ source: 'SUPERADMIN_EMAILS' });
    }

    const second = await syncSuperAdminWhitelist(deps, ['white-a@example.com', 'white-b@example.com']);
    expect(second).toEqual({ granted: 0, revoked: 0, lastSuperAdminProtected: 0 });
    const auditsAfter = await harness.db.query<{ count: number }>(
      "SELECT COUNT(*) AS count FROM audit_log WHERE action = 'platform.user.grant_superadmin' AND result = 'success'",
    );
    expect(Number(auditsAfter.rows[0]?.count ?? 0)).toBe(2);
  });

  it('移出白名单只回收白名单来源超管，保留手动授予与 DEFAULT_ADMIN', async () => {
    await registerUser(harness, 'white-a@example.com', 'password-123', '白名单甲');
    await registerUser(harness, 'white-b@example.com', 'password-123', '白名单乙');
    const manual = await registerUser(harness, 'manual@example.com', 'password-123', '手动超管');
    const defaultAdmin = await registerUser(harness, 'default@example.com', 'old-password-123', '默认管理员');
    const { deps, users, sessions } = makeDeps();

    await syncSuperAdminWhitelist(deps, ['white-a@example.com', 'white-b@example.com']);
    await harness.db.exec("UPDATE users SET platform_role = 'super_admin' WHERE id = ?", [manual.userId]);
    await ensureDefaultAdmin(
      {
        db: harness.db,
        users,
        sessions,
        logger: createLogger({ level: 'error', format: 'json' }),
      },
      { email: 'default@example.com', password: 'default-admin-pass-123' },
    );
    expect(defaultAdmin.userId).toBeTruthy();

    const removal = await syncSuperAdminWhitelist(deps, ['white-a@example.com']);
    expect(removal).toEqual({ granted: 0, revoked: 1, lastSuperAdminProtected: 0 });
    expect(await roleOf('white-a@example.com')).toBe('super_admin');
    expect(await roleOf('white-b@example.com')).toBe('user');
    expect(await roleOf('manual@example.com')).toBe('super_admin');
    expect(await roleOf('default@example.com')).toBe('super_admin');

    const revokeAudit = await harness.db.query<{
      actor_user_id: string;
      before_snapshot: string;
      after_snapshot: string;
      reason: string;
    }>(
      `SELECT actor_user_id, before_snapshot, after_snapshot, reason FROM audit_log
        WHERE action = 'platform.user.revoke_superadmin' AND target_id = ?`,
      [(await users.findByEmail('white-b@example.com'))!.id],
    );
    expect(revokeAudit.rows).toHaveLength(1);
    expect(revokeAudit.rows[0]).toMatchObject({ actor_user_id: 'system' });
    expect(JSON.parse(revokeAudit.rows[0]!.before_snapshot)).toMatchObject({ source: 'SUPERADMIN_EMAILS' });
    expect(JSON.parse(revokeAudit.rows[0]!.after_snapshot)).toMatchObject({ source: 'SUPERADMIN_EMAILS_REMOVED' });
    expect(revokeAudit.rows[0]!.reason).toContain('SUPERADMIN_EMAILS');

    // 清空白名单：只回收剩余的白名单来源超管；手动与默认管理员仍在，不触发最后超管保护。
    const empty = await syncSuperAdminWhitelist(deps, [], { preserveEmails: ['default@example.com'] });
    expect(empty).toEqual({ granted: 0, revoked: 1, lastSuperAdminProtected: 0 });
    expect(await roleOf('white-a@example.com')).toBe('user');
    expect(await roleOf('manual@example.com')).toBe('super_admin');
    expect(await roleOf('default@example.com')).toBe('super_admin');
  });

  it('清空白名单时仍保留最后一个超管，并遵守显式保护邮箱', async () => {
    await registerUser(harness, 'last-a@example.com', 'password-123', '最后甲');
    await registerUser(harness, 'last-b@example.com', 'password-123', '最后乙');
    const { deps } = makeDeps();
    await syncSuperAdminWhitelist(deps, ['last-a@example.com', 'last-b@example.com']);

    const result = await syncSuperAdminWhitelist(deps, []);
    expect(result).toEqual({ granted: 0, revoked: 1, lastSuperAdminProtected: 1 });
    const roles = [await roleOf('last-a@example.com'), await roleOf('last-b@example.com')];
    expect(roles.filter((role) => role === 'super_admin')).toHaveLength(1);
    expect(roles.filter((role) => role === 'user')).toHaveLength(1);

    const remainingEmail = roles[0] === 'super_admin' ? 'last-a@example.com' : 'last-b@example.com';
    await syncSuperAdminWhitelist(deps, ['last-a@example.com', 'last-b@example.com']);
    const preserved = await syncSuperAdminWhitelist(deps, [], { preserveEmails: ['last-a@example.com', 'last-b@example.com'] });
    expect(preserved).toEqual({ granted: 0, revoked: 0, lastSuperAdminProtected: 0 });
    expect(await roleOf('last-a@example.com')).toBe('super_admin');
    expect(await roleOf('last-b@example.com')).toBe('super_admin');
    expect(remainingEmail).toBeTruthy();
  });
});
