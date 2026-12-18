/**
 * 旧同步路由退役观察窗口：`SYNC_LEGACY_API_RETIRED=true` 时接管 `/api/sync/*`。
 *
 * 不鉴权、不访问数据库，任意方法均返回 `410 LEGACY_SYNC_RETIRED` 与 `Cache-Control: no-store`，
 * 用于停止旧客户端继续写入并观察命中情况。
 */
import { Router } from 'express';
import { SYNC_MIN_CLIENT_VERSION, SYNC_PROTOCOL_VERSION } from '@tripatlas/sync';

import { AppError } from '../../lib/errors.js';

/** 创建旧同步接口 410 退役路由。 */
export function createLegacySyncRetiredRouter(): Router {
  const router = Router();
  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next(
      new AppError(
        410,
        'LEGACY_SYNC_RETIRED',
        {
          min_client_version: SYNC_MIN_CLIENT_VERSION,
          protocol_version: SYNC_PROTOCOL_VERSION,
        },
        '旧版同步接口已退役，请升级客户端后使用新的账号计划库同步',
      ),
    );
  });
  return router;
}
