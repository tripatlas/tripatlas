/**
 * 同步回填维护窗口的统一 HTTP 停写守卫。
 *
 * 在同步协议路由与所有业务路由之前挂载：维护窗口激活时，除 GET/HEAD/OPTIONS
 * 外的请求全部返回 `503 MAINTENANCE_WINDOW`，读取与健康检查保持可用。
 */
import type { RequestHandler } from 'express';

import type { Database } from '../db/driver/types.js';
import { AppError } from '../lib/errors.js';
import { getMaintenanceWindow } from '../modules/syncLibrary/maintenanceWindow.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface MaintenanceWindowGuardDeps {
  db: Database;
}

export function createMaintenanceWindowGuard(deps: MaintenanceWindowGuardDeps): RequestHandler {
  return async (req, _res, next) => {
    try {
      if (SAFE_METHODS.has(req.method)) {
        next();
        return;
      }
      const state = await getMaintenanceWindow(deps.db);
      if (state.active) {
        throw new AppError(
          503,
          'MAINTENANCE_WINDOW',
          {
            reason: state.reason,
            owner: state.owner,
            started_at: state.startedAt,
          },
          '系统处于同步回填维护窗口，暂停写入',
        );
      }
      next();
    } catch (error) {
      next(error);
    }
  };
}
