/**
 * 计划详情页「草稿」Tab：集中展示待确认 / 已过期 / 已打回 / 已处理草稿。
 * ---------------------------------------------------------------
 * - 待确认（未过期）显示数量角标；
 * - 待确认与已过期草稿可继续查看或放弃；已打回可查看回话；
 * - 已采纳 / 已放弃折叠到「已处理」，方便回看但不打扰；
 * - 自己占一块滚动区域（外层计划页是 flush 布局，不靠整页滚动）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import Button from '@mui/material/Button';
import { draftSourceLabel } from '../components/DraftReview.js';
import { formatDateTime } from '../lib/date.js';
import { useOnlineServices } from '../services.js';
import type { DraftSummary } from '../types/drafts.js';

export interface DraftsTabProps {
  planId: string;
  /** 待确认（未过期）数量变化时通知外层刷新 Tab 角标。 */
  onPendingCountChange?: (count: number) => void;
}

function isActionablePending(draft: DraftSummary): boolean {
  return draft.status === 'pending' && !draft.expired;
}

function isExpired(draft: DraftSummary): boolean {
  return draft.status === 'expired' || draft.expired;
}

function statusChip(draft: DraftSummary): { label: string; className: string } {
  if (draft.status === 'adopted') return { label: '已采纳', className: 'ta-chip ta-chip--on' };
  if (draft.status === 'rejected') return { label: '已打回', className: 'ta-chip ta-chip--warn' };
  if (draft.status === 'discarded') return { label: '已放弃', className: 'ta-chip' };
  if (isExpired(draft)) return { label: '已过期', className: 'ta-chip ta-chip--warn' };
  return { label: '待确认', className: 'ta-chip ta-chip--on' };
}

