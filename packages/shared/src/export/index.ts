/**
 * 导出契约包 HTML（单文件 HTML 的分区结构 / 导出规格）。
 * ---------------------------------------------------------------
 * 契约包 = **数据契约 + 渲染器 + 样式令牌 + 内容要求清单** 的四合一可执行包（「模板」的角色定义）：
 *
 * | 区 | 名称 | 可变性 | 对应层 |
 * |---|---|---|---|
 * | ① | 契约注释 | 仅发版时改 | L1 + L4 |
 * | ② | 样式令牌（`<style id="trip-tokens">`） | **AI 可改** | L3 |
 * | ③ | 渲染器 CSS（`<style id="trip-css">`） | 仅发版时改 | L2 |
 * | ④ | 骨架外壳（`data-sk` 标记） | 仅发版时改 | L2 |
 * | ⑤ | 数据区（`<!--TRIP-DATA:BEGIN-->`） | **AI 必须填** | L1 的值 |
 * | ⑥ | 渲染器 JS（`<script id="trip-renderer">`） | 仅发版时改 | L2 |
 *
 * 导出的文件同时带 `contract_version` / `renderer_version` / `fingerprint`
 * 三处声明（数据区标记、meta 区、根节点属性），导入时可三重比对。
 *
 * 【往返无损】导出 → 解析 → 再导出，结构化 diff 必须为空（往返无损）。
 */

import type { TripData } from '../types/index.js';
import type { StyleTokenMap } from '../styles/tokens.js';
import { buildMetaRegionBlock } from '../contract/markers.js';
import { computeSkeletonFingerprint } from '../contract/fingerprint.js';
import { createTemplateMeta } from '../contract/template-meta.js';
import { CONTRACT_VERSION, RENDERER_VERSION } from '../contract/version.js';
import { renderTripFragment, type TabKey } from '../renderer/index.js';

/** 导出选项。 */
export interface ExportOptions {
  /** 样式令牌覆盖表（L3 层）。 */
  styleTokens?: StyleTokenMap;
  /** 需要渲染的 Tab。 */
  tabs?: readonly TabKey[];
  /** 文档标题（缺省用 `data.title`）。 */
  title?: string;
}

/** 把数据区 JSON 压成单行（不改变任何信息量）。 */
function compactFragment(fragment: string): string {
  return fragment.replace(
    /(<script type="application\/json" id="trip-data">)([\s\S]*?)(<\/script>)/,
    (_m, open: string, body: string, close: string) => {
      try {
        return `${open}${JSON.stringify(JSON.parse(body))}${close}`;
      } catch {
        return `${open}${body}${close}`;
      }
    },
  );
}

/** 导出契约包 HTML。
 *
 * @param data 行程数据
 * @param options 导出选项
 */
export function exportContractPackage(data: TripData, options: ExportOptions = {}): string {
  const rendered = renderTripFragment(data, {
    ...(options.styleTokens ? { styleTokens: options.styleTokens } : {}),
    ...(options.tabs ? { tabs: options.tabs } : {}),
  });
  const fragment = compactFragment(rendered);
  const fingerprint = computeSkeletonFingerprint(fragment);
  const meta = createTemplateMeta({
    fingerprint,
    ...(options.styleTokens ? { styleTokens: options.styleTokens } : {}),
  });

  const metaBlock = buildMetaRegionBlock(meta, {
    contract_version: CONTRACT_VERSION,
    renderer_version: RENDERER_VERSION,
    fingerprint,
  });

  const title = options.title ?? data.title ?? '行程';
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
    metaBlock,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}
