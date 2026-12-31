/**
 * 同源渲染器（**唯一一份实现**，推荐方案与理由 原则 1）。
 * ---------------------------------------------------------------
 * 产出的两份字符串：
 * - `renderTripFragment` —— React 可用的 HTML 片段（`dangerouslySetInnerHTML` 直接挂载）；
 * - `renderTripHtml` —— 完整独立 HTML 页面（**其 body 内容逐字等于 fragment**）。
 * （Web 侧薄封装见 `apps/web/src/lib/tripRender.ts` 的 `renderTripDocumentHtml`。）
 *
 * 两者共用同一批骨架/内容函数，因此"App 里看到的"与"分享页看到的"必然一致。
 *
 * 【地图】只输出**容器占位 + 序列化数据 + 样式**，不内嵌任何地图 SDK 逻辑；
 * 地图由前端 `MapView` 注入高德地图 SDK 后渲染（地图实现约束与降级要求）。
 */

import type { Phase, TripData } from '../types/index.js';
import type { StyleTokenMap } from '../styles/tokens.js';
import { PROTECTED_TOKENS } from '../styles/tokens.js';
import { scopeCss } from '../host/index.js';
import {
  buildDataRegionBlock,
  SKELETON_BEGIN_MARKER,
  SKELETON_END_MARKER,
} from '../contract/markers.js';
import { computeSkeletonFingerprint } from '../contract/fingerprint.js';
import { CONTRACT_VERSION, RENDERER_VERSION } from '../contract/version.js';
import { buildRenderContext, type RenderContext } from './context.js';
import {
  renderSkeleton,
  renderSkeletonCss,
  renderTokensCss,
  ALL_TABS,
  type TabKey,
  type RenderLayout,
} from './skeleton.js';
import { buildRuntimeScript } from './runtime.js';
import { buildMapPayloadWithColors, type MapPayload } from './mapPayload.js';

export { ALL_TABS };
export type { TabKey };
export type { RenderLayout };
export { buildRenderContext };
export type { RenderContext };
export { renderSkeleton, renderSkeletonCss, renderTokensCss };
export { buildRuntimeScript };
export { bindChipRail, chipRailCss, chipRailDesktop, revealChip } from './chipRail.js';
export * from './content.js';
export * from './costActuals.js';
export * from './budgetReview.js';
export * from './format.js';
export * from './popup.js';
export type { MapDataFilter, MapPayload } from './mapPayload.js';
export { mapDirectory, type MapDirectoryEntry, type MapDirectoryFilter } from './mapDirectory.js';
export { hasMapPoint, mapEmptyText, referencedPlaceKeys, selectMapScope } from './mapPayload.js';
// 投影层：`data-eid` 锚点 ↔ TripData 字段（纯函数、零 DOM）。
export * from './projection.js';
// DOM 侧锚点注解器：挂载后打 `data-eid`，并在渲染器重渲染后自动重打（筛完不丢锚点）。
export * from './editableAnchors.js';
// 渲染器地图的几何/瓦片工具：App 端降级图复用同一套投影，避免两份实现漂移
export { amapTileUrl, planTiles, worldXY, type TileLayout } from './mapSketch.js';

/** 渲染选项。 */
export interface RenderOptions {
  /** 样式令牌覆盖表（L3 层，AI 唯一可改）。 */
  styleTokens?: StyleTokenMap;
  /** 需要渲染的 Tab（默认三个全出）。 */
  tabs?: readonly TabKey[];
  /**
   * 渲染布局。
   * - `standalone`（默认）：完整页面布局，左栏 + 地图的桌面双栏；
   * - `embedded`：被 App / Web 页面嵌进定高容器，`#app` 填满父容器，
   * 隐藏渲染器自带的标题与「收起」按钮（宿主提供页面标题与导航）。
   */
  layout?: RenderLayout;
  /** 是否内联运行时脚本（完整页面默认 true）。 */
  includeRuntime?: boolean;
  /** 是否内联数据区 JSON（完整页面默认 true）。 */
  includeData?: boolean;
  /**
   * 多实例隔离作用域：同页同时挂载多个 TripSurface（保活工作区 + 草稿/存档覆盖层）时，
   * 为 tab radio 的 id / name / label[for] 及对应 CSS 选择器加上本实例后缀。
   * 不传时保持与导出/分享 HTML 逐字一致。
   */
  instanceScope?: string;
}

const SCOPED_CONTROL_IDS = /^(?:tab-trip|tab-cost|tab-stay|collapse-toggle)$/;
const SCOPED_CONTROL_ATTR = /\b(id|for)="(tab-trip|tab-cost|tab-stay|collapse-toggle)"/g;
const SCOPED_SELECTOR = /#(tab-trip|tab-cost|tab-stay|collapse-toggle)\b/g;
const SCOPED_FOR_ATTR_SELECTOR = /\bfor="(tab-trip|tab-cost|tab-stay)"/g;

function normalizeInstanceScope(scope: string | undefined): string {
  return (scope ?? '').replace(/[^A-Za-z0-9_-]/g, '');
}

