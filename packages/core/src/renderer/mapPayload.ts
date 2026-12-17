/**
 * 地图序列化载荷（共享数据模型）。
 * ---------------------------------------------------------------
 * 纯函数：调用方传入交通方式配色，导出 HTML 运行时由上下文注入同一份色值，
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

/** 按调用方给出的交通方式配色构建地图载荷。 */
export function buildMapPayloadWithColors(
  data: TripData,
  modeColors: Record<SegmentMode, string>,
): MapPayload {
  const placeIndex = new Map<string, { lat?: number; lng?: number }>();
  for (const place of data.places) {
    placeIndex.set(place.key, { lat: place.lat, lng: place.lng });
  }
  return {
    coordinate_system: 'GCJ-02',
    places: data.places.map((place) => ({
      key: place.key,
      name: place.name,
      ...(place.lat !== undefined ? { lat: place.lat } : {}),
      ...(place.lng !== undefined ? { lng: place.lng } : {}),
      type: place.type,
    })),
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
