/**
 * 同源渲染器（**唯一一份实现**，推荐方案与理由 原则 1）。
 * ---------------------------------------------------------------
 * 产出的三份字符串：
 * - `renderTripFragment` —— React 可用的 HTML 片段（`dangerouslySetInnerHTML` 直接挂载）；
 * - `renderTripHtml` —— 完整独立 HTML 文档（**其 body 内容逐字等于 fragment**）；
 * - `exportContractPackage` —— 契约包文档（数据区 + 骨架 + 令牌表 + 契约注释，见 `../export`）。
 * （Web 侧薄封装见 `apps/web/src/lib/tripRender.ts` 的 `renderTripDocumentHtml`。）
 *
 * 三者共用同一批骨架/内容函数，因此"App 里看到的"与"AI 侧预览的"必然一致。
 *
 * 【地图】只输出**容器占位 + 序列化数据 + 样式**，不内嵌任何地图 SDK 逻辑；
 * 地图由前端 `MapView` 注入高德地图 SDK 后渲染（地图实现约束与降级要求）。
 */

import type { SegmentMode, TripData } from '../types/index.js';
import type { StyleTokenMap } from '../styles/tokens.js';
import { PROTECTED_TOKENS } from '../styles/tokens.js';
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

export { ALL_TABS };
export type { TabKey };
export type { RenderLayout };
export { buildRenderContext };
export type { RenderContext };
export { renderSkeleton, renderSkeletonCss, renderTokensCss };
export { buildRuntimeScript };
export * from './content.js';
export * from './format.js';
// 投影层：`data-eid` 锚点 ↔ TripData 字段（纯函数、零 DOM）。
export * from './projection.js';
// DOM 侧锚点注解器：挂载后打 `data-eid`，并在渲染器重渲染后自动重打（筛完不丢锚点）。
export * from './editableAnchors.js';
// 导出地图的几何/瓦片工具：App 端降级图复用同一套投影，避免两份实现漂移
export { amapTileUrl, planTiles, worldXY, type TileLayout } from './mapSketch.js';

/** 渲染选项。 */
export interface RenderOptions {
  /** 样式令牌覆盖表（L3 层，AI 唯一可改）。 */
  styleTokens?: StyleTokenMap;
  /** 需要渲染的 Tab（默认三个全出）。 */
  tabs?: readonly TabKey[];
  /**
   * 渲染布局。
   * - `standalone`（默认）：独立文档 / 导出文件，左栏 + 地图的桌面双栏；
   * - `embedded`：被 App / Web 页面嵌进定高容器，`#app` 填满父容器，
   * 隐藏渲染器自带的标题与「收起」按钮（宿主提供页面标题与导航）。
   */
  layout?: RenderLayout;
  /** 是否内联运行时脚本（导出 HTML 时为 true）。 */
  includeRuntime?: boolean;
  /** 是否内联数据区 JSON（导出 HTML 时为 true）。 */
  includeData?: boolean;
  /** 是否内联地图序列化数据。 */
  includeMapData?: boolean;
}

/** 地图容器消费的序列化数据（**不含任何 SDK 逻辑**）。 */
export interface MapPayload {
  /** 坐标系（固定 GCJ-02，与高德地图一致）。 */
  coordinate_system: 'GCJ-02';
  /** 地点落点。 */
  places: Array<{ key: string; name: string; lat?: number; lng?: number; type: string }>;
  /** 交通段线段（含起终点坐标）。 */
  segments: Array<{
    id: string;
    day_no: number;
    mode: SegmentMode;
    from_key: string;
    to_key: string;
    from: { lat?: number; lng?: number };
    to: { lat?: number; lng?: number };
  }>;
  /** 交通方式配色（受保护配色契约）。 */
  mode_colors: Record<SegmentMode, string>;
}

/**
 * 构建地图序列化数据。
 */
export function buildMapPayload(data: TripData): MapPayload {
  const placeIndex = new Map<string, { lat?: number; lng?: number }>();
  for (const place of data.places) {
    placeIndex.set(place.key, { lat: place.lat, lng: place.lng });
  }
  const modeColors: Record<SegmentMode, string> = {
    air: PROTECTED_TOKENS['--air'],
    road: PROTECTED_TOKENS['--road'],
    city: PROTECTED_TOKENS['--city'],
    walk: PROTECTED_TOKENS['--walk'],
    within: PROTECTED_TOKENS['--within'],
  };
  return {
    coordinate_system: 'GCJ-02',
    places: data.places.map((place) => ({
      key: place.key,
      name: place.name,
      ...(place.lat !== undefined ? { lat: place.lat } : {}),
      ...(place.lng !== undefined ? { lng: place.lng } : {}),
      type: place.type,
    })),
    segments: data.segments.map((segment) => ({
      id: segment.id,
      day_no: segment.day_no,
      mode: segment.mode,
      from_key: segment.from_key,
      to_key: segment.to_key,
      from: placeIndex.get(segment.from_key) ?? {},
      to: placeIndex.get(segment.to_key) ?? {},
    })),
    mode_colors: modeColors,
  };
}

/**
 * 把 JSON 文本安全地放进 `<script>` 块。
 *
 * 实现已下沉到 `contract/jsonScript.ts` —— 数据区（contract 层）与地图块
 * （renderer 层）必须用**同一份**转义规则，否则总有一处会漏。
 * 此处再导出仅为保持 `@tripatlas/shared/renderer` 的公开 API 不变。
 */
import { safeJsonForScript } from '../contract/jsonScript.js';

export { safeJsonForScript };

/**
 * 渲染 **body 内联片段**（React `dangerouslySetInnerHTML` 可直接挂载）。
 *
 * 组成：`<style>` 令牌表与骨架 CSS + `<div id="app">` 骨架与静态内容
 * + 数据区 JSON + 地图数据 JSON + 运行时脚本。
 */
export function renderTripFragment(data: TripData, options: RenderOptions = {}): string {
  const ctx = buildRenderContext();
  const tabs = options.tabs ?? ALL_TABS;
  const includeRuntime = options.includeRuntime ?? true;
  const includeData = options.includeData ?? true;
  const includeMapData = options.includeMapData ?? true;

  const parts: string[] = [];
  // 骨架区标记：指纹只覆盖本区，保证模板 / 导出 / React 片段三者指纹一致。
  parts.push(SKELETON_BEGIN_MARKER);
  // L3 令牌层（AI 唯一可改）与 L2 渲染器 CSS 物理分离。
  parts.push(`<style id="trip-tokens">${renderTokensCss(options.styleTokens)}</style>`);
  parts.push(`<style id="trip-css">${renderSkeletonCss(tabs)}</style>`);
  parts.push(renderSkeleton(ctx, data, { tabs, layout: options.layout ?? 'standalone' }));

  if (includeData) {
    parts.push(
      buildDataRegionBlock({ trip: data }, {
        contract_version: data.contract_version,
        renderer_version: data.renderer_version,
      }),
    );
  }
  if (includeMapData) {
    parts.push(
      `<script type="application/json" id="trip-map-data">${safeJsonForScript(
        JSON.stringify(buildMapPayload(data), null, 2),
      )}</script>`,
    );
  }
  if (includeRuntime) {
    parts.push(`<script id="trip-renderer" data-renderer-version="${data.renderer_version}">${buildRuntimeScript(ctx)}</script>`);
  }
  parts.push(SKELETON_END_MARKER);

  const fragment = parts.join('\n');

  // 指纹由"骨架资产"决定（与行程数据无关）→ 模板与导出文件的指纹必然一致。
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
