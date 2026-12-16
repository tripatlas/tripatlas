/**
 * 契约包数据区 / 元信息区的**标记语法**（数据区标记语法 确切定义）。
 * ---------------------------------------------------------------
 * ```html
 * <!--TRIP-DATA:BEGIN contract_version=1.0 renderer_version=1.0 fingerprint=sha256:…-->
 * <script type="application/json" id="trip-data">
 * { "trip": { …TripData… }, "phases": [ …Phase[] ] }
 * </script>
 * <!--TRIP-DATA:END-->
 * ```
 *
 * 提取规则（**纯字符串操作**，不构造 DOM、不执行任何脚本，对不可信输入安全）：
 *
 * | 步 | 规则 |
 * |---|---|
 * | 1 | 查找 `<!--TRIP-DATA:BEGIN`；其后到第一个 `-->` 之间的内容按 `key=value` 解析（value 允许 `[A-Za-z0-9._:+/-]`）。找不到 → 回退 |
 * | 2 | 回退 1：查找同时含 `type="application/json"` 与 `id="trip-data"` 的 `<script>`（属性顺序不敏感，允许单引号） |
 * | 3 | 回退 2：查找任意 `<script type="application/json">`，内容能解析为含 `trip` 或 `title` 的对象 |
 * | 4 | script 内容终点 = 第一个 `</script>` |
 * | 5 | 解析失败 → 先尝试 `repairJson` 修复；仍失败 → 由调用方记 `DATA_JSON_SYNTAX_ERROR` |
 *
 * 别名：`<!--TRIP_DATA_START-->` / `<!--TRIP_DATA_END-->` 与上述标记同样被识别。
 */

import { safeJsonForScript } from './jsonScript.js';

/** 数据区起始标记前缀。 */
export const DATA_BEGIN_PREFIX = '<!--TRIP-DATA:BEGIN';

/** 数据区结束标记。 */
export const DATA_END_MARKER = '<!--TRIP-DATA:END-->';

/** 数据区 script id。 */
export const DATA_SCRIPT_ID = 'trip-data';

/** 元信息区起始标记前缀。 */
export const META_BEGIN_PREFIX = '<!--TRIP-META:BEGIN';

/** 元信息区结束标记。 */
export const META_END_MARKER = '<!--TRIP-META:END-->';

/** 元信息区 script id。 */
export const META_SCRIPT_ID = 'trip-meta';

/**
 * 骨架区起始标记。
 *
 * 骨架指纹**只覆盖骨架区**：契约注释、令牌表等**非骨架内容**放在骨架区之外，
 * 因此「模板 / 导出文件 / React 片段」三者的指纹完全一致。
 */
export const SKELETON_BEGIN_MARKER = '<!--TRIP-SKELETON:BEGIN-->';

/** 骨架区结束标记。 */
export const SKELETON_END_MARKER = '<!--TRIP-SKELETON:END-->';

/** 早期草案别名（仍被识别）。 */
export const LEGACY_DATA_START_MARKER = '<!--TRIP_DATA_START-->';
/** 早期草案别名（仍被识别）。 */
export const LEGACY_DATA_END_MARKER = '<!--TRIP_DATA_END-->';

/** 标记参数允许的字符集。 */
const MARKER_PARAM_VALUE = /^[A-Za-z0-9._:+/-]*$/;

/**
 * 解析标记注释里的 `key=value` 参数。
 * @param text 注释内容（不含 `<!--` 与 `-->`）
 */
export function parseMarkerParams(text: string): Record<string, string> {
  const params: Record<string, string> = {};
  for (const token of text.trim().split(/\s+/)) {
    if (!token) continue;
    const index = token.indexOf('=');
    if (index <= 0) continue;
    const key = token.slice(0, index);
    const value = token.slice(index + 1);
    if (!MARKER_PARAM_VALUE.test(value)) continue;
    params[key] = value;
  }
  return params;
}

/**
 * 轻量 JSON 修复（数据区标记语法 第 5 步）。
 * 只做三类**安全**修复：BOM / 整行注释 / 尾逗号。不做引号转义等高风险改写。
 */
export function repairJson(text: string): string {
  let out = text.replace(/^\uFEFF/, '').trim();
  out = out
    .split('\n')
    .map((line) => line.replace(/^\s*\/\/.*$/, ''))
    .join('\n');
  out = out.replace(/,(\s*[}\]])/g, '$1');
  return out.trim();
}

/** 从一段 HTML 中提取 `<script>` 标签。 */
function extractScripts(html: string): Array<{ attrs: string; content: string }> {
  const scripts: Array<{ attrs: string; content: string }> = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null = re.exec(html);
  while (match !== null) {
    scripts.push({ attrs: match[1] ?? '', content: match[2] ?? '' });
    match = re.exec(html);
  }
  return scripts;
}

/** 属性串里是否含某个属性。 */
function hasAttr(attrs: string, name: string): boolean {
  const re = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i');
  const match = re.exec(attrs);
  if (!match) return false;
  return (match[2] ?? match[3] ?? match[4] ?? '') !== '';
}

/** 取属性值。 */
function attrValue(attrs: string, name: string): string | null {
  const re = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i');
  const match = re.exec(attrs);
  if (!match) return null;
  return match[2] ?? match[3] ?? match[4] ?? null;
}

/** 数据区提取结果。 */
export interface DataRegionExtraction {
  /** 是否找到数据区（标记或 script）。 */
  found: boolean;
  /** 标记注释里的参数。 */
  markerParams: Record<string, string>;
  /** script 内的原始文本（未解析）。 */
  raw: string | null;
  /** 是否由标记定位（false 表示走了 script 回退）。 */
  viaMarker: boolean;
}

