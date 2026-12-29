/**
 * 旅行计划域路由（ +）。
 *
 * | 方法 | 路径 | 权限 | 幂等 |
 * | --- | --- | --- | --- |
 * | GET | `/api/plans` | 登录（仅自己参与的） | 是 |
 * | GET | `/api/plans/deleted` | 登录（自己拥有的回收站计划） | 是 |
 * | POST | `/api/plans` | 登录 | 否 |
 * | POST | `/api/plans/from-route` | 登录 | 幂等键 `client_mutation_id` |
 * | GET | `/api/plans/:planId` | 计划成员 | 是 |
 * | PATCH | `/api/plans/:planId` | itinerary:write | revision 乐观锁 |
 * | DELETE | `/api/plans/:planId` | plan:delete（owner） | 是（软删除） |
 * | POST | `/api/plans/:planId/restore` | plan:delete | 是 |
 * | POST | `/api/plans/:planId/purge` | plan:delete（owner，confirm_plan_id 二次确认） | 已绑定计划幂等 |
 * | POST | `/api/plans/:planId/transfer-ownership` | plan:transfer | revision |
 */
import { validateBudgetRange, validatePlanDateRange } from '@tripatlas/core';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';

import type { Config } from '../../config.js';
import { requireAuth } from '../../middleware/auth.js';
import { requireCapability, requirePlanRole, type RbacDeps } from '../../middleware/rbac.js';
import { validateBody } from '../../middleware/validate.js';
import { AppError } from '../../lib/errors.js';
import type { PlanSortField } from './repository.js';
import { purgeOnlinePlan } from './purgeOnline.js';
import {
  createPlan,
  createPlanFromRoute,
  deletePlan,
  getPlan,
  listDeletedPlans,
  listPlans,
  restorePlan,
  transferOwnership,
  updatePlan,
  type PlanServiceDeps,
} from './service.js';

const planTitleSchema = z.string().trim().min(1, '计划名不能为空').max(120);
const planDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日期格式应为 YYYY-MM-DD');

/** 计划表单基础字段（共享核心校验在 refine 中追加）。 */
const planFormBase = z.object({
  name: planTitleSchema,
  subtitle: z.string().trim().max(200).nullish(),
  origin: z.string().trim().max(120).nullish(),
  destinations: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
  headcount: z.number().int().min(1).max(100).nullish(),
  start_date: planDateSchema.nullish(),
  end_date: planDateSchema.nullish(),
  days: z.number().int().min(1).max(365).nullish(),
  notes: z.string().max(4000).nullish(),
  special_needs: z.string().max(2000).nullish(),
  preferences: z.record(z.string(), z.unknown()).optional(),
  must_visit: z.array(z.string().trim().min(1).max(200)).max(100).optional(),
  avoid: z.array(z.string().trim().min(1).max(200)).max(100).optional(),
  budget_low_cents: z.number().int().min(0).nullish(),
  budget_high_cents: z.number().int().min(0).nullish(),
  origin_coords: z
    .object({
      lat: z.number().finite().min(-90).max(90),
      lng: z.number().finite().min(-180).max(180),
      crs: z.literal('gcj02'),
      precision: z.enum(['exact', 'approximate']).optional(),
    })
    .strict()
    .nullable()
    .optional(),
});

/** 用共享核心规则追加日期区间与预算区间校验。 */
function refinePlanRules(
  value: {
    start_date?: string | null;
    end_date?: string | null;
    budget_low_cents?: number | null;
    budget_high_cents?: number | null;
  },
  ctx: z.RefinementCtx,
): void {
  try {
    validatePlanDateRange(value.start_date, value.end_date);
    validateBudgetRange(value.budget_low_cents, value.budget_high_cents);
  } catch (error) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: error instanceof Error ? error.message : '计划字段校验失败',
    });
  }
}

/** 计划表单 schema。 */
const planFormSchema = planFormBase.strict().superRefine(refinePlanRules);

/** 独立路线数据，不接受源计划标识或计划关系。 */
const createFromRouteSchema = z.object({
  title: planTitleSchema,
  date_from: planDateSchema,
  trip: z.record(z.string(), z.unknown()),
  client_mutation_id: z.string().trim().min(1).max(128),
}).strict();

/** 更新计划 schema：字段全可选 + 乐观锁 revision。 */
const planPatchSchema = planFormBase
  .partial()
  .extend({ revision: z.number().int().min(0).optional() })
  .strict()
  .superRefine(refinePlanRules);

/** 转移所有权 schema。 */
const transferSchema = z
  .object({ to_member_id: z.string().trim().min(1, '必须指定目标成员') })
  .strict();

/** 彻底删除计划 schema（二次确认计划 ID）。 */
const purgeSchema = z
  .object({
    confirm_plan_id: z.string().trim().min(1, '必须再次输入计划 ID 确认'),
  })
  .strict();

/** 计划路由依赖。 */
export interface PlanRouteDeps extends PlanServiceDeps {
  config: Config;
}

