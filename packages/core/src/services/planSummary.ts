/**
 * 计划摘要指标（本地与在线服务端共用）。
 * 输入由各端仓储汇总为标量，输出字段口径保持一致：
 * 有效成员数、行程版本统计、账单合计与当前生效版本的预算估算。
 */
import { estimateBudgetYuan } from '@tripatlas/shared/budget';

/** 摘要计算的输入指标。 */
export interface PlanSummaryMetricsInput {
  /** 有效（active）成员数量。 */
  memberCount: number;
  /** 行程版本总数。 */
  itineraryVersionCount: number;
  /** 最新行程版本号（没有版本时为 0）。 */
  latestVersionNo: number;
  /** 当前生效的行程版本 id（可能为空）。 */
  latestActiveVersionId?: string;
  /** 最新行程版本标题（可能为空）。 */
  latestVersionTitle?: string;
  /** 当前生效版本的行程数据（对象或 `data_json` 字符串）。 */
  activeVersionData?: unknown;
  /** 出行人数；异常值按 1 人估算。 */
  travelers: number;
  /** 对当前查看者可见的未删除账单合计（分）。 */
  expenseTotalCents: number;
}

/** 摘要聚合结果。 */
export interface PlanSummaryMetrics {
  member_count: number;
  itinerary_version_count: number;
  latest_version_no: number;
  latest_active_version_id?: string;
  latest_version_title?: string;
  expense_total_cents: number;
  budget_estimate_yuan: number;
}

/** 汇总计划摘要指标；缺失生效版本时预算估算为 0。 */
export function summarizePlanMetrics(input: PlanSummaryMetricsInput): PlanSummaryMetrics {
  return {
    member_count: Math.max(0, Math.trunc(input.memberCount)),
    itinerary_version_count: Math.max(0, Math.trunc(input.itineraryVersionCount)),
    latest_version_no: Math.max(0, Math.trunc(input.latestVersionNo)),
    ...(input.latestActiveVersionId ? { latest_active_version_id: input.latestActiveVersionId } : {}),
    ...(input.latestVersionTitle ? { latest_version_title: input.latestVersionTitle } : {}),
    expense_total_cents: Math.max(0, Math.trunc(input.expenseTotalCents)),
    budget_estimate_yuan:
      input.activeVersionData === undefined
        ? 0
        : estimateBudgetYuan(input.activeVersionData, input.travelers),
  };
}
