/**
 * 分享页的**服务端静态预渲染**（§2.10「静态化」）。
 *
 * 【为什么要有这一层】
 * 分享链接是唯一正式出口，而它的主要触达场景是**微信内置浏览器**与搜索引擎：
 * 二者都不会（或不会及时）执行 SPA 脚本。若 `/s/:token` 只吐 `index.html`，
 * 微信里看到的是「白卡片、无标题」，搜索抓到的也是空壳。因此服务端必须直接
 * 返回**带内容的完整 HTML**：`<head>` 有 `og:title` / `og:description` /
 * `og:type` / `<title>` / `<meta name="description">`，`<body>` 内联行程正文。
 *
 * 【不出现两份内容】
 * 预渲染产物被放进 **SPA 根节点 `<div id="root">` 内部**（而不是另起一个兄弟节点）。
 * 前端挂载时 React 会整体替换该容器的子节点（见 `apps/web/src/main.tsx` 的
 * `container.replaceChildren`），于是「服务端那一份」被原地接管为「前端那一份」。
 * 若另起兄弟节点，用户会先看到一段静态内容、再看到一份动态内容，甚至两份并存。
 *
 * 【只读门禁（R-4）】预渲染只用 `publicDto` 的白名单 DTO 作为输入，
 * 内容里**不含**任何编辑 / AI / 采纳入口，也不打 `data-eid` 锚点
 * （锚点由就地编辑在 DOM 侧添加，预渲染只输出渲染器的静态骨架）。
 *
 * 【安全】
 * - 带访问密码的链接**绝不预渲染正文**：只给「口令入口页」，
 * 且 `og:description` 不出现（否则摘要本身就把内容泄给了任何抓取者）；
 * - 过期 / 撤销 / 超次数 / 计划已删 → 410，且**不泄漏标题**
 * （标题本身也是信息：不能让人从 meta 里读到「某人的云南七日游」已撤销）。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Router, type Request, type Response } from 'express';
import { renderTripFragment } from '@tripatlas/core/renderer';
import type { TripData } from '@tripatlas/core';

import { AppError } from '../../lib/errors.js';
import type { Logger } from '../../logger.js';
import { createRateLimiter } from '../../middleware/rateLimit.js';
import { applyWebDocumentSecurityHeaders } from '../../middleware/securityHeaders.js';
import type { PublicPlanDTO } from './publicDto.js';
import {
  buildShareViewCookie,
  getPublicPlan,
  issueShareViewDedup,
  type ShareServiceDeps,
} from './service.js';

/** 预渲染路由依赖。 */
export interface SharePageDeps extends ShareServiceDeps {
  /** Web 构建产物目录（存在 `index.html` 时复用它的外壳与资源引用）。 */
  webDistDir?: string;
}

/** 地图容器标记（`renderTripFragment` 的骨架里固定是这个形状）。 */
const MAP_CONTAINER_OPEN = '<div id="map" data-sk="map">';

/** 无前端产物时的兜底外壳（纯 API 部署 / 测试环境）。 */
const FALLBACK_SHELL =
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<title>旅行计划</title></head><body><div id="root"></div></body></html>';

/**
 * HTML 文本转义（属性值与文本节点共用）。
 *
 * @param text 原始文本。
 * @returns 转义后的文本。
 */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 把公开分享 DTO 还原成渲染器需要的 `TripData`。
 *
 * 【只做字段搬运，不新增内容】与前端 `publicDtoToTrip` 完全同构 ——
 * 内容本身仍由共享包渲染器产出，服务端不重写任何行程模板。
 *
 * @param dto 公开分享 DTO（白名单产物）。
 * @returns 行程数据。
 */
export function shareDtoToTripData(dto: PublicPlanDTO): TripData {
  const it = dto.itinerary;
  return {
    contract_version: it.contract_version,
    renderer_version: it.renderer_version,
    title: it.title,
    meta: it.meta,
    overview: it.overview,
    stays: it.stays,
    // `category` 在公开 DTO 里是字符串（它来自用户数据的宽松解析），
    // 渲染器按 `ReminderCategory` 联合收窄；这里是**原样搬运**，不做任何改写。
    reminders: it.reminders as TripData['reminders'],
    days: it.days,
    places: it.places,
    place_infos: it.place_infos,
    ratings: it.ratings,
    meals: it.meals,
    segments: it.segments,
    transit_details: it.transit_details,
    budget_items: dto.budget_items ?? [],
  };
}

/**
 * 从 HTML 里摘掉「单独一个元素」的块（本文件只用于地图容器）。
 *
 * 【为什么不用正则】地图容器内部仍有嵌套的 `<div>`（`.mpsvg` / `.mpsvg__stage` …），
 * 非贪婪正则会停在第一个内层 `</div>`，留下一堆孤立标签。
 * 这里按 `<div` / `</div>` 计数做**配平扫描**，命中深度归零即止。
 *
 * @param html 原始 HTML。
 * @param openTag 起始标签的**原文**（必须逐字匹配）。
 * @returns 若找到该块则返回摘除后的 HTML，否则原样返回。
 */
