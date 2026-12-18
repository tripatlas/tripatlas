/**
 * L1 降级报告（降级报告模型 / 验收清单的「内容缺失分级与不刷屏」条目）。
 * ---------------------------------------------------------------
 * L1 = 结构完整但**内容有缺失**：允许导入，缺失板块以"内容未提供"占位，
 * 并给用户一份可点开的降级清单。
 *
 * 【清单怎么来的】
 * 直接从**数据**逐条算出来（而不是从问题列表反推），因此每一项都能定位到具体实体：
 * - 地点缺补充信息 → dimension `place_infos`
 * - 地点缺口碑 → dimension `ratings`
 * - 交通段缺公交明细 → dimension `transit_details`
 * - 整个维度为空 → dimension 本身（`reason = dimension_absent`）
 *
 * 参考样例的实测结果：**23 处**
 * = 9 无补充信息 + 10 无口碑 + 4 段城市交通无公交明细（步行与市内短途不要求班线明细）。
 */
import type { TripData } from '../types/index.js';
import { CONTENT_DIMENSION_LABELS } from './validate.js';
import type { ContentDimension, DegradationReport, ImportIssue } from './types.js';

/** 地点补充信息是否有效（非空对象）。 */
function hasPlaceInfo(info: TripData['place_infos'][string] | undefined): boolean {
  if (!info) return false;
  return Boolean(info.desc || info.food || info.guide_url || info.ticket_note || info.dress_note);
}

/**
 * 构建 L1 降级报告。
 *
 * @param data 解析出的行程数据
 * @param issues 全部问题（用于补充"整维度缺失"的提示文案）
 */
export function buildDegradationReport(
  data: TripData,
  issues: ImportIssue[],
): DegradationReport {
  const items: DegradationReport['items'] = [];
  const missingDimensions = new Set<ContentDimension>();

  const places = data.places ?? [];
  const segments = data.segments ?? [];
  const placeInfos = data.place_infos ?? {};
  const ratings = data.ratings ?? {};
  const transitDetails = data.transit_details ?? {};

  /* ① 地点缺补充信息 */
  if (places.length > 0 && places.every((place) => !hasPlaceInfo(placeInfos[place.key]))) {
    items.push({
      dimension: 'place_infos',
      entity: 'dimension:place_infos',
      label: `${CONTENT_DIMENSION_LABELS.place_infos} · 整维度缺失`,
      reason: 'dimension_absent',
    });
    missingDimensions.add('place_infos');
  } else {
    for (const place of places) {
      if (hasPlaceInfo(placeInfos[place.key])) continue;
      items.push({
        dimension: 'place_infos',
        entity: `place:${place.key}`,
        label: `${place.name} · 补充信息未提供`,
        reason: 'field_absent',
      });
      missingDimensions.add('place_infos');
    }
  }

  /* ② 地点缺口碑 */
  if (places.length > 0 && places.every((place) => !ratings[place.key])) {
    items.push({
      dimension: 'ratings',
      entity: 'dimension:ratings',
      label: `${CONTENT_DIMENSION_LABELS.ratings} · 整维度缺失`,
      reason: 'dimension_absent',
    });
    missingDimensions.add('ratings');
  } else {
    for (const place of places) {
      if (ratings[place.key]) continue;
      items.push({
        dimension: 'ratings',
        entity: `place:${place.key}`,
        label: `${place.name} · 口碑未提供`,
        reason: 'field_absent',
      });
      missingDimensions.add('ratings');
    }
  }

  /* ③ 交通段缺公交/班线明细（步行与市内短途不要求） */
  if (
    segments.length > 0 &&
    segments.every(
      (segment) =>
        segment.mode === 'walk' ||
        segment.mode === 'within' ||
        !transitDetails[`${segment.day_no}|${segment.from_key}>${segment.to_key}`],
    )
  ) {
    items.push({
      dimension: 'transit_details',
      entity: 'dimension:transit_details',
      label: `${CONTENT_DIMENSION_LABELS.transit_details} · 整维度缺失`,
      reason: 'dimension_absent',
    });
    missingDimensions.add('transit_details');
  } else {
    for (const segment of segments) {
      if (segment.mode === 'walk' || segment.mode === 'within') continue;
      const ref = `${segment.day_no}|${segment.from_key}>${segment.to_key}`;
      if (transitDetails[ref]) continue;
      items.push({
        dimension: 'transit_details',
        entity: `segment:${segment.id}`,
        label: `第 ${segment.day_no} 天交通段 · 公交明细未提供`,
        reason: 'field_absent',
      });
      missingDimensions.add('transit_details');
    }
  }

  /* ④ 其余整维度缺失（地点 / 每日安排 / 餐食 / 交通段 / 预算） */
  const otherDimensions: Array<[ContentDimension, boolean]> = [
    ['places', places.length === 0],
    ['days', (data.days ?? []).length === 0],
    ['meals', Object.keys(data.meals ?? {}).length === 0],
    ['segments', segments.length === 0],
    ['budget_items', (data.budget_items ?? []).length === 0],
  ];
  for (const [dimension, empty] of otherDimensions) {
    if (!empty) continue;
    items.push({
      dimension,
      entity: `dimension:${dimension}`,
      label: `${CONTENT_DIMENSION_LABELS[dimension]} · 整维度缺失`,
      reason: 'dimension_absent',
    });
    missingDimensions.add(dimension);
  }

  void issues;

  const placeholderCount = items.length;
  const message =
    placeholderCount === 0
      ? '内容完整，无降级项'
      : `${placeholderCount} 处内容缺失（列表可点开），已用占位填充`;

  return {
    level: 'L1',
    missingDimensions: [...missingDimensions],
    placeholderCount,
    items,
    message,
  };
}
