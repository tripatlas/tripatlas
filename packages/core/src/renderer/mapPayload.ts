/**
 * 地图序列化载荷（共享数据模型）。
 * ---------------------------------------------------------------
 * 纯函数：调用方传入交通方式配色，渲染器运行时由上下文注入同一份色值，
 * 平台宿主直接用受保护令牌构建，不产生第二份派生逻辑。
 */

import type { SegmentMode, TripData } from '../types/index.js';
import { segmentMatchesFilter } from './content.js';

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

export interface MapDataFilter {
  day_no?: number;
  mode?: string;
  days?: number[];
  /** 匹配预算条目但没有关联到实际行程日。 */
  budgetUnlinked?: boolean;
}

export function hasMapPoint<T extends { lat?: number; lng?: number }>(point: T): point is T & { lat: number; lng: number } {
  return Number.isFinite(point.lat) && Number.isFinite(point.lng);
}

/** 同一份范围用于落点、交通段、地图取景与选中状态。无筛选与空结果不同。 */
export function selectMapScope(data: Pick<TripData, 'days'>, payload: MapPayload, filter?: MapDataFilter | null) {
  const day = filter?.day_no ?? 0;
  const days = filter?.days;
  const filtered = day > 0 || Boolean(filter?.mode) || Array.isArray(days);
  const segments = filtered ? payload.segments.filter(segment => segmentMatchesFilter(segment, filter)) : payload.segments;
  const keys = new Set<string>();
  if (filtered) {
    for (const segment of segments) {
      keys.add(segment.from_key);
      keys.add(segment.to_key);
    }
    if (day > 0 || days) {
      for (const entry of data.days) {
        if ((day > 0 && entry.day_no !== day) || (days && !days.includes(entry.day_no))) continue;
        for (const key of entry.place_keys) keys.add(key);
        for (const item of entry.timeline ?? []) {
          if (item.ref.startsWith('place:')) keys.add(item.ref.slice('place:'.length));
        }
      }
    }
  }
  const places = filtered ? payload.places.filter(place => keys.has(place.key)) : payload.places;
  return { keys: [...keys], places, segments };
}

/** 地图数据空态优先讲清筛选结果，服务加载状态由宿主单独显示。 */
export function mapEmptyText(places: MapPayload['places'], filter?: MapDataFilter | null): string {
  if (places.some(hasMapPoint)) return '';
  if (filter?.days?.length === 0 && !filter.budgetUnlinked) return '当前筛选下没有预算条目';
  if (places.length === 0) return '当前范围未关联可在地图上显示的地点';
  return '当前范围内的地点暂无坐标';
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
