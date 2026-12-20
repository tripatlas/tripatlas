/**
 * 认证中间件 —— `Authorization: Bearer <token>` → 查 `sessions` → `req.user`。
 *
 * 【会话表】明文 token 只在签发时返回一次；库里只存 `sha256(token)`。
 * 【封禁即时生效】每次请求都读用户状态，banned 用户直接 403。
 */
import type { RequestHandler } from 'express';

import { sha256 } from '../lib/crypto.js';
import { AppError } from '../lib/errors.js';
import type { Database } from '../db/driver/types.js';
import { UserRepository, type SessionRepository } from '../modules/auth/repository.js';
import { restoreExpiredBanIfNeeded } from '../modules/auth/service.js';

/** 认证中间件依赖。 */
export interface AuthDeps {
  /** 数据库句柄。 */
  db: Database;
  /** 用户仓储。 */
  users: UserRepository;
  /** 会话仓储。 */
  sessions: SessionRepository;
}

/** 从请求头里取出 Bearer token。 */
export function extractBearer(req: { header(name: string): string | undefined }): string | null {
  const header = req.header('authorization');
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() ?? null;
}

/**
 * 构造「要求登录」中间件。
 *
 * @param deps 依赖。
 * @returns Express 中间件。
 */
export function requireAuth(deps: AuthDeps): RequestHandler {
  return async (req, _res, next) => {
    try {
      const token = extractBearer(req);
      if (!token) throw AppError.unauthorized('缺少 Authorization: Bearer <token>');

      const session = await deps.sessions.findByTokenHash(sha256(token));
      if (!session) throw AppError.unauthorized('登录态无效');

      if (new Date(session.expires_at).getTime() <= Date.now()) {
        await deps.sessions.delete(session.token_hash);
        throw AppError.unauthorized('登录态已过期');
      }

      const found = await deps.users.findById(session.user_id);
      if (!found) throw AppError.unauthorized('用户不存在');
      const user = await restoreExpiredBanIfNeeded(deps, found);
      if (user.status === 'banned') {
        const until = user.banned_until ? `（至 ${user.banned_until}）` : '（永久）';
        throw new AppError(403, 'FORBIDDEN', { reason: 'account_banned', banned_until: user.banned_until }, `账号已被封禁${until}`);
      }

      req.user = {
        id: user.id,
        email: user.email,
        display_name: user.display_name,
        platform_role: user.platform_role,
        status: user.status,
      };
      next();
    } catch (error) {
      next(error);
    }
  };
}
