/**
 * 结构级编辑：地点排序 / 增删 / 跨天移动。
 * ---------------------------------------------------------------
 * 全部是**不可变**纯函数：不改入参、不碰 DOM、不生成随机 id，
 * 因此 Web 端的拖拽、行内「+」、跨天移动都走这一份实现（R-1 同源）。
 *
 * 【口径】
 * - `places` 是**计划级地点字典**，被多天引用，所以「从某天移除」**不删字典**；
 * - 地点 key 由本模块确定性地分配（`p_<序号>`），保证同名地点可以重复添加；
 * - 所有越界 / 空名 / 未知枚举一律抛**中文** `Error`，绝不静默修正。
 */

import { isPlaceType } from '../constants/enums.js';
import type { Place, PlaceType, TripData } from '../types/index.js';
import { assertIndex, copyDay, requireDay, withDay } from './helpers.js';

/** 「往某天加地点」的入参。 */
export interface AddPlaceInput {
  /** 地点名称（去空白后不得为空）。 */
  name: string;
  /** 地点类型（缺省 `spot`）。 */
  type?: PlaceType;
}

/** 新地点 key 的候选序号正则（只认本模块分配过的 `p_<数字>`）。 */
const PLACE_KEY_PATTERN = /^p_(\d+)$/;

/**
 * 分配下一个地点 key。
 *
 * 规则：取现有 `p_<n>` 里的最大 `n` 再 +1（找不到就是 1），并跳过已被占用的 key。
 * 确定性分配（不用时间戳/随机数）意味着「同一份数据 + 同一次操作」永远得到同一个 key，
 * 便于测试与跨端对拍；同时因为序号单调递增，同名地点可以重复添加而互不覆盖。
 *
 * @param data 行程数据
 * @returns 未被占用的地点 key（形如 `p_3`）
 */
export function nextPlaceKey(data: TripData): string {
  const used = new Set(data.places.map((place) => place.key));
  let max = 0;
  for (const place of data.places) {
    const matched = PLACE_KEY_PATTERN.exec(place.key);
    if (!matched) continue;
    const value = Number(matched[1]);
    if (!Number.isInteger(value)) continue;
    if (value > max) max = value;
  }
  let candidate = max + 1;
  while (used.has(`p_${candidate}`)) candidate += 1;
  return `p_${candidate}`;
}

/**
 * 调换某天地点顺序。
 *
 * @param data 行程数据（**不被修改**）
 * @param dayNo 行程日
 * @param fromIndex 源位置（0 起）
 * @param toIndex 目标位置（0 起，落位后的最终下标）
 * @returns 新的 `TripData`
 * @throws 该天不存在、或索引越界
 */
export function movePlace(
  data: TripData,
  dayNo: number,
  fromIndex: number,
  toIndex: number,
): TripData {
  const day = requireDay(data, dayNo);
  const length = day.place_keys.length;
  assertIndex(fromIndex, '源位置', length);
  assertIndex(toIndex, '目标位置', length);
  // 原位放置 = 等价副本（仍然返回新对象，调用方不必自己判断）。
  if (fromIndex === toIndex) return copyDay(data, dayNo);

  const keys = [...day.place_keys];
  const moved = keys.splice(fromIndex, 1)[0];
  if (moved === undefined) throw new Error(`源位置越界：${fromIndex}`);
  keys.splice(toIndex, 0, moved);
  return withDay(data, dayNo, (current) => ({ ...current, place_keys: keys }));
}

/**
 * 往某天末尾追加一个地点（同时在地点字典里建记录）。
 *
 * @param data 行程数据（**不被修改**）
 * @param dayNo 行程日
 * @param input 名称 + 可选类型
 * @returns 新的 `TripData`
 * @throws 该天不存在、名称为空、或类型不在地点枚举内
 */
export function addPlaceToDay(data: TripData, dayNo: number, input: AddPlaceInput): TripData {
  requireDay(data, dayNo);
  const name = typeof input?.name === 'string' ? input.name.trim() : '';
  if (name === '') throw new Error('地点名称不能为空');

  const type = input.type ?? 'spot';
  if (!isPlaceType(type)) throw new Error(`未知的地点类型：${String(type)}`);

  const key = nextPlaceKey(data);
  const place: Place = { key, name, type };

  return {
    ...data,
    days: data.days.map((day) =>
      day.day_no === dayNo ? { ...day, place_keys: [...day.place_keys, key] } : day,
    ),
    places: [...data.places, place],
  };
}

/**
 * 从某天移除一个地点（**只解除该天的引用**，地点字典不动）。
 *
 * 【允许移除当天最后一个地点】「这天什么都不去」是合法编辑结果；
 * 渲染器对该天只会少一行看点，不会崩。
 *
 * @param data 行程数据（**不被修改**）
 * @param dayNo 行程日
 * @param placeKey 地点 key
 * @returns 新的 `TripData`
 * @throws 该天不存在，或该天没有这个地点
 */
export function removePlaceFromDay(data: TripData, dayNo: number, placeKey: string): TripData {
  const day = requireDay(data, dayNo);
  const index = day.place_keys.indexOf(placeKey);
  if (index < 0) throw new Error(`第 ${dayNo} 天没有地点：${placeKey}`);

  const keys = day.place_keys.filter((_key, position) => position !== index);
  return withDay(data, dayNo, (current) => ({ ...current, place_keys: keys }));
}

/**
 * 把一个地点从某天挪到另一天（源天移除、目标天**追加到末尾**）。
 *
 * 同天调用是 no-op（返回等价副本），**不会**顺手把它挪到末尾 ——
 * 同天内的排序是 `movePlace` 的职责，两件事混在一起会让拖拽行为不可预期。
 *
 * @param data 行程数据（**不被修改**）
 * @param fromDayNo 源行程日
 * @param placeKey 地点 key
 * @param toDayNo 目标行程日
 * @returns 新的 `TripData`
 * @throws 任一天不存在，或源天没有这个地点
 */
export function movePlaceToDay(
  data: TripData,
  fromDayNo: number,
  placeKey: string,
  toDayNo: number,
): TripData {
  const fromDay = requireDay(data, fromDayNo);
  requireDay(data, toDayNo);
  if (fromDay.place_keys.indexOf(placeKey) < 0) {
    throw new Error(`第 ${fromDayNo} 天没有地点：${placeKey}`);
  }
  if (fromDayNo === toDayNo) return copyDay(data, fromDayNo);

  return {
    ...data,
    days: data.days.map((day) => {
      if (day.day_no === fromDayNo) {
        return { ...day, place_keys: day.place_keys.filter((key) => key !== placeKey) };
      }
      if (day.day_no === toDayNo) {
        return { ...day, place_keys: [...day.place_keys, placeKey] };
      }
      return day;
    }),
  };
}
