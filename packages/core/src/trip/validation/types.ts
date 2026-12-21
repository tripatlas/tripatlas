/**
 * 行程只读视图校验的类型定义。
 */

/** 校验维度。 */
export type IssueCategory = 'structure' | 'enum' | 'xref' | 'numeric' | 'content' | 'date';

/** 严重度。 */
export type IssueSeverity = 'blocking' | 'warn' | 'info';

/** 建议的修复动作。 */
export type AutoFixActionId =
  | 'ignore_reference'
  | 'create_placeholder_place'
  | 'drop_orphan_rating'
  | 'swap_low_high'
  | 'clamp_to_zero'
  | 'abs_amount'
  | 'round_budget_amount'
  | 'map_enum_nearest'
  | 'use_plan_dates'
  | 'use_itinerary_dates'
  | 'truncate_days'
  | 'drop_invalid_segment'
  | 'infer_count_basis'
  | 'keep_as_is';

/** 8 个内容维度。 */
export type ContentDimension =
  | 'places'
  | 'place_infos'
  | 'days'
  | 'meals'
  | 'segments'
  | 'transit_details'
  | 'ratings'
  | 'budget_items';

/** 实体定位类型。 */
export type IssueEntity =
  | 'day'
  | 'place'
  | 'segment'
  | 'budget_item'
  | 'meal'
  | 'rating'
  | 'transit'
  | 'stay'
  | 'trip';

/** 问题定位信息。 */
export interface IssueLocation {
  /** 定位路径，如 `/trip/days/2/place_keys/0`。 */
  path: string;
  /** 人类可读定位，如「第 3 天 · 地点引用」。 */
  label: string;
  day_no?: number;
  place_key?: string;
  entity?: IssueEntity;
}

/** 单条视图校验问题。 */
export interface ViewIssue {
  /** 错误码，如 `XREF_UNKNOWN_PLACE`。 */
  code: string;
  /** 严重度。 */
  severity: IssueSeverity;
  /** 所属校验维度。 */
  category: IssueCategory;
  /** 面向用户的中文描述。 */
  message: string;
  /** 定位。 */
  location: IssueLocation;
  /** 影响范围说明。 */
  impact: string;
  /** 建议的自动修复动作。 */
  autoFix?: { actionId: AutoFixActionId; label: string; note?: string };
  /** 备选动作。 */
  alternatives?: Array<{ actionId: AutoFixActionId; label: string }>;
  /** 是否已应用。 */
  applied?: boolean;
}
