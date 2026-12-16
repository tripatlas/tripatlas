/**
 * 平台级超级管理员守卫（平台级与计划级中间件分层）。
 *
 * 【与计划级守卫可叠加】`requireSuperAdmin` 与 `requirePlanRole` 是两层独立守卫，
 * 使用顺序为「先平台后计划」，任一不满足即拒绝。
 *
 * 【超管不是任何计划的成员】超管治理他人计划必须走 `/api/admin/*` 专用路由，
 * 且这些路由的 handler 同样受 超管的默认禁止项 的「默认禁止项」约束。
 *
 * 【拒绝也留痕】非超管访问平台管理接口 → 403 且**写审计**（`result = 'denied'`）。
 */
import type { RequestHandler } from 'express';

import type { Database } from '../db/driver/types.js';
import { writeDeniedAudit } from '../lib/audit.js';
import { AppError } from '../lib/errors.js';

/** 平台级守卫依赖。 */
export interface SuperAdminDeps {
  /** 数据库句柄（用于写拒绝审计）。 */
  db: Database;
}

/**
 * 构造「要求超级管理员」中间件。
 *
 * @param deps 依赖。
 */
export function requireSuperAdmin(deps: SuperAdminDeps): RequestHandler {
  return async (req, _res, next) => {
    if (req.user?.platform_role !== 'super_admin') {
      await writeDeniedAudit(deps.db, {
        actorUserId: req.user?.id ?? 'anonymous',
        actorRole: req.user?.platform_role ?? 'anonymous',
        action: 'platform.access.denied',
        targetType: 'system',
        targetId: null,
        reason: '非超级管理员尝试访问平台管理接口',
        ip: req.ip ?? 'unknown',
        userAgent: req.header('user-agent') ?? null,
        requestId: req.requestId,
      });
      next(
        AppError.forbidden(
          { capability: 'platform:admin', required_role: 'super_admin' },
          '无权访问平台管理接口',
        ),
      );
      return;
    }
    req.isSuperAdmin = true;
    next();
  };
}
