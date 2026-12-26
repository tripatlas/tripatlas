import { describe, expect, it } from 'vitest';

import {
  BASE_TOKENS,
  STYLE_TOKEN_VALUE_MAX_LENGTH,
  renderTripHtml,
} from '../../src/index.js';
import { loadReferenceTrip } from '../helpers/fixture.js';
import {
  resolveTokens,
  sanitizeStyleTokenValue,
  tokensToDeclarations,
} from '../../src/styles/index.js';

describe('样式令牌覆盖值安全校验', () => {
  it('允许合法颜色、尺寸、阴影与 calc/var 函数值', () => {
    const values = [
      '#ff0000',
      'rgb(15 23 42 / 50%)',
      'rgba(15,23,42,.05)',
      'hsl(180 50% 40%)',
      'oklch(0.7 0.1 200 / 50%)',
      'color-mix(in srgb, #0f766e 72%, #1f2933)',
      '12px',
      'calc(100% - 12px)',
      'var(--radius-sm)',
      '0 1px 2px rgba(15,23,42,.05), 0 1px 3px rgba(15,23,42,.06)',
    ];
    for (const value of values) {
      expect(sanitizeStyleTokenValue(value), value).not.toBeNull();
    }
    expect(resolveTokens({ '--accent': ' #ff0000 ' })['--accent']).toBe('#ff0000');
    expect(resolveTokens({ '--radius': 'calc(10px + 2px)' })['--radius']).toBe('calc(10px + 2px)');
  });

  it('拒绝闭合 style、额外声明、危险函数、注释、反斜杠与超长值并回退默认值', () => {
    const dangerous = [
      '#fff</style><script>alert(1)</script>',
      'red;}</style><script>alert(1)</script>',
      '#fff; background:url(https://evil.example/x)',
      'url(https://evil.example/x)',
      'expression(alert(1))',
      'image-set("a.png" 1x)',
      '@import "x.css"',
      'red/* comment */',
      'red\\3c /style>',
      'rgb(1,2,3',
      'rgb(1,2,3))',
      'red\nbody{display:none}',
      'x'.repeat(STYLE_TOKEN_VALUE_MAX_LENGTH + 1),
      '',
      '   ',
      'red !important',
      '-moz-binding:url(x)',
      'behavior:url(x)',
    ];
    for (const value of dangerous) {
      expect(sanitizeStyleTokenValue(value), value).toBeNull();
    }
    const resolved = resolveTokens({ '--accent': dangerous[0]!, '--bg': 'red;', '--radius': '12px' });
    expect(resolved['--accent']).toBe(BASE_TOKENS['--accent']);
    expect(resolved['--bg']).toBe(BASE_TOKENS['--bg']);
    expect(resolved['--radius']).toBe('12px');
  });

  it('渲染进内联 <style> 时危险覆盖被丢弃，不会闭合 trip-tokens 样式块', () => {
    const html = renderTripHtml(loadReferenceTrip(), {
      styleTokens: {
        '--accent': 'red}</style><script>window.__pwned=1</script><style>',
        '--bg': 'url(https://evil.example/pixel)',
        '--ink': '#112233',
      },
    });
    expect(html).not.toContain('__pwned');
    expect(html).not.toContain('evil.example');
    expect(html).not.toContain('<script>window.__pwned');
    expect(html).toContain(`--accent:${BASE_TOKENS['--accent']}`);
    expect(html).toContain(`--bg:${BASE_TOKENS['--bg']}`);
    expect(html).toContain('--ink:#112233');
    const tokensCss = /<style id="trip-tokens">([\s\S]*?)<\/style>/.exec(html)?.[1] ?? '';
    expect(tokensCss).toContain('--ink:#112233');
    expect(tokensToDeclarations({ '--accent': '</style>' })).toContain(`--accent:${BASE_TOKENS['--accent']}`);
  });
});
