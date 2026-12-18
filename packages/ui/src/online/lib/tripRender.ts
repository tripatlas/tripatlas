/**
 * 行程渲染桥（同源渲染的唯一入口）。
 * ---------------------------------------------------------------
 * 【红线：同源渲染】
 * 行程内容**只有一份实现**（`@tripatlas/core/renderer`），
 * 同时被「App 内渲染」「AI 侧预览」「导出 HTML」使用。
 *
 * 本模块**只做两件事**：
 * 1. 调用 `renderTripHtml(data, options)` 得到完整 HTML 文档；
 * 2. 把文档里的样式块做**作用域隔离**并把 body 内容交给 React 挂载。
 *
 * 本模块**不新增任何行程内容模板** —— 行程的 HTML 一律来自共享包。
 */

import { scopeCss } from '@tripatlas/core/host';
import { renderTripHtml, type RenderOptions } from '@tripatlas/core/renderer';
import type { TripData } from '@tripatlas/core/types';

/** 宿主的 CSS 作用域选择器。 */
export const TRIP_SCOPE = '.trip-render-host';

/** 渲染产物。 */
export interface TripRenderArtifacts {
  /** 挂载到 DOM 的片段（渲染器 CSS 块已剥离，样式注入到 `<head>`）。 */
  fragment: string;
  /** 已加作用域的渲染器 CSS（含宿主布局修正）。 */
  scopedCss: string;
  /** 全局样式令牌块（`:root{...}`），保持全局以便 App 外壳共用同一套配色。 */
  tokensCss: string;
}

/** 取出 `<body>` 内层内容。 */
export function extractBodyContent(documentHtml: string): string {
  const bodyStart = documentHtml.indexOf('<body>');
  if (bodyStart === -1) return documentHtml;
  const contentStart = bodyStart + '<body>'.length;
  const bodyEnd = documentHtml.lastIndexOf('</body>');
  if (bodyEnd === -1 || bodyEnd < contentStart) return documentHtml.slice(contentStart);
  return documentHtml.slice(contentStart, bodyEnd);
}

/** 取出某个 `<style id="...">…</style>` 块的内容；找不到返回 null。 */
function extractStyleBlock(html: string, id: string): string | null {
  const pattern = new RegExp(`<style[^>]*id="${id}"[^>]*>([\\s\\S]*?)</style>`);
  const match = pattern.exec(html);
  return match?.[1] ?? null;
}

/** 移除某个 `<style id="...">…</style>` 块。 */
function removeStyleBlock(html: string, id: string): string {
  const pattern = new RegExp(`<style[^>]*id="${id}"[^>]*>[\\s\\S]*?</style>`, 'g');
  return html.replace(pattern, '');
}

/**
 * 构建行程渲染产物。
 *
 * @param data 行程数据（唯一真源）
 * @param options 渲染器选项（样式令牌覆盖 / Tab 裁剪）
 */
export function buildTripArtifacts(
  data: TripData,
  options: RenderOptions = {},
): TripRenderArtifacts {
  // ★ 同源渲染：完整 HTML 文档由共享包生成，body 内容与导出文件逐字相同。
  const documentHtml = renderTripHtml(data, options);
  let fragment = extractBodyContent(documentHtml);

  const tokensCss = extractStyleBlock(fragment, 'trip-tokens') ?? '';
  const rendererCss = extractStyleBlock(fragment, 'trip-css') ?? '';

  // 渲染器 CSS 注入 <head> 并加作用域，避免污染 App 外壳。
  fragment = removeStyleBlock(fragment, 'trip-css');

  const scopedCss = scopeCss(rendererCss, TRIP_SCOPE);

  return { fragment, scopedCss, tokensCss };
}

/**
 * 构建**静态只读**行程渲染产物（草稿评审 / 确认导入页的轻量预览用）。
 *
 * 与交互态共用同一份共享渲染器 HTML / CSS，但不内联运行时脚本与数据区，
 * 挂载后不启动任何监听、不挂地图，避免在手机上执行重型运行时。
 */
export function buildStaticTripArtifacts(data: TripData): TripRenderArtifacts {
  const documentHtml = renderTripHtml(data, {
    layout: 'embedded',
    includeRuntime: false,
    includeData: false,
    tabs: ['trip', 'cost', 'stay'],
  });
  let fragment = extractBodyContent(documentHtml);
  const tokensCss = extractStyleBlock(fragment, 'trip-tokens') ?? '';
  const rendererCss = extractStyleBlock(fragment, 'trip-css') ?? '';
  fragment = removeStyleBlock(fragment, 'trip-css');
  const scopedCss = scopeCss(rendererCss, TRIP_SCOPE);
  return { fragment, scopedCss, tokensCss };
}

/**
 * 生成**完整独立 HTML 文档**（导出 / 给 AI 改 / 「看原始文件」预览的**唯一**取用处）。
 *
 * 【为什么放在这里】`renderTripHtml` 只允许在同源渲染桥内被引用（QA 反证检查）；
 * 其它模块需要完整文档字符串时一律经本函数取 —— 绝不在别处再 import 渲染器，
 * 保证「行程内容只有一份渲染实现」这条红线不被绕过。
 *
 * @param data 行程数据（唯一真源）
 * @param options 渲染器选项
 * @returns 完整 HTML 文档
 */
