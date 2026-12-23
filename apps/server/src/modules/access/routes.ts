/**
 * 访问治理路由（挂载于 `/api`）。
 *
 * | 方法 | 路径 | 权限 | 说明 |
 * | --- | --- | --- | --- |
 * | GET | `/api/auth/registration-policy` | 公开 | 当前注册策略（是否开放 / 是否需要邀请 / 是否需要邮箱验证） |
 * | POST | `/api/auth/register/email-code` | 公开（限流） | 发送注册邮箱验证码 |
 * | GET | `/api/auth/invite-links/:token` | 公开 | 校验注册邀请链接是否可用 |
 * | POST | `/api/auth/password-reset/request` | 公开（限流） | 发送忘记密码验证码 |
 * | POST | `/api/auth/password-reset/confirm` | 公开（限流） | 验证码重置密码并吊销全部会话 |
 * | GET/PUT | `/api/admin/registration-policy` | 超管 | 查看 / 保存注册策略 |
 * | GET/PUT | `/api/admin/mail-config` | 超管 | 查看 / 保存 SMTP 配置（密码只写不读） |
 * | POST | `/api/admin/mail-config/test` | 超管 | 发送测试邮件（成功后才标记已验证） |
 * | GET/POST | `/api/admin/invite-links` | 超管 | 分页查看 / 创建注册邀请链接 |
 * | POST | `/api/admin/invite-links/:id/revoke` | 超管 | 吊销邀请链接 |
 * | GET | `/api/admin/invite-links/:id/users` | 超管 | 查看通过该链接注册的账号 |
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';

import { AppError } from '../../lib/errors.js';
import { requireAuth } from '../../middleware/auth.js';
import { createRateLimiter } from '../../middleware/rateLimit.js';
import { requireSuperAdmin } from '../../middleware/superAdmin.js';
import { validateBody } from '../../middleware/validate.js';
import type { Database } from '../../db/driver/types.js';
import type { MailTransport } from './mailer.js';
import type { SessionRepository, UserRepository } from '../auth/repository.js';
import {
  confirmPasswordReset,
  sendPasswordResetCode,
  sendRegistrationEmailCode,
  type AccessServiceDeps,
} from './accessService.js';
import {
  getPublicInviteLinkInfo,
  createInviteLink,
  listInviteLinkUsers,
  listInviteLinks,
  revokeInviteLink,
} from './inviteLinks.js';
import { getMailConfigView, saveMailConfig, testMailConfig } from './mailConfig.js';
import {
  getPublicRegistrationPolicy,
  getRegistrationPolicy,
  saveRegistrationPolicy,
} from './registrationPolicy.js';
import type { AccessActor } from './types.js';

/** 访问治理路由依赖。 */
export interface AccessRouterDeps extends Omit<AccessServiceDeps, 'users'> {
  db: Database;
  secretKey: string;
  users: UserRepository;
  sessions: SessionRepository;
  mailTransport?: MailTransport;
}

const emailSchema = z.string().trim().email('邮箱格式不正确').max(200);

const registerEmailCodeSchema = z.object({ email: emailSchema }).strict();

const passwordResetRequestSchema = z.object({ email: emailSchema }).strict();

const passwordResetConfirmSchema = z
  .object({
    email: emailSchema,
    code: z
      .string()
      .trim()
      .regex(/^\d{6}$/, '验证码为 6 位数字'),
    new_password: z.string().min(8, '新密码至少 8 位').max(200),
  })
  .strict();

const registrationPolicySchema = z
  .object({
    mode: z.enum(['open', 'invite_only', 'closed']),
    email_verification_enabled: z.boolean(),
  })
  .strict();

const mailConfigSchema = z
  .object({
    host: z.string().trim().min(1, 'SMTP 主机必填').max(255),
    port: z.number().int('端口必须是整数').min(1, '端口不合法').max(65535, '端口不合法'),
    secure: z.enum(['none', 'starttls', 'tls']),
    username: z.string().trim().min(1, 'SMTP 账号必填').max(255),
    password: z.string().max(500, '密码过长').optional(),
    from_name: z.string().trim().min(1, '发件人名称必填').max(120),
    from_address: emailSchema,
  })
  .strict();

const mailTestSchema = z.object({ to: emailSchema }).strict();

const createInviteLinkSchema = z
  .object({
    note: z.string().trim().max(200, '备注不能超过 200 个字符').optional(),
    expires_in_days: z.number().int().min(1, '有效期至少 1 天').max(365, '有效期最多 365 天').optional(),
    max_uses: z.number().int().min(1, '可注册人数至少 1 人').max(100_000, '可注册人数过多'),
  })
  .strict();

function actorOf(req: Request): AccessActor {
  return {
    userId: req.user!.id,
    platformRole: req.user!.platform_role,
    ip: req.ip ?? 'unknown',
    userAgent: req.header('user-agent') ?? null,
    requestId: req.requestId ?? null,
  };
}

function publicActorOf(req: Request): AccessActor {
  return {
    userId: 'anonymous',
    platformRole: 'anonymous',
    ip: req.ip ?? 'unknown',
    userAgent: req.header('user-agent') ?? null,
    requestId: req.requestId ?? null,
  };
}

