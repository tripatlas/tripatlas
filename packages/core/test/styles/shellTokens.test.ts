import { describe, expect, it } from 'vitest';

import {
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

  it('序列化为 :root CSS 变量块，不依赖 React 或 MUI', () => {
    const declarations = shellTokensToDeclarations();
    expect(declarations).toContain('--ta-accent:#0f766e');
    expect(declarations).toContain('--ta-danger:#b91c1c');
    expect(shellTokensCss()).toBe(`:root{${declarations}}`);
  });
});
