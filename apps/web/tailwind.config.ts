import type { Config } from 'tailwindcss';

/**
 * Tailwind 配置。
 *
 * 【关键】`corePlugins.preflight = false`。
 * 同源渲染器（`@tripatlas/shared/renderer`）自持一份固定的 `renderer.css`，
 * App 内渲染与导出 HTML 必须逐像素一致；若启用第三方 reset（preflight），
 * 两者的盒模型 / 字号 / 列表样式会出现差异，破坏 PRD 4.5 的「同源」承诺。
 * 因此本项目**不引入任何全局 reset**，只使用 Tailwind 的 utility 类。
 */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  corePlugins: {
    preflight: false,
  },
  theme: {
    extend: {
      colors: {
        trip: {
          ink: 'var(--ink)',
          sub: 'var(--sub)',
          muted: 'var(--muted)',
          body: 'var(--body-ink)',
          accent: 'var(--accent)',
          soft: 'var(--soft)',
          warn: 'var(--warn)',
          warnink: 'var(--warn-ink)',
          line: 'var(--line)',
          card: 'var(--card)',
          bg: 'var(--bg)',
        },
      },
      fontFamily: {
        sans: [
          '-apple-system',
          'BlinkMacSystemFont',
          '"Segoe UI"',
          '"PingFang SC"',
          '"Hiragino Sans GB"',
          '"Microsoft YaHei"',
          'sans-serif',
        ],
      },
    },
  },
  plugins: [],
} satisfies Config;
