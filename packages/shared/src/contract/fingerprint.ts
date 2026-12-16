/**
 * 骨架 Manifest 与指纹。
 * ---------------------------------------------------------------
 * 【为什么指纹只由"渲染器资产"决定】
 * 本包的渲染器**服务端预渲染**内容（这样 React 端 `dangerouslySetInnerHTML` 挂载后
 * 不依赖 JS 也能看到完整行程），因此文档外壳里含有**随行程变化**的行程日卡片。
 * 若把整段外壳纳入哈希，同一份渲染器在不同行程下会得到不同指纹 —— 这与
 * 「模板与导出用同一个生成函数、指纹必须相同」（模板与导出共用同一个生成函数）冲突。
 *
 * 因此本实现把 Manifest 定义为**数据无关**的五元组：
 *
 * | 字段 | 覆盖对象 | 变化意味着 |
 * |---|---|---|
 * | `css_hash` | `<style id="trip-css">`（L2 固定 CSS，**不含** `:root` 令牌块） | 渲染器 CSS 被改 |
 * | `runtime_hash` | `<script id="trip-renderer">`（L2 运行时 JS） | 渲染器逻辑被改（AI 违规改骨架） |
 * | `shell_hash` | 骨架**结构**（带 `data-sk` 标记的元素序列 + 结构属性） | 骨架节点被增删改名 |
 * | `anchors` | 骨架关键锚点 id 集合 | 关键节点缺失 |
 * | `contract_version` / `renderer_version` | 版本号 | 版本演进 |
 *
 * **样式令牌（L3）不在指纹内** —— AI 改 `--accent` 是被允许的行为，不应被判为"骨架被篡改"。
 *
 * 指纹 = `sha256:` + SHA-256(canonicalJson(manifest))，**纯函数、确定性、可在导入时现场复算**。
 */

import { canonicalJson, normalizeSource } from './canonical-json.js';
import { sha256Hex } from './sha256.js';
import { CONTRACT_VERSION, RENDERER_VERSION } from './version.js';
import { SKELETON_BEGIN_MARKER, SKELETON_END_MARKER } from './markers.js';

/** 指纹算法标识。 */
export const FINGERPRINT_ALGORITHM = 'sha256';

/** 指纹前缀。 */
export const FINGERPRINT_PREFIX = `${FINGERPRINT_ALGORITHM}:`;

/**
 * 骨架关键标记的**规范顺序**（渲染器必须按此顺序发射 `data-sk` 属性）。
 * 任何标记被删除或改名都会改变 `shell_hash` / `anchors` —— 这正是"改骨架即被发现"的机制。
 */
export const EXPECTED_SKELETON_MARKERS: readonly string[] = [
  'app',
  'side',
  'sidehead',
  'sidetoggle',
  'tabs',
  'tab-trip',
  'tab-cost',
  'tab-stay',
  'panel-trip',
  'panel-cost',
  'panel-stay',
  'kpis',
  'routebar',
  'daylist',
  'costsum',
  'costdetail',
  'costtypesum',
  'staylist',
  'reminderlist',
  'map',
] as const;

/** 骨架 Manifest。 */
export interface SkeletonManifest {
  /** 数据契约版本。 */
  contract_version: string;
  /** 渲染器版本。 */
  renderer_version: string;
  /** L2 固定 CSS 哈希。 */
  css_hash: string;
  /** L2 运行时 JS 哈希。 */
  runtime_hash: string;
  /** 骨架结构哈希。 */
  shell_hash: string;
  /** 骨架锚点 id 集合（排序去重）。 */
  anchors: string[];
}

/** 取某个 id 的元素**内容**（`<style>` / `<script>`）。 */
function extractElementById(html: string, tag: 'style' | 'script', id: string): string | null {
  const re = new RegExp(
    `<${tag}\\b[^>]*\\bid\\s*=\\s*["']?${id}["']?[^>]*>([\\s\\S]*?)<\\/${tag}>`,
    'i',
  );
  const match = re.exec(html);
  return match ? (match[1] ?? '') : null;
}

