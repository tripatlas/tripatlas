/**
 * 请求 id 中间件 —— 让日志与审计可串联（服务端应用装配 / 健康检查与优雅停机）。
 *
 * 优先沿用调用方传入的 `X-Request-Id`（便于跨服务串联），否则生成新的 UUID。
 */
import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';

/** 请求 id 头的名称。 */
export const REQUEST_ID_HEADER = 'x-request-id';

/** 请求 id 中间件。 */
export function requestId(): RequestHandler {
  return (req, res, next) => {
    const incoming = req.header(REQUEST_ID_HEADER);
    const id = incoming && incoming.length > 0 && incoming.length <= 128 ? incoming : randomUUID();
    req.requestId = id;
    res.setHeader('X-Request-Id', id);
    next();
  };
}
