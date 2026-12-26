/**
 * 生产环境 HTTPS 守卫。
 *
 * 覆盖全部 `/api` 挂载点（认证、同步、计划、草稿、票据、管理、AI、MCP、公开分享读取等），
 * 仅放行健康探针 `GET`/`HEAD /api/health`；非生产环境不启用。
 *
 * 路径匹配前先归一化：Express 默认大小写不敏感、非严格路由，且反向代理与编码变体可能
 * 让请求以 `/API/...`、`/api//...`、`/%61pi/...`、点段或重复百分号编码到达应用；
 * 归一化后仍以 `/api` 开头（或无法解码而无法证明不属于 `/api`）时一律 fail-closed 要求 HTTPS。
 *
 * 是否 HTTPS 以 Express `req.secure` / `req.protocol` 为准：直接 TLS 套接字为 `https`，
 * 仅在 `TRUST_PROXY` 启用的可信代理链（`TRUSTED_PROXY_COUNT`）下采信 `X-Forwarded-Proto`；
 * 未受信来源伪造该头不会放行。协议值大小写不敏感。
 */
import { posix } from 'node:path';

import type { Request, RequestHandler } from 'express';

import type { Config } from '../config.js';
import { AppError } from '../lib/errors.js';

/** 重复百分号编码的最大解码轮次；超过仍可继续解码时按无法确认处理（fail-closed）。 */
const MAX_DECODE_ROUNDS = 5;

/** 公开 API 健康探针（仅读取方法与路径）。 */
const HEALTH_PROBE_PATH = '/api/health';
const HEALTH_PROBE_METHODS = new Set(['GET', 'HEAD']);

/**
 * 把原始请求路径归一化为小写、单斜杠、无点段、已完全解码的绝对路径。
 *
 * @returns 归一化路径；百分号编码非法或解码轮次耗尽仍变化时返回 `null`（调用方按受保护处理）。
 */
export function normalizeGuardPath(rawPath: string): string | null {
  let path = rawPath;
  for (let round = 0; round < MAX_DECODE_ROUNDS; round += 1) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(path);
    } catch {
      return null;
    }
    if (decoded === path) break;
    path = decoded;
    if (round === MAX_DECODE_ROUNDS - 1) return null;
  }
  const unified = (path.startsWith('/') ? path : `/${path}`).replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  const normalized = posix.normalize(unified);
  const trimmed = normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
  return trimmed.toLowerCase();
}

/**
 * 请求是否命中需要 HTTPS 保护的 `/api` 路径。
 *
 * @returns `true` 表示必须走 HTTPS（包括无法归一化的路径）。
 */
export function isHttpsGuardedRequest(method: string, rawPath: string): boolean {
  const normalized = normalizeGuardPath(rawPath);
  if (normalized === null) return true;
  if (!normalized.startsWith('/api')) return false;
  if (normalized === HEALTH_PROBE_PATH && HEALTH_PROBE_METHODS.has(method.toUpperCase())) return false;
  return true;
}

function isSecureRequest(req: Request): boolean {
  if (req.secure) return true;
  const protocol = req.protocol;
  return typeof protocol === 'string' && protocol.toLowerCase() === 'https';
}

/** 构造生产环境 HTTPS 守卫中间件；`config.isProduction` 在请求时读取。 */
export function createHttpsGuard(config: Pick<Config, 'isProduction'>): RequestHandler {
  return (req, _res, next) => {
    if (!config.isProduction) {
      next();
      return;
    }
    let guarded: boolean;
    try {
      guarded = isHttpsGuardedRequest(req.method, req.path);
    } catch {
      guarded = true;
    }
    if (!guarded || isSecureRequest(req)) {
      next();
      return;
    }
    next(new AppError(403, 'HTTPS_REQUIRED', { reason: 'https_required' }, '生产环境必须通过 HTTPS 访问'));
  };
}