/** 为本实例的 tab 控件重写 id / label[for] / radio name 并标注 data-tab-key。 */
function scopeInstanceHtml(html: string, scope: string): string {
  if (!scope) return html;
  return html.replace(/<(input|label)\b([^>]*)>/g, (match, tagName: string, attrs: string) => {
    if (!/\b(?:id|for)="(?:tab-trip|tab-cost|tab-stay|collapse-toggle)"/.test(attrs)) return match;
    const matchedId = /\b(?:id|for)="(tab-trip|tab-cost|tab-stay|collapse-toggle)"/.exec(attrs)?.[1] ?? '';
    if (!SCOPED_CONTROL_IDS.test(matchedId)) return match;
    let nextAttrs = attrs.replace(
      SCOPED_CONTROL_ATTR,
      (_full, attr: string, id: string) => `${attr}="${id}-${scope}"`,
    );
    if (!/\bdata-tab-key=/.test(nextAttrs)) {
      nextAttrs += ` data-tab-key="${matchedId}"`;
    }
    if (tagName === 'input') {
      nextAttrs = nextAttrs.replace(/\bname="trip-tab"/g, `name="trip-tab-${scope}"`);
    }
    return `<${tagName}${nextAttrs}>`;
  });
}

/** 与 scopeInstanceHtml 同步改写 CSS 中的 tab / 折叠控件选择器。 */
function scopeInstanceCss(css: string, scope: string): string {
  if (!scope) return css;
  return css
    .replace(SCOPED_SELECTOR, (_match, id: string) => `#${id}-${scope}`)
    .replace(SCOPED_FOR_ATTR_SELECTOR, (_match, id: string) => `for="${id}-${scope}"`);
}

/**
 * 构建地图序列化数据。
 */
export function buildMapPayload(data: TripData): MapPayload {
  return buildMapPayloadWithColors(data, {
    air: PROTECTED_TOKENS['--air'],
    road: PROTECTED_TOKENS['--road'],
    city: PROTECTED_TOKENS['--city'],
    walk: PROTECTED_TOKENS['--walk'],
    within: PROTECTED_TOKENS['--within'],
  });
}

/**
 * 渲染 **body 内联片段**（React `dangerouslySetInnerHTML` 可直接挂载）。
 *
 * 组成：`<style>` 令牌表与骨架 CSS + `<div id="app">` 骨架与静态内容
 * + 数据区 JSON + 运行时脚本（地图数据由运行时从数据区派生）。
 */
export function renderTripFragment(data: TripData, options: RenderOptions = {}): string {
  const ctx = buildRenderContext();
  const tabs = options.tabs ?? ALL_TABS;
  const includeRuntime = options.includeRuntime ?? true;
  const includeData = options.includeData ?? true;
  const instanceScope = normalizeInstanceScope(options.instanceScope);
  const skeletonCss = renderSkeletonCss(tabs);
  const skeletonHtml = renderSkeleton(ctx, data, { tabs, layout: options.layout ?? 'standalone' });

  const parts: string[] = [];
  // 骨架区标记：指纹只覆盖本区，保证完整页面与 React 片段指纹一致。
  parts.push(SKELETON_BEGIN_MARKER);
  // L3 令牌层（AI 唯一可改）与 L2 渲染器 CSS 物理分离。
  parts.push(`<style id="trip-tokens">${renderTokensCss(options.styleTokens)}</style>`);
  parts.push(
    `<style id="trip-css">${instanceScope ? scopeInstanceCss(skeletonCss, instanceScope) : skeletonCss}</style>`,
  );
  parts.push(instanceScope ? scopeInstanceHtml(skeletonHtml, instanceScope) : skeletonHtml);

  if (includeData) {
    parts.push(
      buildDataRegionBlock({ trip: data }, {
        contract_version: data.contract_version,
        renderer_version: data.renderer_version,
      }),
    );
  }
  if (includeRuntime) {
    parts.push(`<script id="trip-renderer" data-renderer-version="${data.renderer_version}">${buildRuntimeScript(ctx)}</script>`);
  }
  parts.push(SKELETON_END_MARKER);

  const fragment = parts.join('\n');

  // 指纹由"骨架资产"决定（与行程数据无关）→ 完整页面与片段指纹必然一致。
  const fingerprint = computeSkeletonFingerprint(fragment);
  // 把指纹写进数据区标记（导入时可与复算值比对，检测"改了骨架却没改声明"）。
  const declared = fragment.replace(
    /(--TRIP-DATA:BEGIN)([^>]*)(-->)/,
    `$1$2 fingerprint=${fingerprint}$3`,
  );
  return injectFingerprint(declared, fingerprint);
}

/**
 * 把指纹写进骨架根节点的 `data-fingerprint` 属性。
 *
 * 指纹只由骨架资产决定，因此"先算后写"不会造成自引用。
 */
export function injectFingerprint(html: string, fingerprint: string): string {
  return html.replace(
    /(<div\s+id="app"\s+data-sk="app")/,
    `$1 data-contract-version="${CONTRACT_VERSION}" data-renderer-version="${RENDERER_VERSION}" data-fingerprint="${fingerprint}"`,
  );
}

