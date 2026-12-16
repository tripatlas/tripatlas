/**
 * CSS 作用域隔离器（**纯函数，唯一实现**）。
 * ---------------------------------------------------------------
 * 【为什么需要】
 * 同源渲染器（`@tripatlas/shared/renderer`）自持一份固定的 CSS，
 * 其中包含 `table` / `th` / `td` / `.panel` / `.tab` / `.chip` 等**通用选择器**。
 * 若把这份 CSS 原样注入宿主页面，会污染宿主样式
 * （例如 `table{width:100%;table-layout:fixed;font-size:10.5px}` 会毁掉所有 MUI 表格）。
 *
 * 【做法】
 * 把渲染器 CSS 的每一条选择器加上宿主作用域前缀（如 `.trip-render-host`），
 * **规则内容一字不改**，因此渲染结果与导出的 HTML 逐像素一致，
 * 同时渲染器样式不会泄漏到 App 外壳。
 *
 * `html` / `body` 会被替换为作用域选择器本身（而不是被前缀），
 * 否则 `body{font-size:13px}` 这类规则会污染整个应用。
 *
 * 【为什么在共享包】这是**纯字符串处理**，Web 与 App 曾各存一份逐字相同的副本；
 * 一旦两端的选择器处理规则不一致，同一份行程在两个宿主里的样式就会分叉。
 * 注意：这里只有字符串处理，**不碰 DOM** —— DOM 操作留在各端宿主。
 */

/** 找到与 `open` 处 `{` 匹配的 `}` 的下标。 */
function findMatchingBrace(css: string, open: number): number {
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    const ch = css[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return css.length - 1;
}

/** 按顶层逗号切分选择器列表（忽略括号内的逗号）。 */
function splitSelectorList(prelude: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of prelude) {
    if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth -= 1;
    if (ch === ',' && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

/** 给单条选择器加作用域。 */
function scopeSelector(selector: string, scope: string): string {
  let s = selector.trim();
  if (!s) return scope;
  // `html` / `body` 开头 → 替换为作用域本身（不重复加前缀）
  s = s.replace(/^(html|body)(?![a-zA-Z0-9_-])/, scope);
  if (s.startsWith(scope)) return s;
  return `${scope} ${s}`;
}

/**
 * 给一段 CSS 加上作用域。
 *
 * @param css 原始 CSS
 * @param scope 作用域选择器（如 `.trip-render-host`）
 */
export function scopeCss(css: string, scope: string): string {
  let out = '';
  let index = 0;
  while (index < css.length) {
    const braceIndex = css.indexOf('{', index);
    if (braceIndex === -1) {
      out += css.slice(index);
      break;
    }
    const prelude = css.slice(index, braceIndex);
    const end = findMatchingBrace(css, braceIndex);
    const body = css.slice(braceIndex + 1, end);
    // 注释放到规则前，不能跟着选择器一起判断：否则 `/* 注释 */ @media` 会被当成普通选择器加前缀，
    // 整块条件规则随之失效。
    const leading = /^\s*(?:\/\*[\s\S]*?\*\/\s*)*/.exec(prelude)?.[0] ?? '';
    const selector = prelude.slice(leading.length);
    const trimmed = selector.trim();

    out += leading;
    if (trimmed.startsWith('@media') || trimmed.startsWith('@supports')) {
      // 条件规则 → 递归处理内部
      out += `${selector.trimStart()}{${scopeCss(body, scope)}}`;
    } else if (trimmed.startsWith('@')) {
      // @keyframes / @font-face / @page 等 → 原样保留
      out += `${selector.trimStart()}{${body}}`;
    } else {
      const scoped = splitSelectorList(selector)
        .map((part) => scopeSelector(part, scope))
        .join(',');
      out += `${scoped}{${body}}`;
    }
    index = end + 1;
  }
  return out;
}
