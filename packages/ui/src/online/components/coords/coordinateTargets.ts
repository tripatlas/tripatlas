/**
 * 坐标编辑目标整理（共享数据侧）。
 * ---------------------------------------------------------------
 * 把只读行程视图里的地点 / 交通段整理成统一的 `CoordinatePickerTarget`：
 * - 选点弹层、确认条、卡片叠加层与地图抽屉共用同一份状态 / 来源口径；
 * - 交通段代表起点 / 终点两地点：缺坐标的一端优先，否则默认起点。
 */
import type { Place, TripData } from '@tripatlas/core/types';
import type { CoordinatePickerTarget } from './coordinateModel.js';
import {
  coordinateGeoStatusOf,
  readCoordinateSource,
  type CoordinateGeoStatus,
} from './CoordinateStatus.js';

/** 合成地点（出发地 `__origin` 等）没有可编辑的草稿地点，不提供坐标入口。 */
export function isSyntheticPlaceKey(key: string): boolean {
  return key.startsWith('__');
}

/** 地点最少字段（可直接传 `TripData['places']` 或叠加层的地点列表）。 */
export interface CoordinatePlaceLike {
  key: string;
  lat?: number;
  lng?: number;
  geo_status?: string | null;
  source?: string | null;
}

/** 卡片 / 地图目录条目代表的坐标目标。 */
export interface CoordinatePickTargetInfo {
  /** 要打开 / 修改的地点 key。 */
  targetKey: string;
  /** 目标地点的定位状态。 */
  status: CoordinateGeoStatus;
  /** 目标地点的坐标来源。 */
  source?: string;
  /** 同一卡片关联的真实地点 key（交通卡片为 [起点, 终点]，单地点为空）。 */
  relatedKeys: string[];
}

/** 只读视图里的单个地点 → 弹层目标。 */
export function coordinateTargetFromPlace(place: Place, role?: string): CoordinatePickerTarget {
  const status = coordinateGeoStatusOf(place);
  const hasCoords =
    status !== 'unresolved' &&
    typeof place.lat === 'number' &&
    Number.isFinite(place.lat) &&
    typeof place.lng === 'number' &&
    Number.isFinite(place.lng);
  return {
    key: place.key,
    name: place.name,
    ...(place.address ? { address: place.address } : {}),
    coords: hasCoords ? { lat: place.lat as number, lng: place.lng as number } : null,
    source: readCoordinateSource(place) ?? null,
    ...(role ? { role } : {}),
  };
}

/**
 * 按地点 key 顺序构造弹层目标（未在视图中的 key 跳过）。
 *
 * @param data 行程只读视图
 * @param keys 目标地点 key（交通卡片按起点→终点顺序传入）
 * @param roles 与 keys 对齐的角色标签（如「起点」「终点」）
 */
export function coordinateTargetsFromTripData(
  data: TripData | null | undefined,
  keys: readonly string[],
  roles?: readonly (string | undefined)[],
): CoordinatePickerTarget[] {
  if (!data) return [];
  const places = Array.isArray(data.places) ? data.places : [];
  const targets: CoordinatePickerTarget[] = [];
  keys.forEach((key, index) => {
    if (isSyntheticPlaceKey(key)) return;
    const place = places.find((item) => item.key === key);
    if (!place || isSyntheticPlaceKey(place.key)) return;
    targets.push(coordinateTargetFromPlace(place, roles?.[index]));
  });
  return targets;
}

/** 景点 / 活动卡片代表的坐标目标（单地点）。 */
export function resolveSpotCoordinateTarget(
  placeKey: string,
  place?: CoordinatePlaceLike,
): CoordinatePickTargetInfo | null {
  if (isSyntheticPlaceKey(placeKey)) return null;
  const status = place ? coordinateGeoStatusOf(place) : 'unresolved';
  const source = readCoordinateSource(place);
  return {
    targetKey: placeKey,
    status,
    ...(source ? { source } : {}),
    relatedKeys: [],
  };
}

/**
 * 交通段卡片 / 地图目录条目代表的坐标目标：缺坐标的一端优先，否则起点。
 *
 * 端点可能是合成地点（如出发地 `__origin`）：只在另一端是真实地点时取另一端；
 * 两端都不是真实地点时返回 null（不提供坐标入口）。
 */
export function resolveSegmentCoordinateTarget(
  fromKey: string,
  toKey: string,
  placeByKey: ReadonlyMap<string, CoordinatePlaceLike>,
): CoordinatePickTargetInfo | null {
  const fromPlace = fromKey && !isSyntheticPlaceKey(fromKey) ? placeByKey.get(fromKey) : undefined;
  const toPlace = toKey && !isSyntheticPlaceKey(toKey) ? placeByKey.get(toKey) : undefined;
  if (!fromPlace && !toPlace) return null;
  const fromStatus: CoordinateGeoStatus = fromPlace
    ? coordinateGeoStatusOf(fromPlace)
    : 'unresolved';
  const toStatus: CoordinateGeoStatus = toPlace ? coordinateGeoStatusOf(toPlace) : 'unresolved';
  const pickTo =
    toPlace !== undefined &&
    (fromPlace === undefined || (fromStatus !== 'unresolved' && toStatus === 'unresolved'));
  const targetKey = pickTo ? toKey : fromKey;
  const targetPlace = pickTo ? toPlace : fromPlace;
  const status = pickTo ? toStatus : fromStatus;
  const source = readCoordinateSource(targetPlace);
  const relatedKeys = [fromKey, toKey].filter(
    (key, index, list) =>
      key !== '' &&
      !isSyntheticPlaceKey(key) &&
      list.indexOf(key) === index &&
      placeByKey.has(key),
  );
  return {
    targetKey,
    status,
    ...(source ? { source } : {}),
    relatedKeys,
  };
}

/**
 * 由点击的地点 key 构造本次坐标编辑目标：关联 key 保持顺序（起点→终点），
 * 两端目标自动带上「起点 / 终点」角色标签。
 */
export function buildCoordinatePickTargets(
  data: TripData | null | undefined,
  placeKey: string,
  relatedKeys?: readonly string[],
): { targets: CoordinatePickerTarget[]; initialKey: string } {
  if (isSyntheticPlaceKey(placeKey)) return { targets: [], initialKey: placeKey };
  const base = relatedKeys && relatedKeys.length > 0 ? relatedKeys : [placeKey];
  const keys = base.filter(
    (key, index) => key !== '' && !isSyntheticPlaceKey(key) && base.indexOf(key) === index,
  );
  if (!keys.includes(placeKey)) keys.unshift(placeKey);
  const roles = keys.length === 2 ? ['起点', '终点'] : undefined;
  const targets = coordinateTargetsFromTripData(data, keys, roles);
  const initialKey = targets.some((target) => target.key === placeKey)
    ? placeKey
    : targets[0]?.key ?? placeKey;
  return { targets, initialKey };
}
