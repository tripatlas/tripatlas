/**
 * MUI 主题（App 外壳专用）。
 * ---------------------------------------------------------------
 * 【红线】**不得硬编码任何颜色值** —— 全部取自 `@tripatlas/core/styles`
 * 的 `BASE_TOKENS` / `PROTECTED_TOKENS`（唯一真源）。
 * 同源渲染器（`@tripatlas/core/renderer`）用的是同一张令牌表，
 * 因此「App 外壳」与「行程内容」的配色天然一致，不会出现两套配色。
 */

import { createTheme, type Theme } from '@mui/material/styles';
import type {} from '@mui/x-date-pickers/themeAugmentation';
import { BASE_TOKENS, tokensToCss } from '@tripatlas/core/styles';

/**
 * 读取令牌值。
 *
 * @param name 令牌名（必须是 `BASE_TOKENS` 的键）
 * @returns 令牌值（字符串）
 */
export function token(name: keyof typeof BASE_TOKENS): string {
  return BASE_TOKENS[name];
}

/** 圆角（px 数值）。 */
export function tokenRadius(
  name: '--radius' | '--radius-sm' | '--radius-lg' | '--radius-xl' = '--radius',
): number {
  return Number.parseInt(BASE_TOKENS[name], 10) || 0;
}

/** 全局 CSS 变量块（注入 `<style id="ta-tokens">`，供 Tailwind 的 `var(--…)` 使用）。 */
export const TOKENS_CSS: string = tokensToCss();

/**
 * 幂等注入全局令牌样式（`<style id="ta-tokens">`）。
 * 共享应用根挂载时统一调用，宿主（Web / 移动端 / 视觉回归夹具）无需各自重复注入。
 */
export function ensureTokensInjected(): void {
  if (typeof document === 'undefined' || document.getElementById('ta-tokens')) return;
  const style = document.createElement('style');
  style.id = 'ta-tokens';
  style.textContent = TOKENS_CSS;
  (document.head ?? document.documentElement).appendChild(style);
}

/** 中文字体栈（与渲染器一致，保证同一台设备上的观感一致）。 */
export const FONT_FAMILY =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';

