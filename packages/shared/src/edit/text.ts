/**
 * 文字级编辑：把「改一段正文」转给投影层的**同一份**实现。
 * ---------------------------------------------------------------
 * 为什么这里只做转调：`renderer/projection.ts` 已经把「`data-eid` → 字段」的
 * 映射与「可清空 / 不可清空」的规则写死了（唯一真源）。编辑层若再写一套
 * 比对面里的判断，就会出现「渲染器认为是备注、编辑器认为是标题」这类漂移。
 *
 * 因此本函数**不复制**任何判断，只把锚点编辑暴露在 `@tripatlas/shared/edit` 这一层。
 */

import { applyTextEdit as applyTextEditByEid } from '../renderer/projection.js';
import type { TripData } from '../types/index.js';

/**
 * 按锚点做文字级不可变编辑。
 *
 * 可编辑锚点：`day:<n>:title` / `day:<n>:slot:<key>` / `day:<n>:meal:<slot>` /
 * `day:<n>:note` / `day:<n>:spot:<key>`（地点名称）。
 * - 时段正文、餐食、备注**允许清空**；
 * - 当日标题、地点名称**不允许清空**。
 *
 * @param data 行程数据（**不被修改**）
 * @param eid 稳定锚点（`data-eid`）
 * @param text 新文本
 * @returns 新的 `TripData`
 * @throws 锚点非法 / 引用的实体不存在 / 对不可清空字段传空文本
 */
export function applyTextEdit(data: TripData, eid: string, text: string): TripData {
  return applyTextEditByEid(data, eid, text);
}
