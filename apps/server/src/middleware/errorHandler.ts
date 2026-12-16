/**
 * 统一错误处理（服务端应用装配 / 服务端错误码与 HTTP 映射）。
 *
 * 错误码 → HTTP 映射由 `AppError.status` 决定；未识别的异常一律 500 + `INTERNAL_ERROR`，
 * **不向客户端泄漏堆栈与内部细节**（堆栈只进结构化日志）。
 */
import type { ErrorRequestHandler, RequestHandler } from 'express';

import { AppError, type ErrorCode } from '../lib/errors.js';
import type { Logger } from '../logger.js';

/** 404 兜底中间件。 */
export function notFound(): RequestHandler {
  return (req, _res, next) => {
    next(new AppError(404, 'NOT_FOUND', { path: req.path, method: req.method }, `接口不存在：${req.method} ${req.path}`));
  };
}

/**
 * 统一错误处理中间件。
 *
 * @param logger 结构化日志器（错误详情只进日志，不进响应）。
 */
export function errorHandler(logger: Logger): ErrorRequestHandler {
  return (error, req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }

    const isAppError = error instanceof AppError;
    const status = isAppError ? error.status : 500;
    const code: ErrorCode = isAppError ? error.code : 'INTERNAL_ERROR';
    const message = isAppError ? error.message : '服务内部错误';

    const logFields = {
      requestId: req.requestId,
      method: req.method,
      route: req.path,
      status,
      code,
      actorId: req.user?.id,
      ip: req.ip,
      detail: error instanceof Error ? error.message : String(error),
    };
    if (status >= 500) {
      logger.error('http.error', { ...logFields, stack: error instanceof Error ? error.stack : undefined });
    } else {
      logger.warn('http.error', logFields);
    }

    res.status(status).json({
      error: {
        code,
        message,
        details: isAppError ? error.details : {},
        request_id: req.requestId,
      },
    });
  };
}
