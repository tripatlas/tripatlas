/**
 * 认证域路由。
 *
 * | 方法 | 路径 | 权限 |
 * | --- | --- | --- |
 * | POST | `/api/auth/register` | 公开 |
 * | POST | `/api/auth/login` | 公开 |
 * | POST | `/api/auth/logout` | 需登录 |
 * | GET | `/api/me` | 需登录 |
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';

import { requireAuth } from '../../middleware/auth.js';
import { validateBody } from '../../middleware/validate.js';
import { AppError } from '../../lib/errors.js';
import { getMe, login, logout, register, type AuthServiceDeps } from './service.js';

/** 注册入参 schema。 */
const registerSchema = z
  .object({
    email: z.string().trim().email('邮箱格式不正确').max(200),
    password: z.string().min(8, '密码至少 8 位').max(200),
    display_name: z.string().trim().min(1, '昵称不能为空').max(60),
    phone: z.string().trim().max(32).optional(),
  })
  .strict();

/** 登录入参 schema。 */
const loginSchema = z
  .object({
    email: z.string().trim().email('邮箱格式不正确').max(200),
    password: z.string().min(1, '密码不能为空').max(200),
  })
  .strict();

/**
 * 创建认证路由。
 *
 * @param deps 认证服务依赖。
 * @returns Express Router。
 */
export function createAuthRouter(deps: AuthServiceDeps): Router {
  const router = Router();

  // 注册
  router.post('/auth/register', validateBody(registerSchema), async (req: Request, res: Response) => {
    const body = req.body as z.infer<typeof registerSchema>;
    const result = await register(deps, body);
    res.status(201).json(result);
  });

  // 登录
  router.post('/auth/login', validateBody(loginSchema), async (req: Request, res: Response) => {
    const body = req.body as z.infer<typeof loginSchema>;
    const result = await login(deps, body);
    res.status(200).json(result);
  });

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

  return router;
}
