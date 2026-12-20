/**
 * 记账域路由。
 *
 * | 方法 | 路径 | 权限 |
 * | --- | --- | --- |
 * | GET | `/api/plans/:planId/expenses` | expense:create（按角色裁剪） |
 * | POST | `/api/plans/:planId/expenses` | expense:create（幂等键） |
 * | PATCH | `/api/plans/:planId/expenses/:expenseId` | expense:update（participant 仅自己付款） |
 * | DELETE | `/api/plans/:planId/expenses/:expenseId` | expense:delete（软删除） |
 * | POST | `/api/plans/:planId/expenses/:expenseId/restore` | expense:delete |
 * | GET | `/api/plans/:planId/expenses/summary` | expense:team_summary（participant 仅 day + 自己） |
 * | GET | `/api/plans/:planId/settlement` | settlement:view（participant 仅自己余额） |
 * | GET | `/api/plans/:planId/expenses/mine` | settlement:self |
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { COST_CATEGORIES } from '@tripatlas/core/constants';

import type { Config } from '../../config.js';
import { AppError } from '../../lib/errors.js';
import { requireAuth } from '../../middleware/auth.js';
import { isPlanBound } from '../../middleware/boundPlanGuard.js';
import { requireCapability, type RbacDeps } from '../../middleware/rbac.js';
import { validateBody } from '../../middleware/validate.js';
import type { MemberRepository } from '../members/repository.js';
import { executeBoundExpenseRouteCommand } from '../syncLibrary/commandRoutes.js';
import type { ExpenseFilters } from './repository.js';
import {
  createExpense,
  deleteExpense,
  getMine,
  getSettlement,
  listExpenses,
  restoreExpense,
  summarize,
  toExpenseView,
  updateExpense,
  type ExpenseServiceDeps,
} from './service.js';

/** 新建账单 schema。 */
const createExpenseSchema = z
  .object({
    occurred_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日期格式应为 YYYY-MM-DD'),
    phase_id: z.string().nullish(),
    phase_auto: z.boolean().optional(),
    category: z.enum(COST_CATEGORIES),
    payment_method: z.string().min(1).max(32),
    payer_id: z.string().min(1, '必须指定付款人'),
    amount: z.number().int('金额必须是整数分'),
    currency: z.string().max(8).optional(),
    fx_rate: z.number().positive().nullish(),
    unit_basis: z.enum(['per_person', 'per_group', 'per_item']),
    unit_price: z.number().int().nullish(),
    quantity: z.number().nullish(),
    split_mode: z.enum(['equal', 'by_amount', 'by_ratio', 'exclude_all']),
    participants: z.array(z.string()).max(200).optional(),
    shares: z.record(z.string(), z.number().int()).optional(),
    ratios: z.record(z.string(), z.number().positive()).optional(),
    note: z.string().max(2000).nullish(),
    related_expense_id: z.string().nullish(),
    budget_item_id: z.string().trim().min(1).max(64).nullish(),
    node_key: z.string().trim().min(1).max(160).nullish(),
    client_mutation_id: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

/** 更新账单 schema。 */
const updateExpenseSchema = z
  .object({
    occurred_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    phase_id: z.string().nullish(),
    phase_auto: z.boolean().optional(),
    category: z.enum(COST_CATEGORIES).optional(),
    payment_method: z.string().min(1).max(32).optional(),
    payer_id: z.string().min(1).optional(),
    amount: z.number().int().optional(),
    currency: z.string().max(8).optional(),
    fx_rate: z.number().positive().nullish(),
    unit_basis: z.enum(['per_person', 'per_group', 'per_item']).optional(),
    unit_price: z.number().int().nullish(),
    quantity: z.number().nullish(),
    split_mode: z.enum(['equal', 'by_amount', 'by_ratio', 'exclude_all']).optional(),
    participants: z.array(z.string()).max(200).optional(),
    shares: z.record(z.string(), z.number().int()).optional(),
    note: z.string().max(2000).nullish(),
    related_expense_id: z.string().nullish(),
    budget_item_id: z.string().trim().min(1).max(64).nullish(),
    node_key: z.string().trim().min(1).max(160).nullish(),
    revision: z.number().int().min(0).optional(),
  })
  .strict();

/** 汇总维度 schema。 */
const summaryQuerySchema = z
  .object({ group: z.enum(['day', 'phase', 'category', 'method']).default('day') })
  .strip();

/** 账单列表查询 schema。 */
const listQuerySchema = z
  .object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    phase: z.string().optional(),
    category: z.string().optional(),
    method: z.string().optional(),
    member: z.string().optional(),
    page: z.coerce.number().int().min(1).optional(),
    pageSize: z.coerce.number().int().min(1).max(200).optional(),
  })
  .strip();