export function renderTripDocumentHtml(data: TripData, options: RenderOptions = {}): string {
  return renderTripHtml(data, options);
}

/**
 * 激活渲染器运行时脚本。
 *
 * 渲染器产物内联了一段运行时脚本，负责「日期筛选」「Tab 激活态」
 * 「侧栏折叠」以及「把地图数据交给前端 MapView」。
 * React 通过 `innerHTML` 挂载时浏览器**不会执行** `<script>`，
 * 因此这里显式把同一段脚本执行一次 —— 执行的是共享包生成的**同一份代码**，
 * 不存在「第二套实现」。
 *
 * @param host 已挂载渲染产物的宿主元素
 */
export function activateTripRuntime(host: HTMLElement): void {
  const inline = host.querySelector('script#trip-renderer');
  if (!inline) return;
  const code = inline.textContent ?? '';
  if (!code.trim()) return;
  const executable = document.createElement('script');
  executable.textContent = code;
  document.body.appendChild(executable);
  executable.remove();
  // 有些 DOM 环境（jsdom / 不执行动态内联脚本）里 appendChild 不会真正执行脚本；
  // 同步兜底执行同一段产物，确保运行时协议（setActuals / setState / 重渲染）可用。
  // 浏览器里上面一步已同步安装好全局，不会走到这里。
  if (typeof window.__tripRendererBoot !== 'function') {
    try {
      new Function(code)();
    } catch {
      /* 执行失败时保持静态渲染，不阻断页面 */
    }
  }
}

/**
 * 把 `document.body` 的 class 变化镜像到宿主元素。
 *
 * 渲染器用 `body.collapsed` 表示侧栏折叠态；由于渲染器 CSS 已被加作用域，
 * 需要把该状态同步到宿主元素（`.trip-render-host.collapsed`）。
 *
 * @param host 宿主元素
 * @returns 清理函数
 */
export function mirrorBodyClass(host: HTMLElement): () => void {
  const sync = (): void => {
    host.classList.toggle('collapsed', document.body.classList.contains('collapsed'));
  };
  sync();
  const observer = new MutationObserver(sync);
  observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
  return () => observer.disconnect();
}

/** 运行时启动参数（`state` 是上次的筛选态，宿主重挂时回放）。 */
export interface TripRuntimeBootOptions {
  /** 筛选态（`day` / `cday` / `ctype` / `spot`）。 */
  state?: object | null;
  /** 「实际记账」列数据（只有登录态宿主会给）。 */
  actuals?: unknown;
}

/** 运行时实例句柄。 */
export interface TripRuntimeBridge {
  /** 销毁实例（摘监听）。 */
  destroy: () => void;
}

/**
 * 宿主侧的运行时全局协议（由共享包生成的运行时脚本注册）。
 *
 * 【为什么挂在 window 上】脚本是共享包逐字产出的同一段代码，
 * 宿主只能通过它约定的入口与该实例对话（不能直接 import 运行时内部状态）。
 */
declare global {
  interface Window {
    __tripRendererBoot?: (
      root: Element,
      options?: TripRuntimeBootOptions,
    ) => TripRuntimeBridge | null;
    __tripRendererSetActuals?: (actuals: unknown, root?: Element) => void;
    __tripRendererSetState?: (state: unknown, root?: Element) => void;
    __tripRendererGetState?: (root?: Element) => Record<string, unknown> | null;
    __tripRendererDestroy?: (root?: Element) => void;
  }
}

/**
 * 以某个宿主元素为界启动渲染器运行时。
 *
 * @param host 已挂载渲染产物的宿主元素（启动参数挂在 `host.__tripBoot` 上）
 * @param options 启动参数（筛选态回放 / 实际记账数据）
 * @returns 实例句柄（卸载时调 `destroy`）
 */
export function bootTripRuntime(
  host: HTMLElement,
  options: TripRuntimeBootOptions = {},
): TripRuntimeBridge | null {
  const boot = window.__tripRendererBoot;
  if (typeof boot !== 'function') return null;
  return boot(host, options);
}

/**
 * 更新「实际记账」列的数据（不重挂行程）。
 *
 * @param host 宿主元素
 * @param actuals 数据（`null` = 撤掉该列）
 */
export function setTripRuntimeActuals(host: HTMLElement, actuals: unknown): void {
  window.__tripRendererSetActuals?.(actuals, host);
}

/**
 * 触发渲染器内部的日期筛选（等价于用户点击日期 chip）。
 *
 * 时间轴、阶段视图等 React 侧控件通过它与渲染器联动，
 * 保证「筛选只有一份状态机」。
 *
 * @param host 宿主元素
 * @param filter 筛选条件（只有日期：方式筛选与图例已随需求移除）
 */
export function applyRendererFilter(
  host: HTMLElement,
  filter: { day_no?: number },
): void {
  if (filter.day_no !== undefined) {
    const chip = host.querySelector<HTMLElement>(`#daybar button[data-day="${filter.day_no}"]`);
    chip?.click();
  }
}
