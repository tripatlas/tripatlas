/**
 * 空行程骨架：委托 core 契约构造，供共享页面统一调用。
 */
import { createEmptyTrip } from '@tripatlas/core/contract';
import type { TripData } from '@tripatlas/core/types';

/**
 * 构造一份空行程骨架。
 *
 * @param title 标题（模板预览用）
 */
export function buildEmptyTrip(title = '行程模板'): TripData {
  return createEmptyTrip(title);
}
