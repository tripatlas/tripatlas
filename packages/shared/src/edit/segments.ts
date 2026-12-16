/**
 * 结构级编辑：交通方式切换。
 * ---------------------------------------------------------------
 * 交通段的 `mode` 同时决定地图线段配色与交通卡样式（受保护配色契约），
 * 所以只允许在 `SEGMENT_MODES` 这 5 个值里切换 —— **不接受自由文本**。
 */

import { isSegmentMode, SEGMENT_MODES } from '../constants/enums.js';
import type { SegmentMode, TripData } from '../types/index.js';
import { requireSegment } from './helpers.js';

/**
 * 切换某个交通段的交通方式。
 *
 * @param data 行程数据（**不被修改**）
 * @param segmentId 交通段 id
 * @param mode 目标交通方式
 * @returns 新的 `TripData`
 * @throws 交通段不存在，或方式不在枚举内
 */
export function setSegmentMode(data: TripData, segmentId: string, mode: SegmentMode): TripData {
  requireSegment(data, segmentId);
  if (!isSegmentMode(mode)) throw new Error(`未知的交通方式：${String(mode)}`);

  return {
    ...data,
    segments: data.segments.map((segment) =>
      segment.id === segmentId ? { ...segment, mode } : segment,
    ),
  };
}

/**
 * 取交通方式的「下一个」值（`air → road → city → walk → within → air`）。
 *
 * 顺序就是 `SEGMENT_MODES` 的声明顺序 —— 界面上「点一下方式标签循环切换」
 * 与常量表共用同一份顺序，不另写一套。
 *
 * @param mode 当前方式
 * @returns 下一个方式（未知值 / 缺省时从头开始）
 */
export function nextSegmentMode(mode: SegmentMode | string | undefined): SegmentMode {
  const found = SEGMENT_MODES.findIndex((item) => item === mode);
  if (found < 0) return SEGMENT_MODES[0] ?? 'air';
  return SEGMENT_MODES[(found + 1) % SEGMENT_MODES.length] ?? 'air';
}