/** App 外壳主题。 */
export const appTheme: Theme = createTheme({
  palette: {
    mode: 'light',
    primary: { main: token('--accent'), contrastText: token('--card') },
    secondary: { main: token('--within'), contrastText: token('--card') },
    background: { default: token('--bg'), paper: token('--card') },
    text: { primary: token('--ink'), secondary: token('--sub') },
    divider: token('--line'),
    error: { main: token('--warn-ink'), contrastText: token('--card') },
    warning: { main: token('--city'), contrastText: token('--card') },
    info: { main: token('--air'), contrastText: token('--card') },
    success: { main: token('--road'), contrastText: token('--card') },
  },
  shape: { borderRadius: tokenRadius('--radius') },
  typography: {
    fontFamily: FONT_FAMILY,
    fontSize: 14,
    h1: { fontSize: '1.625rem', fontWeight: 750, letterSpacing: '-0.02em' },
    h2: { fontSize: '1.15rem', fontWeight: 720 },
    h3: { fontSize: '1rem', fontWeight: 700 },
    body1: { fontSize: '0.875rem' },
    body2: { fontSize: '0.8125rem' },
    button: { textTransform: 'none', fontWeight: 600, letterSpacing: 0 },
  },
  components: {
    MuiButton: {
      defaultProps: { disableElevation: true },
      styleOverrides: {
        root: {
          borderRadius: tokenRadius('--radius-sm'),
          paddingInline: 14,
          minHeight: 36,
          fontWeight: 600,
        },
        sizeSmall: { minHeight: 32, paddingInline: 11, fontSize: 13 },
        containedPrimary: {
          boxShadow: token('--shadow-sm'),
          '&:hover': { boxShadow: token('--shadow-md') },
        },
        outlined: { borderColor: token('--line-strong') },
      },
    },
    MuiPaper: {
      styleOverrides: { root: { backgroundImage: 'none' } },
    },
    MuiCard: {
      styleOverrides: {
        root: {
          border: `1px solid ${token('--line')}`,
          borderRadius: tokenRadius('--radius-lg'),
          boxShadow: token('--shadow-sm'),
        },
      },
    },
    MuiChip: {
      styleOverrides: {
        root: { borderRadius: 999, fontWeight: 600 },
        sizeSmall: { height: 22, fontSize: 11.5 },
        outlined: { borderColor: token('--line-strong') },
      },
    },
    MuiTextField: {
      defaultProps: { size: 'small' },
    },
    MuiOutlinedInput: {
      styleOverrides: {
        root: {
          borderRadius: tokenRadius('--radius-sm'),
          backgroundColor: token('--card'),
          '& fieldset': { borderColor: token('--line-strong') },
        },
      },
    },
    MuiSelect: {
      styleOverrides: {
        icon: {
          color: token('--accent'),
          fontSize: 24,
          right: 9,
          transition: 'transform 150ms ease, color 150ms ease',
          '&.Mui-disabled': { color: token('--muted') },
        },
      },
    },
    MuiMenu: {
      styleOverrides: {
        paper: {
          marginTop: 6,
          border: `1px solid ${token('--line')}`,
          borderRadius: tokenRadius('--radius-lg'),
          backgroundColor: token('--card'),
          boxShadow: token('--shadow-lg'),
          color: token('--ink'),
          overflow: 'hidden',
        },
        list: {
          paddingTop: 6,
          paddingBottom: 6,
        },
      },
    },
    MuiMenuItem: {
      styleOverrides: {
        root: {
          minHeight: 36,
          fontSize: 13.5,
          color: token('--body-ink'),
          '&:hover': { backgroundColor: token('--surface-2') },
          '&.Mui-focusVisible': { backgroundColor: token('--soft') },
          '&.Mui-selected': {
            backgroundColor: token('--soft'),
            color: token('--accent'),
            fontWeight: 600,
            '&:hover': { backgroundColor: token('--soft') },
            '&.Mui-focusVisible': { backgroundColor: token('--soft') },
          },
        },
      },
    },
    MuiListSubheader: {
      styleOverrides: {
        root: {
          backgroundColor: token('--card'),
          color: token('--sub'),
          fontSize: 11.5,
          fontWeight: 700,
          lineHeight: '32px',
        },
      },
    },
    MuiTableCell: {
      styleOverrides: {
        root: { borderColor: token('--line'), fontSize: 13 },
        head: {
          backgroundColor: token('--bg'),
          fontWeight: 700,
          color: token('--sub'),
          fontSize: 11.5,
          letterSpacing: '0.02em',
        },
      },
    },
    MuiTabs: {
      styleOverrides: {
        root: { minHeight: 42 },
        indicator: { height: 2.5, borderRadius: 2 },
      },
    },
    MuiTab: {
      styleOverrides: {
        root: {
          textTransform: 'none',
          fontWeight: 600,
          fontSize: 13.5,
          minHeight: 42,
          paddingInline: 12,
        },
      },
    },
    MuiTooltip: {
      styleOverrides: {
        tooltip: { fontSize: 12, borderRadius: tokenRadius('--radius-sm'), padding: '6px 9px' },
      },
    },
    MuiSnackbar: {
      defaultProps: { anchorOrigin: { vertical: 'bottom', horizontal: 'center' } },
    },
    MuiPickersPopper: {
      styleOverrides: {
        paper: {
          marginTop: 6,
          border: `1px solid ${token('--line')}`,
          borderRadius: tokenRadius('--radius-lg'),
          backgroundColor: token('--card'),
          boxShadow: token('--shadow-lg'),
          overflow: 'hidden',
        },
      },
    },
    MuiDateCalendar: {
      styleOverrides: {
        root: {
          color: token('--ink'),
        },
      },
    },
    MuiPickersCalendarHeader: {
      styleOverrides: {
        root: { padding: '8px 8px 2px', marginBottom: 2 },
        label: {
          fontSize: 14,
          fontWeight: 700,
          color: token('--ink'),
          letterSpacing: '-0.01em',
        },
      },
    },
    MuiPickersDay: {
      styleOverrides: {
        root: {
          borderRadius: tokenRadius('--radius'),
          fontSize: 13,
          fontWeight: 500,
          color: token('--body-ink'),
          '&:hover': { backgroundColor: token('--soft') },
          '&.MuiPickersDay-today:not(.Mui-selected)': {
            borderColor: token('--accent-line'),
            color: token('--accent'),
            fontWeight: 700,
            backgroundColor: 'transparent',
          },
          '&.Mui-selected': {
            color: token('--card'),
            backgroundColor: token('--accent'),
            fontWeight: 700,
            '&:hover': { backgroundColor: token('--accent') },
            '&:focus': { backgroundColor: token('--accent') },
          },
          '&.Mui-disabled': {
            color: token('--muted'),
            opacity: 0.5,
          },
        },
      },
    },
  },
});

export default appTheme;
