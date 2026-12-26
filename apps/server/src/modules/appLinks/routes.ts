/**
 * Android App Links 支持：
 * - GET /.well-known/assetlinks.json：按部署配置输出的 Digital Asset Links JSON；
 * - GET /app/open：App Link 未被 App 接管时的 HTTPS 落地页（尝试自定义 scheme 并提示下载）。
 */
import { Router, type Request, type Response } from 'express';

import { applyWebDocumentSecurityHeaders } from '../../middleware/securityHeaders.js';

export interface AppLinksRouterOptions {
  packageName?: string;
  fingerprints?: readonly string[];
}

function normalizeFingerprints(values: readonly string[]): string[] {
  const tokens = values.flatMap((value) => value.split(/[\s,;]+/));
  return [
    ...new Set(
      tokens
        .map((value) => value.replace(/:/g, '').trim().toLowerCase())
        .filter((value) => /^[0-9a-f]{64}$/.test(value)),
    ),
  ];
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeScriptJson(value: string): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
}

function buildLandingHtml(query: string): string {
  const target = `tripatlas://open${query ? `?${query}` : ''}`;
  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    '<title>打开 TripAtlas App</title>',
    '</head>',
    '<body>',
    '<p>正在尝试打开 TripAtlas App…</p>',
    `<p><a href="${escapeHtml(target)}" data-testid="app-open-link">如果没有自动打开，请点此打开 TripAtlas App</a></p>`,
    '<p>如果尚未安装 App，请返回下载页面安装 Android 安装包。</p>',
    `<script>window.location.href = ${safeScriptJson(target)};</script>`,
    '</body>',
    '</html>',
  ].join('');
}

export function createAppLinksRouter(options: AppLinksRouterOptions = {}): Router {
  const packageName = options.packageName?.trim() || 'com.tripatlas.app';
  const fingerprints = normalizeFingerprints(options.fingerprints ?? []);
  const router = Router();

  router.get('/.well-known/assetlinks.json', (_req: Request, res: Response) => {
    if (fingerprints.length === 0) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: '未配置 Android App Links' } });
      return;
    }
    res.status(200);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.send(
      JSON.stringify([
        {
          relation: ['delegate_permission/common.handle_all_urls'],
          target: {
            namespace: 'android_app',
            package_name: packageName,
            sha256_cert_fingerprints: fingerprints,
          },
        },
      ]),
    );
  });

  router.get('/app/open', (req: Request, res: Response) => {
    const queryIndex = req.originalUrl.indexOf('?');
    const query = queryIndex >= 0 ? req.originalUrl.slice(queryIndex + 1) : '';
    applyWebDocumentSecurityHeaders(res);
    res.status(200);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(buildLandingHtml(query));
  });

  return router;
}
