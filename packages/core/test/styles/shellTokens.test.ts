import { describe, expect, it } from 'vitest';

import {
  BASE_TOKENS,
  SHELL_TOKENS,
  SHELL_TOKEN_NAMES,
  shellTokensCss,
  shellTokensToDeclarations,
} from '../../src/styles/index.js';

describe('本地壳共享设计令牌', () => {
  it('按固定顺序导出全部语义令牌', () => {
    expect(SHELL_TOKEN_NAMES).toContain('--ta-accent');
    expect(SHELL_TOKEN_NAMES).toContain('--ta-danger');
    expect(SHELL_TOKEN_NAMES).toContain('--ta-warning-bg');
    expect(SHELL_TOKEN_NAMES).toContain('--ta-radius');
    for (const name of SHELL_TOKEN_NAMES) {
      expect(SHELL_TOKENS[name]).toBeTruthy();
    }
  });

  it('与渲染器语义重合的颜色、圆角与阴影从 BASE_TOKENS 派生', () => {
    expect(SHELL_TOKENS['--ta-ink']).toBe(BASE_TOKENS['--ink']);
    expect(SHELL_TOKENS['--ta-ink-soft']).toBe(BASE_TOKENS['--body-ink']);
    expect(SHELL_TOKENS['--ta-bg']).toBe(BASE_TOKENS['--bg']);
    expect(SHELL_TOKENS['--ta-surface']).toBe(BASE_TOKENS['--card']);
    expect(SHELL_TOKENS['--ta-surface-2']).toBe(BASE_TOKENS['--surface-2']);
    expect(SHELL_TOKENS['--ta-border']).toBe(BASE_TOKENS['--line-strong']);
    expect(SHELL_TOKENS['--ta-border-soft']).toBe(BASE_TOKENS['--line']);
    expect(SHELL_TOKENS['--ta-accent']).toBe(BASE_TOKENS['--accent']);
    expect(SHELL_TOKENS['--ta-accent-soft']).toBe(BASE_TOKENS['--soft']);
    expect(SHELL_TOKENS['--ta-radius-sm']).toBe(BASE_TOKENS['--radius-sm']);
    expect(SHELL_TOKENS['--ta-radius']).toBe(BASE_TOKENS['--radius']);
    expect(SHELL_TOKENS['--ta-radius-lg']).toBe(BASE_TOKENS['--radius-lg']);
    expect(SHELL_TOKENS['--ta-shadow-card']).toBe(BASE_TOKENS['--shadow-sm']);
  });

  it('序列化为 :root CSS 变量块，不依赖 React 或 MUI', () => {
    const declarations = shellTokensToDeclarations();
    expect(declarations).toContain('--ta-accent:#0f766e');
    expect(declarations).toContain('--ta-danger:#b91c1c');
    expect(shellTokensCss()).toBe(`:root{${declarations}}`);
  });
});
