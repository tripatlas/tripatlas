/**
 * 公开分享 DTO 类型（与服务端公开白名单字段一致）。
 *
 * 顶层字段固定为 `{ plan_public, itinerary, budget_items?, public_meta }`，
 * 账单、结算、票据与成员联系方式不进入分享 DTO。
 */

import type {
  BudgetItem,
  ItineraryDay,
  Meal,
  Phase,
  Place,
  PlaceInfo,
  PlaceRating,
  Reminder,
  Segment,
  StayCard,
  TransitDetail,
  TripMeta,
  TripOverview,
} from '@tripatlas/shared/types';

/** 公开分享响应。 */
export interface OnlinePublicPlanDTO {
  /** 公开的计划概要。 */
  plan_public: {
    /** 标题。 */
    title: string;
    /** 副标题。 */
    subtitle: string;
    /** 基础信息。 */
    meta: {
      /** 出行人数。 */
      headcount: number;
      /** 出发地。 */
      origin: string;
      /** 目的地。 */
      destinations: string[];
      /** 出发日期。 */
      start_date?: string;
      /** 返回日期。 */
      end_date?: string;
      /** 总天数。 */
      days: number;
      /** 总晚数。 */
      nights: number;
    };
    /** 同行人（仅昵称，仅当 show_members 为 true 时出现）。 */
    members?: Array<{ display_name: string }>;
  };
  /** 行程域实体。 */
  itinerary: {
    contract_version: string;
    renderer_version: string;
    title: string;
    subtitle: string;
    meta: TripMeta;
    overview: TripOverview;
    stays: StayCard[];
    reminders: Reminder[];
    days: ItineraryDay[];
    places: Place[];
    place_infos: Record<string, PlaceInfo>;
    ratings: Record<string, PlaceRating>;
    meals: Record<string, Meal>;
    segments: Segment[];
    transit_details: Record<string, TransitDetail>;
    phases: Phase[];
  };
  /** 预算估算（仅当 includes_budget 为 true 时出现）。 */
  budget_items?: BudgetItem[];
  /** 分享元信息。 */
  public_meta: {
    share_id: string;
    generated_at: string;
    includes_budget: boolean;
    show_members: boolean;
    include_notes: boolean;
    /** 分享页是否显示地图（链接级开关）。 */
    show_map?: boolean;
    renderer_version: string;
    contract_version: string;
    read_only: true;
  };
}
