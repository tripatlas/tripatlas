import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SHELL_TOKENS } from '@tripatlas/core/styles';

const css = readFileSync(fileURLToPath(new URL('../src/local/styles.css', import.meta.url)), 'utf8');

describe('本地壳样式共享设计令牌', () => {
  it('不使用硬编码颜色，全部颜色来自共享 CSS 变量', () => {
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/\brgba?\s*\(/);
    expect(css).not.toMatch(/\bhsla?\s*\(/);
  });

  it('引用的 --ta-* 令牌全部在 core 共享令牌表中定义', () => {
    const used = new Set([...css.matchAll(/var\((--ta-[a-z0-9-]+)\)/g)].map((match) => match[1] ?? ''));
    expect(used.size).toBeGreaterThan(20);
    const defined = new Set(Object.keys(SHELL_TOKENS));
    const missing = [...used].filter((name) => !defined.has(name));
    expect(missing).toEqual([]);
  });

  it('样式表不再自行声明颜色令牌，令牌由本地壳根节点统一注入', () => {
    expect(css).not.toMatch(/--ta-[a-z0-9-]+\s*:/);
  });
});
