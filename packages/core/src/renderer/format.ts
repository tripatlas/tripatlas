/**
 * 渲染器自包含辅助函数。
 * ---------------------------------------------------------------
 * 【重要约束】本文件中的函数会被**内联**进渲染器运行时脚本
 * （见 `../runtime.ts` 的 `Function.prototype.toString` 机制），
 * 因此它们必须**不引用任何模块级外部标识符**，否则浏览器端会 ReferenceError。
 *
 * 判定方式：函数体里只允许出现参数、局部变量、以及同文件内定义的函数。
 */

import { formatYuan } from '../money/index.js';
import { sanitizeHttpUrl } from '../format/index.js';

/**
 * HTML 转义。
 * @param value 原始文本
 * @returns 转义后的文本（可安全放进标签内容或属性值）
 */
export function escapeHtml(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export { formatYuan, sanitizeHttpUrl };
