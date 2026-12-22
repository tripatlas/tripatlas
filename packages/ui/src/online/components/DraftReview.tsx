/**
 * 草稿评审信息卡（概览）。
 * ---------------------------------------------------------------
 * 只负责「这份草稿是否要确认、有哪些需要留意、版本冲突怎么比」；
 * 改动清单、行程视图与操作栏由页面编排。
 */
import { describeDraftPlanSync } from '@tripatlas/core';
import type { DraftView } from '../types/drafts.js';
import { DraftConflictNotice } from './DraftConflictNotice.js';

/** 对比目标：基准版本 / 当前最新版本（冲突时看会覆盖什么）。 */
export type DraftCompareTarget = 'base' | 'current';

/** 评审信息卡属性。 */
export interface DraftReviewProps {
  draft: DraftView;
  currentVersionNo: number | null;
  /** 首版草稿（base_version_id 为 null）：没有“改前”，不展示基准对比。 */
  isFirstVersion: boolean;
  /** 与当前版本内容一致：无需采纳、不会升级版本。 */
  noChanges?: boolean;
  compareTarget: DraftCompareTarget;
  onCompareTargetChange: (target: DraftCompareTarget) => void;
  /** 点击某条可定位的留意事项 → 跳到逐日对比对应天。 */
  onSelectIssueDay?: (dayNo: number) => void;
}

/** 来源文案（不暴露内部通道代号）。 */
export function draftSourceLabel(channel: string): string {
  if (channel === 'platform_ai') return '平台内生成';
  if (channel === 'ai_mcp') return '外部 AI';
  return '手动整理';
}

/** 状态文案。 */
function statusLabel(status: DraftView['status']): string | null {
  if (status === 'rejected') return '已打回';
  if (status === 'adopted') return '已采纳';
  if (status === 'discarded') return '已放弃';
  return null;
}

/** 从留意事项的字段路径里取出可定位的天（0-based 路径 → 1-based 天号）。 */
function issueDay(path: string): number | null {
  const match = /^days(?:\[(\d+)\]|\.(\d+))/.exec(path);
  if (!match) return null;
  return Number(match[1] ?? match[2]) + 1;
}

/** 草稿评审信息卡。 */
export function DraftReview({
  draft,
  currentVersionNo,
  isFirstVersion,
  noChanges = false,
  compareTarget,
  onCompareTargetChange,
  onSelectIssueDay,
}: DraftReviewProps): JSX.Element {
  const visibleIssues = draft.issues.filter(
    (issue) => issue.code !== 'TRIP_PLACE_UNRESOLVED' && issue.code !== 'TRIP_PLACE_APPROXIMATE',
  );
  const verdict = noChanges ? '无需采纳' : visibleIssues.length === 0 ? '能采纳' : '要确认';
  const conflict = draft.conflict;
  const hasConflict = conflict !== null;
  const status = statusLabel(draft.status);
  const planSyncText = describeDraftPlanSync(draft.plan_sync);

  return (
    <section className="ta-card ta-review-summary" data-testid="draft-review">
      <div className="ta-review-summary__row">
        <span className="ta-review-summary__verdict" data-testid="draft-review-verdict">
          判定：
          <b style={{ color: noChanges ? 'var(--sub)' : visibleIssues.length === 0 ? 'var(--accent)' : 'var(--city)' }}>
            {verdict}
          </b>
          {visibleIssues.length > 0 ? `（${visibleIssues.length} 项需要留意）` : ''}
        </span>
        <span className="ta-muted ta-small" data-testid="draft-review-source">
          来源：{draftSourceLabel(draft.source_channel)}
        </span>
        {status ? (
          <span className="ta-chip ta-chip--on" data-testid="draft-review-status">
            {status}
          </span>
        ) : null}
      </div>

      <div className="ta-review-summary__meta">
        <span className="ta-small ta-muted" data-testid="draft-review-base">
          {isFirstVersion
            ? '首版行程 · 采纳后作为 v1 生效'
            : draft.base_version_id
              ? `基于 v${draft.base_version_no}${hasConflict && currentVersionNo !== null ? ` · 当前最新 v${currentVersionNo}` : ''}`
              : '基准版本已删除，只能查看改后内容'}
        </span>
        {planSyncText ? (
          <span className="ta-small ta-muted" data-testid="draft-review-plan-sync">
            计划同步：{planSyncText}（预算上限、人数与出发地不会自动调整）
          </span>
        ) : null}
      </div>

      {draft.ai_reply ? (
        <details className="ta-review-ai-reply" data-testid="draft-review-ai-reply">
          <summary>AI 修改说明</summary>
          <p>{draft.ai_reply}</p>
        </details>
      ) : null}

      {visibleIssues.length > 0 ? (
        <details className="ta-review-issues" data-testid="draft-review-issues">
          <summary className="ta-review-issues__title">需要留意（{visibleIssues.length} 项）</summary>
          <ul>
            {visibleIssues.map((issue, index) => {
              const dayNo = issueDay(issue.path);
              return (
                <li key={`${issue.code}-${index}`} data-testid="draft-review-issue">
                  <span>{issue.message}</span>
                  {dayNo !== null && onSelectIssueDay ? (
                    <button
                      type="button"
                      className="ta-link-button"
                      data-testid="draft-review-issue-jump"
                      onClick={() => onSelectIssueDay(dayNo)}
                    >
                      去第 {dayNo} 天看
                    </button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </details>
      ) : null}

      {conflict && !isFirstVersion && draft.conflict_diff ? (
        <DraftConflictNotice
          baseVersionNo={conflict.base_version_no}
          currentVersionNo={conflict.current_version_no}
          compareTarget={compareTarget}
          onCompareTargetChange={onCompareTargetChange}
        />
      ) : null}

    </section>
  );
}

export default DraftReview;
