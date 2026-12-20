/**
 * 设备凭证认证中间件。
 *
 * 同步协议端点只接受设备凭证（`ttd_` 前缀令牌），不接受 Web 登录会话令牌。
 * - 未知令牌 → 401 UNAUTHORIZED；
 * - 已撤销令牌 → 403 DEVICE_REVOKED（客户端应停止同步并保留本地数据与绑定）；
 * - 账号被封禁 → 403 ACCOUNT_BANNED。
 */
import type { RequestHandler } from 'express';

import type { Database } from '../db/driver/types.js';
import { sha256 } from '../lib/crypto.js';
import { AppError } from '../lib/errors.js';
import { nowIso } from '../lib/ids.js';
import type { UserRepository } from '../modules/auth/repository.js';
import { restoreExpiredBanIfNeeded } from '../modules/auth/service.js';
import type { DeviceCredentialRepository } from '../modules/deviceCredentials/repository.js';
import { extractBearer } from './auth.js';

/** 设备凭证认证依赖。 */
export interface DeviceAuthDeps {
  db?: Database;
  users: UserRepository;
  credentials: DeviceCredentialRepository;
}

/** 构造「要求设备凭证」中间件。 */
export function requireDeviceCredential(deps: DeviceAuthDeps): RequestHandler {
  return async (req, _res, next) => {
    try {
      const token = extractBearer(req);
      if (!token) throw AppError.unauthorized('缺少 Authorization: Bearer <设备凭证>');

      const row = await deps.credentials.findByTokenHash(sha256(token));
      if (!row) throw AppError.unauthorized('设备凭证无效');

      if (row.revoked_at !== null) {
        throw new AppError(
          403,
          'DEVICE_REVOKED',
          { reason: 'device_revoked', revoked_at: row.revoked_at },
          '设备凭证已撤销，请重新登录并换取新的设备凭证',
        );
      }

      const found = await deps.users.findById(row.user_id);
      if (!found) throw AppError.unauthorized('用户不存在');
      const user = await restoreExpiredBanIfNeeded(deps, found);
      if (user.status === 'banned') {
        throw new AppError(
          403,
          'ACCOUNT_BANNED',
          { reason: 'account_banned', banned_until: user.banned_until },
          '账号已被封禁',
        );
      }

      await deps.credentials.touchLastUsed(row.id, nowIso());
      req.deviceCredential = { id: row.id, userId: row.user_id, label: row.label };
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
