/**
 * 平台治理服务。
 *
 * 【强制写审计】平台级查询**本身**也被记录（`platform.plan.list` / `platform.user.list` /
 * `audit_log.view`），连同查询条件、结果条数、耗时；`total > 1000` 时标 `large_result`。
 * 【被拒绝也写审计】被拒绝的操作（403）同样写审计，`action` 带 `_denied` 后缀。
 * 【超管默认禁止项】金额篡改 / 代付 / 删分享链接 / 自助提权 —— 由
 * `lib/superAdminGuard.ts` 判定，命中即**先写审计再 403**。
 */
import type { Config } from '../../config.js';
import type { Database } from '../../db/driver/types.js';
import { writeAudit, writeDeniedAudit } from '../../lib/audit.js';
import { hashPassword, maskEmail, maskPhone, newToken, sha256 } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { enforceSuperAdminPolicy } from '../../lib/superAdminGuard.js';
import { newId, nowIso } from '../../lib/ids.js';
import type { Logger } from '../../logger.js';
import type { SessionRepository, UserRepository } from '../auth/repository.js';
import { revokeAllUserCredentials } from '../auth/revocation.js';
import {
  AdminRepository,
  type AdminAuditQuery,
  type AdminBreakGlassGrantRow,
  type AdminPlanContent,
  type AdminPlanQuery,
  type AdminUserQuery,
} from './repository.js';

/** 平台治理服务依赖。 */
export interface AdminServiceDeps {
  /** 数据库句柄。 */
  db: Database;
  /** 平台治理仓储。 */
  admin: AdminRepository;
  /** 用户仓储。 */
  users: UserRepository;
  /** 会话仓储（封禁后强制下线）。 */
  sessions: SessionRepository;
  /** 日志器。 */
  logger: Logger;
  /** 配置（break-glass 默认 TTL）。 */
  config: Pick<Config, 'adminBreakGlassTtlMinutes'>;
}

/** 操作者上下文。 */
export interface ActorContext {
  userId: string;
  platformRole: string;
  ip: string;
  userAgent: string | null;
  requestId: string | null;
}

