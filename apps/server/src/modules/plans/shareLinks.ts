/**
 * 分享链接**管理**路由。
 *
 * 【为什么放在 `modules/plans` 而不是 `modules/share`】
 * 这三个接口需要**计划级能力判定**（`share:manage`），而能力判定要读成员域
 * （`plan_members`）。若把本文件放进 `modules/share/**`，就会形成
 * `modules/share → modules/members` 的 import —— **直接违反 分享域的模块图禁令 的模块图禁令**
 * （ESLint `no-restricted-imports` + 依赖图自动化测试都会拦下）。
 * 因此：
 * - `modules/share/**` 只保留**匿名公开读取**路径，对其它业务模块零 import；
 * - 分享链接的管理路径归入计划域（本文件）。
 * 二者共享 `modules/share/service.ts` 的业务逻辑，但依赖方向始终是「计划域 → 分享域」。
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';

import { requireAuth } from '../../middleware/auth.js';
import { requireCapability, type RbacDeps } from '../../middleware/rbac.js';
import { validateBody } from '../../middleware/validate.js';
import { writeAudit } from '../../lib/audit.js';
import { AppError } from '../../lib/errors.js';
import type { MemberRepository } from '../members/repository.js';
import type { ShareServiceDeps } from '../share/service.js';
import { createShareLink, listShareLinks, revokeShareLink } from '../share/service.js';

/** 创建分享链接 schema。 */
const createLinkSchema = z
  .object({
    include_budget: z.boolean().optional(),
    show_members: z.boolean().optional(),
    include_notes: z.boolean().optional(),
    expires_at: z.string().datetime().nullish(),
    expires_in_days: z.union([z.literal(1), z.literal(7), z.literal(30)]).optional(),
    password: z.string().nullish(),
    max_views: z.number().int().min(1).max(1_000_000).nullish(),
    client_mutation_id: z.string().trim().min(1).max(128).optional(),
    /** 快照语义：跟随最新 / 冻结当前版本（缺省跟随最新）。 */
    mode: z.union([z.literal('latest'), z.literal('frozen')]).optional(),
    /** 分享页是否显示地图（缺省 true）。 */
    show_map: z.boolean().optional(),
  })
  .strict();

/** 分享链接管理路由的依赖。 */
export interface ShareLinksDeps extends ShareServiceDeps {
  /** 成员仓储（用于解析创建者的成员 id）。 */
  members: MemberRepository;
}

/**
 * 创建分享链接管理路由。
 *
 * @param deps 依赖。
 * @param rbac RBAC 依赖。
 * @returns Express Router。
 */
export function createShareLinksRouter(deps: ShareLinksDeps, rbac: RbacDeps): Router {
  const router = Router();

  // 创建分享链接
  router.post(
    '/:planId/share-links',
    requireAuth(rbac),
    requireCapability(rbac, 'share:manage'),
    validateBody(createLinkSchema),
    async (req: Request, res: Response) => {
      const planId = String(req.params['planId']);
      const member = await deps.members.findByPlanAndUser(planId, req.user!.id);
      if (!member) throw AppError.forbidden({ capability: 'share:manage' }, '你不是该旅行的成员');
      const body = req.body as z.infer<typeof createLinkSchema>;
      const result = await createShareLink(deps, planId, member.member_id, body);
      // 在线显式开启/变更公开分享的审计；不记录令牌、密码或密文。
      await writeAudit(deps.db, {
        actorUserId: req.user!.id,
        actorRole: req.user!.platform_role ?? 'user',
        action: 'plan.share_link.create',
        targetType: 'share_link',
        targetId: result.id,
        result: 'success',
        afterSnapshot: {
          plan_id: planId,
          mode: body.mode ?? 'latest',
          expires_at: result.expires_at,
          has_password: Boolean(body.password),
          max_views: body.max_views ?? null,
          show_map: body.show_map ?? true,
        },
        reason: null,
        ip: req.ip ?? 'unknown',
        userAgent: req.header('user-agent') ?? null,
        requestId: req.requestId ?? null,
      });
      res.status(201).json(result);
    },
  );

  // 列出分享链接（仅 share:manage；令牌密文在此解密，创建者可随时复制）
  router.get(
    '/:planId/share-links',
    requireAuth(rbac),
    requireCapability(rbac, 'share:manage'),
    async (req: Request, res: Response) => {
      const items = await listShareLinks(deps, String(req.params['planId']));
      res.status(200).json(items);
    },
  );

  // 撤销分享链接（撤销 ≠ 删除；记录保留，审计链不断）
  router.delete(
    '/:planId/share-links/:linkId',
    requireAuth(rbac),
    requireCapability(rbac, 'share:manage'),
    async (req: Request, res: Response) => {
      const planId = String(req.params['planId']);
      const linkId = String(req.params['linkId']);
      const changed = await revokeShareLink(deps, planId, linkId);
      if (changed) {
        await writeAudit(deps.db, {
          actorUserId: req.user!.id,
          actorRole: req.user!.platform_role ?? 'user',
          action: 'plan.share_link.revoke',
          targetType: 'share_link',
          targetId: linkId,
          result: 'success',
          afterSnapshot: { plan_id: planId, revoked: true },
          reason: null,
          ip: req.ip ?? 'unknown',
          userAgent: req.header('user-agent') ?? null,
          requestId: req.requestId ?? null,
        });
      }
      res.status(204).end();
    },
  );

  return router;
}
