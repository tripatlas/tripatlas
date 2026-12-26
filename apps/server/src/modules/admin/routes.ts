/**
 * 平台治理路由。
 *
 * | 方法 | 路径 | 权限 |
 * | --- | --- | --- |
 * | GET | `/api/admin/plans` | 超管（page / pageSize 必填） |
 * | GET | `/api/admin/users` | 超管（page / pageSize 必填） |
 * | GET | `/api/admin/audit-logs` | 超管（**只有 GET**） |
 * | POST | `/api/admin/users/:userId/ban` | 超管（不能禁自己） |
 * | POST | `/api/admin/users/:userId/unban` | 超管 |
 * | POST | `/api/admin/users/:userId/password-reset` | 超管（返回一次性重置令牌） |
 * | POST | `/api/admin/password-reset/consume` | 公开（凭一次性重置令牌设置新密码） |
 * | POST | `/api/admin/users/:userId/grant-superadmin` | 超管（不能自助提权） |
 * | POST | `/api/admin/users/:userId/revoke-superadmin` | 超管（最后一个超管不可回收） |
 * | GET | `/api/admin/plans/:planId` | 超管（只读元数据） |
 * | POST | `/api/admin/plans/:planId/flags` | 超管（仅新增标记） |
 * | POST | `/api/admin/plans/:planId/break-glass` | 超管（二次确认 + 原因必填，限时授权正文） |
 * | GET | `/api/admin/plans/:planId/content` | 超管（需有效 break-glass 授权） |
 * | DELETE | `/api/admin/break-glass/:grantId` | 超管（撤销本人授权） |
 * | DELETE | `/api/admin/audit-logs/:id` | **不存在该路由**（404） |
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';

import { requireAuth } from '../../middleware/auth.js';
import { createRateLimiter } from '../../middleware/rateLimit.js';
import { requireSuperAdmin } from '../../middleware/superAdmin.js';
import { validateBody } from '../../middleware/validate.js';
import { AppError } from '../../lib/errors.js';
import type { AdminAuditQuery, AdminPlanQuery, AdminUserQuery } from './repository.js';
import {
  addPlanFlag,
  banUser,
  consumePasswordReset,
  forbidAmountMutation,
  forbidPaymentAct,
  forbidShareLinkDelete,
  getPlanContent,
  getPlanDetail,
  grantPlanBreakGlass,
  grantSuperAdmin,
  listAuditLogs,
  listPlans,
  listUsers,
  passwordReset,
  revokePlanBreakGlass,
  revokeSuperAdmin,
  unbanUser,
  type ActorContext,
  type AdminServiceDeps,
} from './service.js';

/** 封禁 schema。 */
const banSchema = z
  .object({
    reason: z.string().trim().min(1, '封禁理由必填').max(500),
    banned_until: z.string().datetime().nullish(),
  })
  .strict();

/** 授予/回收超管 schema。 */
const reasonSchema = z.object({ reason: z.string().trim().min(1, '理由必填').max(500) }).strict();

/** 消费密码重置令牌 schema。 */
const consumePasswordResetSchema = z
  .object({
    reset_token: z.string().trim().min(1, '重置令牌必填').max(200),
    new_password: z.string().min(8, '密码至少 8 位').max(200),
  })
  .strict();

/** 治理标记 schema。 */
const flagSchema = z
  .object({
    flag: z.string().trim().min(1, '标记必填').max(64),
    reason: z.string().trim().min(1, '理由必填').max(500),
  })
  .strict();

/** break-glass 申请 schema（二次确认 + 原因必填）。 */
const breakGlassSchema = z
  .object({
    reason: z.string().trim().min(1, '原因必填').max(500),
    confirm: z.boolean(),
    ttl_minutes: z.number().int().min(1).max(120).optional(),
  })
  .strict();

/**
 * 解析**必填**分页参数。
 *
 * 平台级查询接口的通用要求 分页参数必填：分页参数**均为必填**（不 `.optional`）；
 * 缺失 → `400 PAGINATION_REQUIRED`；`pageSize > 100` → `400 PAGE_SIZE_EXCEEDED`（**不做截断**）。
 */