/** 取某个 id 的元素**整体**（含标签）。 */
function extractElementTagById(html: string, tag: 'style' | 'script', id: string): string | null {
  const re = new RegExp(
    `<${tag}\\b[^>]*\\bid\\s*=\\s*["']?${id}["']?[^>]*>[\\s\\S]*?<\\/${tag}>`,
    'i',
  );
  const match = re.exec(html);
  return match ? match[0] : null;
}

/** 取元素的某个属性值。 */
function attrOf(attrs: string, name: string): string | null {
  const re = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i');
  const match = re.exec(attrs);
  if (!match) return null;
  return match[2] ?? match[3] ?? match[4] ?? null;
}

/**
 * 剥离文档中的**可变区域**（数据区 / meta 区）与三个渲染器资产块，
 * 得到"只含骨架"的文本。锚点与结构都从这里提取，因此
 * **模板、导出文件、React 片段三者的指纹完全一致**。
 */
export function stripRegions(html: string): string {
  let out = html;

  // 数据区 / meta 区：成对移除（正则非贪婪，避免误伤契约注释里的说明文字）
  out = out.replace(/<!--TRIP-DATA:BEGIN[\s\S]*?<!--TRIP-DATA:END-->/g, '');
  out = out.replace(/<!--TRIP_DATA_START-->[\s\S]*?<!--TRIP_DATA_END-->/g, '');
  out = out.replace(/<!--TRIP-META:BEGIN[\s\S]*?<!--TRIP-META:END-->/g, '');

  // 三个渲染器资产块
  for (const id of ['trip-css', 'trip-tokens']) {
    const block = extractElementTagById(out, 'style', id);
    if (block) out = out.replace(block, '');
  }
  const bundle = extractElementTagById(out, 'script', 'trip-renderer');
  if (bundle) out = out.replace(bundle, '');

  return out;
}

/**
 * 提取骨架中实际存在的 `data-sk` 标记集合（用于"缺失标记"诊断）。
 */
export function extractSkeletonMarkers(html: string): string[] {
  const markers: string[] = [];
  const source = stripRegions(html);
  const tagRe = /<([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^'">])*?)(\/?)>/g;
  let match: RegExpExecArray | null = tagRe.exec(source);
  while (match !== null) {
    const marker = attrOf(match[2] ?? '', 'data-sk');
    if (marker !== null) markers.push(marker);
    match = tagRe.exec(source);
  }
  return markers;
}

/**
 * 动态容器（内容随行程变化）的 id。
 *
 * 这些容器**内部**的结构是数据相关的（行程日卡片、费用表行、筛选 chip 数量），
 * 计算骨架哈希时必须跳过它们的子树，否则同一渲染器在不同行程下指纹会不同。
 */
const DYNAMIC_CONTAINER_IDS: readonly string[] = [
  // 行程 Tab
  'daylist',
  'daybar',
  'typebar',
  'legend',
  // 费用 Tab
  'costsum',
  'costdetail',
  'costtypesum',
  'costactual',
  'costdaybar',
  'costtypebar',
  // 总览 Tab
  'kpis',
  'routebar',
  'staylist',
  'reminderlist',
  // 地图：导出时按坐标画出瓦片 + 落点 + 连线，内容随行程变化。
  // 不跳过它的话，「改一个地点的坐标」会改变骨架指纹 —— 而指纹的契约是
  // 「同一 renderer_version 必须与行程数据无关」，否则 App 无法持有官方指纹。
  'map',
];

/** HTML 空元素（不参与深度计数）。 */
const VOID_ELEMENTS: ReadonlySet<string> = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

/** 去掉所有 `<script>` / `<style>` 块（内容不参与结构计算）。 */
function stripScriptAndStyle(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '<script></script>')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '<style></style>');
}

/**
 * 提取骨架**结构**描述（数据无关）。
 *
 * 做法：按标签顺序扫描，保留标签名与结构属性（id / class / data-sk / data-panel），
 * 丢弃文本内容与属性值；并**跳过动态容器（`DYNAMIC_CONTAINER_IDS`）的子树**，
 * 使得同一渲染器在不同行程下得到完全相同的结构指纹。
 */
