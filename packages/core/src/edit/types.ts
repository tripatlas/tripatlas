/**
 * 地点编辑面板提交的字段补丁类型（UI 表单 → 行程语义操作）。
 * 只描述「用户改了哪些字段」；真正落到行程由 `trip/ops.ts` 完成。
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
  /** 景点看点（tips.note）；`undefined` 表示删除。 */
  tips_note?: string;
  /** 怎么到（tips.getting_there）；`undefined` 表示删除。 */
  getting_there?: string;
  /** 吃什么（tips.food）；`undefined` 表示删除。 */
  food?: string;
  /** 着装提示（tips.dress）；`undefined` 表示删除。 */
  dress?: string;
  /** 票务说明（ticket.note）；`undefined` 表示删除。 */
  ticket_note?: string;
}

/** 地点评分/判断补丁（值为 `undefined` 表示删除该可选字段）。 */
export interface RatingPatch {
  score?: string;
  verdict?: Verdict;
  duration?: string;
  platform?: string;
  ticket?: string;
  evidence?: string;
  /** 注意事项（rating.risk 编译入口径）。 */
  risk?: string;
}
