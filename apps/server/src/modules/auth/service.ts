/**
 * 认证域服务。
 *
 * 选型（服务端技术选型）：**MVP 简化 = 邮箱 + 密码（scrypt）+ Bearer Token（服务端 session 表）**。
 * - 口令哈希：scrypt（`node:crypto`），绝不明文、绝不进任何响应与审计；
 * - session：明文 token 只在签发时返回一次，库里只存 `sha256(token)`；
 * - 封禁即时生效：每次请求都读用户状态（见 `middleware/auth.ts`）。
 */
import type { Database, Tx } from '../../db/driver/types.js';
import { hashPassword, newToken, sha256, verifyPassword } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { writeAudit } from '../../lib/audit.js';
import { addDaysIso, newId, nowIso } from '../../lib/ids.js';
import type { Logger } from '../../logger.js';
import { consumeEmailCodeTx, verifyEmailCode } from '../access/emailCodes.js';
import {
  computeInviteLinkStatus,
  consumeInviteLinkTx,
  findInviteLinkByToken,
  recordInviteRegistrationTx,
  type InviteLinkRow,
  type InviteLinkStatus,
} from '../access/inviteLinks.js';
import { getRegistrationPolicy } from '../access/registrationPolicy.js';
import type { MemberRepository } from '../members/repository.js';
import type { PlanRepository } from '../plans/repository.js';
import type { SessionRepository, UserRepository, UserRow } from './repository.js';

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
  /** 登录失败锁定：窗口内允许的最大连续失败次数。 */
  loginMaxFailures?: number;
  /** 登录失败锁定时长（毫秒）。 */
  loginLockMs?: number;
  /** 登录失败计数窗口（毫秒）。 */
  loginFailureWindowMs?: number;
  /** 账号自助注销冷静期天数（缺省 7 天）。 */
  accountDeletionCoolingOffDays?: number;
  /** 应用密钥（校验邮箱验证码 HMAC 用；开启邮箱验证时必填）。 */
  secretKey?: string;
}

/** 注册操作的请求上下文（审计用）。 */
export interface RegisterActor {
  ip?: string;
  userAgent?: string | null;
  requestId?: string | null;
}

/** 账号自助注销冷静期默认天数。 */
export const ACCOUNT_DELETION_COOLING_OFF_DAYS = 7;

/** 登录失败锁定默认值（未注入配置时使用）。 */
const DEFAULT_LOGIN_MAX_FAILURES = 5;
const DEFAULT_LOGIN_LOCK_MS = 15 * 60 * 1000;
const DEFAULT_LOGIN_FAILURE_WINDOW_MS = 15 * 60 * 1000;

/**
 * 固定 dummy 哈希：账号不存在时也执行一次同参数 scrypt，避免通过响应时延枚举邮箱。
 * 该哈希对应任意随机密码，仅用于恒定工作量校验，不用于任何真实账号。
 */
const DUMMY_PASSWORD_HASH =
  'scrypt$16384$8$1$AQEBAQEBAQEBAQEBAQEBAQ==$qLhujLzY8OI+80yxgnwBbFh4SSaiAuNebN0L50FTOR1X5y/f+OKVYdvT7SrmJ6BgoI+Y24dYVgizaApHQ+eKoQ==';

interface AttemptBucket {
  failures: number[];
  lockedUntil: number;
}

interface LoginProtectionState {
  emails: Map<string, AttemptBucket>;
  ips: Map<string, AttemptBucket>;
  global: AttemptBucket;
}

/**
 * 进程内登录失败记录（单实例部署）：按数据库实例隔离，分别维护邮箱、IP 与全局维度。
 *
 * - 邮箱维度只做失败后的渐进退避延迟，不按邮箱硬锁，避免攻击者用错误密码锁死任意受害者账号；
 * - IP 与全局维度达到阈值后锁定，防止通过轮换随机邮箱或伪造多账号绕过登录限制。
 */
const loginProtectionByDb = new WeakMap<object, LoginProtectionState>();