/**
 * 创建计划域路由。
 *
 * @param deps 计划服务依赖。
 * @param rbac RBAC 依赖。
 * @returns Express Router。
 */
export function createPlansRouter(deps: PlanRouteDeps, rbac: RbacDeps): Router {
  const router = Router();

  // 计划列表
  router.get('/', requireAuth(rbac), async (req: Request, res: Response) => {
    const rawSort = String(req.query['sort'] ?? 'created_at');
    const sort: PlanSortField = rawSort === 'start_date' ? 'start_date' : 'created_at';
    const items = await listPlans(deps, req.user!.id, sort);
    res.status(200).json(items);
  });

  // 回收站计划列表（必须声明在 /:planId 之前）
  router.get('/deleted', requireAuth(rbac), async (req: Request, res: Response) => {
    const items = await listDeletedPlans(deps, req.user!.id);
    res.status(200).json(items);
  });

  // 创建计划
  router.post('/', requireAuth(rbac), validateBody(planFormSchema), async (req: Request, res: Response) => {
    const plan = await createPlan(deps, req.user!.id, req.body as z.infer<typeof planFormSchema>);
    res.status(201).json(plan);
  });

  router.post('/from-route', requireAuth(rbac), validateBody(createFromRouteSchema), async (req: Request, res: Response) => {
    const plan = await createPlanFromRoute(deps, req.user!.id, req.body as z.infer<typeof createFromRouteSchema>);
    res.status(201).json(plan);
  });

  // 计划详情
  router.get('/:planId', requireAuth(rbac), requirePlanRole(rbac, 'owner', 'admin', 'participant'), async (req: Request, res: Response) => {
    const plan = await getPlan(deps, String(req.params['planId']), req.user!.id);
    res.status(200).json(plan);
  });

  // 更新计划（乐观锁）
  router.patch(
    '/:planId',
    requireAuth(rbac),
    requirePlanRole(rbac, 'owner', 'admin', 'participant'),
    validateBody(planPatchSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof planPatchSchema>;
      const { revision, ...patch } = body;
      const plan = await updatePlan(deps, String(req.params['planId']), req.planRole!, patch, revision ?? null);
      res.status(200).json(plan);
    },
  );

  // 删除计划（软删除）
  router.delete(
    '/:planId',
    requireAuth(rbac),
    requireCapability(rbac, 'plan:delete'),
    async (req: Request, res: Response) => {
      await deletePlan(deps, String(req.params['planId']), req.planRole!, {
        userId: req.user!.id,
        platformRole: req.user!.platform_role ?? 'user',
        ip: req.ip ?? 'unknown',
        userAgent: req.header('user-agent') ?? null,
        requestId: req.requestId ?? null,
      });
      res.status(204).end();
    },
  );

  // 恢复计划（**必须**允许作用在软删除的资源上）
  router.post(
    '/:planId/restore',
    requireAuth(rbac),
    requireCapability(rbac, 'plan:delete', { allowDeleted: true }),
    async (req: Request, res: Response) => {
      const plan = await restorePlan(deps, String(req.params['planId']), req.planRole!, {
        userId: req.user!.id,
        platformRole: req.user!.platform_role ?? 'user',
        ip: req.ip ?? 'unknown',
        userAgent: req.header('user-agent') ?? null,
        requestId: req.requestId ?? null,
      });
      res.status(200).json(plan);
    },
  );

  // 彻底删除计划（在线 owner 二次确认：未绑定计划直接清除，已绑定计划由服务端执行库级清除）
  router.post(
    '/:planId/purge',
    requireAuth(rbac),
    requireCapability(rbac, 'plan:delete', { allowDeleted: true }),
    validateBody(purgeSchema),
    async (req: Request, res: Response) => {
      const planId = String(req.params['planId']);
      const body = req.body as z.infer<typeof purgeSchema>;
      if (body.confirm_plan_id !== planId) {
        throw AppError.validation({ confirm_plan_id: ['必须与计划 ID 一致'] });
      }
      const result = await purgeOnlinePlan(
        { db: deps.db, config: deps.config, logger: deps.logger },
        {
          planId,
          actor: {
            userId: req.user!.id,
            platformRole: req.user!.platform_role ?? 'user',
            ip: req.ip ?? 'unknown',
            userAgent: req.header('user-agent') ?? null,
            requestId: req.requestId ?? null,
          },
        },
      );
      res.status(200).json(result);
    },
  );

  // 转移所有权
  router.post(
    '/:planId/transfer-ownership',
    requireAuth(rbac),
    requireCapability(rbac, 'plan:transfer'),
    validateBody(transferSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof transferSchema>;
      const plan = await transferOwnership(
        deps,
        String(req.params['planId']),
        req.planRole!,
        body.to_member_id,
        null,
        {
          userId: req.user!.id,
          platformRole: req.user!.platform_role ?? 'user',
          ip: req.ip ?? 'unknown',
          userAgent: req.header('user-agent') ?? null,
          requestId: req.requestId ?? null,
        },
      );
      res.status(200).json(plan);
    },
  );

  return router;
}
