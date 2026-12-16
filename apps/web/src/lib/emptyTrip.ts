/**
 * 空行程骨架（页面兼容入口）。
 *
 * 结构与契约版本由共享包唯一维护；这里只保留页面既有的调用签名。
 */
import { createEmptyTrip } from '@tripatlas/shared/contract';
import type { TripData } from '@tripatlas/shared/types';

/**
 * 构造一份空行程骨架。
 *
 * @param title 标题（模板预览用）
 */
export function buildEmptyTrip(title = '行程模板'): TripData {
  return createEmptyTrip(title);
}
