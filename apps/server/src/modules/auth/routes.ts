/**
 * 认证域路由。
 *
 * | 方法 | 路径 | 权限 |
 * | --- | --- | --- |
 * | POST | `/api/auth/register` | 公开 |
 * | POST | `/api/auth/login` | 公开 |
 * | POST | `/api/auth/device-session` | 设备凭证（兑换在线扩展使用的账号会话） |
 * | POST | `/api/auth/logout` | 需登录 |
 * | GET | `/api/me` | 需登录 |
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';

import { requireAuth } from '../../middleware/auth.js';
import { requireDeviceCredential } from '../../middleware/deviceAuth.js';
import { createRateLimiter } from '../../middleware/rateLimit.js';
import { validateBody } from '../../middleware/validate.js';
import { AppError } from '../../lib/errors.js';
import type { DeviceCredentialRepository } from '../deviceCredentials/repository.js';
import type { MemberRepository } from '../members/repository.js';
import type { PlanRepository } from '../plans/repository.js';
import type { Logger } from '../../logger.js';
import {
  cancelAccountDeletion,
  getAccountDeletionStatus,
  getMe,
  issueSession,
  login,
  logout,
  register,
  requestAccountDeletion,
  toPublicUser,
  type AuthServiceDeps,
} from './service.js';

/** 认证路由依赖（含设备凭证换会话）。 */
export interface AuthRouterDeps extends AuthServiceDeps {
  plans: PlanRepository;
  members: MemberRepository;
  logger: Logger;
  credentials: DeviceCredentialRepository;
}

/** 注册入参 schema。 */
const registerSchema = z
  .object({
    email: z.string().trim().email('邮箱格式不正确').max(200),
    password: z.string().min(8, '密码至少 8 位').max(200),
    display_name: z.string().trim().min(1, '昵称不能为空').max(60),
    phone: z.string().trim().max(32).optional(),
    /** 开启注册邮箱验证时必填的 6 位验证码。 */
    verification_code: z.string().trim().max(16).optional(),
    /** 注册邀请链接 token（仅限邀请注册时必填；开放注册时可选）。 */
    invite_token: z.string().trim().max(512).optional(),
  })
  .strict();

/** 登录入参 schema。 */
const loginSchema = z
  .object({
    email: z.string().trim().email('邮箱格式不正确').max(200),
    password: z.string().min(1, '密码不能为空').max(200),
  })
  .strict();

/** 从请求头提取设备限流键：优先显式 `x-device-id`，否则退化为 User-Agent。 */
function deviceRateLimitKey(req: { headers: Record<string, string | string[] | undefined> }): string {
  const rawDevice = req.headers['x-device-id'];
  const deviceHeader = Array.isArray(rawDevice) ? rawDevice[0] : rawDevice;
  const deviceId = typeof deviceHeader === 'string' ? deviceHeader.trim() : '';
  if (deviceId) return `device:${deviceId.slice(0, 200)}`;
  const rawUa = req.headers['user-agent'];
  const uaHeader = Array.isArray(rawUa) ? rawUa[0] : rawUa;
  return `ua:${(typeof uaHeader === 'string' ? uaHeader : 'unknown').slice(0, 256)}`;
}

/**
 * 创建认证路由。
 *
 * @param deps 认证服务依赖。
 * @returns Express Router。
 */
export function createAuthRouter(deps: AuthRouterDeps): Router {
  const router = Router();
  const registerIpLimiter = createRateLimiter({
    windowMs: 10 * 60_000,
    max: 30,
    message: '注册请求过于频繁，请稍后再试',
  });
  const registerDeviceLimiter = createRateLimiter({
    windowMs: 10 * 60_000,
    max: 20,
    keyFn: deviceRateLimitKey,
    message: '当前设备注册请求过于频繁，请稍后再试',
  });
  const loginLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 60,
    message: '请求过于频繁，请稍后再试',
  });
  const deviceSessionLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 60,
    message: '请求过于频繁，请稍后再试',
  });

  // 注册
  router.post(
    '/auth/register',
    registerIpLimiter,
    registerDeviceLimiter,
    validateBody(registerSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof registerSchema>;
      const result = await register(deps, body, {
        ip: req.ip ?? 'unknown',
        userAgent: req.header('user-agent') ?? null,
        requestId: req.requestId ?? null,
      });
      res.status(201).json(result);
    },
  );

  // 登录
  router.post(
    '/auth/login',
    loginLimiter,
    validateBody(loginSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof loginSchema>;
      const result = await login(deps, body, {
        ip: req.ip ?? 'unknown',
        userAgent: req.header('user-agent') ?? null,
        requestId: req.requestId ?? null,
      });
      res.status(200).json(result);
    },
  );

  // 设备凭证换取账号会话：设备凭证仍只用于同步协议，在线扩展 API 使用这里签发的普通会话
  router.post(
    '/auth/device-session',
    deviceSessionLimiter,
    requireDeviceCredential({ users: deps.users, credentials: deps.credentials }),
    async (req: Request, res: Response) => {
      const user = await deps.users.findById(req.user!.id);
      if (!user) throw AppError.unauthorized('用户不存在');
      const token = await issueSession(deps, user.id);
      res.status(200).json({ token, user: toPublicUser(user) });
    },
  );

  // 登出
  router.post('/auth/logout', requireAuth(deps), async (req: Request, res: Response) => {
    const header = req.header('authorization');
    const token = /^Bearer\s+(.+)$/i.exec(header ?? '')?.[1]?.trim();
    if (!token) throw AppError.unauthorized();
    await logout(deps, token);
    res.status(204).end();
  });

  // 当前用户
  router.get('/me', requireAuth(deps), async (req: Request, res: Response) => {
    const result = await getMe(deps, req.user!.id);
    res.status(200).json(result);
  });

  // 账号自助注销：状态 / 申请（7 天冷静期）/ 撤销
  router.get('/account/deletion', requireAuth(deps), async (req: Request, res: Response) => {
    const result = await getAccountDeletionStatus(deps, req.user!.id);
    res.status(200).json(result);
  });

  router.post('/account/deletion/request', requireAuth(deps), async (req: Request, res: Response) => {
    const result = await requestAccountDeletion(deps, req.user!.id, {
      ip: req.ip ?? 'unknown',
      userAgent: req.header('user-agent') ?? null,
      requestId: req.requestId ?? null,
    });
    res.status(200).json(result);
  });

  router.post('/account/deletion/cancel', requireAuth(deps), async (req: Request, res: Response) => {
    const result = await cancelAccountDeletion(deps, req.user!.id, {
      ip: req.ip ?? 'unknown',
      userAgent: req.header('user-agent') ?? null,
      requestId: req.requestId ?? null,
    });
    res.status(200).json(result);
  });

  return router;
}