/** 草稿 Tab。 */
export function DraftsTab({ planId, onPendingCountChange }: DraftsTabProps): JSX.Element {
  const services = useOnlineServices();
  const navigate = useNavigate();
  const [drafts, setDrafts] = useState<DraftSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [discardTarget, setDiscardTarget] = useState<DraftSummary | null>(null);
  const pendingCallbackRef = useRef(onPendingCountChange);
  pendingCallbackRef.current = onPendingCountChange;

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const list = await services.drafts.listDrafts(planId, 'all');
      setDrafts(list);
      pendingCallbackRef.current?.(list.filter(isActionablePending).length);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [planId, services]);

  useEffect(() => {
    void load();
  }, [load]);

  const pending = drafts.filter(isActionablePending);
  const expired = drafts.filter((draft) => !isActionablePending(draft) && isExpired(draft));
  const rejected = drafts.filter((draft) => draft.status === 'rejected');
  const handled = drafts.filter((draft) => draft.status === 'adopted' || draft.status === 'discarded');

  const handleDiscard = async (): Promise<void> => {
    if (!discardTarget || busyId) return;
    const id = discardTarget.id;
    setBusyId(id);
    setError(null);
    try {
      await services.drafts.discardDraft(id);
      setDiscardTarget(null);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setDiscardTarget(null);
    } finally {
      setBusyId(null);
    }
  };

  const renderCard = (draft: DraftSummary, allowDiscard: boolean): JSX.Element => {
    const chip = statusChip(draft);
    const title = draft.title?.trim() || '未命名行程';
    const source = draftSourceLabel(draft.source_channel);
    const baseText = draft.base_version_no === 0 ? '首版' : `基于 v${draft.base_version_no}`;
    const canDiscard = allowDiscard && (draft.status === 'pending' || draft.status === 'expired');
    const openLabel =
      draft.status === 'pending'
        ? draft.source_channel.startsWith('inbox_')
          ? '继续确认'
          : '去评审'
        : draft.status === 'rejected'
          ? '查看回话'
          : '查看';
    return (
      <li key={draft.id} className="ta-draft-card" data-testid={`draft-card-${draft.id}`}>
        <div className="ta-draft-card__main">
          <div className="ta-draft-card__title-row">
            <b className="ta-draft-card__title">{title}</b>
            <span className={chip.className} data-testid={`draft-status-${draft.id}`}>
              {chip.label}
            </span>
          </div>
          <div className="ta-small ta-muted ta-draft-card__meta">
            {source} · {baseText} · {formatDateTime(draft.created_at)}
            {draft.issues_count > 0 ? ` · ${draft.issues_count} 项留意` : ''}
          </div>
        </div>
        <div className="ta-draft-card__actions">
          {canDiscard ? (
            <Button
              size="small"
              variant="outlined"
              color="error"
              onClick={() => setDiscardTarget(draft)}
              disabled={busyId !== null}
              data-testid={`draft-discard-${draft.id}`}
            >
              放弃
            </Button>
          ) : null}
          <Button
            size="small"
            variant={draft.status === 'pending' ? 'contained' : 'outlined'}
            onClick={() => navigate(`/plans/${planId}/drafts/${draft.id}`)}
            data-testid={`draft-open-${draft.id}`}
          >
            {openLabel}
          </Button>
        </div>
      </li>
    );
  };

  return (
    <div className="ta-drafts-tab" data-testid="drafts-tab">
      <div className="ta-drafts-tab__head">
        <div>
          <h2 className="ta-drafts-tab__title">草稿</h2>
          <p className="ta-small ta-muted" style={{ margin: '4px 0 0' }}>
            导入或 AI 修改的草稿会先放在这里，确认后才会成为正式行程。
          </p>
        </div>
        <Button
          size="small"
          variant="outlined"
          onClick={() => void load()}
          disabled={loading || busyId !== null}
          data-testid="drafts-refresh"
        >
          {loading ? '正在读取…' : '刷新'}
        </Button>
      </div>

      {error ? (
        <div className="ta-notice ta-notice--danger" data-testid="drafts-error" style={{ marginTop: 12 }}>
          草稿读取失败：{error}
        </div>
      ) : null}

      {loading && drafts.length === 0 ? (
        <div className="ta-small ta-muted" style={{ marginTop: 16 }} data-testid="drafts-loading">
          正在读取草稿…
        </div>
      ) : drafts.length === 0 ? (
        <div className="ta-drafts-empty" data-testid="drafts-empty">
          <p>还没有草稿。</p>
          <p className="ta-small ta-muted">导入行程或让 AI 修改后，未生效的内容会先出现在这里。</p>
          <Button
            size="small"
            variant="outlined"
            onClick={() => navigate(`/plans/${planId}/import`)}
            data-testid="drafts-empty-import"
          >
            去导入行程
          </Button>
        </div>
      ) : (
        <div className="ta-drafts-tab__sections">
          <section data-testid="drafts-section-pending">
            <h3 className="ta-drafts-tab__section-title">
              待确认{pending.length > 0 ? `（${pending.length}）` : ''}
            </h3>
            {pending.length > 0 ? (
              <ul className="ta-draft-list">{pending.map((draft) => renderCard(draft, true))}</ul>
            ) : (
              <p className="ta-small ta-muted">没有待确认的草稿。</p>
            )}
          </section>

          {expired.length > 0 ? (
            <section data-testid="drafts-section-expired">
              <h3 className="ta-drafts-tab__section-title">已过期（{expired.length}）</h3>
              <ul className="ta-draft-list">{expired.map((draft) => renderCard(draft, true))}</ul>
            </section>
          ) : null}

          {rejected.length > 0 ? (
            <section data-testid="drafts-section-rejected">
              <h3 className="ta-drafts-tab__section-title">已打回（{rejected.length}）</h3>
              <ul className="ta-draft-list">{rejected.map((draft) => renderCard(draft, false))}</ul>
            </section>
          ) : null}

          {handled.length > 0 ? (
            <details className="ta-drafts-handled" data-testid="drafts-section-handled">
              <summary className="ta-drafts-tab__section-title">已处理（{handled.length}）</summary>
              <ul className="ta-draft-list">{handled.map((draft) => renderCard(draft, false))}</ul>
            </details>
          ) : null}
        </div>
      )}

      {discardTarget ? (
        <div
          className="ta-modal-backdrop"
          data-testid="draft-list-discard-dialog"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && busyId === null) setDiscardTarget(null);
          }}
        >
          <div className="ta-modal ta-discard-dialog" role="dialog" aria-modal="true" aria-label="放弃这份草稿">
            <div className="ta-modal__head">
              <b>放弃这份草稿？</b>
            </div>
            <div className="ta-modal__body">
              <p className="ta-small" style={{ marginTop: 0 }}>
                「{discardTarget.title?.trim() || '未命名行程'}」会被移出待确认列表，不会改动现有行程。
              </p>
              <div className="ta-review-reject__btns">
                <Button
                  size="small"
                  variant="outlined"
                  onClick={() => setDiscardTarget(null)}
                  disabled={busyId !== null}
                  data-testid="draft-list-discard-cancel"
                >
                  先留着
                </Button>
                <Button
                  size="small"
                  variant="contained"
                  color="error"
                  onClick={() => void handleDiscard()}
                  disabled={busyId !== null}
                  data-testid="draft-list-discard-confirm"
                >
                  {busyId ? '正在放弃…' : '确认放弃'}
                </Button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export default DraftsTab;
