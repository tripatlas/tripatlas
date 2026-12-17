import { describe, expect, it } from 'vitest';
import { scopeCss } from '../../src/host/index.js';

const SCOPE = '.trip-render-host';

describe('scopeCss', () => {
  it('条件规则前有注释时仍按 @media 处理，不整块加选择器前缀', () => {
    const out = scopeCss('/* 手机断点 */ @media (max-width:768px){.a{color:red}}', SCOPE);
    expect(out).toContain('@media (max-width:768px)');
    expect(out).not.toContain(`${SCOPE} @media`);
    expect(out).toContain(`${SCOPE} .a{color:red}`);
  });

  it('普通规则前的注释保留在规则之外', () => {
    const out = scopeCss('/* 说明 */ .a{color:red}', SCOPE);
    expect(out).toBe(`/* 说明 */ ${SCOPE} .a{color:red}`);
  });

  it('html/body 选择器替换为作用域本身，多条选择器分别加前缀', () => {
    expect(scopeCss('html,body{margin:0}.a,.b{x:1}', SCOPE)).toBe(
      `${SCOPE},${SCOPE}{margin:0}${SCOPE} .a,${SCOPE} .b{x:1}`,
    );
  });
});
