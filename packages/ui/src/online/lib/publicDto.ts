/**
 * 公开分享 DTO 转可渲染 `TripData`。
 *
 * 分享响应由服务端按白名单构造，这里只把服务端 DTO 还原成共享渲染器的输入。
 */

import type { TripData } from '@tripatlas/shared/types';
import type { OnlinePublicPlanDTO } from '../types/share.js';

/**
 * 把公开分享 DTO 还原成可渲染的 `TripData`。
 *
 * @param dto 公开分享 DTO
 * @returns 行程数据
 */
export function publicDtoToTrip(dto: OnlinePublicPlanDTO): TripData {
  const it = dto.itinerary;
  return {
    contract_version: it.contract_version,
    renderer_version: it.renderer_version,
    title: it.title,
    subtitle: it.subtitle,
    meta: it.meta,
    overview: it.overview,
    stays: it.stays,
    reminders: it.reminders,
    days: it.days,
    places: it.places,
    place_infos: it.place_infos,
    ratings: it.ratings,
    meals: it.meals,
    segments: it.segments,
    transit_details: it.transit_details,
    budget_items: dto.budget_items ?? [],
  };
}