function loginStateFor(deps: AuthServiceDeps): LoginProtectionState {
  let state = loginProtectionByDb.get(deps.db);
  if (!state) {
    state = { emails: new Map(), ips: new Map(), global: { failures: [], lockedUntil: 0 } };
    loginProtectionByDb.set(deps.db, state);
  }
  return state;
}

function pruneAttemptMap(map: Map<string, AttemptBucket>, now: number, windowMs: number): void {
  if (map.size < 2048) return;
  for (const [key, state] of map) {
    const expiredFailures = state.failures.every((at) => at <= now - windowMs);
    if (state.lockedUntil <= now && expiredFailures) map.delete(key);
  }
  while (map.size > 10_000) {
    const oldest = map.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function recentFailures(bucket: AttemptBucket, now: number, windowMs: number): number[] {
  bucket.failures = bucket.failures.filter((at) => at > now - windowMs);
  return bucket.failures;
}

function recordBucketFailure(bucket: AttemptBucket, now: number, windowMs: number): number[] {
  const failures = recentFailures(bucket, now, windowMs);
  failures.push(now);
  return failures;
}

function throwLoginLocked(lockedUntil: number, now: number, scope: 'ip' | 'global'): never {
  const retryAfterMs = Math.max(1000, lockedUntil - now);
  throw new AppError(
    429,
    'RATE_LIMITED',
    {
      reason: 'login_locked',
      scope,
      retry_after_ms: retryAfterMs,
      retry_after_seconds: Math.ceil(retryAfterMs / 1000),
    },
    '登录失败次数过多，请稍后重试',
  );
}

/**
 * 已存在（与不存在）账号失败后的渐进退避延迟：超过阈值后按指数增长并封顶。
 * 只延迟失败的响应，不拦截正确口令登录，避免按邮箱实施锁定型 DoS。
 */
export function computeLoginBackoffMs(failureCount: number, maxFailures: number, lockMs: number): number {
  if (failureCount <= maxFailures || lockMs <= 0) return 0;
  const extra = failureCount - maxFailures;
  const cap = Math.min(lockMs, 5000);
  return Math.min(cap, 100 * 2 ** Math.min(extra - 1, 6));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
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
  deletion_requested_at: string | null;
  deletion_scheduled_at: string | null;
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
  deletion_requested_at?: string | null;
  deletion_scheduled_at?: string | null;
}): PublicUser {
  return {
    id: row.id,
    email: row.email,
    display_name: row.display_name,
    platform_role: row.platform_role,
    status: row.status,
    created_at: row.created_at,
    last_login_at: row.last_login_at,
    deletion_requested_at: row.deletion_requested_at ?? null,
    deletion_scheduled_at: row.deletion_scheduled_at ?? null,
  };
}

/**
 * 判断账号的临时封禁是否已到期（永久封禁 `banned_until = null` 永不到期）。
 *
 * @param user 用户行（或含状态与封禁截止时间的视图）。
 * @param nowMs 当前时间戳（毫秒，测试可注入）。
 */
export function isBanExpired(
  user: { status: 'active' | 'banned'; banned_until: string | null },
  nowMs: number = Date.now(),
): boolean {
  if (user.status !== 'banned' || !user.banned_until) return false;
  const untilMs = Date.parse(user.banned_until);
  return Number.isFinite(untilMs) && untilMs <= nowMs;
}

/**
 * 临时封禁到期后自动恢复为 active。
 *
 * 登录、会话鉴权与设备鉴权都走这里：已到期的 `banned_until` 不会让账号永久停留在 banned。
 *
 * @param deps 依赖（只需要用户仓储）。
 * @param user 用户行。
 * @param nowMs 当前时间戳（毫秒，测试可注入）。
 * @returns 恢复后的用户行；未到期或未封禁时原样返回。
 */
export async function restoreExpiredBanIfNeeded<T extends Pick<UserRow, 'id' | 'status' | 'banned_until'>>(
  deps: { users: UserRepository },
  user: T,
  nowMs: number = Date.now(),
): Promise<T> {
  if (!isBanExpired(user, nowMs)) return user;
  const at = new Date(nowMs).toISOString();
  await deps.users.setBanned(user.id, false, null, null, at);
  return { ...user, status: 'active', banned_until: null, ban_reason: null, updated_at: at };
}

function inviteErrorForStatus(status: InviteLinkStatus | 'invalid' | 'missing'): AppError {
  switch (status) {
    case 'missing':
      return new AppError(403, 'FORBIDDEN', { reason: 'invite_required' }, '当前仅限邀请注册，请使用邀请链接');
    case 'expired':
      return new AppError(403, 'FORBIDDEN', { reason: 'invite_expired' }, '邀请链接已过期');
    case 'revoked':
      return new AppError(403, 'FORBIDDEN', { reason: 'invite_revoked' }, '邀请链接已被吊销');
    case 'used_up':
      return new AppError(403, 'FORBIDDEN', { reason: 'invite_used_up' }, '邀请链接名额已用完');
    case 'paused':
      return new AppError(403, 'FORBIDDEN', { reason: 'invite_paused' }, '邀请链接已暂停');
    default:
      return new AppError(403, 'FORBIDDEN', { reason: 'invite_invalid' }, '邀请链接无效');
  }
}

/** 注册失败统一错误：不暴露邮箱是否已被注册，避免账号枚举。 */
function registrationUnavailableError(): AppError {
  return AppError.conflict({ reason: 'registration_unavailable' }, '注册未完成，请稍后重试或直接登录');
}

/**
 * 注册用户并签发会话。
 *
 * 流程遵守平台注册策略：
 * - `closed` 一律拒绝注册；
 * - `invite_only` 必须携带有效邀请链接；`open` 时携带有效邀请链接也会记录来源并扣减名额；
 * - 开启邮箱验证时必须在事务前校验验证码；邀请名额扣减、验证码消费、建用户、来源记录与审计在同一事务内完成，
 *   失败不会扣减邀请名额；
 * - 验证通过前不创建用户行；重复邮箱在完成同等口令哈希后返回统一失败错误，不暴露邮箱是否已存在；
 *
 * @param deps 依赖。
 * @param input 注册入参。
 * @param actor 请求上下文（审计用）。
 * @returns token 与用户视图。
 */
export async function register(
  deps: AuthServiceDeps,
  input: {
    email: string;
    password: string;
    display_name: string;
    phone?: string | null;
    verification_code?: string;
    invite_token?: string;
  },
  actor: RegisterActor = {},
): Promise<AuthResult> {
  const email = input.email.trim().toLowerCase();
  const ip = actor.ip ?? 'unknown';
  const userAgent = actor.userAgent ?? null;
  const requestId = actor.requestId ?? null;
  const policy = await getRegistrationPolicy(deps.db);
  if (policy.mode === 'closed') {
    throw new AppError(403, 'FORBIDDEN', { reason: 'registration_closed' }, '当前已暂停注册');
  }

  const inviteToken = (input.invite_token ?? '').trim();
  let inviteRow: InviteLinkRow | undefined;
  if (inviteToken) {
    inviteRow = await findInviteLinkByToken(deps.db, inviteToken);
  }
  if (policy.mode === 'invite_only') {
    if (!inviteToken) throw inviteErrorForStatus('missing');
    if (!inviteRow) throw inviteErrorForStatus('invalid');
    const status = computeInviteLinkStatus(inviteRow, policy.mode, Date.now());
    if (status !== 'valid') throw inviteErrorForStatus(status);
  } else if (inviteRow && computeInviteLinkStatus(inviteRow, policy.mode, Date.now()) !== 'valid') {
    // 开放注册下携带无效 / 过期 / 已用完的邀请链接不阻断注册，只忽略来源记录。
    inviteRow = undefined;
  }

  let verifiedCode: { id: string; codeHash: string } | null = null;
  if (policy.email_verification_enabled) {
    const code = (input.verification_code ?? '').trim();
    if (!code) {
      throw new AppError(
        400,
        'VALIDATION_FAILED',
        { reason: 'verification_code_required', fields: { verification_code: '请输入邮箱验证码' } },
        '请输入邮箱验证码',
      );
    }
    if (!deps.secretKey) throw new Error('缺少 secretKey，无法校验邮箱验证码');
    const verified = await verifyEmailCode(
      { db: deps.db, secretKey: deps.secretKey },
      { purpose: 'register', email, code },
    );
    verifiedCode = { id: verified.id, codeHash: verified.codeHash };
  }

  const id = newId('user');
  const createdAt = nowIso();
  const passwordHash = await hashPassword(input.password);
  let inviteLinkUsed: string | null = null;
  const requiresInvite = policy.mode === 'invite_only' || Boolean(inviteRow);

  await deps.db.transaction(async (tx) => {
    const duplicate = await tx.query<{ id: string }>(
      'SELECT id FROM users WHERE email = ? AND deleted_at IS NULL',
      [email],
    );
    if (duplicate.rows.length > 0) {
      throw registrationUnavailableError();
    }

    if (requiresInvite) {
      if (!inviteToken) throw inviteErrorForStatus('missing');
      const txLink = await findInviteLinkByToken(tx, inviteToken);
      if (!txLink) {
        if (policy.mode === 'invite_only') throw inviteErrorForStatus('invalid');
      } else {
        const status = computeInviteLinkStatus(txLink, policy.mode, Date.now());
        if (status !== 'valid') {
          if (policy.mode === 'invite_only') throw inviteErrorForStatus(status);
        } else {
          const consumed = await consumeInviteLinkTx(tx, txLink.id, createdAt);
          if (!consumed) {
            if (policy.mode === 'invite_only') {
              const refreshed = await findInviteLinkByToken(tx, inviteToken);
              throw inviteErrorForStatus(
                refreshed ? computeInviteLinkStatus(refreshed, policy.mode, Date.now()) : 'invalid',
              );
            }
          } else {
            inviteLinkUsed = txLink.id;
          }
        }
      }
    }

    if (verifiedCode) {
      await consumeEmailCodeTx(tx, {
        id: verifiedCode.id,
        codeHash: verifiedCode.codeHash,
        purpose: 'register',
        email,
      });
    }

    const searchText = [input.display_name, email, input.phone ?? null].filter(Boolean).join(' ').toLowerCase();
    await tx.exec(
      `INSERT INTO users (id, email, phone, password_hash, display_name, platform_role, status,
                          search_text, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'user', 'active', ?, ?, ?)`,
      [id, email, input.phone ?? null, passwordHash, input.display_name, searchText, createdAt, createdAt],
    );
    if (inviteLinkUsed) {
      await recordInviteRegistrationTx(tx, inviteLinkUsed, id, createdAt);
    }
    await writeAudit(tx, {
      actorUserId: id,
      actorRole: 'user',
      action: 'auth.register',
      targetType: 'user',
      targetId: id,
      result: 'success',
      afterSnapshot: {
        mode: policy.mode,
        mail_verification: policy.email_verification_enabled,
        via_invite_link_id: inviteLinkUsed,
        display_name: input.display_name,
      },
      reason: null,
      ip,
      userAgent,
      requestId,
    });
  });

  const token = await issueSession(deps, id);
  const user = await deps.users.findById(id);
  if (!user) throw AppError.notFound('用户创建失败');

  deps.logger.info('auth.register', { actorId: id, requestId: requestId ?? undefined });
  return { token, user: toPublicUser(user) };
}

/** 登录请求上下文（限流维度：IP 与审计/设备识别用）。 */
export interface LoginActor {
  ip?: string;
  userAgent?: string | null;
  requestId?: string | null;
}

/**
 * 登录并签发会话。
 *
 * 防暴力破解与防按邮箱锁号 DoS：
 * - 全局与 IP 维度失败达到阈值后返回 429（轮换随机邮箱或账号无法绕过）；
 * - 邮箱维度不硬锁，仅在失败响应前按失败次数渐进退避；正确口令不受邮箱失败次数拦截，
 *   攻击者无法通过故意输错密码锁死任意受害者邮箱；
 * - 不存在账号仍执行 dummy scrypt，且与错误密码返回同一错误与同等退避，避免枚举。
 *
 * @param deps 依赖。
 * @param input 登录入参。
 * @param actor 请求上下文（IP 等）。
 * @returns token 与用户视图。
 */
export async function login(
  deps: AuthServiceDeps,
  input: { email: string; password: string },
  actor: LoginActor = {},
): Promise<AuthResult> {
  const normalizeEmail = input.email.trim().toLowerCase();
  const maxFailures = Math.max(1, deps.loginMaxFailures ?? DEFAULT_LOGIN_MAX_FAILURES);
  const lockMs = Math.max(0, deps.loginLockMs ?? DEFAULT_LOGIN_LOCK_MS);
  const windowMs = Math.max(1, deps.loginFailureWindowMs ?? DEFAULT_LOGIN_FAILURE_WINDOW_MS);
  const ipMaxFailures = Math.max(1, maxFailures * 2);
  const globalMaxFailures = Math.max(10, maxFailures * 5);
  const now = Date.now();
  const state = loginStateFor(deps);
  const ipKey = actor.ip?.trim() || 'unknown';

  const globalBucket = state.global;
  if (globalBucket.lockedUntil > now) throwLoginLocked(globalBucket.lockedUntil, now, 'global');
  if (globalBucket.lockedUntil > 0 && globalBucket.lockedUntil <= now) {
    globalBucket.lockedUntil = 0;
    globalBucket.failures = [];
  }
  let ipBucket = state.ips.get(ipKey);
  if (ipBucket && ipBucket.lockedUntil > now) throwLoginLocked(ipBucket.lockedUntil, now, 'ip');
  if (ipBucket && ipBucket.lockedUntil > 0 && ipBucket.lockedUntil <= now) {
    ipBucket.lockedUntil = 0;
    ipBucket.failures = [];
  }

  const user = await deps.users.findByEmail(normalizeEmail);
  // 账号不存在时仍校验固定 dummy 哈希，保证与错误密码具有相同的 scrypt 工作量。
  const passwordOk = await verifyPassword(input.password, user?.password_hash ?? DUMMY_PASSWORD_HASH);
  if (!user || !passwordOk) {
    const emailBucket = state.emails.get(normalizeEmail) ?? { failures: [], lockedUntil: 0 };
    const emailFailures = recordBucketFailure(emailBucket, now, windowMs);
    emailBucket.lockedUntil = 0;
    state.emails.set(normalizeEmail, emailBucket);

    ipBucket ??= { failures: [], lockedUntil: 0 };
    const ipFailures = recordBucketFailure(ipBucket, now, windowMs);
    if (lockMs > 0 && ipFailures.length >= ipMaxFailures) {
      ipBucket.lockedUntil = Math.max(ipBucket.lockedUntil, now + lockMs);
    }
    state.ips.set(ipKey, ipBucket);

    const globalFailures = recordBucketFailure(globalBucket, now, windowMs);
    if (lockMs > 0 && globalFailures.length >= globalMaxFailures) {
      globalBucket.lockedUntil = Math.max(globalBucket.lockedUntil, now + lockMs);
    }

    pruneAttemptMap(state.emails, now, windowMs);
    pruneAttemptMap(state.ips, now, windowMs);

    // 仅对失败响应退避；正确口令不会因同邮箱历史失败被拒绝。
    const backoffMs = computeLoginBackoffMs(emailFailures.length, maxFailures, lockMs);
    if (backoffMs > 0) await sleep(backoffMs);
    throw AppError.unauthorized('邮箱或密码不正确');
  }
  state.emails.delete(normalizeEmail);
  const activeUser = await restoreExpiredBanIfNeeded(deps, user);
  if (activeUser.status === 'banned') {
    const until = activeUser.banned_until ? `（至 ${activeUser.banned_until}）` : '（永久）';
    throw new AppError(403, 'FORBIDDEN', { reason: 'account_banned' }, `账号已被封禁${until}`);
  }

  const token = await issueSession(deps, activeUser.id);
  await deps.users.touchLastLogin(activeUser.id);
  const refreshed = (await deps.users.findById(activeUser.id)) ?? activeUser;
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

export interface AccountDeletionBlocker {
  code: 'owns_plans' | 'super_admin' | string;
  count: number;
  message: string;
  plans?: Array<{ id: string; name: string }>;
}

/** 账号注销状态视图。 */
export interface AccountDeletionStatus {
  status: 'none' | 'pending';
  requested_at: string | null;
  scheduled_at: string | null;
  cooling_off_days: number;
  blockers: AccountDeletionBlocker[];
}

/** 账号注销操作的请求上下文（审计用）。 */
export interface AccountDeletionActor {
  ip: string;
  userAgent?: string | null;
  requestId?: string | null;
}

function coolingOffDays(deps: AuthServiceDeps): number {
  const days = deps.accountDeletionCoolingOffDays ?? ACCOUNT_DELETION_COOLING_OFF_DAYS;
  return Number.isInteger(days) && days >= 1 ? days : ACCOUNT_DELETION_COOLING_OFF_DAYS;
}

/**
 * 计算账号注销的前置条件阻塞项：名下仍有计划（含回收站中的计划），
 * 或仍持有平台超级管理员身份（需先由其他超管回收）。
 */
export async function collectAccountDeletionBlockers(
  deps: { db: Database | Tx },
  user: { id: string; platform_role: 'user' | 'super_admin' },
): Promise<AccountDeletionBlocker[]> {
  const blockers: AccountDeletionBlocker[] = [];
  const owned = await deps.db.query<{ id: string; name: string }>(
    'SELECT id, name FROM plans WHERE owner_user_id = ? ORDER BY created_at ASC, id ASC',
    [user.id],
  );
  if (owned.rows.length > 0) {
    const names = owned.rows
      .slice(0, 3)
      .map((row) => row.name)
      .join('、');
    blockers.push({
      code: 'owns_plans',
      count: owned.rows.length,
      message: `名下仍有 ${owned.rows.length} 个计划（${names}${owned.rows.length > 3 ? ' 等' : ''}），请先转移所有权或彻底删除后再申请注销`,
      plans: owned.rows.map((row) => ({ id: row.id, name: row.name })),
    });
  }
  if (user.platform_role === 'super_admin') {
    blockers.push({
      code: 'super_admin',
      count: 1,
      message: '当前账号仍是平台超级管理员，需先由其他超级管理员回收超管身份',
    });
  }
  return blockers;
}

async function buildAccountDeletionStatus(
  deps: AuthServiceDeps,
  user: NonNullable<Awaited<ReturnType<UserRepository['findById']>>>,
): Promise<AccountDeletionStatus> {
  const blockers = await collectAccountDeletionBlockers(deps, user);
  const pending = Boolean(user.deletion_requested_at && user.deletion_scheduled_at);
  return {
    status: pending ? 'pending' : 'none',
    requested_at: pending ? user.deletion_requested_at : null,
    scheduled_at: pending ? user.deletion_scheduled_at : null,
    cooling_off_days: coolingOffDays(deps),
    blockers,
  };
}

/** 读取当前账号的自助注销状态（含当前阻塞项）。 */
export async function getAccountDeletionStatus(
  deps: AuthServiceDeps,
  userId: string,
): Promise<AccountDeletionStatus> {
  const user = await deps.users.findById(userId);
  if (!user) throw AppError.notFound('用户不存在');
  return buildAccountDeletionStatus(deps, user);
}

/**
 * 申请自助注销：前置条件未满足时写失败审计并返回 409（含阻塞项提示）；
 * 通过后记录冷静期到期时间（默认 7 天），期间可任意撤销。
 */
export async function requestAccountDeletion(
  deps: AuthServiceDeps,
  userId: string,
  actor?: AccountDeletionActor,
): Promise<AccountDeletionStatus> {
  const user = await deps.users.findById(userId);
  if (!user) throw AppError.notFound('用户不存在');
  if (user.deletion_requested_at && user.deletion_scheduled_at) {
    return buildAccountDeletionStatus(deps, user);
  }
  const blockers = await collectAccountDeletionBlockers(deps, user);
  const days = coolingOffDays(deps);
  if (blockers.length > 0) {
    await writeAudit(deps.db, {
      actorUserId: user.id,
      actorRole: user.platform_role,
      action: 'account.deletion.request',
      targetType: 'user',
      targetId: user.id,
      result: 'failed',
      afterSnapshot: {
        requested_reason: 'preconditions_unresolved',
        blockers,
        cooling_off_days: days,
      },
      reason: 'preconditions_unresolved',
      ip: actor?.ip ?? 'system',
      userAgent: actor?.userAgent ?? null,
      requestId: actor?.requestId ?? null,
    });
    throw AppError.conflict(
      { reason: 'account_deletion_blocked', blockers },
      `无法申请注销：${blockers.map((blocker) => blocker.message).join('；')}`,
    );
  }
  const requestedAt = nowIso();
  const scheduledAt = addDaysIso(requestedAt, days);
  await deps.users.setDeletionRequest(user.id, requestedAt, scheduledAt, requestedAt);
  await writeAudit(deps.db, {
    actorUserId: user.id,
    actorRole: user.platform_role,
    action: 'account.deletion.request',
    targetType: 'user',
    targetId: user.id,
    result: 'success',
    afterSnapshot: {
      status: 'pending',
      requested_at: requestedAt,
      scheduled_at: scheduledAt,
      cooling_off_days: days,
    },
    reason: null,
    ip: actor?.ip ?? 'system',
    userAgent: actor?.userAgent ?? null,
    requestId: actor?.requestId ?? null,
  });
  deps.logger.info('account.deletion.requested', { userId: user.id, scheduledAt, coolingOffDays: days });
  const refreshed = (await deps.users.findById(user.id)) ?? user;
  return buildAccountDeletionStatus(deps, refreshed);
}

/** 撤销注销申请（未申请时幂等返回当前状态）。 */
export async function cancelAccountDeletion(
  deps: AuthServiceDeps,
  userId: string,
  actor?: AccountDeletionActor,
): Promise<AccountDeletionStatus> {
  const user = await deps.users.findById(userId);
  if (!user) throw AppError.notFound('用户不存在');
  if (!user.deletion_requested_at && !user.deletion_scheduled_at) {
    return buildAccountDeletionStatus(deps, user);
  }
  const at = nowIso();
  await deps.users.clearDeletionRequest(user.id, at);
  await writeAudit(deps.db, {
    actorUserId: user.id,
    actorRole: user.platform_role,
    action: 'account.deletion.cancel',
    targetType: 'user',
    targetId: user.id,
    result: 'success',
    beforeSnapshot: {
      requested_at: user.deletion_requested_at,
      scheduled_at: user.deletion_scheduled_at,
    },
    reason: null,
    ip: actor?.ip ?? 'system',
    userAgent: actor?.userAgent ?? null,
    requestId: actor?.requestId ?? null,
  });
  deps.logger.info('account.deletion.cancelled', { userId: user.id });
  const refreshed = (await deps.users.findById(user.id)) ?? { ...user, deletion_requested_at: null, deletion_scheduled_at: null };
  return buildAccountDeletionStatus(deps, refreshed);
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

/** 签发普通 Web 会话（登录、注册及设备凭证兑换在线扩展会话共用）。 */
export async function issueSession(deps: AuthServiceDeps, userId: string): Promise<string> {
  const token = newToken(32);
  const createdAt = nowIso();
  const expiresAt = new Date(Date.now() + SESSION_TTL_DAYS * 86_400_000).toISOString();
  await deps.sessions.create({ tokenHash: sha256(token), userId, createdAt, expiresAt });
  return token;
}
