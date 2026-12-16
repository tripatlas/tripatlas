/**
 * 沙箱只读预览。
 * ---------------------------------------------------------------
 * 【红线 · 沙箱隔离】
 * - `sandbox=""`：**禁用全部能力**（含 `allow-scripts` / `allow-same-origin`）；
 * - CSP meta 双保险：`script-src 'none'; connect-src 'none'`；
 * - `referrerpolicy="no-referrer"`：防止 Referer 泄露；
 * - 用 `srcdoc`（字符串内容，无同源 blob 风险）；
 * - 沙箱内容**永不**进入分享页。
 *
 * 沙箱文档由共享包的 `buildSandboxPreview` 生成（**唯一实现**）。
 */

import { useMemo } from 'react';
import { buildSandboxPreview, SANDBOX_ATTRS } from '@tripatlas/shared/parser';

/** 沙箱预览属性。 */
export interface SandboxPreviewProps {
  /** 原始 HTML 全文。 */
  html: string;
  /** 提示（如「已剥离地图与票据引用」）。 */
  warnings?: readonly string[];
  /** 高度（px）。 */
  height?: number;
  /** 标题。 */
  title?: string;
}

/** 沙箱预览。 */
export function SandboxPreview({
  html,
  warnings = [],
  height = 420,
  title = '沙箱预览（脚本已禁用）',
}: SandboxPreviewProps): JSX.Element {
  const document = useMemo(() => buildSandboxPreview(html, [...warnings]), [html, warnings]);

  return (
    <div style={{ marginTop: 12 }} data-testid="sandbox-preview">
      <div className="ta-muted ta-small" style={{ marginBottom: 6 }}>
        {title} · 脚本已完全禁用，内容以静态方式呈现
      </div>
      <iframe
        title={title}
        sandbox={SANDBOX_ATTRS}
        referrerPolicy="no-referrer"
        srcDoc={document}
        style={{
          width: '100%',
          height,
          border: '1px solid var(--line)',
          borderRadius: 'var(--radius-sm)',
          background: 'var(--card)',
        }}
      />
    </div>
  );
}

export default SandboxPreview;
