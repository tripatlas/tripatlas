/**
 * 全局安全响应头。
 *
 * - 所有响应默认设置为 API 形态的严格 CSP（`default-src 'none'`）；HTML 文档
 *   （Web 入口与公开分享页）由托管/预渲染路由显式覆盖为 `WEB_CONTENT_SECURITY_POLICY`。
 * - Web 端需要 `'unsafe-inline'` 样式（MUI/Emotion 运行时注入与入口骨架样式）和
 *   内联脚本（预渲染页的行程运行时与导出地图运行时）；地图 SDK 只放行高德/腾讯已知域名。
 * - HSTS 只在当前请求经 HTTPS（含受信代理转发的 `X-Forwarded-Proto: https`）时下发。
 */
import type { RequestHandler, Response } from 'express';

/** API 与静态资源响应的严格 CSP（文档型响应不应命中此值）。 */
export const API_CONTENT_SECURITY_POLICY =
  "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

/** Web 入口与公开分享页的 CSP：允许同源资源、内联样式/运行时与高德/腾讯地图 SDK。 */
export const WEB_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://webapi.amap.com https://*.amap.com https://map.qq.com https://*.qq.com",
  "style-src 'self' 'unsafe-inline' https://*.amap.com https://*.qq.com",
  "img-src 'self' data: blob: https://*.amap.com https://*.qq.com https://*.autonavi.com https://*.gtimg.cn",
  "font-src 'self' data: https://*.amap.com https://*.qq.com",
  "connect-src 'self' https://*.amap.com https://*.qq.com https://*.autonavi.com",
  "worker-src 'self' blob:",
  "frame-src 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

/** HSTS 策略（仅 HTTPS 响应下发；确认整站 HTTPS 前不要加入 preload）。 */
export const STRICT_TRANSPORT_SECURITY = 'max-age=31536000; includeSubDomains';

/** 全局安全响应头中间件。 */
export function createSecurityHeaders(): RequestHandler {
  return (req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', API_CONTENT_SECURITY_POLICY);
    if (req.secure) res.setHeader('Strict-Transport-Security', STRICT_TRANSPORT_SECURITY);
    next();
  };
}

/** 将文档型响应（Web 入口页与分享预渲染页）的 CSP 覆盖为 Web 策略。 */
export function applyWebDocumentSecurityHeaders(res: Response): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', WEB_CONTENT_SECURITY_POLICY);
}
