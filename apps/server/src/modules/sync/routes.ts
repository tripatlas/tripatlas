/**
 * 同步域路由。
 *
 * | 方法 | 路径 | 权限 | 幂等 |
 * | --- | --- | --- | --- |
 * | POST | `/api/sync/push` | 登录 | 幂等（`sync_mutations`） |
 * | GET | `/api/sync/pull?since=&plan_id=` | 登录（仅自己可见范围） | 是 |
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';

import { requireAuth } from '../../middleware/auth.js';
import { validateBody } from '../../middleware/validate.js';
import type { RbacDeps } from '../../middleware/rbac.js';
import { push, pull, type SyncServiceDeps } from './service.js';

/** 单条 mutation schema。 */
const mutationSchema = z
  .object({
    client_mutation_id: z.string().trim().min(1).max(128),
    entity: z.enum(['plan', 'expense']),
    op: z.enum(['create', 'update', 'delete']),
    payload: z.record(z.unknown()),
    base_rev: z.number().int().min(0).optional(),
    plan_id: z.string().optional(),
  })
  .strict();

/** push 请求 schema。 */
const pushSchema = z.object({ mutations: z.array(mutationSchema).max(500) }).strict();

/**
 * 创建同步域路由。
 *
 * @param deps 同步服务依赖。
 * @param rbac RBAC 依赖（提供鉴权所需的 users / sessions）。
 * @returns Express Router。
 */
export function createSyncRouter(deps: SyncServiceDeps, rbac: RbacDeps): Router {
  const router = Router();

  // 推送变更
  router.post(
    '/push',
    requireAuth(rbac),
    validateBody(pushSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof pushSchema>;
      const result = await push(deps, req.user!.id, body.mutations);
      res.status(200).json(result);
    },
  );

  // 拉取变更
  router.get(
    '/pull',
    requireAuth(rbac),
    async (req: Request, res: Response) => {
      const since = typeof req.query['since'] === 'string' ? req.query['since'] : '';
      const planId = typeof req.query['plan_id'] === 'string' ? req.query['plan_id'] : undefined;
      const result = await pull(deps, req.user!.id, since, planId);
      res.status(200).json(result);
    },
  );

  return router;
}
