/**
 * 导入解析器的类型定义（L2 预检面板问题模型 / L1 降级报告模型）。
 */

/** 字面量值（安全解析器的产物）。 */
export type LiteralValue =
  | string
  | number
  | boolean
  | null
  | LiteralValue[]
  | { [key: string]: LiteralValue };

/** 校验维度（7 维）。 */
export type IssueCategory =
  | 'structure'
  | 'fingerprint'
  | 'enum'
  | 'xref'
  | 'numeric'
  | 'content'
  | 'date';

/** 严重度。 */
export type IssueSeverity = 'blocking' | 'warn' | 'info';

/** 自动修复动作（L2 预检面板问题模型）。 */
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
  | 'restore_protected_token'
  /** 原样导入（保留为游离口碑，不做任何处理）——5.11 的第三个选项。 */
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

/** 实体定位。 */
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

/** 单条导入问题。 */
export interface ImportIssue {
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
  /** 备选动作（如「原样导入」「取消该项」）。 */
  alternatives?: Array<{ actionId: AutoFixActionId; label: string }>;
  /** 用户在预检面板的选择结果。 */
  applied?: boolean;
}

/** 导入载荷：行程 + 派生阶段（阶段不写回 TripData，阶段推导算法）。 */
export interface TripPayload {
  /** 行程数据。 */
  trip: import('../types/index.js').TripData;
  /** 派生阶段（可选）。 */
  phases?: import('../types/index.js').Phase[];
}

/** L1 降级报告。 */
export interface DegradationReport {
  level: 'L1';
  /** 缺失的内容维度。 */
  missingDimensions: ContentDimension[];
  /** 占位填充的条目总数。 */
  placeholderCount: number;
  /** 逐条明细。 */
  items: Array<{
    dimension: ContentDimension;
    entity: string;
    label: string;
    reason: 'dimension_absent' | 'field_absent' | 'empty_value';
  }>;
  /** 顶部提示文案。 */
  message: string;
}

/** L3 拒绝报告。 */
export interface RejectionReport {
  level: 'L3';
  /** 失败原因。 */
  reason: string;
  /** 3 条可执行的下一步。 */
  nextSteps: string[];
}

/** 导入摘要。 */
export interface ImportSummary {
  days: number;
  places: number;
  segments: number;
  budget_items: number;
  phases: number;
  meals: number;
  ratings: number;
}

/** 解析结果。 */
export interface ParseResult {
  /** 通道。 */
  channel: 'P1' | 'P2' | 'P3';
  /** 判定级别。 */
  level: 'L0' | 'L1' | 'L2' | 'L3';
  /** 是否可识别。 */
  recognizable: boolean;
  /** 解析产物（L0/L1/L2）。 */
  payload?: TripPayload;
  /** 全部问题。 */
  issues: ImportIssue[];
  /** 摘要。 */
  summary: ImportSummary;
  /** L1 降级报告。 */
  degradation?: DegradationReport;
  /** L3 拒绝报告。 */
  rejection?: RejectionReport;
  /** 骨架指纹是否不匹配。 */
  skeletonMismatch?: boolean;
  /** 指纹比对信息。 */
  fingerprint?: { declared?: string; recomputed?: string; expected?: string };
  /** 沙箱预览。 */
  preview?: { html: string; warnings: string[] };
}