function parsePagination(query: Record<string, unknown>): { page: number; pageSize: number } {
  const rawPage = query['page'];
  const rawPageSize = query['pageSize'];
  if (rawPage === undefined || rawPage === '' || rawPageSize === undefined || rawPageSize === '') {
    throw new AppError(400, 'PAGINATION_REQUIRED', { required: ['page', 'pageSize'] }, '分页参数 page 与 pageSize 必填');
  }
  const page = Number(rawPage);
  const pageSize = Number(rawPageSize);
  if (!Number.isInteger(page) || page < 1) {
    throw new AppError(400, 'PAGINATION_REQUIRED', { page: rawPage }, 'page 必须是 ≥1 的整数');
  }
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new AppError(400, 'PAGINATION_REQUIRED', { pageSize: rawPageSize }, 'pageSize 必须是 ≥1 的整数');
  }
  if (pageSize > 100) {
    throw new AppError(400, 'PAGE_SIZE_EXCEEDED', { pageSize, max: 100 }, 'pageSize 不得超过 100');
  }
  return { page, pageSize };
}

/** 取可选的查询参数。 */
function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** 取可选的布尔查询参数。 */
function optionalBoolean(value: unknown): boolean | undefined {
  if (value === 'true') return true;
  if (value === 'false') return false;
  return undefined;
}

