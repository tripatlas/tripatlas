/**
 * 草稿域共享规则：状态、来源通道、保留期、过期推导与基准冲突。
 * 本地核心与服务端共用这些定义，不各自维护一份阈值或状态集合。
 */
import type { DraftRecord } from '../domain/types.js';
import type { TripIssue } from '../trip/validate.js';

/** 草稿保留期（天）。 */
export const DRAFT_TTL_DAYS = 30;

/** 草稿持久化状态；过期由 `expires_at` 时间推导，不单独落库。 */
export const DRAFT_STATUSES = ['pending', 'adopted', 'rejected', 'discarded'] as const;
export type DraftStatus = (typeof DRAFT_STATUSES)[number];

/** 对外可见状态（含由时间推导出的 `expired`）。 */
export type DraftEffectiveStatus = DraftStatus | 'expired';

/** 草稿来源通道。 */
export const DRAFT_SOURCE_CHANNELS = ['ai_mcp', 'platform_ai', 'manual'] as const;
export type DraftSourceChannel = (typeof DRAFT_SOURCE_CHANNELS)[number];

/** 草稿提示项（与核心 `TripIssue` 同一结构：校验 / 编译 / 接入侧说明）。 */
export type DraftIssue = TripIssue;

/** 由坐标面板单独呈现的解析提示码，不计入草稿列表与评审页的「需要留意」。 */
const DRAFT_GEOMETRY_ISSUE_CODES: ReadonlySet<string> = new Set([
  'TRIP_PLACE_UNRESOLVED',
  'TRIP_PLACE_APPROXIMATE',
]);

/** 是否为评审页「需要留意」中展示的提示项（坐标解析类提示单独呈现）。 */
export function isDraftReviewIssue(issue: DraftIssue): boolean {
  return !DRAFT_GEOMETRY_ISSUE_CODES.has(issue.code);
}

/** 过滤出评审页「需要留意」中展示的提示项。 */
export function draftReviewIssues(issues: readonly DraftIssue[]): DraftIssue[] {
  return issues.filter(isDraftReviewIssue);
}

/** 评审页可见留意项条数；草稿列表 `issues_count` 与评审页共用同一口径。 */
export function countDraftReviewIssues(issues: readonly DraftIssue[]): number {
  let count = 0;
  for (const issue of issues) {
    if (isDraftReviewIssue(issue)) count += 1;
  }
  return count;
}

/** 基准版本落后当前版本时的冲突提示；版本 ID 用于定位，版本号仅用于展示。 */
export interface DraftConflict {
  base_version_id: string;
  current_version_id: string;
  base_version_no: number;
  current_version_no: number;
}

/** 仅在基准版本 ID 与当前版本 ID 不一致时返回冲突。 */
export function buildDraftConflict(
  baseVersionId: string | null,
  currentVersionId: string | null,
  baseVersionNo: number,
  currentVersionNo: number,
): DraftConflict | null {
  return baseVersionId !== null && currentVersionId !== null && baseVersionId !== currentVersionId
    ? {
        base_version_id: baseVersionId,
        current_version_id: currentVersionId,
        base_version_no: baseVersionNo,
        current_version_no: currentVersionNo,
      }
    : null;
}

/** 只有待处理草稿会随时间过期；已采纳 / 已打回保持终态。 */
export function isDraftExpired(
  status: DraftRecord['status'] | string,
  expiresAt: string,
  at: string,
): boolean {
  if (status !== 'pending') return false;
  return Date.parse(expiresAt) <= Date.parse(at);
}
