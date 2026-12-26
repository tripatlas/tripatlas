/**
 * Web 静态产物同源托管（单容器形态：`server` 同时提供 UI 与 API）。
 *
 * 【为什么由服务端托管，而不是另起 nginx 容器】
 * 生产形态已裁决为**单容器 + 内嵌 SQLite**（零外部依赖、一条命令起）。
 * 另起一个 nginx 容器会引入第二个端口、一套跨域白名单，与「一条命令起」的定位正面冲突；
 * 同源托管还能让浏览器请求**不带 Origin**，现有严格 CORS 白名单（空列表 = 拒绝一切跨域）
 * 无需为自家前端开口子。
 *
 * 【三条硬约束】
 * 1. **绝不吞 API**：`/api/*` 与探针路径一律不进本中间件，API 的 404 必须仍是 JSON（`NOT_FOUND`）。
 * 2. **绝不给资源请求兜底**：只有「导航请求」（`Accept` 含 `text/html` **且** 路径无扩展名）
 * 才回 `index.html`。否则缺失的 `.js` 会被兜成 HTML，浏览器拿到 `text/html` 的脚本 →
 * 白屏 + 报错，比 404 更难查。
 * 3. **dist 缺失不致命**：纯 API 部署（未构建前端）仍能启动，只记一条 warn；
 * 否则「服务端起不来」会把一个可用的 API 部署变成完全不可用。
 *
 * 【路由顺序】必须挂在全部 `/api/*` 与探针之后、`notFound` 之前（见 `app.ts`）。
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import express, { type RequestHandler } from 'express';

import type { Logger } from '../logger.js';
import { applyWebDocumentSecurityHeaders } from './securityHeaders.js';

/** `assets/` 下带内容哈希的产物：一年不可变缓存。 */
const ASSET_CACHE_CONTROL = 'public, max-age=31536000, immutable';

/** `index.html` 与 SPA 兜底响应：绝不缓存（否则换镜像后用户拿到旧壳子配新资源）。 */
const HTML_CACHE_CONTROL = 'no-store';

/** 不进本中间件的路径前缀（API 与探针）。 */
const RESERVED_PREFIXES = ['/api', '/healthz', '/readyz'] as const;

/**
 * 查找服务端包根目录（包含 `@tripatlas/server` package.json 的祖先目录）。
 *
 * esbuild 打包后入口位于 `dist/index.js`，源码运行时位于 `src/middleware/`，
 * 两者距 `apps/web/dist` 的相对层级不同；向上定位服务端包根目录可同时适配源码、
 * 本地构建产物与容器运行形态。
 */
function resolveServerRoot(): string {
  const start = dirname(fileURLToPath(import.meta.url));
  let current = start;
  for (;;) {
    const pkgPath = join(current, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: unknown };
        if (pkg.name === '@tripatlas/server') return current;
      } catch {
        // package.json 不可解析时继续向上查找，避免误把无关目录当包根。
      }
    }
    const parent = dirname(current);
    if (parent === current) return start;
    current = parent;
  }
}

/**
 * 解析 Web 产物目录。
 *
 * 【为什么不用 `process.cwd`】服务端的启动目录在不同场景下不一致
 * （容器内 `/app`、本地 `apps/server`、测试临时目录），拼出来的路径会各错一处。
 * 以服务端包根目录 `apps/server` 为锚点，其兄弟目录 `../web/dist` 始终指向
 * `apps/web/dist`。
 *
 * @param fromEnv 环境变量 `WEB_DIST_DIR`（显式覆盖，优先）。
 * @returns 绝对路径。
 */
export function resolveWebDistDir(fromEnv?: string): string {
  const explicit = fromEnv?.trim();
  if (explicit) return resolve(explicit);
  return resolve(resolveServerRoot(), '../web/dist');
}

/**
 * 判断请求是否应回 SPA 入口。
 *
 * 【`/` 单独放行】根路径**只有**一个语义：应用入口。浏览器导航会带 `text/html`，
 * 但 `curl`、监控探针、容器健康检查默认带**通配 Accept**（不含 `text/html`）——
 * 若根路径也要求 `text/html`，就会出现「浏览器能打开、`curl /` 却 404」的不一致。
 * 除根路径外的深链仍严格要求 `text/html`：那是「导航 vs 资源」的唯一可靠信号。
 *
 * @param path 请求路径。
 * @param accept `Accept` 头。
 */
