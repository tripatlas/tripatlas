/**
 * 计划级 RBAC 中间件（计划级能力矩阵 / 权限变更的实时性）。
 *
 * 【服务端强制】判定一律在服务端；前端隐藏只是体验优化。
 * 【实时性】每次请求都重新查 `plan_members` → 权限变更「下一次请求即生效」。
 *
 * 【可叠加】`requireSuperAdmin` 与 `requirePlanRole` 是**两层独立守卫**，
 * 可以叠加使用（先平台后计划），任一不满足即拒绝（平台级与计划级中间件分层）。
 */
import type { RequestHandler } from 'express';

import type { Database, Row } from '../db/driver/types.js';
import { AppError } from '../lib/errors.js';
import { CAPABILITY_LABELS, hasCapability, type Capability, type PlanRole } from '../lib/capabilities.js';
import type { SessionRepository, UserRepository } from '../modules/auth/repository.js';
import type { MemberRepository, MemberRow } from '../modules/members/repository.js';

/** RBAC 中间件依赖。 */
export interface RbacDeps {
  /** 数据库句柄。 */
  db: Database;
  /** 用户仓储（`requireAuth` 需要）。 */
  users: UserRepository;
  /** 会话仓储（`requireAuth` 需要）。 */
  sessions: SessionRepository;
  /** 成员仓储。 */
  members: MemberRepository;
}

/** 计划是否存在的行。 */
interface PlanRow extends Row {
  id: string;
  deleted_at: string | null;
}

/** 载入计划成员关系（鉴权主路径）。 */
export async function loadMembership(
  deps: RbacDeps,
  planId: string,
  userId: string,
): Promise<{ plan: PlanRow; member: MemberRow } | undefined> {
  const { rows: planRows } = await deps.db.query<PlanRow>(
    'SELECT id, deleted_at FROM plans WHERE id = ?',
    [planId],
  );
  const plan = planRows[0];
  if (!plan) return undefined;
  const member = await deps.members.findByPlanAndUser(planId, userId);
  if (!member) return undefined;
  return { plan, member };
}

/** RBAC 中间件选项。 */
export interface RbacOptions {
  /**
   * 允许访问**已在回收站**的计划。
   * 用于「恢复计划」这类**必须**作用在软删除资源上的操作（否则会先被 410 拦下）。
   */
  allowDeleted?: boolean;
}

/**
 * 要求请求者具备指定计划角色之一。
 *
 * @param deps 依赖。
 * @param roles 允许的角色集合。
 * @param options 选项。
 */
export function requirePlanRole(deps: RbacDeps, ...roles: readonly PlanRole[]): RequestHandler {
  return async (req, _res, next) => {
    try {
      const planId = String(req.params['planId'] ?? '');
      const userId = req.user?.id;
      if (!userId) throw AppError.unauthorized();

      const loaded = await loadMembership(deps, planId, userId);
      if (!loaded) {
        throw AppError.forbidden(
          { capability: 'plan:membership', required_role: roles.join('|'), plan_id: planId },
          '你不是该旅行的成员，或该旅行已被删除',
        );
      }
      if (loaded.plan.deleted_at) {
        throw new AppError(410, 'PLAN_DELETED', { plan_id: planId }, '该旅行在回收站中');
      }
      if (!roles.includes(loaded.member.role)) {
        throw AppError.forbidden(
          {
            capability: 'plan:role',
            required_role: roles.join('|'),
            actual_role: loaded.member.role,
            plan_id: planId,
          },
          `需要 ${roles.join(' / ')} 角色`,
        );
      }
      req.planRole = loaded.member.role;
      next();
    } catch (error) {
      next(error);
    }
  };
}

/**
 * 要求请求者具备指定能力（按 计划级能力矩阵 的 15 条能力矩阵判定）。
 *
 * @param deps 依赖。
 * @param capability 能力码。
 * @param options 选项。
 */
export function requireCapability(
  deps: RbacDeps,
  capability: Capability,
  options: RbacOptions = {},
): RequestHandler {
  return async (req, _res, next) => {
    try {
      const planId = String(req.params['planId'] ?? '');
      const userId = req.user?.id;
      if (!userId) throw AppError.unauthorized();

      const loaded = await loadMembership(deps, planId, userId);
      if (!loaded) {
        throw AppError.forbidden(
          { capability, required_role: 'plan_member', plan_id: planId },
          '你不是该旅行的成员，或该旅行已被删除',
        );
      }
      if (loaded.plan.deleted_at && !options.allowDeleted) {
        throw new AppError(410, 'PLAN_DELETED', { plan_id: planId }, '该旅行在回收站中');
      }
      const role = loaded.member.role;
      if (!hasCapability(role, capability)) {
        throw AppError.forbidden(
          {
            capability,
            capability_label: CAPABILITY_LABELS[capability],
            required_role: 'owner|admin|participant',
            actual_role: role,
            plan_id: planId,
          },
          `当前角色（${role}）不具备「${CAPABILITY_LABELS[capability]}」能力`,
        );
      }
      req.planRole = role;
      next();
    } catch (error) {
      next(error);
    }
  };
}
