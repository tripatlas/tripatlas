/**
 * 行程就地编辑的**纯函数层**（`@tripatlas/core/edit`）。
 * ---------------------------------------------------------------
 * 【为什么单独一个子路径】R-2 要求 `TripData` 结构不变，编辑只能是
 * 「`TripData → TripData` 的不可变变换」。把这类变换收在共享包里，
 * Web、App、导出页就都能用同一套规则改行程，不会再各写一份。
 *
 * 【本层三不】
 * - 不碰 `window` / `document`（零 DOM，Node 里可直接单测）；
 * - 不 import 任何框架（React / MUI 一律不许）；
 * - 不改入参（所有函数返回**新对象**；原对象深比较永远不变）。
 *
 * 【错误口径】入参校验失败一律抛**中文** `Error`（直接可展示，不用再翻译一层）。
 *
 * 文字级编辑**不在此重新实现**：`applyTextEdit` 直接转调
 * `renderer/projection.ts`（`data-eid` ↔ 字段映射的唯一真源）。
 */

import { requireDay } from './helpers.js';
import type { ItineraryDay, TripData } from '../types/index.js';

export { applyTextEdit } from './text.js';
export {
  addPlaceToDay,
  movePlace,
  movePlaceToDay,
  nextPlaceKey,
  removePlaceFromDay,
  type AddPlaceInput,
} from './places.js';
export { nextSegmentMode, setSegmentMode } from './segments.js';
export {
  updatePlaceAttrs,
  updateRating,
  type PlaceAttrsPatch,
  type RatingPatch,
} from './attrs.js';
export {
  diffTrips,
  summarizeTripDiff,
  type DayDiff,
  type DiffLine,
  type DiffLineKind,
  type DiffTarget,
  type DiffTargets,
  type TripDiff,
  type TripDiffSection,
} from './diff.js';

/**
 * 取某一天的编辑视图（结构级）—— 只读、无副作用。
 *
 * 界面层需要「这天现在有哪些地点、顺序如何」时用它，避免在 Web 端
 * 各写一份 `data.days.find(...)`（取不到时的报错文案也会漂移）。
 *
 * @param data 行程数据
 * @param dayNo 行程日
 * @returns 该行程日（原对象，只读使用）
 * @throws 该天不存在
 */
export function dayOf(data: TripData, dayNo: number): ItineraryDay {
  return requireDay(data, dayNo);
}
