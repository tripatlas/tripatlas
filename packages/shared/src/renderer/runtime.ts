/**
 * 运行时脚本（**构建期已生成，运行期只做一次上下文替换**）。
 * ---------------------------------------------------------------
 * 对外接口是 `buildRuntimeScript(ctx) -> string`，实现是上下文替换：
 * 脚本模板是 `runtimeScript.generated.ts` 里的一个**字符串常量**，
 * 由 `scripts/gen-runtime-script.mjs` 在构建期从 `runtimeProgram.ts` 生成。
 * 不能用 `Function.prototype.toString` 在运行期拼函数源码：压缩后标识符会被改名，
 * 运行时内联必然 `ReferenceError`。字符串常量不受压缩器影响，
 * 因此 dev / 生产构建 / 导出 HTML 三条路径行为一致。
 */

import { safeJsonForScript } from '../contract/jsonScript.js';
import type { RenderContext } from './context.js';
import { RUNTIME_CTX_PLACEHOLDER } from './runtimeCtx.js';
import { RUNTIME_SCRIPT_TEMPLATE } from './runtimeScript.generated.js';

/**
 * 生成运行时脚本（把上下文注入模板）。
 *
 * @param ctx 渲染上下文（以 JSON 注入浏览器端）
 * @returns 完整运行时脚本
 */
export function buildRuntimeScript(ctx: RenderContext): string {
  // `safeJsonForScript` 把 `<` 转成 `\u003c`：上下文里的标签文案若含
  // `</script`，否则会提前截断脚本块（同数据区的 XSS 口径）。
  const json = safeJsonForScript(JSON.stringify(ctx));
  // 用函数式替换：JSON 里的 `$&` / `$1` 不会被当成替换模式。
  return RUNTIME_SCRIPT_TEMPLATE.replace(RUNTIME_CTX_PLACEHOLDER, () => json);
}
