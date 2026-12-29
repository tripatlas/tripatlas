/**
 * 本地 UI 壳语义令牌（不依赖 React / MUI / DOM）。
 *
 * `BASE_TOKENS` 是唯一值来源：凡是与渲染器/在线主题语义重合的颜色、圆角与阴影，
 * 都从 `BASE_TOKENS` 派生，不再二次硬编码。仅把壳层独有的状态色
 * （危险、成功、强调亮色等）与以 `--ta-` 为前缀的语义别名保留在这里。
 * 令牌名以 `--ta-` 为前缀，避免与渲染器骨架的 `:root` 令牌混用或覆盖。
 */
import { BASE_TOKENS } from './tokens.js';

export const SHELL_TOKENS = {
  '--ta-ink': BASE_TOKENS['--ink'],
  '--ta-ink-soft': BASE_TOKENS['--body-ink'],
  '--ta-ink-muted': BASE_TOKENS['--sub'],
  '--ta-sub': BASE_TOKENS['--sub'],
  '--ta-bg': BASE_TOKENS['--bg'],
  '--ta-surface': BASE_TOKENS['--card'],
  '--ta-surface-2': BASE_TOKENS['--surface-2'],
  '--ta-border': BASE_TOKENS['--line-strong'],
  '--ta-border-soft': BASE_TOKENS['--line'],
  '--ta-accent': BASE_TOKENS['--accent'],
  '--ta-accent-soft': BASE_TOKENS['--soft'],
  '--ta-accent-ink': BASE_TOKENS['--accent'],
  '--ta-control-border': BASE_TOKENS['--sub'],
  '--ta-touch-size': '44px',
  '--ta-control-size': '36px',
  '--ta-compact-size': '32px',
  /* 壳层独有的状态与强调色 */
  '--ta-accent-bright': '#14b8a6',
  '--ta-danger': '#b91c1c',
  '--ta-danger-bg': '#fef2f2',
  '--ta-danger-line': '#fecaca',
  '--ta-success': '#0f5132',
  '--ta-success-ink': '#047857',
  '--ta-success-bg': '#ecfdf5',
  '--ta-success-line': '#a7f3d0',
  '--ta-info': '#1d4ed8',
  '--ta-warning': BASE_TOKENS['--warn-ink'],
  '--ta-warning-ink': BASE_TOKENS['--warn-ink'],
  '--ta-warning-bg': BASE_TOKENS['--warn'],
  '--ta-warning-line': '#fde68a',
  '--ta-radius-sm': BASE_TOKENS['--radius-sm'],
  '--ta-radius': BASE_TOKENS['--radius'],
  '--ta-radius-lg': BASE_TOKENS['--radius-lg'],
  '--ta-shadow-card': BASE_TOKENS['--shadow-sm'],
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