export function stripElementByOpenTag(html: string, openTag: string): string {
  const start = html.indexOf(openTag);
  if (start === -1) return html;
  const tagPattern = /<div\b|<\/div>/g;
  tagPattern.lastIndex = start;
  let depth = 0;
  let match: RegExpExecArray | null = tagPattern.exec(html);
  while (match) {
    if (match[0] === '</div>') {
      depth -= 1;
      if (depth === 0) {
        const end = match.index + '</div>'.length;
        return html.slice(0, start) + html.slice(end);
      }
    } else {
      depth += 1;
    }
    match = tagPattern.exec(html);
  }
  return html;
}

/**
 * 构造 `<head>` 里的社交 / 搜索元信息。
 *
 * @param options 标题与摘要。
 * @returns 元信息 HTML 片段。
 */
function buildHeadMeta(options: { title: string; description: string | null }): string {
  const title = escapeHtml(options.title);
  const meta = [
    `<title>${title}</title>`,
    `<meta property="og:type" content="article">`,
    `<meta property="og:title" content="${title}">`,
  ];
  if (options.description) {
    const description = escapeHtml(options.description);
    meta.push(`<meta name="description" content="${description}">`);
    meta.push(`<meta property="og:description" content="${description}">`);
  }
  return meta.join('');
}

/**
 * 把 head 元信息与 body 内容注入外壳 HTML。
 *
 * @param shell 外壳 HTML（真实 `index.html` 或兜底壳）。
 * @param options 注入项。
 * @returns 完整 HTML。
 */
function injectIntoShell(
  shell: string,
  options: { title: string; description: string | null; body: string },
): string {
  let html = shell;

  // 所有替换一律用函数形式：替换值里可能含用户文本（`$&` / `$'` / `$`` / `$$`），
  // 字符串替换值会把它们当成替换模式，破坏外壳与注入正文。
  // 1) `<title>` 换成真实标题（没有就补一个）。
  const meta = buildHeadMeta({ title: options.title, description: options.description });
  if (/<title>[\s\S]*?<\/title>/i.test(html)) {
    html = html.replace(/<title>[\s\S]*?<\/title>/i, () => meta);
  } else if (/<\/head>/i.test(html)) {
    html = html.replace(/<\/head>/i, () => `${meta}</head>`);
  } else {
    html = `${meta}${html}`;
  }

  // 2) 预渲染正文放进 SPA 根节点**内部**（前端挂载时整体替换，不会出现两份内容）。
  const rootPattern = /<div\s+id="root"[^>]*>[\s\S]*?<\/div>/i;
  if (rootPattern.test(html)) {
    html = html.replace(rootPattern, () => `<div id="root">${options.body}</div>`);
  } else if (/<\/body>/i.test(html)) {
    html = html.replace(/<\/body>/i, () => `<div id="root">${options.body}</div></body>`);
  } else {
    html = `${html}<div id="root">${options.body}</div>`;
  }

  return html;
}

/**
 * 构造分享页的完整 HTML（成功路径）。
 *
 * @param options 输入。
 * @returns 完整 HTML 文档。
 */
export function buildShareDocument(options: {
  dto: PublicPlanDTO;
  shell: string;
  /** 是否渲染地图容器（`show_map = 0` 时为 false）。 */
  showMap: boolean;
}): string {
  const { dto } = options;
  const trip = shareDtoToTripData(dto);
  let body = renderTripFragment(trip, {
    layout: 'embedded',
    ...(dto.public_meta.includes_budget ? {} : { tabs: ['trip', 'stay'] as const }),
  });
  if (!options.showMap) body = stripElementByOpenTag(body, MAP_CONTAINER_OPEN);

  return injectIntoShell(options.shell, {
    title: dto.plan_public.title || trip.title || '旅行计划',
    description: buildDescription(dto),
    body,
  });
}

/**
 * 构造摘要文案（只取**行程域**的公开信息：天数 / 晚数 / 出发地 / 第 1 天标题）。
 *
 * 【不含成员姓名】摘要会被搜索引擎与微信抓取，成员名单默认不出平台。
 *
 * @param dto 公开分享 DTO。
 * @returns 摘要文本（无可写内容时返回 null）。
 */
export function buildDescription(dto: PublicPlanDTO): string | null {
  const meta = dto.plan_public.meta;
  const firstDay = dto.itinerary.days[0]?.title ?? '';
  const parts: string[] = [];
  if (meta.days > 0) parts.push(`${meta.days} 天 ${meta.nights} 晚`);
  if (meta.origin) parts.push(`${meta.origin} 出发`);
  if (meta.destinations.length > 0) parts.push(meta.destinations.join(' → '));
  if (firstDay) parts.push(`第 1 天：${firstDay}`);
  const text = parts.join(' · ');
  return text.length > 0 ? text : null;
}

