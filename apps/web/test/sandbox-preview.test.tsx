/**
 * 沙箱预览测试。
 * ---------------------------------------------------------------
 * - `sandbox=""`：**禁用全部能力**（含 allow-scripts / allow-same-origin）；
 * - CSP meta 双保险：`script-src 'none'; connect-src 'none'`；
 * - `referrerpolicy="no-referrer"`；
 * - 用 `srcdoc`（字符串内容，无同源 blob 风险）。
 */

import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { SANDBOX_ATTRS, SANDBOX_CSP } from '@tripatlas/shared/parser';
import { SandboxPreview } from '../src/components/SandboxPreview';



describe('SandboxPreview', () => {
  it('iframe 的 sandbox 属性为空字符串（禁用全部权限）', () => {
    expect(SANDBOX_ATTRS).toBe('');
    const { container } = render(<SandboxPreview html="<p>hello</p>" />);
    const iframe = container.querySelector('iframe');
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute('sandbox')).toBe('');
    expect(iframe?.getAttribute('sandbox')).not.toContain('allow-scripts');
    expect(iframe?.getAttribute('sandbox')).not.toContain('allow-same-origin');
  });

  it('iframe 使用 srcdoc 且带 no-referrer', () => {
    const { container } = render(<SandboxPreview html="<p>hello</p>" />);
    const iframe = container.querySelector('iframe');
    expect(iframe?.getAttribute('srcdoc')).toContain('hello');
    expect(iframe?.getAttribute('referrerpolicy')).toBe('no-referrer');
  });

  it('沙箱文档内含禁脚本的 CSP meta', () => {
    const { container } = render(<SandboxPreview html="<p>hello</p>" />);
    const doc = container.querySelector('iframe')?.getAttribute('srcdoc') ?? '';
    expect(doc).toContain('Content-Security-Policy');
    expect(doc).toContain("script-src 'none'");
    expect(doc).toContain("connect-src 'none'");
    expect(doc).toContain("default-src 'none'");
    expect(SANDBOX_CSP).toContain("script-src 'none'");
  });

  it('警告文案被注入沙箱文档', () => {
    const { container } = render(
      <SandboxPreview html="<p>hello</p>" warnings={['已剥离地图与票据引用']} />,
    );
    const doc = container.querySelector('iframe')?.getAttribute('srcdoc') ?? '';
    expect(doc).toContain('已剥离地图与票据引用');
  });
});
