/**
 * 样式令牌（「模板」的角色定义 L3 层）—— **唯一** 样式令牌源。
 * ---------------------------------------------------------------
 * - 受保护配色（配色契约）：App 内渲染与分享页 **必须完全一致**；
 * - L3 是 **AI 唯一被允许修改的样式层**：只允许覆盖"值"，不允许新增/删除变量名；
 * - 令牌名一旦变更即属于 L2 骨架变更，需要提升 renderer_version。
 *
 * 变量名清单同时充当**骨架指纹**的组成部分之一（见 `../contract/fingerprint.ts`），
 * 因此这里新增/删除变量名会直接改变指纹 —— 这正是我们希望的"改骨架即被发现"。
 */

/**
 * 受保护配色契约（交通段 Segment）。
 * 取自参考样例的视觉资产，App 与分享页 必须一致。
 */
export const PROTECTED_TOKENS = {
  '--air': '#2563eb',
  '--road': '#0f766e',
  '--city': '#b45309',
  '--walk': '#64748b',
  '--within': '#7c3aed',
  '--accent': '#0f766e',
  '--soft': '#e8f3f1',
  '--warn': '#fff7ed',
} as const;

/**
 * 完整默认令牌表。
 * 受保护配色 + 背景 / 文字 / 描边 / 圆角等中性令牌。
 */
export const BASE_TOKENS = {
  /* 受保护配色契约 */
  ...PROTECTED_TOKENS,
  /* 背景 */
  '--bg': '#f1f5f9',
  '--card': '#ffffff',
  '--surface-2': '#f8fafc',
  /* 文字 */
  '--ink': '#1f2933',
  '--sub': '#64748b',
  '--muted': '#94a3b8',
  '--body-ink': '#334155',
  '--warn-ink': '#9a3412',
  /* 描边 */
  '--line': '#e2e8f0',
  '--line-strong': '#cfd8e3',
  '--accent-line': '#99c2bd',
  '--soft-line': '#cfe9e5',
  /* 形状与尺寸 */
  '--radius': '11px',
  '--radius-sm': '7px',
  '--radius-lg': '16px',
  '--radius-xl': '20px',
  '--side-width': '500px',
  '--side-width-collapsed': '46px',
  /* 阴影（三档：卡片静止 / 悬浮 / 浮层） */
  '--shadow-sm': '0 1px 2px rgba(15,23,42,.05),0 1px 3px rgba(15,23,42,.06)',
  '--shadow-md': '0 4px 10px rgba(15,23,42,.07),0 2px 4px rgba(15,23,42,.05)',
  '--shadow-lg': '0 16px 40px rgba(15,23,42,.14),0 4px 12px rgba(15,23,42,.08)',
} as const;

/** 令牌名联合类型。 */
export type StyleTokenName = keyof typeof BASE_TOKENS;

/** 全部令牌名（有序，与 `BASE_TOKENS` 的书写顺序一致）。 */
export const STYLE_TOKEN_NAMES = Object.keys(BASE_TOKENS) as readonly StyleTokenName[];

/** 运行时覆盖表：只允许覆盖既有令牌的值。 */
export type StyleTokenOverrides = Partial<Record<StyleTokenName, string>>;

/** 任意 CSS 变量名 → 值的映射（用于承载解析出来的未知覆盖）。 */
export type StyleTokenMap = Record<string, string>;

/** 令牌名是否合法（存在于默认令牌表中）。 */
export function isStyleTokenName(name: string): name is StyleTokenName {
  return Object.prototype.hasOwnProperty.call(BASE_TOKENS, name);
}

/** 令牌值最大长度（字符），防止超长内容撑大内联 `<style>` 或绕过检查。 */
export const STYLE_TOKEN_VALUE_MAX_LENGTH = 200;

const SAFE_STYLE_VALUE_CHARS = /^[A-Za-z0-9#%.,()+\-*/ ]+$/;
const SAFE_CSS_FUNCTIONS = new Set([
  'rgb',
  'rgba',
  'hsl',
  'hsla',
  'hwb',
  'lab',
  'lch',
  'oklab',
  'oklch',
  'color',
  'color-mix',
  'calc',
  'min',
  'max',
  'clamp',
  'var',
  'linear-gradient',
  'radial-gradient',
  'conic-gradient',
  'repeating-linear-gradient',
  'repeating-radial-gradient',
  'repeating-conic-gradient',
]);
const FUNCTION_CALL = /([A-Za-z-]+)\s*\(/g;

/**
 * 校验并规范化单个令牌覆盖值；不合法时返回 `null`（调用方回退默认值）。
 *
 * 安全约束：仅允许颜色/尺寸/阴影所需的字符白名单与函数白名单，拒绝 `<`/`>`、
 * 分号、大括号、注释、反斜杠、引号、控制字符与超长值，避免在 `<style>` 内
 * 闭合标签、注入新声明或借助 `url()`/`expression()` 引入外部资源。
 */
export function sanitizeStyleTokenValue(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  if (normalized === '' || normalized.length > STYLE_TOKEN_VALUE_MAX_LENGTH) return null;
  if (!SAFE_STYLE_VALUE_CHARS.test(normalized)) return null;
  if (/\/\*|\*\//.test(normalized)) return null;
  if (/(?:-moz-binding|behavior)/i.test(normalized)) return null;

  let depth = 0;
  for (const char of normalized) {
    if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth < 0) return null;
    }
  }
  if (depth !== 0) return null;

  for (const match of normalized.matchAll(FUNCTION_CALL)) {
    if (!SAFE_CSS_FUNCTIONS.has((match[1] ?? '').toLowerCase())) return null;
  }
  return normalized;
}

/**
 * 解析最终生效的令牌表。
 *
 * 规则：
 * 1. 以 `BASE_TOKENS` 为基底；
 * 2. 应用 `overrides` 中的**合法令牌名**（未知变量名被忽略，避免 AI 注入任意 CSS）；
 * 3. 覆盖值必须通过 CSS 白名单/长度校验，非法值被忽略并回退默认值；
 * 4. 受保护令牌允许覆盖"值"（L3 允许 AI 调色），但不允许被删除。
 */
export function resolveTokens(overrides?: StyleTokenMap): StyleTokenMap {
  const resolved: StyleTokenMap = { ...BASE_TOKENS };
  if (!overrides) return resolved;
  for (const [name, value] of Object.entries(overrides)) {
    if (!isStyleTokenName(name)) continue;
    const safeValue = sanitizeStyleTokenValue(value);
    if (safeValue === null) continue;
    resolved[name] = safeValue;
  }
  return resolved;
}

/**
 * 把令牌表序列化为 CSS 变量声明块（不含 `:root` 包裹）。
 * 输出顺序固定为 `BASE_TOKENS` 的书写顺序，保证渲染结果确定性。
 */
export function tokensToDeclarations(overrides?: StyleTokenMap): string {
  const resolved = resolveTokens(overrides);
  return STYLE_TOKEN_NAMES.map((name) => `${name}:${resolved[name] ?? ''}`).join(';');
}

/**
 * 生成 `:root{...}` 令牌表（可直接内联进 `<style>`）。
 */
export function tokensToCss(overrides?: StyleTokenMap): string {
  return `:root{${tokensToDeclarations(overrides)}}`;
}