function wantsHtmlDocument(path: string, accept: string | undefined): boolean {
  if (path === '/') return true;
  if (!accept || !accept.includes('text/html')) return false;
  // 带扩展名 = 资源请求，缺失就该 404，不能兜成 HTML
  return extname(path) === '';
}

/**
 * 归一化路径用于**命名空间判断**（不用于文件访问）。
 *
 * 三个都必须做，缺一个就有绕过：
 * - **解码**：Express 路由按解码后的路径匹配，`/%61pi/health` 就是 `/api/health`；
 * - **折叠重复斜杠**：`//api/x` 在部分客户端/CDN 下等价于 `/api/x`；
 * - **转小写**：Express 默认 `caseSensitive: false`，`/API/health` 确实命中 API 路由。
 *
 * 不归一化的后果不是安全问题，而是**契约不一致**：同一台服务上
 * `/api/__nope` 是 404 JSON、`/API/__nope` 却是 200 HTML。
 */
function normalizeForNamespace(path: string): string {
  let decoded = path;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    // 非法百分号编码：保持原样（后面按普通路径处理，兜底仍受「无扩展名」约束）
  }
  return decoded.replace(/\/{2,}/g, '/').toLowerCase();
}

/**
 * 构造 Web 静态托管中间件。
 *
 * @param distDir Web 构建产物目录（`apps/web/dist`）。
 * @param logger 结构化日志器。
 * @returns Express 中间件。
 */
export function serveWeb(distDir: string, logger: Logger): RequestHandler {
  const indexHtml = join(distDir, 'index.html');
  const available = existsSync(indexHtml);
  if (!available) {
    logger.warn('web.dist_missing', {
      distDir,
      hint: '未找到前端产物：本次以「纯 API 形态」启动。构建前端（apps/web: npm run build）后重启即可同源提供 UI。',
    });
  }

  const staticHandler = express.static(distDir, {
    index: false, // `/` 交给下面的兜底统一处理，保证缓存头一致
    dotfiles: 'ignore', // 不暴露 .env / .map 之外的隐藏文件
    redirect: false, // `/dir` 不做 301 到 `/dir/`（SPA 里没有目录语义）
    fallthrough: true, // 未命中交回给我们判断是否兜底
    setHeaders: (res, filePath) => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (filePath.endsWith('index.html')) {
        applyWebDocumentSecurityHeaders(res);
        res.setHeader('Cache-Control', HTML_CACHE_CONTROL);
      } else if (/[\\/]assets[\\/]/.test(filePath)) {
        res.setHeader('Cache-Control', ASSET_CACHE_CONTROL);
      }
    },
  });

  return (req, res, next) => {
    if (!available) {
      next();
      return;
    }

    const path = req.path;
    // 【必须归一化再比前缀】见 `normalizeForNamespace` 的三条理由：
    // 解码（`/%61pi/x`）· 折叠重复斜杠（`//api/x`）· 转小写（`/API/x`）。
    // 三者任一漏掉，就会出现「同一台服务上 `/api/__nope` 是 404 JSON、
    // `/API/__nope` 是 200 HTML」的契约不一致。
    const normalizedPath = normalizeForNamespace(path);
    if (RESERVED_PREFIXES.some((prefix) => normalizedPath === prefix || normalizedPath.startsWith(`${prefix}/`))) {
      next();
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      next();
      return;
    }

    staticHandler(req, res, (error?: unknown) => {
      if (error) {
        next(error);
        return;
      }
      // 走到这里说明静态文件未命中：只有导航请求才回 SPA 入口
      if (!wantsHtmlDocument(path, req.headers.accept)) {
        next();
        return;
      }
      applyWebDocumentSecurityHeaders(res);
      res.setHeader('Cache-Control', HTML_CACHE_CONTROL);
      res.sendFile(indexHtml, (sendError?: Error) => {
        if (sendError) next(sendError);
      });
    });
  };
}
