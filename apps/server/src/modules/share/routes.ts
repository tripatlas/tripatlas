/**
 * 分享公开路由—— **匿名、独立 mount、独立中间件链**。
 *
 * 【五重隔离之一：路由隔离】本文件只导出 `createPublicShareRouter`，
 * 由 `app.ts` 以 `app.use('/api/public', publicShareRouter)` 挂载：
 * - **不挂 auth**（匿名访客）；
 * - **独立限流**（60 秒 30 次 / IP）；
 * - **只注册 GET** —— 其它方法一律 405（地图实现约束与降级要求）。
 *
 * 【模块隔离】`modules/share/**` 对其它业务模块**零 import** ——
 * 分享链接的**管理**接口需要计划级能力判定（要读成员域），
 * 若放在本模块会违反 分享域的模块图禁令 的模块图禁令，因此管理路由归入 `modules/plans/shareLinks.ts`。
 */
import { Router, type Request, type Response } from 'express';

import { AppError } from '../../lib/errors.js';
import { createRateLimiter } from '../../middleware/rateLimit.js';
import type { ShareServiceDeps } from './service.js';
import {
  SHARE_VIEW_COOKIE_NAME,
  buildClearShareViewCookie,
  getPublicPlan,
  readCookieValue,
} from './service.js';

/** 构造公开分享路由的选项。 */
export interface PublicShareRouterOptions {
  /** 限流窗口（毫秒）。 */
  windowMs: number;
  /** 窗口内最大请求数。 */
  max: number;
  /** HTTPS/生产环境 cookie 是否附加 Secure（可传动态读取函数）。 */
  secureCookies?: boolean | (() => boolean);
}

function resolveSecureCookies(req: Request, configured: boolean | (() => boolean) | undefined): boolean {
  const production = typeof configured === 'function' ? configured() : Boolean(configured);
  return req.secure || production;
}

/**
 * 创建分享公开路由。
 *
 * @param deps 分享服务依赖。
 * @param options 限流参数与 cookie Secure 判定。
 * @returns Express Router。
 */
export function createPublicShareRouter(
  deps: ShareServiceDeps,
  options: PublicShareRouterOptions = { windowMs: 60_000, max: 30 },
): Router {
  const router = Router();

  // 公开分享响应一律禁止缓存；响应内容取决于 X-Share-Password 请求头，Vary 区分缓存。
  router.use((_req: Request, res: Response, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    res.vary('X-Share-Password');
    next();
  });

  router.use(
    createRateLimiter({
      windowMs: options.windowMs,
      max: options.max,
      message: '访问过于频繁，请稍后再试',
    }),
  );

  // 读取公开分享数据（**只读 GET**）
  router.get('/plans/:token', async (req: Request, res: Response) => {
    const token = String(req.params['token'] ?? '');
    const password = req.header('x-share-password') ?? null;
    const viewDedup = readCookieValue(req.header('cookie'), SHARE_VIEW_COOKIE_NAME);
    const dto = await getPublicPlan(
      deps,
      token,
      password,
      req.ip ?? 'unknown',
      req.header('user-agent') ?? null,
      { viewDedup },
    );
    // 查看凭证是一次性的：API 读取后立即清除，避免浏览器再次请求时继续跳过计数。
    if (viewDedup) {
      res.setHeader('Set-Cookie', buildClearShareViewCookie(resolveSecureCookies(req, options.secureCookies)));
    }
    res.status(200).json(dto);
  });

  // 方法限制：分享接口只有 GET（地图实现约束与降级要求）
  router.all('*', (req: Request, _res: Response) => {
    throw new AppError(405, 'METHOD_NOT_ALLOWED', { method: req.method }, '分享接口只读，请使用 GET');
  });

  return router;
}