/** 平台计划列表响应。 */
export interface AdminPlanListResponse {
  items: unknown[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  tookMs: number;
  isLargeResult: boolean;
}

/**
 * 平台计划列表。
 *
 * @param deps 依赖。
 * @param query 查询条件。
 * @param actor 操作者。
 */
export async function listPlans(
  deps: AdminServiceDeps,
  query: AdminPlanQuery,
  actor: ActorContext,
): Promise<AdminPlanListResponse> {
  const startedAt = Date.now();
  const { items, total } = await deps.admin.listPlans(query);
  const tookMs = Date.now() - startedAt;

  await writeAudit(deps.db, {
    actorUserId: actor.userId,
    actorRole: actor.platformRole,
    action: 'platform.plan.list',
    targetType: 'plan',
    targetId: null,
    result: 'success',
    afterSnapshot: { filters: query, total, page: query.page, pageSize: query.pageSize, tookMs, large_result: total > 1000 },
    reason: null,
    ip: actor.ip,
    userAgent: actor.userAgent,
    requestId: actor.requestId,
  });

  return {
    items,
    page: query.page,
    pageSize: query.pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
    tookMs,
    isLargeResult: total > 1000,
  };
}

/**
 * 平台用户列表。
 *
 * @param deps 依赖。
 * @param query 查询条件。
 * @param actor 操作者。
 */
export async function listUsers(
  deps: AdminServiceDeps,
  query: AdminUserQuery,
  actor: ActorContext,
): Promise<AdminPlanListResponse> {
  const startedAt = Date.now();
  const { items, total } = await deps.admin.listUsers(query);
  const tookMs = Date.now() - startedAt;

  await writeAudit(deps.db, {
    actorUserId: actor.userId,
    actorRole: actor.platformRole,
    action: 'platform.user.list',
    targetType: 'user',
    targetId: null,
    result: 'success',
    afterSnapshot: { filters: query, total, page: query.page, pageSize: query.pageSize, tookMs, large_result: total > 1000 },
    reason: null,
    ip: actor.ip,
    userAgent: actor.userAgent,
    requestId: actor.requestId,
  });

  return {
    items,
    page: query.page,
    pageSize: query.pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
    tookMs,
    isLargeResult: total > 1000,
  };
}

/**
 * 审计日志列表—— **只有 GET，没有任何 update / delete 变体**。
 *
 * @param deps 依赖。
 * @param query 查询条件。
 * @param actor 操作者。
 */
export async function listAuditLogs(
  deps: AdminServiceDeps,
  query: AdminAuditQuery,
  actor: ActorContext,
): Promise<AdminPlanListResponse> {
  const startedAt = Date.now();
  const { items, total } = await deps.admin.listAuditLogs(query);
  const tookMs = Date.now() - startedAt;

  await writeAudit(deps.db, {
    actorUserId: actor.userId,
    actorRole: actor.platformRole,
    action: 'audit_log.view',
    targetType: 'audit_log',
    targetId: null,
    result: 'success',
    afterSnapshot: { filters: query, total, page: query.page, pageSize: query.pageSize, tookMs, large_result: total > 1000 },
    reason: null,
    ip: actor.ip,
    userAgent: actor.userAgent,
    requestId: actor.requestId,
  });

  return {
    items,
    page: query.page,
    pageSize: query.pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
    tookMs,
    isLargeResult: total > 1000,
  };
}

/**
 * 封禁账号。
 *
 * @param deps 依赖。
 * @param userId 目标用户。
 * @param reason 封禁理由（必填）。
 * @param bannedUntil 解封时间（可空 = 永久）。
 * @param actor 操作者。
 */
export async function banUser(
  deps: AdminServiceDeps,
  userId: string,
  reason: string,
  bannedUntil: string | null,
  actor: ActorContext,
): Promise<{ id: string; status: string; banned_until: string | null }> {
  if (userId === actor.userId) {
    await writeDeniedAudit(deps.db, {
      actorUserId: actor.userId,
      actorRole: actor.platformRole,
      action: 'platform.user.ban',
      targetType: 'user',
      targetId: userId,
      reason: '超管不能封禁自己',
      ip: actor.ip,
      userAgent: actor.userAgent,
      requestId: actor.requestId,
    });
    throw AppError.forbidden({ reason: 'cannot_ban_self' }, '不能封禁自己');
  }
  const target = await deps.users.findById(userId);
  if (!target) throw AppError.notFound('用户不存在');

  await deps.users.setBanned(userId, true, reason, bannedUntil);
  await revokeAllUserCredentials(deps.db, userId, nowIso(), 'account_banned');

  await writeAudit(deps.db, {
    actorUserId: actor.userId,
    actorRole: actor.platformRole,
    action: 'platform.user.ban',
    targetType: 'user',
    targetId: userId,
    result: 'success',
    beforeSnapshot: { status: target.status },
    afterSnapshot: { status: 'banned', banned_until: bannedUntil },
    reason,
    ip: actor.ip,
    userAgent: actor.userAgent,
    requestId: actor.requestId,
  });

  return { id: userId, status: 'banned', banned_until: bannedUntil };
}

/**
 * 解封账号。
 *
 * @param deps 依赖。
 * @param userId 目标用户。
 * @param actor 操作者。
 */
export async function unbanUser(
  deps: AdminServiceDeps,
  userId: string,
  actor: ActorContext,
): Promise<{ id: string; status: string }> {
  const target = await deps.users.findById(userId);
  if (!target) throw AppError.notFound('用户不存在');

  await deps.users.setBanned(userId, false, null, null);
  await writeAudit(deps.db, {
    actorUserId: actor.userId,
    actorRole: actor.platformRole,
    action: 'platform.user.unban',
    targetType: 'user',
    targetId: userId,
    result: 'success',
    beforeSnapshot: { status: target.status },
    afterSnapshot: { status: 'active' },
    reason: null,
    ip: actor.ip,
    userAgent: actor.userAgent,
    requestId: actor.requestId,
  });

  return { id: userId, status: 'active' };
}

/**
 * 重置密码—— 一次性链接，30 分钟 / 1 次；**审计不含任何口令信息**。
 *
 * @param deps 依赖。
 * @param userId 目标用户。
 * @param actor 操作者。
 */
export async function passwordReset(
  deps: AdminServiceDeps,
  userId: string,
  actor: ActorContext,
): Promise<{ reset_sent: true; expires_in: number }> {
  const target = await deps.users.findById(userId);
  if (!target) throw AppError.notFound('用户不存在');

  const token = newToken(32);
  const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  await deps.db.exec(
    'INSERT INTO password_resets (id, user_id, token_hash, expires_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    [newId('preset'), userId, sha256(token), expiresAt, actor.userId, nowIso()],
  );
  await revokeAllUserCredentials(deps.db, userId, nowIso(), 'password_reset');

  // 审计只记「发了一个重置链接」，**不记任何口令 / 令牌内容**。
  await writeAudit(deps.db, {
    actorUserId: actor.userId,
    actorRole: actor.platformRole,
    action: 'platform.user.password_reset',
    targetType: 'user',
    targetId: userId,
    result: 'success',
    afterSnapshot: { reset_sent: true, expires_in: 1800 },
    reason: null,
    ip: actor.ip,
    userAgent: actor.userAgent,
    requestId: actor.requestId,
  });

  return { reset_sent: true, expires_in: 1800 };
}

/**
 * 授予超级管理员。
 *
 * @param deps 依赖。
 * @param userId 目标用户。
 * @param reason 授予理由（必填）。
 * @param actor 操作者。
 */
export async function grantSuperAdmin(
  deps: AdminServiceDeps,
  userId: string,
  reason: string,
  actor: ActorContext,
): Promise<{ id: string; platform_role: string }> {
  await enforceSuperAdminPolicy({
    db: deps.db,
    kind: 'self_elevation',
    action: 'platform.user.grant_superadmin',
    payload: {},
    actorUserId: actor.userId,
    actorRole: actor.platformRole,
    targetType: 'user',
    targetId: userId,
    ip: actor.ip,
    userAgent: actor.userAgent,
    requestId: actor.requestId,
  });

  const target = await deps.users.findById(userId);
  if (!target) throw AppError.notFound('用户不存在');
  if (target.platform_role === 'super_admin') {
    throw AppError.conflict({ reason: 'already_super_admin' }, '该用户已是超级管理员');
  }

  await deps.users.setPlatformRole(userId, 'super_admin');
  await writeAudit(deps.db, {
    actorUserId: actor.userId,
    actorRole: actor.platformRole,
    action: 'platform.user.grant_superadmin',
    targetType: 'user',
    targetId: userId,
    result: 'success',
    beforeSnapshot: { platform_role: target.platform_role },
    afterSnapshot: { platform_role: 'super_admin' },
    reason,
    ip: actor.ip,
    userAgent: actor.userAgent,
    requestId: actor.requestId,
  });

  return { id: userId, platform_role: 'super_admin' };
}

/**
 * 回收超级管理员—— 最后一个超管不可被回收；不能回收自己。
 *
 * @param deps 依赖。
 * @param userId 目标用户。
 * @param reason 回收理由（必填）。
 * @param actor 操作者。
 */
export async function revokeSuperAdmin(
  deps: AdminServiceDeps,
  userId: string,
  reason: string,
  actor: ActorContext,
): Promise<{ id: string; platform_role: string }> {
  const target = await deps.users.findById(userId);
  if (!target) throw AppError.notFound('用户不存在');

  // 【判定顺序】先判「最后一个超管不可被回收」，再判「不能回收自己」。
  // 原因：最后一个超管是**平台级不变量**，比「不能自回收」更强 ——
  // 当操作者本人就是最后一个超管时，返回 LAST_SUPER_ADMIN_PROTECTED 更能说明真实约束；
  // 反过来（还有别的超管时自回收）才落到 cannot_revoke_self。
  const superAdminCount = await deps.users.countSuperAdmins();
  if (superAdminCount <= 1) {
    await writeDeniedAudit(deps.db, {
      actorUserId: actor.userId,
      actorRole: actor.platformRole,
      action: 'platform.user.revoke_superadmin',
      targetType: 'user',
      targetId: userId,
      reason: '最后一个超级管理员不可被回收',
      ip: actor.ip,
      userAgent: actor.userAgent,
      requestId: actor.requestId,
    });
    throw new AppError(403, 'LAST_SUPER_ADMIN_PROTECTED', {}, '最后一个超级管理员不可被回收');
  }

  if (userId === actor.userId) {
    await writeDeniedAudit(deps.db, {
      actorUserId: actor.userId,
      actorRole: actor.platformRole,
      action: 'platform.user.revoke_superadmin',
      targetType: 'user',
      targetId: userId,
      reason: '超管不能回收自己的超级管理员角色',
      ip: actor.ip,
      userAgent: actor.userAgent,
      requestId: actor.requestId,
    });
    throw AppError.forbidden({ reason: 'cannot_revoke_self' }, '不能回收自己的超级管理员角色');
  }

  await deps.users.setPlatformRole(userId, 'user');
  await writeAudit(deps.db, {
    actorUserId: actor.userId,
    actorRole: actor.platformRole,
    action: 'platform.user.revoke_superadmin',
    targetType: 'user',
    targetId: userId,
    result: 'success',
    beforeSnapshot: { platform_role: target.platform_role },
    afterSnapshot: { platform_role: 'user' },
    reason,
    ip: actor.ip,
    userAgent: actor.userAgent,
    requestId: actor.requestId,
  });

  return { id: userId, platform_role: 'user' };
}

/**
 * 平台计划详情—— **只读**，无任何编辑控件。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param actor 操作者。
 */
export async function getPlanDetail(
  deps: AdminServiceDeps,
  planId: string,
  actor: ActorContext,
): Promise<Record<string, unknown>> {
  const detail = await deps.admin.getPlanDetail(planId);
  if (!detail) throw AppError.notFound('计划不存在');
  await writeAudit(deps.db, {
    actorUserId: actor.userId,
    actorRole: actor.platformRole,
    action: 'platform.plan.view',
    targetType: 'plan',
    targetId: planId,
    result: 'success',
    afterSnapshot: { plan_id: planId },
    reason: null,
    ip: actor.ip,
    userAgent: actor.userAgent,
    requestId: actor.requestId,
  });
  return detail;
}

/**
 * 新增治理标记—— **仅新增标记，不改原数据**。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param flag 标记。
 * @param reason 理由（必填）。
 * @param actor 操作者。
 */export async function addPlanFlag(
  deps: AdminServiceDeps,
  planId: string,
  flag: string,
  reason: string,
  actor: ActorContext,
): Promise<{ plan_id: string; flag: string }> {
  const plan = await deps.db.query<{ id: string }>('SELECT id FROM plans WHERE id = ?', [planId]);
  if (!plan.rows[0]) throw AppError.notFound('计划不存在');

  await deps.admin.addFlag({
    id: newId('flag'),
    planId,
    flag,
    reason,
    createdBy: actor.userId,
    createdAt: nowIso(),
  });

  await writeAudit(deps.db, {
    actorUserId: actor.userId,
    actorRole: actor.platformRole,
    action: 'platform.plan.flag',
    targetType: 'plan',
    targetId: planId,
    result: 'success',
    afterSnapshot: { flag },
    reason,
    ip: actor.ip,
    userAgent: actor.userAgent,
    requestId: actor.requestId,
  });

  return { plan_id: planId, flag };
}

/* ── 超管默认禁止项（超管的默认禁止项）—— 被拒绝的尝试本身也要写审计 ───────────── */

/**
 * 禁止项 1：**不得修改他人账单的金额**（amount / amount_cny / unit_price / shares）。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param expenseId 账单 id。
 * @param payload 请求载荷。
 * @param actor 操作者。
 */
export async function forbidAmountMutation(
  deps: AdminServiceDeps,
  planId: string,
  expenseId: string,
  payload: Record<string, unknown>,
  actor: ActorContext,
): Promise<never> {
  await enforceSuperAdminPolicy({
    db: deps.db,
    kind: 'amount_mutation',
    action: 'platform.expense.amount_update',
    payload,
    actorUserId: actor.userId,
    actorRole: actor.platformRole,
    targetType: 'expense',
    targetId: expenseId,
    ip: actor.ip,
    userAgent: actor.userAgent,
    requestId: actor.requestId,
  });
  throw AppError.forbidden(
    { reason: 'super_admin_cannot_modify_user_expenses', plan_id: planId },
    '超级管理员不得修改他人账单的金额',
  );
}

/**
 * 禁止项 2：**不得代替用户发起支付或结算**。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param payload 请求载荷（须含 `payer_id`）。
 * @param actor 操作者。
 */
export async function forbidPaymentAct(
  deps: AdminServiceDeps,
  planId: string,
  payload: Record<string, unknown>,
  actor: ActorContext,
): Promise<never> {
  await enforceSuperAdminPolicy({
    db: deps.db,
    kind: 'payment_act',
    action: 'platform.expense.payment_act',
    payload,
    actorUserId: actor.userId,
    actorRole: actor.platformRole,
    targetType: 'plan',
    targetId: planId,
    ip: actor.ip,
    userAgent: actor.userAgent,
    requestId: actor.requestId,
  });
  throw AppError.forbidden(
    { reason: 'super_admin_cannot_act_on_behalf_of_user', plan_id: planId },
    '超级管理员不得代替用户发起支付或结算',
  );
}

/**
 * 禁止项 3：**不得删除他人已创建的公开分享链接**（可撤销、不可删记录）。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param linkId 分享链接 id。
 * @param actor 操作者。
 */
export async function forbidShareLinkDelete(
  deps: AdminServiceDeps,
  planId: string,
  linkId: string,
  actor: ActorContext,
): Promise<never> {
  await enforceSuperAdminPolicy({
    db: deps.db,
    kind: 'share_delete',
    action: 'platform.share_link.delete',
    payload: { plan_id: planId, share_link_id: linkId },
    actorUserId: actor.userId,
    actorRole: actor.platformRole,
    targetType: 'share_link',
    targetId: linkId,
    ip: actor.ip,
    userAgent: actor.userAgent,
    requestId: actor.requestId,
  });
  throw AppError.forbidden(
    { reason: 'super_admin_cannot_delete_user_share_link', plan_id: planId },
    '超级管理员不得删除他人已创建的分享链接（可撤销）',
  );
}

/**
 * 启动时按白名单幂等授予超级管理员（超管的授予方式）。
 *
 * @param deps 依赖。
 * @param emails 白名单邮箱。
 */export async function syncSuperAdminWhitelist(deps: AdminServiceDeps, emails: readonly string[]): Promise<number> {
  if (emails.length === 0) return 0; // 默认无人是超管（最小权限）
  let granted = 0;
  for (const email of emails) {
    const normalized = email.trim().toLowerCase();
    if (!normalized) continue;
    const user = await deps.users.findByEmail(normalized);
    if (!user) continue; // 用户尚未注册 → 下次启动再校正
    if (user.platform_role === 'super_admin') continue;
    await deps.users.setPlatformRole(user.id, 'super_admin');
    granted += 1;
    await writeAudit(deps.db, {
      actorUserId: 'system',
      actorRole: 'system',
      action: 'platform.user.grant_superadmin',
      targetType: 'user',
      targetId: user.id,
      result: 'success',
      beforeSnapshot: { platform_role: user.platform_role },
      afterSnapshot: { platform_role: 'super_admin', source: 'SUPERADMIN_EMAILS' },
      reason: '环境变量白名单同步授予',
      ip: 'system',
      userAgent: null,
      requestId: null,
    });
  }
  return granted;
}

/** break-glass 授权对外视图。 */
export interface BreakGlassGrantView {
  grant_id: string;
  plan_id: string;
  reason: string;
  granted_at: string;
  expires_at: string;
  ttl_minutes: number;
}

/** break-glass 计划正文响应。 */
export interface BreakGlassPlanContentView extends AdminPlanContent {
  grant: {
    id: string;
    plan_id: string;
    reason: string;
    granted_at: string;
    expires_at: string;
  };
}

/** break-glass 被拒绝时的审计辅助。 */
async function auditBreakGlassDenied(
  deps: AdminServiceDeps,
  actor: ActorContext,
  action: string,
  planId: string | null,
  reason: string,
  afterSnapshot?: unknown,
): Promise<void> {
  await writeDeniedAudit(deps.db, {
    actorUserId: actor.userId,
    actorRole: actor.platformRole,
    action,
    targetType: 'plan',
    targetId: planId,
    afterSnapshot: afterSnapshot ?? { plan_id: planId, reason },
    reason,
    ip: actor.ip,
    userAgent: actor.userAgent,
    requestId: actor.requestId,
  });
}

/**
 * 申请计划正文 break-glass 限时授权。
 *
 * 必须显式二次确认（`confirm === true`）并填写原因；授权按 TTL 过期，可由申请人提前撤销。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param input 申请内容。
 * @param actor 操作者。
 */
export async function grantPlanBreakGlass(
  deps: AdminServiceDeps,
  planId: string,
  input: { reason: string; confirm: boolean; ttl_minutes?: number | undefined },
  actor: ActorContext,
): Promise<BreakGlassGrantView> {
  const reason = input.reason.trim();
  if (!reason) {
    await auditBreakGlassDenied(deps, actor, 'platform.plan.break_glass.grant', planId, 'reason_required');
    throw AppError.validation({ fields: { reason: '原因必填' } }, '申请查看计划正文必须填写原因');
  }
  const plan = await deps.db.query<{ id: string }>('SELECT id FROM plans WHERE id = ?', [planId]);
  if (!plan.rows[0]) throw AppError.notFound('计划不存在');

  if (input.confirm !== true) {
    await auditBreakGlassDenied(deps, actor, 'platform.plan.break_glass.grant', planId, 'confirmation_required');
    throw AppError.forbidden(
      { reason: 'break_glass_confirmation_required', plan_id: planId },
      '查看计划正文需要二次确认',
    );
  }

  const defaultTtl = deps.config.adminBreakGlassTtlMinutes;
  const ttlMinutes = input.ttl_minutes ?? defaultTtl;
  if (!Number.isInteger(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > 120) {
    throw AppError.validation(
      { fields: { ttl_minutes: '授权时长必须为 1–120 分钟的整数' } },
      '授权时长必须为 1–120 分钟的整数',
    );
  }

  const grantedAt = nowIso();
  const expiresAt = new Date(Date.parse(grantedAt) + ttlMinutes * 60_000).toISOString();
  const grantId = newId('abg');
  await deps.admin.createBreakGlassGrant({
    id: grantId,
    adminUserId: actor.userId,
    planId,
    reason,
    grantedAt,
    expiresAt,
  });

  await writeAudit(deps.db, {
    actorUserId: actor.userId,
    actorRole: actor.platformRole,
    action: 'platform.plan.break_glass.grant',
    targetType: 'plan',
    targetId: planId,
    result: 'success',
    afterSnapshot: { grant_id: grantId, expires_at: expiresAt, ttl_minutes: ttlMinutes },
    reason,
    ip: actor.ip,
    userAgent: actor.userAgent,
    requestId: actor.requestId,
  });

  return {
    grant_id: grantId,
    plan_id: planId,
    reason,
    granted_at: grantedAt,
    expires_at: expiresAt,
    ttl_minutes: ttlMinutes,
  };
}

/**
 * 撤销本人申请的 break-glass 授权。
 *
 * @param deps 依赖。
 * @param grantId 授权 id。
 * @param actor 操作者。
 */
export async function revokePlanBreakGlass(
  deps: AdminServiceDeps,
  grantId: string,
  actor: ActorContext,
): Promise<{ grant_id: string; plan_id: string; revoked: boolean; revoked_at: string | null }> {
  const grant = await deps.admin.findBreakGlassGrant(grantId);
  if (!grant) throw AppError.notFound('break-glass 授权不存在');
  if (grant.admin_user_id !== actor.userId) {
    await auditBreakGlassDenied(
      deps,
      actor,
      'platform.plan.break_glass.revoke',
      grant.plan_id,
      'grant_owner_mismatch',
      { grant_id: grantId },
    );
    throw AppError.forbidden({ reason: 'break_glass_grant_forbidden' }, '只能撤销本人申请的 break-glass 授权');
  }
  if (grant.revoked_at) {
    return { grant_id: grant.id, plan_id: grant.plan_id, revoked: false, revoked_at: grant.revoked_at };
  }
  const revokedAt = nowIso();
  const updated = await deps.admin.revokeBreakGlassGrant(grant.id, actor.userId, revokedAt);
  if (!updated) {
    const latest = await deps.admin.findBreakGlassGrant(grant.id);
    return { grant_id: grant.id, plan_id: grant.plan_id, revoked: false, revoked_at: latest?.revoked_at ?? null };
  }
  await writeAudit(deps.db, {
    actorUserId: actor.userId,
    actorRole: actor.platformRole,
    action: 'platform.plan.break_glass.revoke',
    targetType: 'plan',
    targetId: grant.plan_id,
    result: 'success',
    afterSnapshot: { grant_id: grant.id, revoked_at: revokedAt },
    reason: grant.reason,
    ip: actor.ip,
    userAgent: actor.userAgent,
    requestId: actor.requestId,
  });
  return { grant_id: grant.id, plan_id: grant.plan_id, revoked: true, revoked_at: revokedAt };
}

/** 校验 break-glass 授权可用性；不可用时写拒绝审计并抛错。 */
async function requireValidBreakGlassGrant(
  deps: AdminServiceDeps,
  planId: string,
  grantId: string,
  actor: ActorContext,
): Promise<AdminBreakGlassGrantRow> {
  const trimmed = grantId.trim();
  if (!trimmed) {
    await auditBreakGlassDenied(deps, actor, 'platform.plan.content.view', planId, 'grant_required');
    throw AppError.forbidden(
      { reason: 'break_glass_required', plan_id: planId },
      '查看计划正文需要先申请 break-glass 限时授权',
    );
  }
  const grant = await deps.admin.findBreakGlassGrant(trimmed);
  if (!grant) {
    await auditBreakGlassDenied(deps, actor, 'platform.plan.content.view', planId, 'grant_invalid', {
      grant_id: trimmed,
    });
    throw AppError.forbidden({ reason: 'break_glass_grant_invalid', plan_id: planId }, 'break-glass 授权无效');
  }
  if (grant.plan_id !== planId || grant.admin_user_id !== actor.userId) {
    await auditBreakGlassDenied(deps, actor, 'platform.plan.content.view', planId, 'grant_forbidden', {
      grant_id: grant.id,
    });
    throw AppError.forbidden(
      { reason: 'break_glass_grant_forbidden', plan_id: planId },
      'break-glass 授权不属于当前超管或目标计划',
    );
  }
  if (grant.revoked_at) {
    await auditBreakGlassDenied(deps, actor, 'platform.plan.content.view', planId, 'grant_revoked', {
      grant_id: grant.id,
    });
    throw AppError.forbidden({ reason: 'break_glass_grant_revoked', plan_id: planId }, 'break-glass 授权已撤销');
  }
  if (Date.parse(grant.expires_at) <= Date.now()) {
    await auditBreakGlassDenied(deps, actor, 'platform.plan.content.view', planId, 'grant_expired', {
      grant_id: grant.id,
      expires_at: grant.expires_at,
    });
    throw AppError.forbidden({ reason: 'break_glass_grant_expired', plan_id: planId }, 'break-glass 授权已过期');
  }
  return grant;
}

/**
 * 在有效 break-glass 授权下读取计划正文，并写入完整审计。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param grantId 授权 id。
 * @param actor 操作者。
 */
export async function getPlanContent(
  deps: AdminServiceDeps,
  planId: string,
  grantId: string,
  actor: ActorContext,
): Promise<BreakGlassPlanContentView> {
  const plan = await deps.db.query<{ id: string }>('SELECT id FROM plans WHERE id = ?', [planId]);
  if (!plan.rows[0]) throw AppError.notFound('计划不存在');
  const grant = await requireValidBreakGlassGrant(deps, planId, grantId, actor);
  const content = await deps.admin.getPlanContent(planId);
  if (!content) throw AppError.notFound('计划不存在');

  await writeAudit(deps.db, {
    actorUserId: actor.userId,
    actorRole: actor.platformRole,
    action: 'platform.plan.content.view',
    targetType: 'plan',
    targetId: planId,
    result: 'success',
    afterSnapshot: {
      grant_id: grant.id,
      expires_at: grant.expires_at,
      version_count: content.itinerary_versions.length,
      expense_count: content.expenses.length,
      attachment_count: content.attachments.length,
    },
    reason: grant.reason,
    ip: actor.ip,
    userAgent: actor.userAgent,
    requestId: actor.requestId,
  });

  return {
    ...content,
    grant: {
      id: grant.id,
      plan_id: grant.plan_id,
      reason: grant.reason,
      granted_at: grant.granted_at,
      expires_at: grant.expires_at,
    },
  };
}

/** 脱敏工具集中出口（预留：供其它模块复用，当前无调用方）。 */
export const adminMask = { maskEmail, maskPhone, hashPassword };