export function extractSkeletonShell(html: string): string[] {
  const source = stripScriptAndStyle(stripRegions(html));
  const shell: string[] = [];
  const tagRe = /<(\/)?([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^'">])*?)(\/?)>/g;
  let depth = 0;
  /** >= 0 表示正在跳过某个动态容器的子树，其深度为该值。 */
  let skipDepth = -1;

  let match: RegExpExecArray | null = tagRe.exec(source);
  while (match !== null) {
    const closing = match[1] === '/';
    const name = (match[2] ?? '').toLowerCase();
    const attrs = match[3] ?? '';
    const selfClosing = match[4] === '/';

    if (closing) {
      if (skipDepth >= 0) {
        if (depth === skipDepth) {
          // 动态容器闭合：恢复记录
          skipDepth = -1;
          shell.push(`</${name}>`);
        }
        depth -= 1;
      } else {
        shell.push(`</${name}>`);
        depth -= 1;
      }
      match = tagRe.exec(source);
      continue;
    }

    const isVoid = VOID_ELEMENTS.has(name) || selfClosing;
    if (isVoid) {
      if (skipDepth < 0) shell.push(`<${name}${structuralAttrs(attrs)}>`);
      match = tagRe.exec(source);
      continue;
    }

    depth += 1;
    if (skipDepth < 0) {
      shell.push(`<${name}${structuralAttrs(attrs)}>`);
      const id = attrOf(attrs, 'id');
      if (id !== null && DYNAMIC_CONTAINER_IDS.includes(id)) {
        skipDepth = depth;
      }
    }
    match = tagRe.exec(source);
  }
  return shell;
}

/** 保留结构属性（丢弃随内容变化的属性值）。 */
function structuralAttrs(attrs: string): string {
  const parts: string[] = [];
  for (const name of ['id', 'class', 'data-sk', 'data-panel']) {
    const value = attrOf(attrs, name);
    if (value !== null) parts.push(`${name}=${value}`);
  }
  return parts.length > 0 ? ` ${parts.join(' ')}` : '';
}

/**
 * 提取骨架锚点 id。
 *
 * 只统计**带 `data-sk` 标记**的元素上的 id —— 这样契约包里的契约注释区、
 * 令牌表等**非骨架内容**不会影响指纹（模板 / 导出文件 / React 片段三者指纹一致）。
 */
export function extractAnchors(html: string): string[] {
  const ids = new Set<string>();
  const source = stripRegions(html);
  const tagRe = /<([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^'">])*?)(\/?)>/g;
  let match: RegExpExecArray | null = tagRe.exec(source);
  while (match !== null) {
    const attrs = match[2] ?? '';
    if (attrOf(attrs, 'data-sk') !== null) {
      const id = attrOf(attrs, 'id');
      if (id !== null) ids.add(id);
    }
    match = tagRe.exec(source);
  }
  return [...ids].sort();
}

/**
 * 提取**骨架区**文本。
 *
 * 骨架区由 `<!--TRIP-SKELETON:BEGIN-->` … `<!--TRIP-SKELETON:END-->` 界定；
 * 契约注释、令牌表等非骨架内容位于骨架区之外，不参与指纹计算。
 */
export function extractSkeletonRegion(html: string): string {
  const begin = html.indexOf(SKELETON_BEGIN_MARKER);
  const end = html.indexOf(SKELETON_END_MARKER);
  if (begin >= 0 && end > begin) {
    return html.slice(begin + SKELETON_BEGIN_MARKER.length, end);
  }
  return html;
}

/**
 * 构建骨架 Manifest。
 *
 * @param html 文档或骨架片段
 * @param versions 可选：覆盖版本号（默认从文档读取，读不到则用包内常量）
 */
export function buildSkeletonManifest(
  html: string,
  versions?: { contract_version?: string; renderer_version?: string },
): SkeletonManifest {
  const region = extractSkeletonRegion(html);
  const css = extractElementById(region, 'style', 'trip-css') ?? '';
  const bundle = extractElementById(region, 'script', 'trip-renderer') ?? '';
  const shell = extractSkeletonShell(region);

  const contractVersion =
    versions?.contract_version ?? readVersionFromHtml(region, 'contract_version') ?? CONTRACT_VERSION;
  const rendererVersion =
    versions?.renderer_version ?? readVersionFromHtml(region, 'renderer_version') ?? RENDERER_VERSION;

  return {
    contract_version: contractVersion,
    renderer_version: rendererVersion,
    css_hash: `${FINGERPRINT_PREFIX}${sha256Hex(normalizeSource(css))}`,
    runtime_hash: `${FINGERPRINT_PREFIX}${sha256Hex(normalizeSource(bundle))}`,
    shell_hash: `${FINGERPRINT_PREFIX}${sha256Hex(canonicalJson(shell))}`,
    anchors: extractAnchors(region),
  };
}

/** 从文档中读取版本号（数据区 / meta 区标记参数优先，其次 data-* 属性）。 */
function readVersionFromHtml(
  html: string,
  key: 'contract_version' | 'renderer_version',
): string | null {
  const markerRe = /<!--TRIP-(?:DATA|META):BEGIN([^>]*)-->/g;
  let match: RegExpExecArray | null = markerRe.exec(html);
  while (match !== null) {
    const params = match[1] ?? '';
    const found = new RegExp(`\\b${key}\\s*=\\s*([A-Za-z0-9._:+/-]+)`).exec(params);
    if (found?.[1]) return found[1];
    match = markerRe.exec(html);
  }
  const dataAttrRe = new RegExp(`data-${key.replace('_', '-')}\\s*=\\s*["']([^"']+)["']`);
  const attrMatch = dataAttrRe.exec(html);
  return attrMatch?.[1] ?? null;
}

/**
 * 由 Manifest 计算指纹。
 */
export function computeFingerprintFromManifest(manifest: SkeletonManifest): string {
  const canonical = canonicalJson({
    anchors: [...manifest.anchors].sort(),
    runtime_hash: manifest.runtime_hash,
    contract_version: manifest.contract_version,
    css_hash: manifest.css_hash,
    renderer_version: manifest.renderer_version,
    shell_hash: manifest.shell_hash,
  });
  return `${FINGERPRINT_PREFIX}${sha256Hex(canonical)}`;
}

/**
 * 计算一段 HTML 的骨架指纹。
 * @param html 待计算的 HTML 文本
 */
export function computeSkeletonFingerprint(html: string): string {
  return computeFingerprintFromManifest(buildSkeletonManifest(html));
}

/** 骨架比对结果。 */
export interface FingerprintComparison {
  /** 是否匹配。 */
  matched: boolean;
  /** 文档中实际计算出的指纹。 */
  actual: string;
  /** 文档声明的指纹。 */
  declared: string | null;
  /** 期望指纹（App 已知该 renderer_version 的官方指纹）。 */
  expected: string | null;
  /** 缺失的骨架标记。 */
  missingMarkers: string[];
  /** 文档的 Manifest。 */
  manifest: SkeletonManifest;
}

/**
 * 比对骨架指纹，并给出差异明细（供导入预检面板展示）。
 *
 * @param html 文档文本
 * @param declared 文档自己声明的指纹
 * @param expected App 已知该版本指纹（可选）
 */
export function compareSkeletonFingerprint(
  html: string,
  declared?: string | null,
  expected?: string | null,
): FingerprintComparison {
  const manifest = buildSkeletonManifest(html);
  const actual = computeFingerprintFromManifest(manifest);
  const markerSet = new Set(extractSkeletonMarkers(html));
  const missingMarkers = EXPECTED_SKELETON_MARKERS.filter((marker) => !markerSet.has(marker));

  const matched = declared ? actual === declared : missingMarkers.length === 0;

  return {
    matched,
    actual,
    declared: declared ?? null,
    expected: expected ?? null,
    missingMarkers,
    manifest,
  };
}
