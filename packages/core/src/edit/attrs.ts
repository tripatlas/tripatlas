/**
 * 属性级编辑：地点属性与口碑取舍。
 * ---------------------------------------------------------------
 * 两条统一规则（两个函数一致，不得只做一边）：
 * 1. **`undefined` = 删除该字段**：patch 里出现 key 且值为 `undefined` 时把字段删掉，
 * key 完全没出现则保持原值 —— 「没提到」与「要清空」是两件事；
 * 2. **必填字段不可清空**：`name` / `type` 被显式删除或传空字符串时抛错。
 *
 * 校验全部在共享包做（唯一实现），Web 端与 App 端不允许各写一遍。
 */

import { isPlaceType, isVerdict } from '../constants/enums.js';
import type { Place, PlaceRating, PlaceType, TripData, Verdict } from '../types/index.js';
import { requirePlace } from './helpers.js';

/** 地点属性补丁（只带要改的字段；值为 `undefined` 表示删除该字段）。 */
export interface PlaceAttrsPatch {
  /** 名称（不可清空）。 */
  name?: string;
  /** 地点类型（不可删除）。 */
  type?: PlaceType;
  /** 纬度（GCJ-02，`[-90, 90]`）。 */
  lat?: number;
  /** 经度（GCJ-02，`[-180, 180]`）。 */
  lng?: number;
  /** 文字地址。 */
  address?: string;
  /** 营业时间说明。 */
  open_note?: string;
}

/** 口碑补丁（只带要改的字段；值为 `undefined` 表示删除该字段）。 */
export interface RatingPatch {
  /** 评分区间（如 "4.5–5.0"）。 */
  score?: string;
  /** 取舍判断（三值枚举）。 */
  verdict?: Verdict;
  /** 建议时长。 */
  duration?: string;
  /** 平台与点评量。 */
  platform?: string;
  /** 门票说明。 */
  ticket?: string;
  /** 口碑依据。 */
  evidence?: string;
}

/** 判断 patch 是否**显式**提到了某字段（区分「没提到」与「传了 undefined」）。 */
function has(patch: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(patch, key);
}

/**
 * 校验纬度。
 *
 * @param value 纬度
 * @returns 原值
 * @throws 非有限数字或越界
 */
function assertLat(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < -90 || value > 90) {
    throw new Error(`纬度必须在 -90 到 90 之间：${String(value)}`);
  }
  return value;
}

/**
 * 校验经度。
 *
 * @param value 经度
 * @returns 原值
 * @throws 非有限数字或越界
 */
function assertLng(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < -180 || value > 180) {
    throw new Error(`经度必须在 -180 到 180 之间：${String(value)}`);
  }
  return value;
}

/**
 * 修改地点属性（不可变）。
 *
 * @param data 行程数据（**不被修改**）
 * @param placeKey 地点 key
 * @param patch 要改的字段（`undefined` = 删除该字段）
 * @returns 新的 `TripData`
 * @throws 地点不存在、名称为空、类型非法、经纬度越界、必填字段被删除
 */
export function updatePlaceAttrs(
  data: TripData,
  placeKey: string,
  patch: PlaceAttrsPatch,
): TripData {
  const place = requirePlace(data, placeKey);
  const next: Place = { ...place };

  if (has(patch, 'name')) {
    const name = patch.name;
    if (name === undefined) throw new Error('地点名称不能为空');
    const trimmed = String(name).trim();
    if (trimmed === '') throw new Error('地点名称不能为空');
    next.name = trimmed;
  }

  if (has(patch, 'type')) {
    const type = patch.type;
    if (type === undefined) throw new Error('地点类型不能为空');
    if (!isPlaceType(type)) throw new Error(`未知的地点类型：${String(type)}`);
    next.type = type;
  }

  if (has(patch, 'lat')) {
    if (patch.lat === undefined) delete next.lat;
    else next.lat = assertLat(patch.lat);
  }
  if (has(patch, 'lng')) {
    if (patch.lng === undefined) delete next.lng;
    else next.lng = assertLng(patch.lng);
  }
  if (has(patch, 'address')) {
    if (patch.address === undefined) delete next.address;
    else next.address = patch.address;
  }
  if (has(patch, 'open_note')) {
    if (patch.open_note === undefined) delete next.open_note;
    else next.open_note = patch.open_note;
  }

  return {
    ...data,
    places: data.places.map((item) => (item.key === placeKey ? next : item)),
  };
}

/**
 * 修改地点口碑（口碑条目不存在时**按 patch 新建**）。
 *
 * 口碑允许是「孤儿口碑」（还没挂到地点字典上的 key），所以这里不校验地点是否存在 ——
 * 否则预检面板里给孤儿口碑补信息会被这里挡住。
 *
 * @param data 行程数据（**不被修改**）
 * @param placeKey 地点 key
 * @param patch 要改的字段（`undefined` = 删除该字段）
 * @returns 新的 `TripData`
 * @throws `verdict` 不在三值枚举内
 */
export function updateRating(data: TripData, placeKey: string, patch: RatingPatch): TripData {
  if (placeKey === '') throw new Error('口碑必须关联一个地点 key');

  const current: PlaceRating = data.ratings[placeKey] ?? { place_key: placeKey };
  const next: PlaceRating = { ...current, place_key: placeKey };

  if (has(patch, 'verdict')) {
    const verdict = patch.verdict;
    if (verdict === undefined) delete next.verdict;
    else if (!isVerdict(verdict)) throw new Error(`取舍判断只能是 必去/值得去/可跳过：${String(verdict)}`);
    else next.verdict = verdict;
  }

  const textKeys = ['score', 'duration', 'platform', 'ticket', 'evidence'] as const;
  for (const key of textKeys) {
    if (!has(patch, key)) continue;
    const value = patch[key];
    if (value === undefined) delete next[key];
    else next[key] = value;
  }

  return { ...data, ratings: { ...data.ratings, [placeKey]: next } };
}
