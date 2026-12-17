/**
 * 导入草稿确认页（来源为粘贴 / 文件的草稿）。
 * ---------------------------------------------------------------
 * 只做三件事：看完整行程、看还需要留意什么、采纳或放弃。
 * 不出现给 AI 的打回话术、版本对比与导出原文；行程正文用共享渲染器的静态只读模式。
 */
import { useCallback, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import Button from '@mui/material/Button';
import { DraftItineraryView } from '../components/DraftItineraryView.js';
import { draftSourceLabel } from '../components/DraftReview.js';
import { sanitizeImportCopy } from '../lib/importIssueCopy.js';
import { useOnlineServices } from '../services.js';
import type { DraftView } from '../types/drafts.js';

/** 状态文案。 */
function statusText(draft: DraftView): string | null {
  if (draft.status === 'rejected') return '已打回';
  if (draft.status === 'adopted') return '已采纳';
  if (draft.status === 'discarded') return '已放弃';
  if (draft.expired) return '已过期';
  return null;
}

/** 导入草稿确认页属性。 */
export interface ImportDraftConfirmProps {
  planId: string;
  draft: DraftView;
  /** 加载失败时重新读取草稿。 */
  onReload?: () => void;
}

/** 导入草稿确认页。 */
export function ImportDraftConfirm({ planId, draft }: ImportDraftConfirmProps): JSX.Element {
  const services = useOnlineServices();
  const navigate = useNavigate();
  const [busy, setBusy] = useState<'adopt' | 'discard' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [activeDay, setActiveDay] = useState<number | null>(null);
  const [focusTick, setFocusTick] = useState(0);

  const trip = draft.payload;
  const tripTitle = (trip?.title ?? '').trim() || '我的行程';
  const placeCount = trip?.places?.length ?? 0;
  const segmentCount = trip?.segments?.length ?? 0;
  const budgetCount = trip?.budget_items?.length ?? 0;
  const days = trip?.days?.length ?? 0;
  const status = statusText(draft);
  const pending = draft.status === 'pending';
  const canAdopt = pending && !draft.expired;
  const canDiscard = pending;

  const handleJumpDay = useCallback((dayNo: number): void => {
    setActiveDay(dayNo);
    setFocusTick((tick) => tick + 1);
  }, []);

  const handleAdopt = async (): Promise<void> => {
    if (!canAdopt || busy) return;
    setBusy('adopt');
    setActionError(null);
    try {
      await services.drafts.adoptDraft(draft.id);
      navigate(`/plans/${planId}/itinerary`);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  const handleDiscard = async (): Promise<void> => {
    if (!canDiscard || busy) return;
    setBusy('discard');
    setActionError(null);
    try {
      await services.drafts.discardDraft(draft.id);
      setDiscardOpen(false);
      navigate(`/plans/${planId}/itinerary`);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
      setDiscardOpen(false);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div data-testid="import-draft-confirm" className="ta-review-page ta-import-confirm">
      <header className="ta-review-head">
        <Link to={`/plans/${planId}/itinerary`} className="ta-review-back" data-testid="draft-review-back">
          ← 返回行程
        </Link>
        <div>
          <h1 className="ta-review-title">确认导入</h1>
          <p className="ta-muted ta-small ta-review-subtitle">
            《{tripTitle}》的导入草稿：确认内容后采纳为正式行程，或放弃这份草稿。
          </p>
        </div>
      </header>

      {draft.expired && pending ? (
        <div className="ta-notice ta-notice--warn" style={{ marginBottom: 12 }} data-testid="draft-review-expired-banner">
          这份导入草稿已过期，仍可查看内容或放弃，但不能再采纳。
        </div>
      ) : null}

      <section className="ta-card ta-import-confirm__summary" data-testid="draft-review">
        <div className="ta-review-summary__row">
          <b>导入内容概览</b>
          <span className="ta-muted ta-small" data-testid="draft-review-source">
            来源：{draftSourceLabel(draft.source_channel)}
          </span>
          {status ? (
            <span className="ta-chip" data-testid="draft-review-status">
              {status}
            </span>
          ) : null}
        </div>
        <div className="ta-small ta-muted" data-testid="draft-review-base">
          {draft.base_version_no > 0
            ? `采纳后会成为新的正式版本，并替换当前行程（基于 v${draft.base_version_no}）。`
            : '采纳后成为正式行程的 v1。'}
        </div>
        <div className="ta-small ta-import-summary" data-testid="import-summary">
          {days} 天 · {placeCount} 个地点 · {segmentCount} 段交通 · {budgetCount} 条预算
        </div>

        {draft.issues.length > 0 ? (
          <div className="ta-import-confirm__notes" data-testid="draft-review-issues">
            <div className="ta-import-confirm__notes-title">还需要留意（{draft.issues.length} 项）</div>
            <ul>
              {draft.issues.map((issue, index) => (
                <li key={`${issue.code}-${index}`} data-testid="draft-review-issue">
                  {sanitizeImportCopy(issue.message)}
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <div className="ta-small" style={{ marginTop: 8, color: 'var(--accent)' }}>
            没有需要特别留意的事项。
          </div>
        )}

        {!pending && !draft.expired ? (
          <div className="ta-notice ta-notice--info" style={{ marginTop: 10 }} data-testid="draft-review-notice">
            {draft.status === 'rejected'
              ? '这份导入草稿已打回，不能再采纳。'
              : draft.status === 'adopted'
                ? '这份草稿已采纳。'
                : '这份草稿已放弃。'}
          </div>
        ) : null}

        {actionError ? (
          <div className="ta-notice ta-notice--danger" style={{ marginTop: 10 }} data-testid="draft-review-error">
            {actionError}
          </div>
        ) : null}
      </section>

      <section className="ta-card ta-import-confirm__body">
        <DraftItineraryView
          payload={trip}
          beforePayload={null}
          beforeLabel=""
          showCompare={false}
          missingBeforeText="确认内容后采纳为正式行程。"
          changedDayNos={[]}
          activeDay={activeDay}
          focusKey={focusTick}
          onActiveDayChange={handleJumpDay}
        />
      </section>

      <div className="ta-import-actions ta-review-actions" data-testid="draft-action-bar">
        <div className="ta-review-actions__inner">
          <div className="ta-review-actions__summary ta-small">
            {canAdopt
              ? '采纳后会成为新的正式版本，之前的历史版本仍可找回。'
              : draft.expired && pending
                ? '草稿已过期，只能查看或放弃。'
                : '这份草稿已处理，不能再采纳。'}
          </div>
          <div className="ta-review-actions__buttons">
            {canDiscard ? (
              <Button
                size="small"
                variant="outlined"
                color="error"
                onClick={() => setDiscardOpen(true)}
                disabled={busy !== null}
                data-testid="draft-discard"
              >
                放弃草稿
              </Button>
            ) : null}
            <Button
              size="small"
              variant="contained"
              onClick={() => void handleAdopt()}
              disabled={!canAdopt || busy !== null}
              data-testid="draft-review-adopt"
            >
              {busy === 'adopt' ? '正在采纳…' : '采纳为正式行程'}
            </Button>
          </div>
        </div>
      </div>

      {discardOpen ? (
        <div
          className="ta-modal-backdrop"
          data-testid="draft-discard-dialog"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && busy === null) setDiscardOpen(false);
          }}
        >
          <div className="ta-modal ta-discard-dialog" role="dialog" aria-modal="true" aria-label="放弃这份导入草稿">
            <div className="ta-modal__head">
              <b>放弃这份导入草稿？</b>
            </div>
            <div className="ta-modal__body">
              <p className="ta-small" style={{ marginTop: 0 }}>
                放弃后草稿会从待确认列表里移除，不会改动现有行程。
              </p>
              <div className="ta-review-reject__btns">
                <Button
                  size="small"
                  variant="outlined"
                  onClick={() => setDiscardOpen(false)}
                  disabled={busy !== null}
                  data-testid="draft-discard-cancel"
                >
                  先留着
                </Button>
                <Button
                  size="small"
                  variant="contained"
                  color="error"
                  onClick={() => void handleDiscard()}
                  disabled={busy !== null}
                  data-testid="draft-discard-confirm"
                >
                  {busy === 'discard' ? '正在放弃…' : '确认放弃'}
                </Button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export default ImportDraftConfirm;
