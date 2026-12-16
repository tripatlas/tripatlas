/**
 * 沙箱只读预览（沙箱预览安全配置与「谁是真源」的硬性规定 1）。
 * ---------------------------------------------------------------
 * - `sandbox=""`：**禁用全部能力**（`allow-scripts` / `allow-same-origin` 等一律不生效）；
 * - CSP `script-src 'none'; connect-src 'none'`：即便 HTML 内含 `<script>` 也不执行；
 * - 沙箱内容**永不**进入分享页。
 */

/** iframe 的 sandbox 属性值（空字符串 = 禁用全部能力）。 */
export const SANDBOX_ATTRS = '';

/** 沙箱内联 CSP。 */
export const SANDBOX_CSP =
  "default-src 'none'; " +
  "script-src 'none'; style-src 'unsafe-inline'; " +
  "img-src data: blob: https:; font-src data:; " +
  "connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'";

/**
 * 生成沙箱预览文档（用于 `iframe srcdoc`）。
 *
 * @param html 原始 HTML 全文
 * @param warnings 预览提示（如"已剥离地图与票据引用"）
 */
export function buildSandboxPreview(html: string, warnings: string[] = []): string {
  const warningHtml = warnings
    .map((warning) => `<p class="warn">${warning}</p>`)
    .join('');
  return (
    '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">' +
    `<meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}">` +
    '<meta name="referrer" content="no-referrer">' +
    '<style>html,body{margin:0;font-family:-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}' +
    '.warn{font-size:12px;color:#9a3412;background:#fff7ed;padding:8px 12px;margin:0}</style>' +
    `</head><body>${warningHtml}${html}</body></html>`
  );
}

/**
 * 生成可直接放进 `<iframe>` 的标签（前端用）。
 */
export function buildSandboxFrame(html: string, warnings: string[] = []): string {
  return (
    `<iframe sandbox="${SANDBOX_ATTRS}" referrerpolicy="no-referrer" ` +
    `style="width:100%;height:100%;border:0" ` +
    `srcdoc="${buildSandboxPreview(html, warnings)
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')}"></iframe>`
  );
}