/**
 * 构造「无内容」的极简状态页（口令入口 / 链接失效）。
 *
 * 【绝不带标题与摘要】失效链接若回显标题，等于把「某人的某个行程」泄漏给任何
 * 拿到链接（或从聊天记录里翻到）的人。
 *
 * @param options 状态文案。
 * @returns 完整 HTML。
 */
function buildStateDocument(options: { title: string; message: string; shell: string }): string {
  return injectIntoShell(options.shell, {
    title: options.title,
    description: null,
    body:
      '<div style="padding:32px 24px;font-family:system-ui,-apple-system,sans-serif;text-align:center">' +
      `<p style="font-size:15px;color:#334155;margin:0">${escapeHtml(options.message)}</p>` +
      '</div>',
  });
}

/**
 * 读取 Web 产物外壳（缺失则用兜底壳 —— 纯 API 部署仍可用）。
 *
 * @param distDir Web 产物目录。
 * @returns 外壳 HTML 文本。
 */
function loadShell(distDir: string | undefined): string {
  if (!distDir) return FALLBACK_SHELL;
  try {
    return readFileSync(join(distDir, 'index.html'), 'utf8');
  } catch {
    return FALLBACK_SHELL;
  }
}

/**
 * 创建分享页预渲染路由（挂载到应用根，路径 `/s/:token`）。
 *
 * 【位置是契约】必须挂在 `serveWeb` **之前**：否则 SPA 兜底会先把 `/s/:token`
 * 兜成空壳 `index.html`，预渲染永远轮不到。
 *
 * @param deps 依赖（分享服务依赖 + Web 产物目录）。
 * @param logger 日志器。
 * @returns Express Router。
 */
export function createSharePageRouter(
  deps: SharePageDeps,
  logger: Logger,
  options: {
    windowMs?: number;
    max?: number;
    /** HTTPS/生产环境下查看凭证 Cookie 是否附加 Secure（可传动态读取函数）。 */
    secureCookies?: boolean | (() => boolean);
  } = {},
): Router {
  const router = Router();
  const shell = loadShell(deps.webDistDir);

  router.get(
    '/s/:token',
    createRateLimiter({
      windowMs: options.windowMs ?? 60_000,
      max: options.max ?? 30,
      message: '访问过于频繁，请稍后再试',
    }),
    async (req: Request, res: Response) => {
      const token = String(req.params['token'] ?? '');
      const production = typeof options.secureCookies === 'function' ? options.secureCookies() : options.secureCookies;
      const secureCookies = req.secure || Boolean(production);
      /** 统一的「纯文本状态页」发送器（不缓存，避免状态页内容被 CDN / 微信留存）。 */
      const sendState = (status: number, title: string, message: string): void => {
        res.status(status);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Pragma', 'no-cache');
        applyWebDocumentSecurityHeaders(res);
        res.send(buildStateDocument({ title, message, shell }));
      };

      try {
        // 预渲染发生在页面请求上并立即计数（无 JS 客户端也受 max_views 约束）；
        // 同时签发一次性查看凭证，浏览器随后由 SPA 发起的同源 API 请求凭该凭证
        // 跳过重复计数，保证「预渲染 + SPA」仍只算一次访问。
        const dto = await getPublicPlan(
          deps,
          token,
          null,
          req.ip ?? 'unknown',
          req.header('user-agent') ?? null,
          { countView: true },
        );
        const html = buildShareDocument({ dto, shell, showMap: dto.public_meta.show_map });
        const viewDedupNonce = issueShareViewDedup(deps, dto.public_meta.share_id);
        res.status(200);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Pragma', 'no-cache');
        applyWebDocumentSecurityHeaders(res);
        res.setHeader('Set-Cookie', buildShareViewCookie(viewDedupNonce, secureCookies));
        res.send(html);
      } catch (error) {
        if (error instanceof AppError) {
          // 需要口令：只给入口页（正文与摘要都不出），口令校验仍由前端走 API 完成。
          if (error.status === 423) {
            logger.info('share.prerender_password_gate', { code: error.code });
            sendState(200, '旅行计划（需要访问密码）', '该链接需要访问密码，请在页面中输入。');
            return;
          }
          // 撤销 / 过期 / 超次数 / 计划已删：410 且不回显标题。
          if (error.status === 410) {
            sendState(410, '链接已失效', '该分享链接已失效。');
            return;
          }
          if (error.status === 404) {
            sendState(404, '链接不存在', '该分享链接不存在。');
            return;
          }
        }
        throw error;
      }
    },
  );

  return router;
}
