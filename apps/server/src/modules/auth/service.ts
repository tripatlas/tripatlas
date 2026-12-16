/**
 * 认证域服务。
 *
 * 选型（服务端技术选型）：**MVP 简化 = 邮箱 + 密码（scrypt）+ Bearer Token（服务端 session 表）**。
 * - 口令哈希：scrypt（`node:crypto`），绝不明文、绝不进任何响应与审计；
 * - session：明文 token 只在签发时返回一次，库里只存 `sha256(token)`；
 * - 封禁即时生效：每次请求都读用户状态（见 `middleware/auth.ts`）。
 */
import type { Database } from '../../db/driver/types.js';
import { hashPassword, newToken, sha256, verifyPassword } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { newId, nowIso } from '../../lib/ids.js';
import type { Logger } from '../../logger.js';
import type { MemberRepository } from '../members/repository.js';
import type { PlanRepository } from '../plans/repository.js';
import type { SessionRepository, UserRepository } from './repository.js';

/** 会话有效期（天）。 */
export const SESSION_TTL_DAYS = 30;

/** 认证服务依赖。 */
export interface AuthServiceDeps {
  /** 数据库句柄。 */
  db: Database;
  /** 用户仓储。 */
  users: UserRepository;
  /** 会话仓储。 */
  sessions: SessionRepository;
  /** 计划仓储（`/api/me` 需要计划名）。 */
  plans: PlanRepository;
  /** 成员仓储。 */
  members: MemberRepository;
  /** 日志器。 */
  logger: Logger;
}

/** 对外的用户视图（不含任何敏感字段）。 */
export interface PublicUser {
  id: string;
  email: string;
  display_name: string;
  platform_role: 'user' | 'super_admin';
  status: 'active' | 'banned';
  created_at: string;
  last_login_at: string | null;
}

/** 登录 / 注册结果。 */
export interface AuthResult {
  token: string;
  user: PublicUser;
}

/** 把用户行转成对外视图。 */
export function toPublicUser(row: {
  id: string;
  email: string;
  display_name: string;
  platform_role: 'user' | 'super_admin';
  status: 'active' | 'banned';
  created_at: string;
  last_login_at: string | null;
}): PublicUser {
  return {
    id: row.id,
    email: row.email,
    display_name: row.display_name,
    platform_role: row.platform_role,
    status: row.status,
    created_at: row.created_at,
    last_login_at: row.last_login_at,
  };
}

/**
 * 注册用户并签发会话。
 *
 * @param deps 依赖。
 * @param input 注册入参。
 * @returns token 与用户视图。
 */
export async function register(
  deps: AuthServiceDeps,
  input: { email: string; password: string; display_name: string; phone?: string | null },
): Promise<AuthResult> {
  const email = input.email.trim().toLowerCase();
  const existing = await deps.users.findByEmail(email);
  if (existing) {
    throw AppError.conflict({ field: 'email', reason: 'email_already_exists' }, '该邮箱已被注册');
  }

  const id = newId('user');
  const createdAt = nowIso();
  const passwordHash = hashPassword(input.password);

  await deps.users.create({
    id,
    email,
    phone: input.phone ?? null,
    passwordHash,
    displayName: input.display_name,
    createdAt,
  });

  const token = await issueSession(deps, id);
  const user = await deps.users.findById(id);
  if (!user) throw AppError.notFound('用户创建失败');

  deps.logger.info('auth.register', { actorId: id, requestId: undefined });
  return { token, user: toPublicUser(user) };
}

/**
 * 登录并签发会话。
 *
 * @param deps 依赖。
 * @param input 登录入参。
 * @returns token 与用户视图。
 */
export async function login(
  deps: AuthServiceDeps,
  input: { email: string; password: string },
): Promise<AuthResult> {
  const user = await deps.users.findByEmail(input.email.trim().toLowerCase());
  if (!user || !verifyPassword(input.password, user.password_hash)) {
    throw AppError.unauthorized('邮箱或密码不正确');
  }
  if (user.status === 'banned') {
    const until = user.banned_until ? `（至 ${user.banned_until}）` : '（永久）';
    throw new AppError(403, 'FORBIDDEN', { reason: 'account_banned' }, `账号已被封禁${until}`);
  }

  const token = await issueSession(deps, user.id);
  await deps.users.touchLastLogin(user.id);
  const refreshed = (await deps.users.findById(user.id)) ?? user;
  return { token, user: toPublicUser(refreshed) };
}

/**
 * 登出（删除会话）。
 *
 * @param deps 依赖。
 * @param token 明文 token。
 */
export async function logout(deps: AuthServiceDeps, token: string): Promise<void> {
  await deps.sessions.delete(sha256(token));
}

/**
 * `/api/me` 的数据装配。
 *
 * @param deps 依赖。
 * @param userId 当前用户 id。
 */
export async function getMe(
  deps: AuthServiceDeps,
  userId: string,
): Promise<{ user: PublicUser; memberships: MembershipView[] }> {
  const user = await deps.users.findById(userId);
  if (!user) throw AppError.notFound('用户不存在');

  const memberRows = await deps.members.listByUser(userId);
  const memberships: MembershipView[] = [];
  for (const member of memberRows) {
    const plan = await deps.plans.findById(member.plan_id);
    memberships.push({
      plan_id: member.plan_id,
      plan_name: plan?.name ?? '(已删除的计划)',
      member_id: member.member_id,
      role: member.role,
      status: member.status,
      joined_at: member.joined_at,
      plan_deleted: Boolean(plan?.deleted_at),
    });
  }
  return { user: toPublicUser(user), memberships };
}

/** `/api/me` 中的成员关系视图。 */
export interface MembershipView {
  plan_id: string;
  plan_name: string;
  member_id: string;
  role: 'owner' | 'admin' | 'participant';
  status: string;
  joined_at: string;
  plan_deleted: boolean;
}

/** 签发会话。 */
async function issueSession(deps: AuthServiceDeps, userId: string): Promise<string> {
  const token = newToken(32);
  const createdAt = nowIso();
  const expiresAt = new Date(Date.now() + SESSION_TTL_DAYS * 86_400_000).toISOString();
  await deps.sessions.create({ tokenHash: sha256(token), userId, createdAt, expiresAt });
  return token;
}