/** 记账路由依赖。 */
export interface ExpenseRouteDeps extends ExpenseServiceDeps {
  /** 成员仓储（解析当前成员 id）。 */
  members: MemberRepository;
  /** 配置（已绑定计划转交命令层的实体上限校验）。 */
  config: Config;
}

/**
 * 创建记账域路由。
 *
 * @param deps 依赖。
 * @param rbac RBAC 依赖。
 * @returns Express Router。
 */
export function createExpensesRouter(deps: ExpenseRouteDeps, rbac: RbacDeps): Router {
  const router = Router();

  /** 解析当前用户在计划内的成员 id。 */
  const resolveMemberId = async (req: Request): Promise<string> => {
    const planId = String(req.params['planId']);
    const member = await deps.members.findByPlanAndUser(planId, req.user!.id);
    if (!member) throw AppError.forbidden({ capability: 'plan:membership' }, '你不是该旅行的成员');
    return member.member_id;
  };

  function boundActor(req: Request, memberId: string) {
    return {
      userId: req.user!.id,
      actorMemberId: memberId,
      memberRole: req.planRole!,
      platformRole: String(req.user!.platform_role ?? 'user'),
      ip: req.ip ?? req.socket.remoteAddress ?? 'unknown',
      userAgent: req.header('user-agent') ?? null,
      requestId: req.requestId ?? null,
    };
  }

  async function assertKnownExpenseMembers(
    planId: string,
    input: { payer_id?: string; participants?: string[] },
  ): Promise<void> {
    const members = await deps.members.listByPlan(planId);
    const activeIds = new Set(
      members.filter((member) => member.status === 'active').map((member) => member.member_id),
    );
    if (input.payer_id !== undefined && !activeIds.has(input.payer_id)) {
      throw AppError.validation({ fields: { payer_id: '付款人必须是该计划的有效成员' } }, '付款人无效');
    }
    for (const participant of input.participants ?? []) {
      if (!activeIds.has(participant)) {
        throw AppError.validation({ fields: { participants: '参与者必须是该计划的有效成员' } }, '参与者无效');
      }
    }
  }

  async function expenseView(planId: string, expenseId: string) {
    const row = await deps.expenses.findByPlanAndId(planId, expenseId);
    if (!row) throw AppError.notFound('账单不存在');
    return toExpenseView(row);
  }

  function idempotencyKeyOf(req: Request, clientMutationId?: string): string | null {
    const header = req.header('idempotency-key')?.trim();
    if (header) return header;
    return clientMutationId?.trim() || null;
  }

  // 汇总（先注册，避免被 /expenses/:expenseId 抢走）
  router.get(
    '/:planId/expenses/summary',
    requireAuth(rbac),
    requireCapability(rbac, 'settlement:self'),
    async (req: Request, res: Response) => {
      const group = summaryQuerySchema.parse(req.query)['group'];
      const memberId = await resolveMemberId(req);
      const result = await summarize(deps, String(req.params['planId']), req.planRole!, memberId, group);
      res.status(200).json(result);
    },
  );

  // 我的账目
  router.get(
    '/:planId/expenses/mine',
    requireAuth(rbac),
    requireCapability(rbac, 'settlement:self'),
    async (req: Request, res: Response) => {
      const memberId = await resolveMemberId(req);
      const result = await getMine(deps, String(req.params['planId']), memberId);
      res.status(200).json(result);
    },
  );

  // 账单列表
  router.get(
    '/:planId/expenses',
    requireAuth(rbac),
    requireCapability(rbac, 'expense:create'),
    async (req: Request, res: Response) => {
      const filters = listQuerySchema.parse(req.query) as ExpenseFilters;
      const memberId = await resolveMemberId(req);
      const items = await listExpenses(deps, String(req.params['planId']), req.planRole!, memberId, filters);
      res.status(200).json(items);
    },
  );

  // 新建账单
  router.post(
    '/:planId/expenses',
    requireAuth(rbac),
    requireCapability(rbac, 'expense:create'),
    validateBody(createExpenseSchema),
    async (req: Request, res: Response) => {
      const planId = String(req.params['planId']);
      const body = req.body as z.infer<typeof createExpenseSchema>;
      const memberId = await resolveMemberId(req);
      if (await isPlanBound(deps.db, planId)) {
        await assertKnownExpenseMembers(planId, body);
        const { client_mutation_id, ...payload } = body;
        const result = await executeBoundExpenseRouteCommand({
          deps,
          planId,
          actor: boundActor(req, memberId),
          command: 'expense.create',
          payload,
          idempotencyKey: idempotencyKeyOf(req, client_mutation_id),
        });
        res.status(201).json(await expenseView(planId, String(result['expense_id'])));
        return;
      }
      const payer = await deps.members.findByPlanAndMember(planId, body.payer_id);
      if (!payer || payer.status !== 'active') {
        throw AppError.validation({ fields: { payer_id: '付款人必须是该计划的有效成员' } }, '付款人无效');
      }
      const result = await createExpense(deps, planId, memberId, body);
      res.status(201).json(result);
    },
  );

  // 编辑账单
  router.patch(
    '/:planId/expenses/:expenseId',
    requireAuth(rbac),
    requireCapability(rbac, 'expense:update'),
    validateBody(updateExpenseSchema),
    async (req: Request, res: Response) => {
      const planId = String(req.params['planId']);
      const expenseId = String(req.params['expenseId']);
      const body = req.body as z.infer<typeof updateExpenseSchema>;
      const { revision, ...patch } = body;
      const memberId = await resolveMemberId(req);
      if (await isPlanBound(deps.db, planId)) {
        await assertKnownExpenseMembers(planId, patch);
        await executeBoundExpenseRouteCommand({
          deps,
          planId,
          actor: boundActor(req, memberId),
          command: 'expense.update',
          payload: { ...patch, expense_id: expenseId },
          idempotencyKey: idempotencyKeyOf(req),
        });
        res.status(200).json(await expenseView(planId, expenseId));
        return;
      }
      const result = await updateExpense(
        deps,
        planId,
        req.planRole!,
        memberId,
        expenseId,
        patch as Record<string, unknown>,
        revision ?? null,
      );
      res.status(200).json(result);
    },
  );

  // 删除账单（软删除）
  router.delete(
    '/:planId/expenses/:expenseId',
    requireAuth(rbac),
    requireCapability(rbac, 'expense:delete'),
    async (req: Request, res: Response) => {
      const planId = String(req.params['planId']);
      const expenseId = String(req.params['expenseId']);
      const memberId = await resolveMemberId(req);
      if (await isPlanBound(deps.db, planId)) {
        await executeBoundExpenseRouteCommand({
          deps,
          planId,
          actor: boundActor(req, memberId),
          command: 'expense.delete',
          payload: { expense_id: expenseId },
          idempotencyKey: idempotencyKeyOf(req),
        });
        res.status(204).end();
        return;
      }
      await deleteExpense(deps, planId, req.planRole!, memberId, expenseId);
      res.status(204).end();
    },
  );

  // 恢复账单
  router.post(
    '/:planId/expenses/:expenseId/restore',
    requireAuth(rbac),
    requireCapability(rbac, 'expense:delete'),
    async (req: Request, res: Response) => {
      const planId = String(req.params['planId']);
      const expenseId = String(req.params['expenseId']);
      const memberId = await resolveMemberId(req);
      if (await isPlanBound(deps.db, planId)) {
        await executeBoundExpenseRouteCommand({
          deps,
          planId,
          actor: boundActor(req, memberId),
          command: 'expense.restore',
          payload: { expense_id: expenseId },
          idempotencyKey: idempotencyKeyOf(req),
        });
        res.status(200).json(await expenseView(planId, expenseId));
        return;
      }
      const result = await restoreExpense(deps, planId, req.planRole!, memberId, expenseId);
      res.status(200).json(result);
    },
  );

  // 结算
  router.get(
    '/:planId/settlement',
    requireAuth(rbac),
    requireCapability(rbac, 'settlement:self'),
    async (req: Request, res: Response) => {
      const memberId = await resolveMemberId(req);
      const result = await getSettlement(deps, String(req.params['planId']), req.planRole!, memberId);
      res.status(200).json(result);
    },
  );

  return router;
}
