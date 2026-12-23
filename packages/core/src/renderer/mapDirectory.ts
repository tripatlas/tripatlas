/**
 * 地图跳转目录（共享派生数据）。
 * ---------------------------------------------------------------
 * 全屏地图的悬浮跳转面板与地图共用同一份筛选口径；条目顺序取自
 * `planDayNodes`（与侧栏日卡片的交通段 / 景点渲染顺序一致），
 * 标签复用交通方式字典与地点名，不在宿主另拼一套名称。
 */

import { SEGMENT_MODE_LABELS } from '../constants/enums.js';
import { planDayNodes } from '../live/index.js';
import type { DaySlotKey, SegmentMode, TripData } from '../types/index.js';

const DIRECTORY_SLOTS: readonly DaySlotKey[] = ['morning', 'afternoon', 'evening'];

/** 跳转目录筛选条件（与渲染器筛选事件 / 地图筛选共用字段）。 */
export interface MapDirectoryFilter {
  /** 行程日期筛选（0 / 缺省 = 全部）。 */
  day_no?: number;
  /** 费用页日期筛选（仅用于携带；实际可见日期以 `days` 为准）。 */
  cost_day_no?: number;
  /** 费用类型筛选（仅用于携带；地图不按类型隐藏线路）。 */
  category?: string;
  /** 费用筛选命中的日期集合；存在即表示筛选生效（空数组 = 交集为空）。 */
  days?: number[];
}

/** 跳转目录条目（景点单点 / 交通段两端）。 */
export type MapGeoStatus = 'exact' | 'approximate' | 'unresolved';

export type MapDirectoryEntry =
  | {
      kind: 'spot';
      /** 当天内唯一（同地点可在多天重复出现）。 */
      id: string;
      day_no: number;
      /** 行程时段（上午 / 下午 / 晚上）；缺省表示未分时段。 */
      slot?: DaySlotKey;
      /** 地点名（与景点卡片名称一致）。 */
      label: string;
      place_key: string;
      has_coords: boolean;
      geo_status: MapGeoStatus;
    }
  | {
      kind: 'segment';
      id: string;
      day_no: number;
      /** 行程时段（上午 / 下午 / 晚上）；缺省表示未分时段。 */
      slot?: DaySlotKey;
      /** 起终点名称（与交通卡片路线一致，形如 `A → B`）。 */
      label: string;
      /** 交通方式标签（如「高铁」）。 */
      tag: string;
      segment_id: string;
      from_key: string;
      to_key: string;
      has_coords: boolean;
      geo_status: MapGeoStatus;
    };

const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

function geoStatusOf(place: TripData['places'][number] | undefined): MapGeoStatus {
  if (!place) return 'unresolved';
  if (place.geo_status === 'exact' || place.geo_status === 'approximate' || place.geo_status === 'unresolved') {
    return place.geo_status;
  }
  return finite(place.lat) && finite(place.lng) ? 'exact' : 'unresolved';
}

/**
 * 按行程日卡片顺序派生地图跳转目录。
 *
 * 筛选与地图保持一致：`day_no` 限当天；`days` 存在时只留命中日期
 * （两者同时存在取交集），无筛选返回全部；不按费用类型隐藏线路。
 * 无有效坐标的条目仍保留名称，但 `has_coords` 为 false（跳转面板置灰）。
 */
export function mapDirectory(
  data: TripData,
  filter?: MapDirectoryFilter | null,
): MapDirectoryEntry[] {
  const byDay = typeof filter?.day_no === 'number' && filter.day_no > 0;
  const hasDays = Array.isArray(filter?.days);
  const daySet = new Set(hasDays ? filter.days : []);
  const placeIndex = new Map(data.places.map((place) => [place.key, place]));
  const segmentIndex = new Map(data.segments.map((segment) => [segment.id, segment]));
  const entries: MapDirectoryEntry[] = [];

  for (const day of data.days) {
    if (byDay && day.day_no !== filter?.day_no) continue;
    if (hasDays && !daySet.has(day.day_no)) continue;
    for (const node of planDayNodes(data, day)) {
      const slot = (DIRECTORY_SLOTS as readonly string[]).includes(node.slot ?? '')
        ? (node.slot as DaySlotKey)
        : undefined;
      if (node.kind === 'spot') {
        const ref = node.ref ?? '';
        if (ref.indexOf('place:') !== 0) continue;
        const placeKey = ref.slice('place:'.length);
        const place = placeIndex.get(placeKey);
        entries.push({
          kind: 'spot',
          id: `spot:${placeKey}`,
          day_no: day.day_no,
          ...(slot ? { slot } : {}),
          label: place?.name ?? node.text,
          place_key: placeKey,
          has_coords: Boolean(place && finite(place.lat) && finite(place.lng)),
          geo_status: geoStatusOf(place),
        });
        continue;
      }
      if (node.kind !== 'segment') continue;
      const ref = node.ref ?? '';
      if (ref.indexOf('segment:') !== 0) continue;
      const segmentId = ref.slice('segment:'.length);
      const segment = segmentIndex.get(segmentId);
      if (!segment) continue;
      const from = placeIndex.get(segment.from_key);
      const to = placeIndex.get(segment.to_key);
      const fromName =
        segment.from_key === '__origin'
          ? from
            ? `${from.name}（出发地）`
            : '出发地'
          : from?.name ?? segment.from_key;
      const toName = to?.name ?? segment.to_key;
      const fromStatus = geoStatusOf(from);
      const toStatus = geoStatusOf(to);
      const hasCoords = Boolean(
        from && to && finite(from.lat) && finite(from.lng) && finite(to.lat) && finite(to.lng),
      );
      const geoStatus: MapGeoStatus = !hasCoords
        ? 'unresolved'
        : fromStatus === 'approximate' || toStatus === 'approximate'
          ? 'approximate'
          : 'exact';
      entries.push({
        kind: 'segment',
        id: `segment:${segmentId}`,
        day_no: day.day_no,
        ...(slot ? { slot } : {}),
        label: `${fromName} → ${toName}`,
        tag: SEGMENT_MODE_LABELS[segment.mode as SegmentMode] ?? segment.mode,
        segment_id: segmentId,
        from_key: segment.from_key,
        to_key: segment.to_key,
        has_coords: hasCoords,
        geo_status: geoStatus,
      });
    }
  }
  return entries;
}
