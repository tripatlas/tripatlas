/**
 * 渲染产物数据区的标记语法。
 * ---------------------------------------------------------------
 * ```html
 * <!--TRIP-DATA:BEGIN contract_version=2.0 renderer_version=1.5 fingerprint=sha256:…-->
 * <script type="application/json" id="trip-data">
 * { "trip": { …TripData… } }
 * </script>
 * <!--TRIP-DATA:END-->
 * ```
 */

import { safeJsonForScript } from './jsonScript.js';

/** 数据区起始标记前缀。 */
export const DATA_BEGIN_PREFIX = '<!--TRIP-DATA:BEGIN';

/** 数据区结束标记。 */
export const DATA_END_MARKER = '<!--TRIP-DATA:END-->';

/** 数据区 script id。 */
export const DATA_SCRIPT_ID = 'trip-data';

/**
 * 骨架区起始标记。
 *
 * 骨架指纹**只覆盖骨架区**：契约注释、令牌表等**非骨架内容**放在骨架区之外，
 * 因此「完整文档 / 片段」两者的指纹完全一致。
 */
export const SKELETON_BEGIN_MARKER = '<!--TRIP-SKELETON:BEGIN-->';

/** 骨架区结束标记。 */
export const SKELETON_END_MARKER = '<!--TRIP-SKELETON:END-->';

/**
 * 生成数据区 HTML 块。
 * @param payload 数据载荷（`{trip, phases}`）
 * @param params 标记参数（contract_version / renderer_version / fingerprint）
 */
export function buildDataRegionBlock(
  payload: unknown,
  params: Record<string, string> = {},
  indent = 2,
): string {
  const paramText = Object.entries(params)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
  const comment = paramText ? ` ${paramText}` : '';
  return [
    `${DATA_BEGIN_PREFIX}${comment}-->`,
    `<script type="application/json" id="${DATA_SCRIPT_ID}">`,
    // 必须过转义：payload 来自不可信输入（AI 生成 / 他人导入的行程），
    // 含 `</script>` 就能提前结束脚本块 → 存储型 XSS。
    safeJsonForScript(JSON.stringify(payload, null, indent)),
    `</script>`,
    DATA_END_MARKER,
  ].join('\n');
}
