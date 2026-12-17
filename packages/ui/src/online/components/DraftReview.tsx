/**
 * 草稿评审信息卡（概览）。
 * ---------------------------------------------------------------
 * 只负责「这份草稿是否要确认、有哪些需要留意、版本冲突怎么比」；
 * 改动清单、行程视图与操作栏由页面编排。
 */
import Button from '@mui/material/Button';
import type { DraftView } from '../types/drafts.js';
import { sanitizeImportCopy } from '../lib/importIssueCopy.js';

/** 对比目标：基准版本 / 当前最新版本（冲突时看会覆盖什么）。 */
export type DraftCompareTarget = 'base' | 'current';

/** 评审信息卡属性。 */
export interface DraftReviewProps {
  draft: DraftView;
  currentVersionNo: number | null;
  expired: boolean;
  error: string | null;
  notice: string | null;
  /** 首版草稿（base_version_no = 0）：没有“改前”，不展示基准对比。 */
  isFirstVersion: boolean;
  /** 与当前版本内容一致：无需采纳、不会升级版本。 */
  noChanges?: boolean;
  compareTarget: DraftCompareTarget;
  onCompareTargetChange: (target: DraftCompareTarget) => void;
  onRetryAdopt: () => void;
  /** 点击某条可定位的留意事项 → 跳到完整行程对应天。 */
  onSelectIssueDay?: (dayNo: number) => void;
}

/** 来源文案（不暴露内部通道代号）。 */
export function draftSourceLabel(channel: string): string {
  if (channel === 'platform_ai') return '平台内生成';
  if (channel === 'ai_mcp') return '外部 AI';
  if (channel === 'manual') return '手动整理';
  if (channel.startsWith('inbox_')) return '导入待确认';
  return '导入';
}

/** 状态文案。 */
function statusLabel(status: DraftView['status']): string | null {
  if (status === 'rejected') return '已打回';
  if (status === 'adopted') return '已采纳';
  if (status === 'discarded') return '已放弃';
  return null;
}

/** 从留意事项的字段里取出可定位的天。 */
function issueDay(fields: string[] | undefined): number | null {
  for (const field of fields ?? []) {
    const match = /^days\.(\d+)$/.exec(field);
    if (match) return Number(match[1]);
  }
  return null;
}

/** 草稿评审信息卡。 */
export function DraftReview({
  draft,
  currentVersionNo,
  expired,
  error,
  notice,
  isFirstVersion,
  noChanges = false,
  compareTarget,
  onCompareTargetChange,
  onRetryAdopt,
  onSelectIssueDay,
}: DraftReviewProps): JSX.Element {
  const verdict = noChanges ? '无需采纳' : draft.issues.length === 0 ? '能采纳' : '要确认';
  const conflict = draft.conflict;
  const hasConflict = conflict !== null;
  const status = statusLabel(draft.status);

  return (
    <section className="ta-card ta-review-summary" data-testid="draft-review">
      <div className="ta-review-summary__row">
        <span className="ta-review-summary__verdict" data-testid="draft-review-verdict">
          判定：
          <b style={{ color: noChanges ? 'var(--sub)' : draft.issues.length === 0 ? 'var(--accent)' : 'var(--city)' }}>
            {verdict}
          </b>
          {draft.issues.length > 0 ? `（${draft.issues.length} 项需要留意）` : ''}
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

      <div className="ta-small ta-muted" data-testid="draft-review-base">
        {isFirstVersion
          ? '首版行程（首次导入）：采纳后作为 v1 生效。'
          : draft.base_version_no > 0
            ? `基于版本：v${draft.base_version_no}${hasConflict && currentVersionNo !== null ? ` · 当前最新 v${currentVersionNo}` : ''}`
            : '基准版本已删除，只能查看改后内容。'}
      </div>

      {draft.issues.length > 0 ? (
        <details className="ta-review-issues" open data-testid="draft-review-issues">
          <summary className="ta-review-issues__title">需要留意（{draft.issues.length} 项）</summary>
          <ul>
            {draft.issues.map((issue, index) => {
              const dayNo = issueDay(issue.fields);
              return (
                <li key={`${issue.code}-${index}`} data-testid="draft-review-issue">
                  <span>{sanitizeImportCopy(issue.message)}</span>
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
        <div className="ta-notice ta-notice--warn ta-review-conflict" data-testid="draft-review-conflict">
          <div>
            这份草稿基于 v{conflict.base_version_no}，当前已经更新到 v{conflict.current_version_no}。
            采纳会整份替换当前版本，与当前版本不同的内容都会被覆盖。默认先看会覆盖什么。
          </div>
          <div className="ta-review-conflict__switch">
            <button
              type="button"
              className={compareTarget === 'current' ? 'ta-chip ta-chip--on' : 'ta-chip'}
              data-testid="compare-target-current"
              onClick={() => onCompareTargetChange('current')}
            >
              和当前版本 v{conflict.current_version_no} 比（看会覆盖什么）
            </button>
            <button
              type="button"
              className={compareTarget === 'base' ? 'ta-chip ta-chip--on' : 'ta-chip'}
              data-testid="compare-target-base"
              onClick={() => onCompareTargetChange('base')}
            >
              和原基准 v{conflict.base_version_no} 比
            </button>
          </div>
        </div>
      ) : null}

      {expired ? (
        <div className="ta-notice ta-notice--warn" style={{ marginTop: 10 }} data-testid="draft-review-expired">
          这份草稿已过期，仍可查看内容，但不能采纳或打回。
        </div>
      ) : null}

      {error ? (
        <div className="ta-notice ta-notice--danger" style={{ marginTop: 10 }} data-testid="draft-review-error">
          {error}
          <Button size="small" sx={{ ml: 1 }} onClick={onRetryAdopt} disabled={expired}>
            重试采纳
          </Button>
        </div>
      ) : null}
      {notice ? (
        <div className="ta-notice ta-notice--info" style={{ marginTop: 10 }} data-testid="draft-review-notice">
          {notice}
        </div>
      ) : null}
    </section>
  );
}

export default DraftReview;
