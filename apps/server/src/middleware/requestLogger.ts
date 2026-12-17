/**
 * 访问日志中间件 —— 输出 JSON 行，字段对齐健康检查与优雅停机 的最小集合：
 * `timestamp` `level` `requestId` `route` `method` `status` `durationMs` `actorId` `ip`。
 */
import type { RequestHandler } from 'express';

import type { Logger } from '../logger.js';

/** 访问日志中间件。 */
export function requestLogger(logger: Logger): RequestHandler {
  return (req, res, next) => {
    const startedAt = process.hrtime.bigint();
    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
      const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';
      logger[level]('http.request', {
        requestId: req.requestId,
        method: req.method,
        route: req.route?.path ? `${req.baseUrl ?? ''}${req.route.path}` : 'unmatched',
        status: res.statusCode,
        durationMs: Math.round(durationMs * 1000) / 1000,
        actorId: req.user?.id,
        ip: req.ip,
        userAgent: req.header('user-agent') ?? undefined,
      });
    });
    next();
  };
}
