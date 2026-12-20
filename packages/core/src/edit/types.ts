/**
 * 地点编辑面板提交的字段补丁类型（UI 表单 → Trip v1 语义操作）。
 * 只描述「用户改了哪些字段」；真正落到 Trip v1 由 `trip/ops.ts` 完成。
 */

import type { PlaceType, Verdict } from '../types/index.js';

/** 地点属性补丁（值为 `undefined` 表示删除该可选字段）。 */
export interface PlaceAttrsPatch {
  name?: string;
  type?: PlaceType;
  lat?: number;
  lng?: number;
  address?: string;
  open_note?: string;
}

/** 地点评分/判断补丁（值为 `undefined` 表示删除该可选字段）。 */
export interface RatingPatch {
  score?: string;
  verdict?: Verdict;
  duration?: string;
  platform?: string;
  ticket?: string;
  evidence?: string;
}
