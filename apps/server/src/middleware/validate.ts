/**
 * 参数校验中间件（zod）。
 *
 * 服务端应用装配：`validate` —— 校验 body / query，失败 → 400 + 字段级错误。
 *
 * 【约定】
 * - body 校验结果**直接替换** `req.body`（下游拿到的是已解析的强类型对象）；
 * - query 校验结果放在 `res.locals.query`（Express 4 的 `req.query` 是只读 getter，
 * 不能安全赋值）；
 * - 校验失败统一抛 `VALIDATION_FAILED`，`details.fields` 给出字段级错误。
 */
import type { RequestHandler } from 'express';
import type { ZodTypeAny } from 'zod';

import { AppError } from '../lib/errors.js';

/** 把 zod 的 issue 列表压成字段级错误映射。 */
function toFieldErrors(error: { issues: { path: readonly PropertyKey[]; message: string }[] }): Record<string, string[]> {
  const fields: Record<string, string[]> = {};
  for (const issue of error.issues) {
    const key = issue.path.length > 0 ? issue.path.map(String).join('.') : '_root';
    (fields[key] ??= []).push(issue.message);
  }
  return fields;
}

/**
 * 校验请求体。
 *
 * @param schema zod schema。
 */
export function validateBody(schema: ZodTypeAny): RequestHandler {
  return (req, _res, next) => {
    const result = schema.safeParse(req.body ?? {});
    if (!result.success) {
      next(AppError.validation(toFieldErrors(result.error), '请求体校验失败'));
      return;
    }
    req.body = result.data;
    next();
  };
}

/**
 * 校验查询串。
 *
 * @param schema zod schema。
 */
export function validateQuery(schema: ZodTypeAny): RequestHandler {
  return (req, res, next) => {
    const result = schema.safeParse(req.query ?? {});
    if (!result.success) {
      next(AppError.validation(toFieldErrors(result.error), '查询参数校验失败'));
      return;
    }
    res.locals['query'] = result.data;
    next();
  };
}

/**
 * 校验路径参数。
 *
 * @param schema zod schema。
 */
export function validateParams(schema: ZodTypeAny): RequestHandler {
  return (req, _res, next) => {
    const result = schema.safeParse(req.params ?? {});
    if (!result.success) {
      next(AppError.validation(toFieldErrors(result.error), '路径参数校验失败'));
      return;
    }
    req.params = result.data as typeof req.params;
    next();
  };
}
