/**
 * 行程域路由（ + 阶段覆盖）。
 *
 * | 方法 | 路径 | 权限 | 幂等 |
 * | --- | --- | --- | --- |
 * | GET | `/api/plans/:planId/itinerary` | itinerary:read | 是 |
 * | GET | `/api/plans/:planId/itinerary/versions/:versionId` | itinerary:read | 是 |
 * | POST | `/api/plans/:planId/itinerary/versions` | itinerary:write | 幂等键 `client_mutation_id` |
 * | DELETE | `/api/plans/:planId/itinerary/versions/:versionId` | itinerary:write | 是 |
 * | PUT | `/api/plans/:planId/phases` | itinerary:write | revision 乐观锁 |
 *
 * 查看与生效分离：没有原地激活某个历史版本的端点；回退走 
 * `POST /versions` 带 `source: 'restore'` + `note: '回退自 vN'`，落成新版本。
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';

import { requireAuth } from '../../middleware/auth.js';
import { requireCapability, type RbacDeps } from '../../middleware/rbac.js';
import { validateBody } from '../../middleware/validate.js';
import { phaseSchema } from './phaseSchema.js';
import type { ItineraryServiceDeps } from './service.js';
import {
  createVersion,
  deleteVersion,
  getItinerary,
  getVersion,
  setPhases,
} from './service.js';

/** 创建版本 schema。 */
const createVersionSchema = z
  .object({
    /** 行程作者态整份（导入 / 回退 / AI 采纳）。 */
    payload: z.record(z.string(), z.unknown()).optional(),
    /** 相对基准版本的语义操作（就地编辑 / AI 补丁）；与 payload 二选一。 */
    ops: z.array(z.record(z.string(), z.unknown())).min(1).max(500).optional(),
    // `restore` = 回退产生的版本；`ai` = 采纳 AI 草稿产生的版本。
    source: z.enum(['import', 'manual', 'ai', 'restore']).optional(),
    import_level: z.enum(['L0', 'L1', 'L2', 'L3']).optional(),
    import_report: z.record(z.string(), z.unknown()).optional(),
    /** 版本备注（如「回退自 v3」），只用于展示。 */
    note: z.string().trim().max(200).optional(),
    client_mutation_id: z.string().trim().min(1).max(128).optional(),
    /** 基准 / 派生来源版本 ID（写入新版本的 derived_from_version_id）。 */
    base_version_id: z.string().trim().min(1).max(128).nullable().optional(),
    /** 仅当当前生效指针等于该值时才允许创建（版本级乐观并发校验）。 */
    expected_active_version_id: z.string().trim().min(1).max(128).nullable().optional(),
    /** 写入种类：缺省 version 生成编号版本；snapshot 只更新未封存的当前内容。 */
    kind: z.enum(['version', 'snapshot']).optional(),
  })
  .strict()
  .refine((value) => (value.payload !== undefined) !== (value.ops !== undefined), {
    message: '必须且只能提供 payload（行程）或 ops 之一',
  });

/** 阶段覆盖 schema。 */
const phasesSchema = z
  .object({
    phases: z.array(phaseSchema),
    revision: z.number().int().min(0).optional(),
  })
  .strict();

/**
 * 创建行程域路由。
 *
 * @param deps 行程服务依赖。
 * @param rbac RBAC 依赖。
 * @returns Express Router。
 */
export function createItineraryRouter(deps: ItineraryServiceDeps, rbac: RbacDeps): Router {
  const router = Router();

  // 读取行程
  router.get(
    '/:planId/itinerary',
    requireAuth(rbac),
    requireCapability(rbac, 'itinerary:read'),
    async (req: Request, res: Response) => {
      const result = await getItinerary(deps, String(req.params['planId']));
      res.status(200).json(result);
    },
  );

  // 读取指定版本
  router.get(
    '/:planId/itinerary/versions/:versionId',
    requireAuth(rbac),
    requireCapability(rbac, 'itinerary:read'),
    async (req: Request, res: Response) => {
      const result = await getVersion(deps, String(req.params['planId']), String(req.params['versionId']));
      res.status(200).json(result);
    },
  );

  // 创建版本（幂等键）
  router.post(
    '/:planId/itinerary/versions',
    requireAuth(rbac),
    requireCapability(rbac, 'itinerary:write'),
    validateBody(createVersionSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof createVersionSchema>;
      const result = await createVersion(deps, String(req.params['planId']), req.user!.id, body);
      res.status(201).json(result);
    },
  );

  // 删除版本
  router.delete(
    '/:planId/itinerary/versions/:versionId',
    requireAuth(rbac),
    requireCapability(rbac, 'itinerary:write'),
    async (req: Request, res: Response) => {
      await deleteVersion(deps, String(req.params['planId']), String(req.params['versionId']));
      res.status(204).end();
    },
  );

  // 覆盖阶段
  router.put(
    '/:planId/phases',
    requireAuth(rbac),
    requireCapability(rbac, 'itinerary:write'),
    validateBody(phasesSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof phasesSchema>;
      const result = await setPhases(
        deps,
        String(req.params['planId']),
        body.phases,
        body.revision ?? null,
        req.user!.id,
      );
      res.status(200).json(result);
    },
  );

  return router;
}
