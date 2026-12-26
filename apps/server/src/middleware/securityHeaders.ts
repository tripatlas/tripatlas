/**
 * 全局安全响应头。
 *
 * - 所有响应默认设置为 API 形态的严格 CSP（`default-src 'none'`）；HTML 文档
 *   （Web 入口与公开分享页）由托管/预渲染路由显式覆盖为 `WEB_CONTENT_SECURITY_POLICY`。
 * - Web 端需要 `'unsafe-inline'` 样式（MUI/Emotion 运行时注入与入口骨架样式）和
 *   内联脚本（预渲染页的行程运行时与导出地图运行时）；地图 SDK 只放行高德/腾讯
 *   已知域名，并需 `'unsafe-eval'`（高德 2.0 WebGL 与腾讯 GL 运行时动态求值
 *   模块/JSON/表达式，缺省会导致地图初始化失败）、`blob:` 样式与 Worker，以及
 *   高德瓦片/图标、腾讯瓦片（`*.gtimg.com`）与样式接口（`*.qpic.cn`）域名。
 * - HSTS 只在当前请求经 HTTPS（含受信代理转发的 `X-Forwarded-Proto: https`）时下发。
 */
import type { RequestHandler, Response } from 'express';

/** API 与静态资源响应的严格 CSP（文档型响应不应命中此值）。 */
export const API_CONTENT_SECURITY_POLICY =
  "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

/** Web 入口与公开分享页的 CSP：允许同源资源、内联样式/运行时与高德/腾讯地图 SDK。 */
export const WEB_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  // `'unsafe-eval'`：高德 JS API 2.0 与腾讯 GL 运行时都会动态求值脚本/模块。
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://webapi.amap.com https://*.amap.com https://map.qq.com https://*.qq.com",
  // `blob:`：腾讯 GL 用 Blob URL 注入样式与 worker 脚本。
  "style-src 'self' 'unsafe-inline' blob: https://*.amap.com https://*.qq.com",
  // `http://*.amap.com`：高德 SDK 内置的默认标记/主题图片仍为 http 地址。
  "img-src 'self' data: blob: http://*.amap.com https://*.amap.com https://*.qq.com https://*.autonavi.com https://*.gtimg.cn https://*.gtimg.com https://*.qpic.cn",
  "font-src 'self' data: https://*.amap.com https://*.qq.com",
  "connect-src 'self' https://*.amap.com https://*.qq.com https://*.autonavi.com https://*.gtimg.cn https://*.gtimg.com https://*.qpic.cn",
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
