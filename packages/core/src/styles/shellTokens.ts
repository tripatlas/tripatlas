/**
 * 本地 UI 壳共享设计令牌（不依赖 React / MUI / DOM）。
 *
 * 与渲染器令牌表 `BASE_TOKENS` 同属 `@tripatlas/core/styles` 这一唯一来源；
 * 本地壳在根节点注入这些 CSS 变量，Web 主题与导出渲染器使用同一套基础配色。
 * 令牌名以 `--ta-` 为前缀，避免与渲染器骨架的 `:root` 令牌混用或覆盖。
 */

export const SHELL_TOKENS = {
  '--ta-ink': '#0f172a',
  '--ta-ink-soft': '#334155',
  '--ta-ink-muted': '#475569',
  '--ta-sub': '#64748b',
  '--ta-bg': '#f1f5f9',
  '--ta-surface': '#ffffff',
  '--ta-surface-2': '#f8fafc',
  '--ta-border': '#cbd5e1',
  '--ta-border-soft': '#e2e8f0',
  '--ta-accent': '#0f766e',
  '--ta-accent-soft': '#ccfbf1',
  '--ta-accent-ink': '#115e59',
  '--ta-accent-bright': '#14b8a6',
  '--ta-danger': '#b91c1c',
  '--ta-danger-bg': '#fef2f2',
  '--ta-danger-line': '#fecaca',
  '--ta-success': '#0f5132',
  '--ta-success-ink': '#047857',
  '--ta-success-bg': '#ecfdf5',
  '--ta-success-line': '#a7f3d0',
  '--ta-warning': '#b45309',
  '--ta-warning-ink': '#92400e',
  '--ta-warning-bg': '#fffbeb',
  '--ta-warning-line': '#fde68a',
  '--ta-radius-sm': '8px',
  '--ta-radius': '10px',
  '--ta-radius-lg': '12px',
  '--ta-shadow-card': '0 1px 2px rgba(15, 23, 42, 0.04)',
} as const;

export type ShellTokenName = keyof typeof SHELL_TOKENS;

export const SHELL_TOKEN_NAMES = Object.keys(SHELL_TOKENS) as readonly ShellTokenName[];

/** 序列化为 CSS 变量声明（不含 `:root` 包裹），顺序固定以保证测试与产物稳定。 */
export function shellTokensToDeclarations(): string {
  return SHELL_TOKEN_NAMES.map((name) => `${name}:${SHELL_TOKENS[name]}`).join(';');
}

/** 生成 `:root{...}` 令牌块，由本地壳根节点注入。 */
export function shellTokensCss(): string {
  return `:root{${shellTokensToDeclarations()}}`;
}