/**
 * 提取数据区。
 */
export function extractDataRegion(html: string): DataRegionExtraction {
  const scripts = extractScripts(html);

  // ① 标记定位
  const beginIndex = html.indexOf(DATA_BEGIN_PREFIX);
  if (beginIndex >= 0) {
    const commentEnd = html.indexOf('-->', beginIndex);
    if (commentEnd >= 0) {
      const params = parseMarkerParams(html.slice(beginIndex + DATA_BEGIN_PREFIX.length, commentEnd));
      const endIndex = html.indexOf(DATA_END_MARKER, commentEnd);
      const block = endIndex >= 0 ? html.slice(commentEnd + 3, endIndex) : html.slice(commentEnd + 3);
      const target =
        scripts.find(
          (script) =>
            hasAttr(script.attrs, 'id') &&
            attrValue(script.attrs, 'id') === DATA_SCRIPT_ID &&
            hasAttr(script.attrs, 'type') &&
            /application\/json/i.test(attrValue(script.attrs, 'type') ?? ''),
        ) ??
        scripts.find((script) => /application\/json/i.test(attrValue(script.attrs, 'type') ?? ''));
      return {
        found: true,
        markerParams: params,
        raw: target ? target.content : block,
        viaMarker: true,
      };
    }
  }

  // ② 早期草案别名
  const legacyBegin = html.indexOf(LEGACY_DATA_START_MARKER);
  if (legacyBegin >= 0) {
    const legacyEnd = html.indexOf(LEGACY_DATA_END_MARKER, legacyBegin);
    const block =
      legacyEnd >= 0
        ? html.slice(legacyBegin + LEGACY_DATA_START_MARKER.length, legacyEnd)
        : html.slice(legacyBegin + LEGACY_DATA_START_MARKER.length);
    const target = scripts.find(
      (script) =>
        hasAttr(script.attrs, 'id') && attrValue(script.attrs, 'id') === DATA_SCRIPT_ID,
    );
    return { found: true, markerParams: {}, raw: target ? target.content : block, viaMarker: true };
  }

  // ③ 回退 1：带 id 的 script
  const byId = scripts.find(
    (script) => hasAttr(script.attrs, 'id') && attrValue(script.attrs, 'id') === DATA_SCRIPT_ID,
  );
  if (byId) {
    return { found: true, markerParams: {}, raw: byId.content, viaMarker: false };
  }

  // ④ 回退 2：任意 application/json script（内容需能解析为含 trip / title 的对象）
  for (const script of scripts) {
    if (!/application\/json/i.test(attrValue(script.attrs, 'type') ?? '')) continue;
    try {
      const parsed = JSON.parse(repairJson(script.content)) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && ('trip' in parsed || 'title' in parsed)) {
        return { found: true, markerParams: {}, raw: script.content, viaMarker: false };
      }
    } catch {
      /* 忽略：继续找下一个 */
    }
  }

  return { found: false, markerParams: {}, raw: null, viaMarker: false };
}

/** 元信息区提取结果。 */
export interface MetaRegionExtraction {
  found: boolean;
  markerParams: Record<string, string>;
  raw: string | null;
}

/** 提取元信息区。 */
export function extractMetaRegion(html: string): MetaRegionExtraction {
  const beginIndex = html.indexOf(META_BEGIN_PREFIX);
  if (beginIndex >= 0) {
    const commentEnd = html.indexOf('-->', beginIndex);
    const params =
      commentEnd >= 0
        ? parseMarkerParams(html.slice(beginIndex + META_BEGIN_PREFIX.length, commentEnd))
        : {};
    const endIndex = html.indexOf(META_END_MARKER, commentEnd);
    const block = endIndex >= 0 ? html.slice(commentEnd + 3, endIndex) : html.slice(commentEnd + 3);
    const scripts = extractScripts(block);
    const target =
      scripts.find(
        (script) =>
          hasAttr(script.attrs, 'id') && attrValue(script.attrs, 'id') === META_SCRIPT_ID,
      ) ?? scripts[0];
    return { found: true, markerParams: params, raw: target ? target.content : null };
  }
  return { found: false, markerParams: {}, raw: null };
}

/**
 * 生成数据区 HTML 块。
 * @param payload 数据载荷（`{trip, phases}`）
 * @param params 标记参数（contract_version / renderer_version / fingerprint）
 */
export function buildDataRegionBlock(
  payload: unknown,
  params: Record<string, string> = {},
  indent = 2,
): string {
  const paramText = Object.entries(params)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
  const comment = paramText ? ` ${paramText}` : '';
  return [
    `${DATA_BEGIN_PREFIX}${comment}-->`,
    `<script type="application/json" id="${DATA_SCRIPT_ID}">`,
    // 必须过转义：payload 来自不可信输入（AI 生成 / 他人导入的行程），
    // 含 `</script>` 就能提前结束脚本块 → 存储型 XSS。
    safeJsonForScript(JSON.stringify(payload, null, indent)),
    `</script>`,
    DATA_END_MARKER,
  ].join('\n');
}

/**
 * 生成元信息区 HTML 块。
 */
export function buildMetaRegionBlock(payload: unknown, params: Record<string, string> = {}): string {
  const paramText = Object.entries(params)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
  const comment = paramText ? ` ${paramText}` : '';
  return [
    `${META_BEGIN_PREFIX}${comment}-->`,
    `<script type="application/json" id="${META_SCRIPT_ID}">`,
    // 同上：元信息区同样是 JSON-in-script，必须转义。
    safeJsonForScript(JSON.stringify(payload, null, 2)),
    `</script>`,
    META_END_MARKER,
  ].join('\n');
}
