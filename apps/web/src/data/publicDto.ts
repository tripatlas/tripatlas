/**
 * 公开分享 DTO → 可渲染 `TripData`。
 * ---------------------------------------------------------------
 * 分享响应的构造**只在服务端**（`apps/server` 的公开 DTO 白名单），
 * Web 端不构造 DTO —— 这里只提供「把服务端 DTO 还原成渲染输入」的纯函数，
 * 供 `SharePage` 用同源渲染器画出与 App 内一致的行程。
 */

import type { TripData } from '@tripatlas/shared/types';
import type { PublicPlanDTO } from './types';

/**
 * 把公开分享 DTO 还原成可渲染的 `TripData`（供同源渲染器使用）。
 *
 * 预算估算取自 `budget_items`（分享开关关闭时为空数组 → 费用 Tab 显示「无数据」）。
 * 账单、结算、票据、成员联系方式**从不出现**在分享 DTO 里（服务端物理隔离）。
 *
 * @param dto 公开分享 DTO
 * @returns 行程数据
 */
export function publicDtoToTrip(dto: PublicPlanDTO): TripData {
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
