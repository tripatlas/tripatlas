/**
 * 统一错误处理（服务端应用装配 / 服务端错误码与 HTTP 映射）。
 *
 * 错误码 → HTTP 映射由 `AppError.status` 决定；未识别的异常一律 500 + `INTERNAL_ERROR`，
 * **不向客户端泄漏堆栈与内部细节**（堆栈只进结构化日志）。
 */
import type { ErrorRequestHandler, Request, RequestHandler } from 'express';
import multer from 'multer';

import { AppError, type ErrorCode } from '../lib/errors.js';
import type { Logger } from '../logger.js';

function normalizeRequestError(error: unknown): AppError | null {
  if (error instanceof AppError) return error;
  const record =
    error !== null && typeof error === 'object'
      ? (error as { type?: unknown; status?: unknown; code?: unknown; field?: unknown; name?: unknown })
      : null;
  const type = typeof record?.type === 'string' ? record.type : null;
  if (type === 'entity.too.large' || (record?.status === 413 && record?.name === 'PayloadTooLargeError')) {
    return new AppError(413, 'VALIDATION_FAILED', { reason: 'request_body_too_large' }, '请求体超过大小上限');
  }
  if (
    type === 'entity.parse.failed' ||
    (error instanceof SyntaxError && record?.status === 400)
  ) {
    return new AppError(400, 'VALIDATION_FAILED', { reason: 'invalid_json' }, '请求 JSON 格式不合法');
  }
  if (type === 'encoding.unsupported' || type === 'charset.unsupported') {
    return new AppError(415, 'VALIDATION_FAILED', { reason: 'content_encoding_not_supported' }, '不支持的内容编码');
  }
  if (error instanceof multer.MulterError || record?.name === 'MulterError') {
    const code = typeof record?.code === 'string' ? record.code : 'UPLOAD_ERROR';
    const field = typeof record?.field === 'string' ? record.field : null;
    if (code === 'LIMIT_FILE_SIZE') {
      return new AppError(
        413,
        'VALIDATION_FAILED',
        { reason: 'file_too_large', ...(field ? { field } : {}) },
        '上传文件超过大小上限',
      );
    }
    return new AppError(
      400,
      'VALIDATION_FAILED',
      { reason: 'upload_invalid', code, ...(field ? { field } : {}) },
      '上传请求不合法',
    );
  }
  return null;
}

function safeRoute(req: Request): string {
  return req.route?.path ? `${req.baseUrl ?? ''}${req.route.path}` : 'unmatched';
}

function safeReason(error: unknown): string {
  const candidate =
    error instanceof AppError
      ? (error.details as { reason?: unknown } | null | undefined)?.reason
      : (error as { code?: unknown; name?: unknown } | null | undefined)?.code ??
        (error as { name?: unknown } | null | undefined)?.name;
  if (typeof candidate === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(candidate)) {
    return candidate;
  }
  return error instanceof AppError ? error.code : 'error';
}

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

    const mapped = normalizeRequestError(error);
    const status = mapped ? mapped.status : 500;
    const code: ErrorCode = mapped ? mapped.code : 'INTERNAL_ERROR';
    const message = mapped ? mapped.message : '服务内部错误';

    const logFields = {
      requestId: req.requestId,
      method: req.method,
      route: safeRoute(req),
      status,
      code,
      actorId: req.user?.id,
      ip: req.ip,
      reason: safeReason(mapped ?? error),
    };
    if (status >= 500) {
      logger.error('http.error', logFields);
    } else {
      logger.warn('http.error', logFields);
    }

    res.status(status).json({
      error: {
        code,
        message,
        details: mapped ? mapped.details : {},
        request_id: req.requestId,
      },
    });
  };
}
