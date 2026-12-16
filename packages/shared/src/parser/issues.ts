/**
 * 导入问题与错误码（L2 预检面板问题模型）。
 * ---------------------------------------------------------------
 * 错误码按维度前缀组织，便于前端按维度分组展示：
 * `STRUCT_*` 结构 / `SKELETON_*` `TOKEN_*` 指纹 / `ENUM_*` 枚举 /
 * `XREF_*` 交叉引用 / `NUM_*` 数值 / `CONTENT_*` 内容维度 / `DATE_*` 日期。
 */

import type {
  AutoFixActionId,
  ImportIssue,
  IssueCategory,
  IssueEntity,
  IssueLocation,
  IssueSeverity,
} from './types.js';

/** 全部错误码。 */
export const ISSUE_CODES = {
  /* 结构 */
  STRUCT_MISSING_FIELD: 'STRUCT_MISSING_FIELD',
  STRUCT_DATA_REGION_ABSENT: 'STRUCT_DATA_REGION_ABSENT',
  STRUCT_DAYS_EMPTY: 'STRUCT_DAYS_EMPTY',
  STRUCT_INVALID_SHAPE: 'STRUCT_INVALID_SHAPE',
  STRUCT_DUPLICATE_MEAL_ID: 'STRUCT_DUPLICATE_MEAL_ID',
  STRUCT_MISSING_BUDGET_ID: 'STRUCT_MISSING_BUDGET_ID',
  STRUCT_DUPLICATE_BUDGET_ID: 'STRUCT_DUPLICATE_BUDGET_ID',
  DATA_JSON_SYNTAX_ERROR: 'DATA_JSON_SYNTAX_ERROR',
  DATA_NOT_RECOGNIZABLE: 'DATA_NOT_RECOGNIZABLE',

  /* 指纹 */
  SKELETON_TAMPERED: 'SKELETON_TAMPERED',
  SKELETON_FOREIGN: 'SKELETON_FOREIGN',
  SKELETON_VERSION_UNSUPPORTED: 'SKELETON_VERSION_UNSUPPORTED',
  TOKEN_PROTECTED_CHANGED: 'TOKEN_PROTECTED_CHANGED',

  /* 枚举 */
  ENUM_INVALID_PLACE_TYPE: 'ENUM_INVALID_PLACE_TYPE',
  ENUM_INVALID_SEGMENT_MODE: 'ENUM_INVALID_SEGMENT_MODE',
  ENUM_INVALID_VERDICT: 'ENUM_INVALID_VERDICT',
  ENUM_INVALID_MEAL_SLOT: 'ENUM_INVALID_MEAL_SLOT',
  ENUM_INVALID_BUDGET_CATEGORY: 'ENUM_INVALID_BUDGET_CATEGORY',

  /* 交叉引用 */
  XREF_UNKNOWN_PLACE: 'XREF_UNKNOWN_PLACE',
  XREF_UNKNOWN_SEGMENT_ENDPOINT: 'XREF_UNKNOWN_SEGMENT_ENDPOINT',
  XREF_UNKNOWN_BUDGET_DAY: 'XREF_UNKNOWN_BUDGET_DAY',
  XREF_ORPHAN_TRANSIT: 'XREF_ORPHAN_TRANSIT',
  XREF_ORPHAN_RATING: 'XREF_ORPHAN_RATING',
  XREF_UNKNOWN_MEAL: 'XREF_UNKNOWN_MEAL',
  XREF_UNKNOWN_BUDGET_NODE: 'XREF_UNKNOWN_BUDGET_NODE',

  /* 数值 */
  NUM_NEGATIVE_AMOUNT: 'NUM_NEGATIVE_AMOUNT',
  NUM_LOW_GT_HIGH: 'NUM_LOW_GT_HIGH',
  NUM_FRACTION_YUAN: 'NUM_FRACTION_YUAN',
  NUM_BAD_DURATION: 'NUM_BAD_DURATION',
  PLAN_HEADCOUNT_MISMATCH: 'PLAN_HEADCOUNT_MISMATCH',

  /* 内容维度 */
  CONTENT_DIMENSION_MISSING: 'CONTENT_DIMENSION_MISSING',
  CONTENT_TRANSIT_MISSING: 'CONTENT_TRANSIT_MISSING',
  /** 长途段（飞机 / 城际公路）缺少公交/班线明细 —— 缺失即升级为 L2。 */
  CONTENT_TRANSIT_MISSING_LONGHAUL: 'CONTENT_TRANSIT_MISSING_LONGHAUL',

  /* 日期 */
  DATE_OUT_OF_PLAN_RANGE: 'DATE_OUT_OF_PLAN_RANGE',
  DATE_MISSING_DAY_DATE: 'DATE_MISSING_DAY_DATE',
  DATE_DUPLICATE_DAY_NO: 'DATE_DUPLICATE_DAY_NO',
} as const;

/** 错误码联合类型。 */
export type IssueCode = (typeof ISSUE_CODES)[keyof typeof ISSUE_CODES];

/** 常见自动修复动作的默认文案。 */
export const AUTO_FIX_LABELS: Readonly<Record<AutoFixActionId, string>> = {
  ignore_reference: '忽略该引用',
  create_placeholder_place: '创建占位地点',
  drop_orphan_rating: '删除该口碑项',
  swap_low_high: '交换节俭价与舒适价',
  clamp_to_zero: '金额归零',
  abs_amount: '取绝对值并标为退款',
  round_budget_amount: '金额四舍五入到元',
  map_enum_nearest: '映射到最近的合法枚举',
  use_plan_dates: '以计划日期为准重排',
  use_itinerary_dates: '以行程日期为准更新计划',
  truncate_days: '裁剪超出区间的行程日',
  drop_invalid_segment: '删除该交通段',
  infer_count_basis: '推断 count_basis',
  restore_protected_token: '还原受保护令牌',
  keep_as_is: '原样导入（保留为游离口碑）',
};

/** 创建一条导入问题。 */
export function makeIssue(options: {
  code: string;
  severity: IssueSeverity;
  category: IssueCategory;
  message: string;
  location: IssueLocation;
  impact: string;
  autoFix?: { actionId: AutoFixActionId; label?: string; note?: string };
  alternatives?: Array<{ actionId: AutoFixActionId; label?: string }>;
}): ImportIssue {
  const issue: ImportIssue = {
    code: options.code,
    severity: options.severity,
    category: options.category,
    message: options.message,
    location: options.location,
    impact: options.impact,
  };
  if (options.autoFix) {
    issue.autoFix = {
      actionId: options.autoFix.actionId,
      label: options.autoFix.label ?? AUTO_FIX_LABELS[options.autoFix.actionId],
      ...(options.autoFix.note ? { note: options.autoFix.note } : {}),
    };
  }
  if (options.alternatives && options.alternatives.length > 0) {
    issue.alternatives = options.alternatives.map((item) => ({
      actionId: item.actionId,
      label: item.label ?? AUTO_FIX_LABELS[item.actionId],
    }));
  }
  return issue;
}

/** 构造定位信息。 */
export function locate(
  path: string,
  label: string,
  extra?: { day_no?: number; place_key?: string; entity?: IssueEntity },
): IssueLocation {
  return { path, label, ...extra };
}