/**
 * 渲染 **完整独立 HTML 文档**。
 *
 * 文档的 body 内容**逐字等于** `renderTripFragment` 的产物 —— 这一点由回归测试保证。
 */
export function renderTripHtml(data: TripData, options: RenderOptions = {}): string {
  const fragment = renderTripFragment(data, options);
  const title = data.title || '行程';
  return [
    '<!DOCTYPE html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${title.replace(/</g, '&lt;')}</title>`,
    '</head>',
    '<body>',
    fragment,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

/** 渲染器作用域选择器（宿主通过该作用域隔离渲染器 CSS）。 */
export const TRIP_RENDER_SCOPE = '.trip-render-host';

/** 渲染产物：已提取并作用域化的 CSS 与可挂载片段。 */
export interface TripRenderArtifacts {
  /** 挂载到 DOM 的片段（渲染器 CSS 块已剥离，样式注入到 `<style>`）。 */
  fragment: string;
  /** 已加作用域的渲染器 CSS。 */
  scopedCss: string;
  /** 全局样式令牌块内容（`:root{...}`）。 */
  tokensCss: string;
}

/** 取出完整文档 `<body>` 内层内容。 */
export function extractBodyContent(documentHtml: string): string {
  const bodyStart = documentHtml.indexOf('<body>');
  if (bodyStart === -1) return documentHtml;
  const contentStart = bodyStart + '<body>'.length;
  const bodyEnd = documentHtml.lastIndexOf('</body>');
  if (bodyEnd === -1 || bodyEnd < contentStart) return documentHtml.slice(contentStart);
  return documentHtml.slice(contentStart, bodyEnd);
}

function extractStyleBlock(html: string, id: string): string | null {
  const pattern = new RegExp(`<style[^>]*id="${id}"[^>]*>([\\s\\S]*?)</style>`);
  const match = pattern.exec(html);
  return match?.[1] ?? null;
}

function removeStyleBlock(html: string, id: string): string {
  const pattern = new RegExp(`<style[^>]*id="${id}"[^>]*>[\\s\\S]*?</style>`, 'g');
  return html.replace(pattern, '');
}

/**
 * 把完整文档拆成可挂载的共享渲染产物。
 *
 * 唯一实现由核心共享包持有，Web 与本地壳只负责挂载，不各自复制样式提取逻辑。
 */
export function buildTripRenderArtifacts(
  documentHtml: string,
  scope: string = TRIP_RENDER_SCOPE,
): TripRenderArtifacts {
  let fragment = extractBodyContent(documentHtml);
  const tokensCss = extractStyleBlock(fragment, 'trip-tokens') ?? '';
  const rendererCss = extractStyleBlock(fragment, 'trip-css') ?? '';
  fragment = removeStyleBlock(fragment, 'trip-css');
  const scopedCss = scopeCss(rendererCss, scope);
  return { fragment, scopedCss, tokensCss };
}

export interface TripStaticPreviewOptions {
  /** CSS 作用域选择器（默认 `.trip-render-host`）。 */
  scope?: string;
  /** 样式令牌覆盖（L3 层）。 */
  styleTokens?: StyleTokenMap;
}

/**
 * 生成只读静态预览产物：不内联数据区与运行时脚本，不启动监听与地图。
 *
 * 与交互态共用同一份共享渲染器 HTML / CSS，供草稿评审与本地只读预览使用。
 */
export function renderTripStaticArtifacts(
  data: TripData,
  options: TripStaticPreviewOptions = {},
): TripRenderArtifacts {
  const documentHtml = renderTripHtml(data, {
    layout: 'embedded',
    includeRuntime: false,
    includeData: false,
    tabs: ['trip', 'cost', 'stay'],
    ...(options.styleTokens ? { styleTokens: options.styleTokens } : {}),
  });
  return buildTripRenderArtifacts(documentHtml, options.scope ?? TRIP_RENDER_SCOPE);
}

/** 阶段展示项（由不可变版本附带的 phases 派生）。 */
export interface TripPreviewPhaseView {
  readonly id: string;
  readonly name: string;
  readonly rangeLabel: string;
  readonly label: string;
}

/** 共享行程预览视图模型：基于不可变版本数据与阶段，不依赖 React / MUI。 */
export interface TripPreviewView {
  readonly artifacts: TripRenderArtifacts;
  readonly title: string;
  readonly dayCount: number;
  readonly placeCount: number;
  readonly phases: readonly TripPreviewPhaseView[];
}

export function buildTripPreviewView(
  input: { readonly data: TripData; readonly phases?: readonly Phase[] },
  options: TripStaticPreviewOptions = {},
): TripPreviewView {
  const data = input.data;
  return {
    artifacts: renderTripStaticArtifacts(data, options),
    title: data.title || '行程',
    dayCount: data.days.length,
    placeCount: data.places.length,
    phases: (input.phases ?? []).map((phase) => ({
      id: phase.id,
      name: phase.name,
      rangeLabel: `第 ${phase.start_day_no}–${phase.end_day_no} 天`,
      label: `${phase.name}（第 ${phase.start_day_no}–${phase.end_day_no} 天）`,
    })),
  };
}
