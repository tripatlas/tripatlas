/**
 * CORS 中间件。
 *
 * 服务端环境变量清单：`CORS_ORIGINS` 为逗号分隔的白名单；生产必须显式配置，
 * 否则跨域请求被拒（空列表 = 不允许任何跨域来源）。
 */
import type { RequestHandler } from 'express';

/** 构造 CORS 中间件。 */
export function createCors(allowedOrigins: readonly string[]): RequestHandler {
  const allowed = new Set(allowedOrigins.map((origin) => origin.trim()).filter((origin) => origin.length > 0));

  return (req, res, next) => {
    const origin = req.header('origin');
    if (origin && allowed.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        req.header('access-control-request-headers') ??
          'Authorization,Content-Type,Accept,MCP-Protocol-Version,X-Request-Id,X-Share-Password',
      );
      res.setHeader('Access-Control-Max-Age', '600');
    }
    if (req.method === 'OPTIONS') {
      res.status(origin && allowed.has(origin) ? 204 : 403).end();
      return;
    }
    next();
  };
}
