/**
 * 规范化 JSON 与源码规范化（骨架 Manifest 与指纹算法）。
 * ---------------------------------------------------------------
 * - `canonicalJson`：对象键按 Unicode 升序、剔除 `undefined`、数组保序、数字用最短表示。
 * 同一份语义数据，无论字段书写顺序如何，序列化结果**逐字节相同** —— 这是指纹可复算的前提。
 * - `normalizeSource`：去 BOM、CRLF→LF、去行尾空白、去整行注释（不改动字符串字面量内部）。
 */

/**
 * 规范化 JSON 序列化。
 * @param value 任意值
 * @returns 规范化后的 JSON 文本
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

/** 递归规范化（内部实现）。 */
function canonicalize(value: unknown): unknown {
  if (value === null) return null;
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  if (typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      const item = source[key];
      if (item === undefined) continue;
      result[key] = canonicalize(item);
    }
    return result;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;
  return value;
}

/**
 * 源码规范化（用于 CSS / JS / 外壳 HTML 的哈希）。
 *
 * 规则：
 * 1. 去 UTF-8 BOM；
 * 2. CRLF / CR → LF；
 * 3. 去每行行尾空白；
 * 4. 去**整行**注释（以 `//` 或 `/*` 开头的行；不处理行尾注释，避免误伤字符串）。
 */
export function normalizeSource(text: string): string {
  return text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => {
      const trimmed = line.replace(/[ \t]+$/, '');
      const withoutComment = trimmed.replace(/^\s*\/\/.*$/, '').replace(/^\s*\/\*.*$/, '');
      return withoutComment;
    })
    .join('\n')
    .trim();
}

/**
 * 外壳 HTML 的空白规范化：标签之间空白折叠为单空格（骨架 Manifest 与指纹算法 `shell_hash` 规则）。
 */
export function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}
