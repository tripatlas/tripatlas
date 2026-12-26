/**
 * 默认管理员账号的启动种子（`DEFAULT_ADMIN` / `DEFAULT_PASSWORD`）。
 *
 * 【解决什么问题】自托管部署（`docker run` / `docker compose up`）里，
 * 第一个管理员账号不该靠「手点注册 + 改库提权」得到 —— 那是两步手工操作，
 * 而且忘记做就没人能进平台治理页。这里让**环境变量**成为唯一入口：
 * 部署时给出账号口令，启动后即可直接登录为超级管理员。
 *
 * 【幂等】每次启动都按环境变量校正一次，语义是「**环境变量是默认管理员的真相源**」：
 * - 账号不存在 → 创建并授予 `super_admin`；
 * - 账号存在但不是超管 → 授予 `super_admin`（例如早期手工注册的同一个邮箱）；
 * - 账号存在且口令与环境变量不一致 → **同步口令**，并让该账号的既有会话失效；
 * - 账号被封禁 → **不自动解封**（封禁是治理动作，重启容器不该把它冲掉），只打告警。
 *
 * 【安全】口令只在本模块内被哈希，**不进日志、不进审计、不进任何响应**；
 * 审计里只记「同步了口令」这一事实与来源标记。
 */
import type { Database } from '../../db/driver/types.js';
import { writeAudit } from '../../lib/audit.js';
import { hashPassword, verifyPassword } from '../../lib/crypto.js';
import { newId, nowIso } from '../../lib/ids.js';
import type { Logger } from '../../logger.js';
import type { SessionRepository, UserRepository } from './repository.js';
import { revokeAllUserCredentials } from './revocation.js';

/** 默认管理员种子的依赖。 */
export interface DefaultAdminSeedDeps {
  /** 数据库句柄（写审计、清理会话）。 */
  db: Database;
  /** 用户仓储。 */
  users: UserRepository;
  /** 会话仓储（口令变更后强制下线）。 */
  sessions: SessionRepository;
  /** 日志器。 */
  logger: Logger;
}

/** 默认管理员种子的执行结果（供启动日志与测试断言）。 */
export interface DefaultAdminSeedResult {
  /** 账号 id。 */
  userId: string;
  /** 本次是否新建了账号。 */
  created: boolean;
  /** 本次是否补授了 `super_admin`。 */
  roleGranted: boolean;
  /** 本次是否同步了口令（口令与环境变量不一致时）。 */
  passwordSynced: boolean;
  /** 该账号当前是否处于封禁态（**不会**被自动解封）。 */
  banned: boolean;
}

/** 默认管理员环境变量的启动告警文案（不包含邮箱或口令等敏感值）。 */
export const DEFAULT_ADMIN_ENV_WARNING =
  'DEFAULT_ADMIN / DEFAULT_PASSWORD 已配置：环境变量是该账号的唯一真相源，每次启动都会校正超管角色与口令，界面修改会被覆盖；引导完成后请移除这两个变量。';

/** 从邮箱推导一个可读的默认昵称（`ops@example.com` → `ops`）。 */
function displayNameFromEmail(email: string): string {
  const local = email.split('@')[0] ?? '';
  return local.length > 0 ? local.slice(0, 60) : '管理员';
}

/**
 * 按环境变量幂等创建 / 校正默认管理员。
 *
 * @param deps 依赖。
 * @param input 默认管理员邮箱与口令（已由配置层校验过非空与长度）。
 * @returns 本次执行结果。
 */
export async function ensureDefaultAdmin(
  deps: DefaultAdminSeedDeps,
  input: { email: string; password: string },
): Promise<DefaultAdminSeedResult> {
  const email = input.email.trim().toLowerCase();
  const now = nowIso();
  const existing = await deps.users.findByEmail(email);

  // ── ① 账号不存在：创建 + 直接授予超管 ─────────────────────────────
  if (!existing) {
    const id = newId('user');
    await deps.users.create({
      id,
      email,
      phone: null,
      passwordHash: await hashPassword(input.password),
      displayName: displayNameFromEmail(email),
      createdAt: now,
    });
    await deps.users.setPlatformRole(id, 'super_admin', now);
    await writeAudit(deps.db, {
      actorUserId: 'system',
      actorRole: 'system',
      action: 'platform.user.grant_superadmin',
      targetType: 'user',
      targetId: id,
      result: 'success',
      beforeSnapshot: { platform_role: null },
      afterSnapshot: { platform_role: 'super_admin', source: 'DEFAULT_ADMIN' },
      reason: '默认管理员环境变量启动种子（DEFAULT_ADMIN）',
      ip: 'system',
      userAgent: null,
      requestId: null,
    });
    return { userId: id, created: true, roleGranted: true, passwordSynced: true, banned: false };
  }

  // ── ② 账号已存在：按环境变量校正口令与角色 ───────────────────────
  const passwordSynced = !(await verifyPassword(input.password, existing.password_hash));
  if (passwordSynced) {
    await deps.users.updatePasswordHash(existing.id, await hashPassword(input.password), now);
    // 【为什么清会话】口令被换掉通常意味着「上一次的口令不该再有效」；
    // 保留旧会话等于让口令轮换形同虚设。设备凭证与 MCP 令牌一并吊销。
    await revokeAllUserCredentials(deps.db, existing.id, now, 'password_sync');
    await writeAudit(deps.db, {
      actorUserId: 'system',
      actorRole: 'system',
      action: 'platform.user.password_sync',
      targetType: 'user',
      targetId: existing.id,
      result: 'success',
      beforeSnapshot: { password_source: 'existing' },
      afterSnapshot: { password_source: 'DEFAULT_PASSWORD' },
      reason: '默认管理员口令按环境变量校正（DEFAULT_PASSWORD）',
      ip: 'system',
      userAgent: null,
      requestId: null,
    });
  }

  const roleGranted = existing.platform_role !== 'super_admin';
  if (roleGranted) {
    await deps.users.setPlatformRole(existing.id, 'super_admin', now);
    await writeAudit(deps.db, {
      actorUserId: 'system',
      actorRole: 'system',
      action: 'platform.user.grant_superadmin',
      targetType: 'user',
      targetId: existing.id,
      result: 'success',
      beforeSnapshot: { platform_role: existing.platform_role },
      afterSnapshot: { platform_role: 'super_admin', source: 'DEFAULT_ADMIN' },
      reason: '默认管理员环境变量启动种子（DEFAULT_ADMIN）',
      ip: 'system',
      userAgent: null,
      requestId: null,
    });
  }

  return {
    userId: existing.id,
    created: false,
    roleGranted,
    passwordSynced,
    banned: existing.status === 'banned',
  };
}