/** 取可选的整数查询参数。 */
function optionalInt(value: unknown): number | undefined {
  if (value === undefined || value === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * 创建平台治理路由。
 *
 * @param deps 治理服务依赖。
 * @returns Express Router。
 */
export function createAdminRouter(deps: AdminServiceDeps): Router {
  const router = Router();

  const auth = requireAuth({
    db: deps.db,
    users: deps.users,
    sessions: deps.sessions,
  });
  const guard = requireSuperAdmin({ db: deps.db });
  const passwordResetConsumeLimiter = createRateLimiter({
    windowMs: 10 * 60_000,
    max: 30,
    message: '请求过于频繁，请稍后再试',
  });
  const passwordResetIssueLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 60,
    message: '请求过于频繁，请稍后再试',
  });

  /** 操作者上下文。 */
  const actorOf = (req: Request): ActorContext => ({
    userId: req.user!.id,
    platformRole: req.user!.platform_role,
    ip: req.ip ?? 'unknown',
    userAgent: req.header('user-agent') ?? null,
    requestId: req.requestId,
  });

  // 公开消费一次性密码重置令牌（不要求登录；凭管理员本次响应返回的 reset_token）
  router.post(
    '/password-reset/consume',
    passwordResetConsumeLimiter,
    validateBody(consumePasswordResetSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof consumePasswordResetSchema>;
      const result = await consumePasswordReset(deps, {
        reset_token: body.reset_token,
        new_password: body.new_password,
      });
      res.status(200).json(result);
    },
  );

  // 平台计划列表
  router.get(
    '/plans',
    auth,
    guard,
    async (req: Request, res: Response) => {
      const { page, pageSize } = parsePagination(req.query as Record<string, unknown>);
      const query: AdminPlanQuery = {
        page,
        pageSize,
        q: optionalString(req.query['q']),
        status: optionalString(req.query['status']),
        createdFrom: optionalString(req.query['createdFrom']),
        createdTo: optionalString(req.query['createdTo']),
        ownerUserId: optionalString(req.query['ownerUserId']),
        memberCountMin: optionalInt(req.query['memberCountMin']),
        memberCountMax: optionalInt(req.query['memberCountMax']),
        itineraryVersionCountMin: optionalInt(req.query['itineraryVersionCountMin']),
        itineraryVersionCountMax: optionalInt(req.query['itineraryVersionCountMax']),
        hasExpenses: optionalBoolean(req.query['hasExpenses']),
        sort: optionalString(req.query['sort']),
        order: req.query['order'] === 'asc' ? 'asc' : req.query['order'] === 'desc' ? 'desc' : undefined,
      };
      const result = await listPlans(deps, query, actorOf(req));
      res.status(200).json(result);
    },
  );

  // 平台用户列表
  router.get(
    '/users',
    auth,
    guard,
    async (req: Request, res: Response) => {
      const { page, pageSize } = parsePagination(req.query as Record<string, unknown>);
      const query: AdminUserQuery = {
        page,
        pageSize,
        q: optionalString(req.query['q']),
        status: optionalString(req.query['status']),
        registeredFrom: optionalString(req.query['registeredFrom']),
        registeredTo: optionalString(req.query['registeredTo']),
        lastLoginFrom: optionalString(req.query['lastLoginFrom']),
        lastLoginTo: optionalString(req.query['lastLoginTo']),
        platformRole: optionalString(req.query['platformRole']),
        hasPlans: optionalBoolean(req.query['hasPlans']),
        planCountMin: optionalInt(req.query['planCountMin']),
        planCountMax: optionalInt(req.query['planCountMax']),
        sort: optionalString(req.query['sort']),
        order: req.query['order'] === 'asc' ? 'asc' : req.query['order'] === 'desc' ? 'desc' : undefined,
      };
      const result = await listUsers(deps, query, actorOf(req));
      res.status(200).json(result);
    },
  );

  // 审计日志列表（**只有 GET**）
  router.get(
    '/audit-logs',
    auth,
    guard,
    async (req: Request, res: Response) => {
      const { page, pageSize } = parsePagination(req.query as Record<string, unknown>);
      const query: AdminAuditQuery = {
        page,
        pageSize,
        actorUserId: optionalString(req.query['actorUserId']),
        targetType: optionalString(req.query['targetType']),
        targetId: optionalString(req.query['targetId']),
        action: optionalString(req.query['action']),
        result: optionalString(req.query['result']),
        from: optionalString(req.query['from']),
        to: optionalString(req.query['to']),
        sort: optionalString(req.query['sort']),
        order: req.query['order'] === 'asc' ? 'asc' : req.query['order'] === 'desc' ? 'desc' : undefined,
      };
      const result = await listAuditLogs(deps, query, actorOf(req));
      res.status(200).json(result);
    },
  );

  // 封禁账号
  router.post(
    '/users/:userId/ban',
    auth,
    guard,
    validateBody(banSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof banSchema>;
      const result = await banUser(
        deps,
        String(req.params['userId']),
        body.reason,
        body.banned_until ?? null,
        actorOf(req),
      );
      res.status(200).json(result);
    },
  );

  // 解封账号
  router.post(
    '/users/:userId/unban',
    auth,
    guard,
    async (req: Request, res: Response) => {
      const result = await unbanUser(deps, String(req.params['userId']), actorOf(req));
      res.status(200).json(result);
    },
  );

  // 重置密码
  router.post(
    '/users/:userId/password-reset',
    auth,
    guard,
    passwordResetIssueLimiter,
    async (req: Request, res: Response) => {
      const result = await passwordReset(deps, String(req.params['userId']), actorOf(req));
      res.status(200).json(result);
    },
  );

  // 授予超级管理员
  router.post(
    '/users/:userId/grant-superadmin',
    auth,
    guard,
    validateBody(reasonSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof reasonSchema>;
      const result = await grantSuperAdmin(deps, String(req.params['userId']), body.reason, actorOf(req));
      res.status(200).json(result);
    },
  );

  // 回收超级管理员
  router.post(
    '/users/:userId/revoke-superadmin',
    auth,
    guard,
    validateBody(reasonSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof reasonSchema>;
      const result = await revokeSuperAdmin(deps, String(req.params['userId']), body.reason, actorOf(req));
      res.status(200).json(result);
    },
  );

  // 平台计划详情（只读）
  router.get(
    '/plans/:planId',
    auth,
    guard,
    async (req: Request, res: Response) => {
      const result = await getPlanDetail(deps, String(req.params['planId']), actorOf(req));
      res.status(200).json(result);
    },
  );

  // 新增治理标记
  router.post(
    '/plans/:planId/flags',
    auth,
    guard,
    validateBody(flagSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof flagSchema>;
      const result = await addPlanFlag(deps, String(req.params['planId']), body.flag, body.reason, actorOf(req));
      res.status(200).json(result);
    },
  );

  // 申请计划正文 break-glass 限时授权
  router.post(
    '/plans/:planId/break-glass',
    auth,
    guard,
    validateBody(breakGlassSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof breakGlassSchema>;
      const result = await grantPlanBreakGlass(
        deps,
        String(req.params['planId']),
        { reason: body.reason, confirm: body.confirm, ttl_minutes: body.ttl_minutes },
        actorOf(req),
      );
      res.status(201).json(result);
    },
  );

  // 查看计划正文（需有效 break-glass 授权）
  router.get(
    '/plans/:planId/content',
    auth,
    guard,
    async (req: Request, res: Response) => {
      const grantId = typeof req.query['grant_id'] === 'string' ? req.query['grant_id'] : '';
      const result = await getPlanContent(deps, String(req.params['planId']), grantId, actorOf(req));
      res.status(200).json(result);
    },
  );

  // 撤销本人的 break-glass 授权
  router.delete(
    '/break-glass/:grantId',
    auth,
    guard,
    async (req: Request, res: Response) => {
      const result = await revokePlanBreakGlass(deps, String(req.params['grantId']), actorOf(req));
      res.status(200).json(result);
    },
  );

  // ⚠ `DELETE /api/admin/audit-logs/:id` **不存在** —— 审计只增不改、不可删除。
  // 这里**不注册**该路由，落到全局 404。

  // ── 超管默认禁止项（超管的默认禁止项）—— 路由存在的目的就是**拒绝并留痕** ──────
  // PATCH /api/admin/plans/:planId/expenses/:expenseId
  // 禁止修改他人账单的金额 → 403 SUPER_ADMIN_FORBIDDEN_AMOUNT_MUTATION + 写审计
  router.patch(
    '/plans/:planId/expenses/:expenseId',
    auth,
    guard,
    validateBody(
      z
        .object({
          amount: z.number().int(),
          amount_cny: z.number().int().optional(),
          unit_price: z.number().int().optional(),
          shares: z.record(z.string(), z.number().int()).optional(),
        })
        .strict(),
    ),
    async (req: Request, res: Response) => {
      await forbidAmountMutation(
        deps,
        String(req.params['planId']),
        String(req.params['expenseId']),
        req.body as Record<string, unknown>,
        actorOf(req),
      );
      res.status(204).end();
    },
  );

  // POST /api/admin/plans/:planId/expenses
  // 禁止代替用户发起支付 → 403 SUPER_ADMIN_FORBIDDEN_PAYMENT_ACT + 写审计
  router.post(
    '/plans/:planId/expenses',
    auth,
    guard,
    validateBody(
      z
        .object({
          payer_id: z.string().min(1, '必须指定代付人'),
          amount: z.number().int(),
        })
        .strict(),
    ),
    async (req: Request, res: Response) => {
      const payload = req.body as Record<string, unknown>;
      if (payload['payer_id'] === req.user!.id) {
        throw AppError.validation({ fields: { payer_id: '该接口仅用于代他人发起支付' } }, '该接口仅用于代他人发起支付');
      }
      await forbidPaymentAct(deps, String(req.params['planId']), payload, actorOf(req));
      res.status(204).end();
    },
  );

  // DELETE /api/admin/plans/:planId/share-links/:linkId
  // 禁止删除他人分享链接（可撤销）→ 403 SUPER_ADMIN_FORBIDDEN_SHARE_DELETE + 写审计
  router.delete(
    '/plans/:planId/share-links/:linkId',
    auth,
    guard,
    async (req: Request, res: Response) => {
      await forbidShareLinkDelete(
        deps,
        String(req.params['planId']),
        String(req.params['linkId']),
        actorOf(req),
      );
      res.status(204).end();
    },
  );

  return router;
}