function parsePaging(query: Request['query']): { page: number; pageSize: number } {
  const rawPage = typeof query['page'] === 'string' && query['page'].trim() !== '' ? query['page'] : '1';
  const rawPageSize =
    typeof query['pageSize'] === 'string' && query['pageSize'].trim() !== '' ? query['pageSize'] : '20';
  const page = Number(rawPage);
  const pageSize = Number(rawPageSize);
  if (!Number.isInteger(page) || page < 1) {
    throw AppError.validation({ page: 'page 必须是 ≥1 的整数' }, '分页参数不合法');
  }
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    throw AppError.validation({ pageSize: 'pageSize 必须是 1–100 的整数' }, '分页参数不合法');
  }
  return { page, pageSize };
}

/** 创建访问治理路由。 */
export function createAccessRouter(deps: AccessRouterDeps): Router {
  const router = Router();
  const auth = requireAuth({ db: deps.db, users: deps.users, sessions: deps.sessions });
  const guard = requireSuperAdmin({ db: deps.db });

  // 按 IP 限流：更细的维度（同邮箱 60 秒冷却 + 每小时上限）在业务层校验。
  const registerCodeLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 60,
    message: '请求过于频繁，请稍后再试',
  });
  const passwordResetRequestLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 60,
    message: '请求过于频繁，请稍后再试',
  });
  const passwordResetConfirmLimiter = createRateLimiter({
    windowMs: 10 * 60_000,
    max: 60,
    message: '请求过于频繁，请稍后再试',
  });

  /* ── 公开：注册策略 / 发码 / 邀请链接校验 / 忘记密码 ─────────────────── */

  router.get('/auth/registration-policy', async (_req: Request, res: Response) => {
    res.status(200).json(await getPublicRegistrationPolicy(deps.db));
  });

  router.post(
    '/auth/register/email-code',
    registerCodeLimiter,
    validateBody(registerEmailCodeSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof registerEmailCodeSchema>;
      const result = await sendRegistrationEmailCode(deps, { email: body.email }, publicActorOf(req));
      res.status(200).json(result);
    },
  );

  router.get('/auth/invite-links/:token', async (req: Request, res: Response) => {
    const token = typeof req.params['token'] === 'string' ? req.params['token'] : '';
    res.status(200).json(await getPublicInviteLinkInfo(deps.db, token));
  });

  router.post(
    '/auth/password-reset/request',
    passwordResetRequestLimiter,
    validateBody(passwordResetRequestSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof passwordResetRequestSchema>;
      const result = await sendPasswordResetCode(deps, { email: body.email }, publicActorOf(req));
      res.status(200).json(result);
    },
  );

  router.post(
    '/auth/password-reset/confirm',
    passwordResetConfirmLimiter,
    validateBody(passwordResetConfirmSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof passwordResetConfirmSchema>;
      const result = await confirmPasswordReset(deps, body, publicActorOf(req));
      res.status(200).json(result);
    },
  );

  /* ── 超管：注册策略 ─────────────────────────────────────────────── */

  router.get('/admin/registration-policy', auth, guard, async (_req: Request, res: Response) => {
    res.status(200).json(await getRegistrationPolicy(deps.db));
  });

  router.put(
    '/admin/registration-policy',
    auth,
    guard,
    validateBody(registrationPolicySchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof registrationPolicySchema>;
      res.status(200).json(await saveRegistrationPolicy(deps.db, actorOf(req), body));
    },
  );

  /* ── 超管：邮件服务配置 ─────────────────────────────────────────── */

  router.get('/admin/mail-config', auth, guard, async (_req: Request, res: Response) => {
    res.status(200).json(await getMailConfigView(deps.db));
  });

  router.put(
    '/admin/mail-config',
    auth,
    guard,
    validateBody(mailConfigSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof mailConfigSchema>;
      res.status(200).json(await saveMailConfig(deps.db, deps.secretKey, actorOf(req), body));
    },
  );

  router.post(
    '/admin/mail-config/test',
    auth,
    guard,
    validateBody(mailTestSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof mailTestSchema>;
      const result = await testMailConfig(
        deps.db,
        deps.secretKey,
        actorOf(req),
        body.to,
        deps.mailTransport,
      );
      res.status(200).json(result);
    },
  );

  /* ── 超管：注册邀请链接 ─────────────────────────────────────────── */

  router.get('/admin/invite-links', auth, guard, async (req: Request, res: Response) => {
    const paging = parsePaging(req.query);
    res.status(200).json(await listInviteLinks(deps.db, paging));
  });

  router.post(
    '/admin/invite-links',
    auth,
    guard,
    validateBody(createInviteLinkSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof createInviteLinkSchema>;
      res.status(201).json(await createInviteLink(deps.db, actorOf(req), body));
    },
  );

  router.post('/admin/invite-links/:id/revoke', auth, guard, async (req: Request, res: Response) => {
    const id = typeof req.params['id'] === 'string' ? req.params['id'] : '';
    res.status(200).json(await revokeInviteLink(deps.db, actorOf(req), id));
  });

  router.get('/admin/invite-links/:id/users', auth, guard, async (req: Request, res: Response) => {
    const id = typeof req.params['id'] === 'string' ? req.params['id'] : '';
    const paging = parsePaging(req.query);
    res.status(200).json(await listInviteLinkUsers(deps.db, id, paging));
  });

  return router;
}
