/**
 * 平台内 AI 生成路由。
 *
 * | 方法 | 路径 | 权限 | 说明 |
 * |---|---|---|---|
 * | GET | `/api/plans/:planId/ai-options` | itinerary:read | 当前用户可用来源 / 默认来源 / 今日剩余次数 |
 * | POST | `/api/plans/:planId/ai-generations` | itinerary:write | 提交生成任务（需幂等键） |
 * | GET | `/api/plans/:planId/ai-generations/active` | itinerary:read | 当前用户在该计划进行中的生成任务 |
 * | GET | `/api/ai-generations/:jobId` | 发起人 | 轮询任务状态 |
 * | POST | `/api/ai-generations/:jobId/adopt` | 发起人 + itinerary:write | 正式写回生成草稿（已绑定计划经命令层） |
 * | POST | `/api/ai-generations/:jobId/cancel` | 发起人 | 取消任务 |
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';

import { AI_GENERATION_LIMITS, AI_GENERATION_SOURCES } from '@tripatlas/core/ai';

import { hasCapability } from '../../lib/capabilities.js';
import { requireAuth } from '../../middleware/auth.js';
import { requireCapability, type RbacDeps } from '../../middleware/rbac.js';
import { validateBody } from '../../middleware/validate.js';
import {
  adoptGenerationDraft,
  createGenerationJob,
  getActiveGenerationJob,
  getGenerationJob,
  getGenerationOptions,
  type AiGenerationDeps,
  type AiGenerationRunner,
} from './generationService.js';

/** 编辑范围：整份或按天（天号范围在编辑任务创建时按基准行程再校验）。 */
const editScopeSchema = z.union([
  z.object({ kind: z.literal('all') }).strict(),
  z
    .object({
      kind: z.literal('days'),
      day_nos: z
        .array(z.number().int().min(1).max(AI_GENERATION_LIMITS.maxDays))
        .min(1)
        .max(AI_GENERATION_LIMITS.maxDays),
    })
    .strict(),
]);

/** 提交生成任务 schema。 */
const createGenerationSchema = z
  .object({
    source: z.enum(AI_GENERATION_SOURCES),
    mode: z.enum(['create', 'edit']).optional(),
    /** 基准版本 ID（编辑模式必须等于当前生效版本 id）。 */
    base_version_id: z.string().trim().min(1).max(128).optional(),
    extra_requirements: z
      .string()
      .trim()
      .max(AI_GENERATION_LIMITS.maxExtraRequirements, `最多 ${AI_GENERATION_LIMITS.maxExtraRequirements} 字`)
      .optional(),
    days: z.number().int().min(1).max(AI_GENERATION_LIMITS.maxDays).optional(),
    scope: editScopeSchema.optional(),
    client_mutation_id: z.string().trim().min(1).max(128),
  })
  .strict();

/** 正式写回生成草稿 schema。 */
const adoptGenerationSchema = z
  .object({
    expected_active_version_id: z.string().trim().min(1).max(128).nullable().optional(),
    client_mutation_id: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

/** 路由依赖。 */
export interface AiGenerationRouteDeps extends RbacDeps {
  generation: AiGenerationDeps;
  runner: Pick<AiGenerationRunner, 'kick' | 'cancel'>;
}

/**
 * 创建生成路由。
 *
 * @param deps 依赖。
 */
export function createAiGenerationRouter(deps: AiGenerationRouteDeps): Router {
  const router = Router();
  const rbac = { db: deps.db, users: deps.users, sessions: deps.sessions, members: deps.members };

  router.get(
    '/plans/:planId/ai-options',
    requireAuth(rbac),
    requireCapability(rbac, 'itinerary:read'),
    async (req: Request, res: Response) => {
      const role = req.planRole ?? 'participant';
      const options = await getGenerationOptions(
        deps.generation,
        req.user!.id,
        hasCapability(role, 'itinerary:write'),
      );
      res.status(200).json(options);
    },
  );

  router.post(
    '/plans/:planId/ai-generations',
    requireAuth(rbac),
    requireCapability(rbac, 'itinerary:write'),
    validateBody(createGenerationSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof createGenerationSchema>;
      const result = await createGenerationJob(
        deps.generation,
        String(req.params['planId']),
        req.user!.id,
        body,
        deps.runner,
      );
      res.status(result.created ? 202 : 200).json(result.job);
    },
  );

  router.get(
    '/plans/:planId/ai-generations/active',
    requireAuth(rbac),
    requireCapability(rbac, 'itinerary:read'),
    async (req: Request, res: Response) => {
      const job = await getActiveGenerationJob(deps.generation, String(req.params['planId']), req.user!.id);
      res.status(200).json({ job });
    },
  );

  router.get('/ai-generations/:jobId', requireAuth(rbac), async (req: Request, res: Response) => {
    const job = await getGenerationJob(deps.generation, String(req.params['jobId']), req.user!.id);
    res.status(200).json(job);
  });

  router.post(
    '/ai-generations/:jobId/adopt',
    requireAuth(rbac),
    validateBody(adoptGenerationSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof adoptGenerationSchema>;
      const idempotencyKey =
        req.header('idempotency-key')?.trim() || body.client_mutation_id?.trim() || undefined;
      const result = await adoptGenerationDraft(
        deps.generation,
        String(req.params['jobId']),
        { id: req.user!.id, platform_role: req.user!.platform_role },
        {
          ip: req.ip ?? req.socket.remoteAddress ?? 'unknown',
          userAgent: req.header('user-agent') ?? null,
          requestId: req.requestId ?? null,
          ...(idempotencyKey ? { idempotencyKey } : {}),
        },
        {
          ...(body.expected_active_version_id !== undefined
            ? { expected_active_version_id: body.expected_active_version_id }
            : {}),
          ...(body.client_mutation_id ? { client_mutation_id: body.client_mutation_id } : {}),
        },
      );
      res.status(200).json(result);
    },
  );

  router.post('/ai-generations/:jobId/cancel', requireAuth(rbac), async (req: Request, res: Response) => {
    const job = await deps.runner.cancel(String(req.params['jobId']), req.user!.id);
    res.status(200).json(job);
  });

  return router;
}
