/**
 * 计划详情页「草稿」Tab：集中展示待确认 / 已过期 / 已打回 / 已处理草稿。
 * ---------------------------------------------------------------
 * - 唯一草稿入口：待确认数量已在计划页 Tab 角标上提示，这里不再放行程页横幅；
 * - 待确认与已过期草稿可继续查看或放弃；已打回可查看回话；
 * - 已采纳 / 已放弃折叠到「已处理」，方便回看但不打扰；
 * - 进入 Tab、窗口重新聚焦 / 可见时自动刷新，不提供手动刷新按钮；
 * - 自己占一块滚动区域（外层计划页是 flush 布局，不靠整页滚动）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import Button from '@mui/material/Button';
import { Icon, type IconName } from '../components/Icon.js';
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

/** 来源的卡片展示：短标签 + 图标块配色（不暴露内部通道名）。 */
function sourceMeta(channel: DraftSummary['source_channel']): {
  label: string;
  kind: 'import' | 'ai' | 'platform' | 'manual';
  icon: IconName;
} {
  if (channel === 'ai_mcp') return { label: '外部 AI', kind: 'ai', icon: 'pencil' };
  if (channel === 'platform_ai') return { label: '平台 AI', kind: 'platform', icon: 'sparkles' };
  if (channel === 'manual') return { label: '手动整理', kind: 'manual', icon: 'file-text' };
  return { label: '导入', kind: 'import', icon: 'upload' };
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

  /* 从草稿页返回或切回窗口时自动刷新（不再需要手动刷新按钮）。 */
  useEffect(() => {
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') void load();
    };
    window.addEventListener('focus', onVisible);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('focus', onVisible);
      document.removeEventListener('visibilitychange', onVisible);
    };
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
    const source = sourceMeta(draft.source_channel);
    const baseText = draft.base_version_no === 0 ? '首版' : `基于 v${draft.base_version_no}`;
    const summary = draft.trip_summary;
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
      <li
        key={draft.id}
        className={`ta-draft-card ta-draft-card--${source.kind}`}
        data-testid={`draft-card-${draft.id}`}
      >
        <div className="ta-draft-card__tile" aria-hidden="true">
          <Icon name={source.icon} size={20} />
        </div>
        <div className="ta-draft-card__main">
          <div className="ta-draft-card__title-row">
            <b className="ta-draft-card__title">{title}</b>
            <span className={chip.className} data-testid={`draft-status-${draft.id}`}>
              {chip.label}
            </span>
          </div>
          <div className="ta-draft-card__meta">
            <span className="ta-draft-source-tag">{source.label}</span>
            <span>{baseText}</span>
            {summary ? (
              <span>
                {summary.days} 天 · {summary.places} 个地点 · {summary.budget_items} 条预算
              </span>
            ) : null}
            <span>{formatDateTime(draft.created_at)}</span>
            {draft.issues_count > 0 ? (
              <span className="ta-draft-card__issues">{draft.issues_count} 项留意</span>
            ) : null}
          </div>
        </div>
        <div className="ta-draft-card__actions">
          {canDiscard ? (
            <Button
              size="small"
              variant="text"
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
      <header className="ta-drafts-head">
        <div className="ta-drafts-head__main">
          <span className="ta-drafts-head__icon" aria-hidden="true">
            <Icon name="file-text" size={22} />
          </span>
          <div>
            <h2 className="ta-drafts-tab__title">草稿</h2>
            <p className="ta-small ta-muted ta-drafts-head__sub">
              导入或 AI 修改的内容会先放在这里，确认后才会成为正式行程。
            </p>
          </div>
        </div>
        {drafts.length > 0 ? (
          <div className="ta-drafts-stats" aria-label="草稿数量概览">
            <span className="ta-drafts-stat ta-drafts-stat--pending">
              待确认 <b>{pending.length}</b>
            </span>
            <span className="ta-drafts-stat">
              已过期 <b>{expired.length}</b>
            </span>
            <span className="ta-drafts-stat">
              已打回 <b>{rejected.length}</b>
            </span>
            <span className="ta-drafts-stat">
              已处理 <b>{handled.length}</b>
            </span>
          </div>
        ) : null}
      </header>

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
          <span className="ta-drafts-empty__icon" aria-hidden="true">
            <Icon name="file-text" size={28} />
          </span>
          <b>还没有草稿</b>
          <p className="ta-small ta-muted">
            导入行程或让 AI 修改后，未生效的内容会先出现在这里，不会直接改动正式行程。
          </p>
          <Button
            size="small"
            variant="contained"
            onClick={() => navigate(`/plans/${planId}/import`)}
            data-testid="drafts-empty-import"
          >
            去导入行程
          </Button>
        </div>
      ) : (
        <div className="ta-drafts-tab__sections">
          <section className="ta-drafts-section" data-testid="drafts-section-pending">
            <div className="ta-drafts-section__head">
              <h3 className="ta-drafts-tab__section-title">待确认</h3>
              <span className="ta-drafts-count">{pending.length}</span>
              <span className="ta-small ta-muted">需要你看一眼，确认后才会成为正式行程</span>
            </div>
            {pending.length > 0 ? (
              <ul className="ta-draft-list">{pending.map((draft) => renderCard(draft, true))}</ul>
            ) : (
              <div className="ta-drafts-none ta-small ta-muted">没有待确认的草稿。</div>
            )}
          </section>

          {expired.length > 0 ? (
            <section className="ta-drafts-section" data-testid="drafts-section-expired">
              <div className="ta-drafts-section__head">
                <h3 className="ta-drafts-tab__section-title">已过期</h3>
                <span className="ta-drafts-count">{expired.length}</span>
                <span className="ta-small ta-muted">已过期草稿只能查看或放弃，不能再采纳</span>
              </div>
              <ul className="ta-draft-list">{expired.map((draft) => renderCard(draft, true))}</ul>
            </section>
          ) : null}

          {rejected.length > 0 ? (
            <section className="ta-drafts-section" data-testid="drafts-section-rejected">
              <div className="ta-drafts-section__head">
                <h3 className="ta-drafts-tab__section-title">已打回</h3>
                <span className="ta-drafts-count">{rejected.length}</span>
                <span className="ta-small ta-muted">已打回的草稿不能再采纳，可查看当时回话</span>
              </div>
              <ul className="ta-draft-list">{rejected.map((draft) => renderCard(draft, false))}</ul>
            </section>
          ) : null}

          {handled.length > 0 ? (
            <details className="ta-drafts-handled" data-testid="drafts-section-handled">
              <summary className="ta-drafts-handled__summary">
                <span className="ta-drafts-tab__section-title">已处理</span>
                <span className="ta-drafts-count">{handled.length}</span>
                <span className="ta-small ta-muted">已采纳或已放弃的记录</span>
              </summary>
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
