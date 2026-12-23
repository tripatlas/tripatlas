/**
 * 地图序列化载荷（共享数据模型）。
 * ---------------------------------------------------------------
 * 纯函数：调用方传入交通方式配色，渲染器运行时由上下文注入同一份色值，
 * 平台宿主直接用受保护令牌构建，不产生第二份派生逻辑。
 */

import type { SegmentMode, TripData } from '../types/index.js';

/** 地图容器消费的序列化数据（不含任何 SDK 逻辑）。 */
export interface MapPayload {
  /** 坐标系（固定 GCJ-02，与高德地图一致）。 */
  coordinate_system: 'GCJ-02';
  /** 地点落点。 */
  places: Array<{ key: string; name: string; lat?: number; lng?: number; type: string }>;
  /** 交通段线段（含起终点坐标）。 */
  segments: Array<{
    id: string;
    day_no: number;
    mode: SegmentMode;
    from_key: string;
    to_key: string;
    from: { lat?: number; lng?: number };
    to: { lat?: number; lng?: number };
  }>;
  /** 交通方式配色（受保护配色契约）。 */
  mode_colors: Record<SegmentMode, string>;
}

/** 行程实际引用到的地点 key 集合（day.place_keys / timeline / 交通段端点）。 */
export function referencedPlaceKeys(data: TripData): Set<string> {
  const referenced = new Set<string>();
  for (const day of data.days ?? []) {
    for (const key of day.place_keys ?? []) referenced.add(key);
    for (const item of day.timeline ?? []) {
      if (item.ref.startsWith('place:')) referenced.add(item.ref.slice('place:'.length));
    }
  }
  for (const segment of data.segments ?? []) {
    referenced.add(segment.from_key);
    referenced.add(segment.to_key);
  }
  return referenced;
}

/** 按调用方给出的交通方式配色构建地图载荷。 */
export function buildMapPayloadWithColors(
  data: TripData,
  modeColors: Record<SegmentMode, string>,
): MapPayload {
  // 只保留行程实际引用到的地点（timeline / day.place_keys / segment 端点）；
  // 未在步骤中使用的历史地点不进入地图，避免同坐标叠点。
  const referenced = new Set<string>();
  for (const day of data.days ?? []) {
    for (const key of day.place_keys ?? []) referenced.add(key);
    for (const item of day.timeline ?? []) {
      if (item.ref.startsWith('place:')) referenced.add(item.ref.slice('place:'.length));
    }
  }
  for (const segment of data.segments ?? []) {
    referenced.add(segment.from_key);
    referenced.add(segment.to_key);
  }

  const placeIndex = new Map<string, { lat?: number; lng?: number }>();
  for (const place of data.places) {
    if (!placeIndex.has(place.key)) placeIndex.set(place.key, { lat: place.lat, lng: place.lng });
  }
  const places: MapPayload['places'] = [];
  const seenKeys = new Set<string>();
  for (const place of data.places) {
    if (!referenced.has(place.key) || seenKeys.has(place.key)) continue;
    seenKeys.add(place.key);
    places.push({
      key: place.key,
      name: place.name,
      ...(place.lat !== undefined ? { lat: place.lat } : {}),
      ...(place.lng !== undefined ? { lng: place.lng } : {}),
      type: place.type,
    });
  }
  return {
    coordinate_system: 'GCJ-02',
    places,
    segments: data.segments.map((segment) => ({
      id: segment.id,
      day_no: segment.day_no,
      mode: segment.mode,
      from_key: segment.from_key,
      to_key: segment.to_key,
      from: placeIndex.get(segment.from_key) ?? {},
      to: placeIndex.get(segment.to_key) ?? {},
    })),
    mode_colors: {
      air: modeColors.air,
      road: modeColors.road,
      city: modeColors.city,
      walk: modeColors.walk,
      within: modeColors.within,
    },
  };
}
