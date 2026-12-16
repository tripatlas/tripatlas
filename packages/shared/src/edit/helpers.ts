/**
 * 就地编辑的**内部**结构工具（不对外导出）。
 * ---------------------------------------------------------------
 * 只做三件事：
 * 1. 按 `day_no` / `place.key` / `segment.id` 取到实体，取不到抛**中文** `Error`；
 * 2. 位置索引校验（越界抛错，绝不静默裁剪）；
 * 3. 不可变地替换某一天（`days` 数组重建、其余元素原样引用）。
 *
 * 【约束】零 DOM、零框架、零随机 —— 同一份输入永远得到同一份输出，
 * 因此 `TripData` 的编辑结果可以在 Web / App / 导出页之间逐字对拍。
 */

import type { ItineraryDay, Place, Segment, TripData } from '../types/index.js';

/**
 * 取某一天，取不到抛错。
 *
 * @param data 行程数据
 * @param dayNo 行程日（1 起）
 * @returns 该行程日（原对象，**不复制**）
 * @throws 该天不存在
 */
export function requireDay(data: TripData, dayNo: number): ItineraryDay {
  if (!Number.isInteger(dayNo) || dayNo < 1) {
    throw new Error(`行程日必须是大于 0 的整数：${String(dayNo)}`);
  }
  const day = data.days.find((item) => item.day_no === dayNo);
  if (!day) throw new Error(`找不到第 ${dayNo} 天`);
  return day;
}

/**
 * 取某个地点，取不到抛错。
 *
 * @param data 行程数据
 * @param placeKey 地点 key
 * @returns 该地点（原对象，**不复制**）
 * @throws 地点不存在
 */
export function requirePlace(data: TripData, placeKey: string): Place {
  const place = data.places.find((item) => item.key === placeKey);
  if (!place) throw new Error(`找不到地点：${placeKey}`);
  return place;
}

/**
 * 取某个交通段，取不到抛错。
 *
 * @param data 行程数据
 * @param segmentId 交通段 id
 * @returns 该交通段（原对象，**不复制**）
 * @throws 交通段不存在
 */
export function requireSegment(data: TripData, segmentId: string): Segment {
  const segment = data.segments.find((item) => item.id === segmentId);
  if (!segment) throw new Error(`找不到交通段：${segmentId}`);
  return segment;
}

/**
 * 校验「第几个位置」索引合法。
 *
 * @param value 待校验索引
 * @param label 中文标签（用于报错文案）
 * @param length 目标数组长度
 * @throws 索引非整数，或不在 `[0, length-1]`
 */
export function assertIndex(value: number, label: string, length: number): void {
  if (!Number.isInteger(value) || value < 0 || value >= length) {
    throw new Error(`${label}越界：${String(value)}（当天共 ${length} 个地点）`);
  }
}

/**
 * 不可变地替换某一天。
 *
 * 只重建 `days` 数组与目标那一天，其它行程日**保持原引用**（React 侧 diff 成本最低）。
 *
 * @param data 行程数据
 * @param dayNo 行程日
 * @param update 由原行程日算出新行程日的纯函数
 * @returns 新的 `TripData`
 */
export function withDay(
  data: TripData,
  dayNo: number,
  update: (day: ItineraryDay) => ItineraryDay,
): TripData {
  return {
    ...data,
    days: data.days.map((day) => (day.day_no === dayNo ? update(day) : day)),
  };
}

/**
 * 返回「等价副本」：目标那一天连同 `place_keys` 数组都复制一份，内容不变。
 *
 * 用于「同位置移动 / 同天移动」这类 no-op —— 调用方永远拿到新对象，
 * 避免它拿到入参后误以为「没变化」而跳过重渲染。
 *
 * @param data 行程数据
 * @param dayNo 需要复制的行程日
 * @returns 新的 `TripData`（内容与入参等价）
 */
export function copyDay(data: TripData, dayNo: number): TripData {
  return withDay(data, dayNo, (day) => ({ ...day, place_keys: [...day.place_keys] }));
}
