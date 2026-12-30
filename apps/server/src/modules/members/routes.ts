/**
 * 成员域路由。
 *
 * | 方法 | 路径 | 权限 |
 * | --- | --- | --- |
 * | GET | `/api/plans/:planId/members` | 计划成员（participant 只见昵称与自己的角色） |
 * | POST | `/api/plans/:planId/members/invitations` | member:manage |
 * | GET | `/api/invitations/:token/preview` | 登录（仅有效邀请） |
 * | POST | `/api/invitations/:token/accept` | 登录（受 max_uses 限制） |
 * | PATCH | `/api/plans/:planId/members/:memberId` | member:manage（owner 不可被改角色/移除） |
 * | DELETE | `/api/plans/:planId/members/:memberId` | member:manage（有未结清余额需 `?confirm=true`） |
 * | POST | `/api/plans/:planId/members/:memberId/unlink` | member:manage（解绑账号链接，owner 成员不可解绑） |
 * | POST | `/api/plans/:planId/leave` | 当前账号成员退出计划（未结清余额需 confirm） |
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';

import { requireAuth } from '../../middleware/auth.js';
import { requireCapability, type RbacDeps } from '../../middleware/rbac.js';
import { validateBody } from '../../middleware/validate.js';
import { AppError } from '../../lib/errors.js';
import type { MemberRepository } from '../members/repository.js';
import type { MemberServiceDeps } from './service.js';
import {
  acceptInvitation,
  createInvitation,
  leavePlan,
  listMembers,
  previewInvitation,
  removeMember,
  unlinkAccountMember,
  updateMemberRole,
} from './service.js';

/** 创建邀请 schema。 */
const createInvitationSchema = z
  .object({
    role: z.enum(['admin', 'participant']),
    expires_in: z.number().int().min(1).max(30 * 24 * 3600).optional(),
    max_uses: z.number().int().min(1).max(100).optional(),
    client_mutation_id: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

/** 修改角色 schema。 */
const updateRoleSchema = z.object({ role: z.enum(['admin', 'participant']) }).strict();

/** 主动退出计划 schema。 */
const leavePlanSchema = z.object({ confirm: z.boolean().optional() }).strict();

/** 接受邀请 schema。 */
const acceptSchema = z.object({ display_name: z.string().trim().min(1).optional() }).strip();

/** 成员路由依赖。 */
export interface MemberRouteDeps extends MemberServiceDeps {
  /** 成员仓储（解析当前成员 id）。 */
  memberRepo: MemberRepository;
}

/**
 * 创建成员域路由。
 *
 * @param deps 依赖。
 * @param rbac RBAC 依赖。
 * @returns Express Router。
 */
export function createMembersRouter(deps: MemberRouteDeps, rbac: RbacDeps): Router {
  const router = Router();

  /** 解析当前用户在计划内的成员 id。 */
  const resolveMemberId = async (req: Request): Promise<string> => {
    const member = await deps.memberRepo.findByPlanAndUser(String(req.params['planId']), req.user!.id);
    if (!member) throw AppError.forbidden({ capability: 'plan:membership' }, '你不是该旅行的成员');
    return member.member_id;
  };

  // 成员列表
  router.get(
    '/:planId/members',
    requireAuth(rbac),
    requireCapability(rbac, 'itinerary:read'),
    async (req: Request, res: Response) => {
      const memberId = await resolveMemberId(req);
      const items = await listMembers(deps, String(req.params['planId']), req.planRole!, memberId);
      res.status(200).json(items);
    },
  );

  // 创建邀请
  router.post(
    '/:planId/members/invitations',
    requireAuth(rbac),
    requireCapability(rbac, 'member:manage'),
    validateBody(createInvitationSchema),
    async (req: Request, res: Response) => {
      const memberId = await resolveMemberId(req);
      const body = req.body as z.infer<typeof createInvitationSchema>;
      const result = await createInvitation(deps, String(req.params['planId']), memberId, body, {
        userId: req.user!.id,
        platformRole: req.user!.platform_role,
        ip: req.ip ?? 'unknown',
        userAgent: req.header('user-agent') ?? null,
        requestId: req.requestId,
        actorMemberId: memberId,
      });
      res.status(201).json(result);
    },
  );

  // 修改成员角色
  router.patch(
    '/:planId/members/:memberId',
    requireAuth(rbac),
    requireCapability(rbac, 'member:manage'),
    validateBody(updateRoleSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof updateRoleSchema>;
      const actorMemberId = await resolveMemberId(req);
      const result = await updateMemberRole(
        deps,
        String(req.params['planId']),
        req.planRole!,
        String(req.params['memberId']),
        body.role,
        {
          userId: req.user!.id,
          platformRole: req.user!.platform_role,
          ip: req.ip ?? 'unknown',
          userAgent: req.header('user-agent') ?? null,
          requestId: req.requestId,
          actorMemberId,
        },
      );
      res.status(200).json(result);
    },
  );

  // 移除成员
  router.delete(
    '/:planId/members/:memberId',
    requireAuth(rbac),
    requireCapability(rbac, 'member:manage'),
    async (req: Request, res: Response) => {
      const confirmParam = req.query['confirm'];
      const confirm = confirmParam === 'true' || confirmParam === '1';
      const actorMemberId = await resolveMemberId(req);
      await removeMember(
        deps,
        String(req.params['planId']),
        req.planRole!,
        String(req.params['memberId']),
        {
          userId: req.user!.id,
          platformRole: req.user!.platform_role,
          ip: req.ip ?? 'unknown',
          userAgent: req.header('user-agent') ?? null,
          requestId: req.requestId,
          actorMemberId,
        },
        confirm,
      );
      res.status(204).end();
    },
  );

  // 解绑账号成员链接
  router.post(
    '/:planId/members/:memberId/unlink',
    requireAuth(rbac),
    requireCapability(rbac, 'member:manage'),
    async (req: Request, res: Response) => {
      const actorMemberId = await resolveMemberId(req);
      const result = await unlinkAccountMember(
        deps,
        String(req.params['planId']),
        req.planRole!,
        String(req.params['memberId']),
        {
          userId: req.user!.id,
          platformRole: req.user!.platform_role,
          ip: req.ip ?? 'unknown',
          userAgent: req.header('user-agent') ?? null,
          requestId: req.requestId,
          actorMemberId,
        },
      );
      res.status(200).json(result);
    },
  );

  // 当前账号成员主动退出计划
  router.post(
    '/:planId/leave',
    requireAuth(rbac),
    validateBody(leavePlanSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof leavePlanSchema>;
      const actorMemberId = await resolveMemberId(req);
      await leavePlan(
        deps,
        String(req.params['planId']),
        {
          userId: req.user!.id,
          platformRole: req.user!.platform_role,
          ip: req.ip ?? 'unknown',
          userAgent: req.header('user-agent') ?? null,
          requestId: req.requestId,
          actorMemberId,
        },
        body.confirm === true,
      );
      res.status(204).end();
    },
  );

  return router;
}

/**
 * 创建邀请预览和接受路由，独立挂载于 `/api/invitations`。
 *
 * @param deps 依赖。
 * @param rbac RBAC 依赖。
 * @returns Express Router。
 */
export function createInvitationsRouter(deps: MemberRouteDeps, rbac: RbacDeps): Router {
  const router = Router();

  router.get(
    '/:token/preview',
    (_req, res, next) => {
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      next();
    },
    requireAuth(rbac),
    async (req: Request, res: Response) => {
      const preview = await previewInvitation(deps, String(req.params['token']), req.user!.id);
      res.status(200).json(preview);
    },
  );

  router.post(
    '/:token/accept',
    requireAuth(rbac),
    validateBody(acceptSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof acceptSchema>;
      const displayName = body.display_name ?? req.user!.display_name;
      const member = await acceptInvitation(
        deps,
        String(req.params['token']),
        req.user!.id,
        displayName,
        {
          platformRole: req.user!.platform_role,
          ip: req.ip ?? 'unknown',
          userAgent: req.header('user-agent') ?? null,
          requestId: req.requestId,
        },
      );
      res.status(200).json(member);
    },
  );

  return router;
}
