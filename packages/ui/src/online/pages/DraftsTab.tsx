/**
 * 计划详情页「草稿」Tab：草稿是仅作者可见的待应用方案。
 * 待应用单独展示；其余（已应用 / 已丢弃 / 已过期）折叠到「已处理」。
 * 每个计划每位作者最多保留一份待应用草稿，创建/重新生成时由服务端约束。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import Button from '@mui/material/Button';
import { BackDialog as Dialog } from '../components/BackOverlays.js';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import { isTripV1, type Trip } from '@tripatlas/core';
import { prepareStoredTrip, tripPlanContextFromTrip } from '@tripatlas/core/trip';
import { DraftPrivacyHint } from '../components/DraftPrivacyHint.js';
import { Icon, type IconName } from '../components/Icon.js';
import { formatDateTime } from '../lib/date.js';

import { useOnlineServices } from '../services.js';
import { useActiveRefresh } from '../hooks/useActiveRefresh.js';
import type { DraftSummary } from '../types/drafts.js';
import { isActionablePending as isActionablePendingAt } from '../lib/draftBadge.js';
import { buildReturnState, navigateWithReturn } from '../lib/navigation.js';
import { prefetchDraftWorkspace } from '../lib/prefetchWorkspace.js';

export interface DraftsTabProps {
  planId: string;
  /** 待应用（未过期）数量变化时通知外层刷新 Tab 角标。 */
  onPendingCountChange?: (count: number) => void;
  /** 当前分区是否可见（保活面板隐藏时为 false）；从隐藏切回可见时重新加载草稿列表。 */
  active?: boolean;
}

function isActionablePending(draft: DraftSummary): boolean {
  return isActionablePendingAt(draft, Date.now());
}

function isExpired(draft: DraftSummary): boolean {
  return draft.status === 'expired' || draft.expired;
}

function statusChip(draft: DraftSummary): { label: string; className: string } {
  if (draft.status === 'adopted') return { label: '已应用', className: 'ta-chip ta-chip--on' };
  if (draft.status === 'discarded') return { label: '已丢弃', className: 'ta-chip' };
  if (draft.status === 'rejected') return { label: '已处理', className: 'ta-chip' };
  if (isExpired(draft)) return { label: '已过期', className: 'ta-chip ta-chip--warn' };
  return { label: '待应用', className: 'ta-chip ta-chip--on' };
}

type DraftsErrorKind = 'load' | 'read' | 'validate' | 'discard' | 'create';

interface DraftsError {
  kind: DraftsErrorKind;
  message: string;
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * 校验当前行程可作为新草稿内容：必须是有效 v1 作者态且通过写入前校验。
 * 在丢弃旧草稿前调用，避免校验失败时旧草稿已被丢弃。
 */
function validateDraftSourceTrip(trip: Trip): Trip {
  if (!isTripV1(trip)) throw new Error('当前行程内容无效，无法创建草稿');
  if (trip.days.length === 0 || Object.keys(trip.places ?? {}).length === 0) {
    throw new Error('当前行程还没有内容，无法创建草稿');
  }
  try {
    prepareStoredTrip(trip, tripPlanContextFromTrip(trip));
  } catch (cause) {
    throw new Error(`当前行程内容校验未通过，无法创建草稿：${errorMessage(cause)}`);
  }
  return trip;
}

/** 来源的卡片展示：短标签 + 图标块配色（不暴露内部通道名）。 */
function sourceMeta(channel: DraftSummary['source_channel']): {
  label: string;
  kind: 'ai' | 'platform' | 'manual';
  icon: IconName;
} {
  if (channel === 'ai_mcp') return { label: '外部 AI', kind: 'ai', icon: 'pencil' };
  if (channel === 'platform_ai') return { label: '平台 AI', kind: 'platform', icon: 'sparkles' };
  return { label: '手动整理', kind: 'manual', icon: 'file-text' };
}

export function DraftsTab({ planId, onPendingCountChange, active = true }: DraftsTabProps): JSX.Element {
  const services = useOnlineServices();
  const navigate = useNavigate();
  const location = useLocation();
  const [drafts, setDrafts] = useState<DraftSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<DraftsError | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [discardTarget, setDiscardTarget] = useState<DraftSummary | null>(null);
  const [creating, setCreating] = useState(false);
  const [replaceConfirmOpen, setReplaceConfirmOpen] = useState(false);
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
      setError({ kind: 'load', message: errorMessage(cause) });
    } finally {
      setLoading(false);
    }
  }, [planId, services]);

  useEffect(() => {
    void load();
  }, [load]);
  // 保活面板从其它分区切回时重新校验草稿（AI 改 / 草稿工作台应用后状态会变）。
  useActiveRefresh(active, () => {
    void load();
  });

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
  const handled = drafts
    .filter((draft) => !isActionablePending(draft))
    .sort((a, b) => {
      const aExpired = isExpired(a) ? 1 : 0;
      const bExpired = isExpired(b) ? 1 : 0;
      if (aExpired !== bExpired) return aExpired - bExpired;
      return Date.parse(b.created_at) - Date.parse(a.created_at);
    });

  /** 从当前行程创建一份私有草稿：已有待应用草稿时先确认是否替换。 */
  const doCreateFromCurrent = useCallback(async (replacePending: boolean): Promise<void> => {
    setCreating(true);
    setError(null);
    let stage: 'read' | 'validate' | 'discard' | 'create' = 'read';
    try {
      const pending = drafts.filter(isActionablePending);
      const active = await services.itinerary.getActiveItinerary(planId);
      stage = 'validate';
      if (!active || !active.trip) throw new Error('当前行程还没有内容，无法创建草稿');
      const trip = validateDraftSourceTrip(active.trip);
      if (replacePending && pending.length > 0) {
        stage = 'discard';
        for (const old of pending) {
          await services.drafts.discardDraft(old.id);
        }
      }
      stage = 'create';
      const created = await services.drafts.createDraft(planId, {
        trip,
        source_channel: 'manual',
        base_version_id: active.id,
      });
      await load();
      void prefetchDraftWorkspace(planId, created.id, services).then(() => {
        navigateWithReturn(navigate, location, `/plans/${encodeURIComponent(planId)}/drafts/${created.id}`);
      });
    } catch (cause) {
      setError({ kind: stage, message: errorMessage(cause) });
    } finally {
      setCreating(false);
      setReplaceConfirmOpen(false);
    }
  }, [drafts, load, location, navigate, planId, services]);

  const handleStartCreate = async (): Promise<void> => {
    setError(null);
    try {
      const pending = drafts.filter(isActionablePending);
      if (pending.length > 0) {
        setReplaceConfirmOpen(true);
        return;
      }
    } catch {
      // 读取列表失败时由外层错误提示承担。
    }
    await doCreateFromCurrent(false);
  };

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
      setError({ kind: 'discard', message: errorMessage(cause) });
      setDiscardTarget(null);
    } finally {
      setBusyId(null);
    }
  };

  const renderCard = (draft: DraftSummary, allowDiscard: boolean): JSX.Element => {
    const chip = statusChip(draft);
    const title = draft.title?.trim() || '未命名行程';
    const source = sourceMeta(draft.source_channel);
    const baseText = draft.base_version_id === null ? '首次生成' : '基于创建时的当前行程';
    const summary = draft.trip_summary;
    const actionable = isActionablePending(draft);
    const canDiscard = allowDiscard && actionable;
    const expiryText = actionable && draft.expires_at
      ? `将在 ${formatDateTime(draft.expires_at)} 过期`
      : isExpired(draft)
        ? '已过期（30 天未修改）'
        : '';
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
            <span>{formatDateTime(draft.updated_at ?? draft.created_at)}</span>
            {expiryText ? (
              <span data-testid={`draft-expiry-${draft.id}`}>{expiryText}</span>
            ) : null}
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
              丢弃
            </Button>
          ) : null}
          <Button
            size="small"
            variant={actionable ? 'contained' : 'outlined'}
            onClick={() => {
              // 等待草稿工作台分片与首屏数据就绪再切 URL，进入后首帧即完整工作台。
              void prefetchDraftWorkspace(planId, draft.id, services).then(() => {
                navigateWithReturn(navigate, location, `/plans/${encodeURIComponent(planId)}/drafts/${draft.id}`);
              });
            }}
            data-testid={`draft-open-${draft.id}`}
          >
            {actionable ? '打开' : '查看'}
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
          <h2 className="ta-drafts-tab__title">草稿</h2>
          <DraftPrivacyHint planId={planId} />
        </div>
        <Button
          size="small"
          variant="outlined"
          disabled={creating}
          onClick={() => void handleStartCreate()}
          data-testid="drafts-create-from-current"
        >
          {creating ? '创建中…' : '从当前行程创建草稿'}
        </Button>
      </header>

      {error ? (
        <div className="ta-notice ta-notice--danger" data-testid="drafts-error" style={{ marginTop: 12 }}>
          {error.kind === 'load'
            ? `草稿读取失败：${error.message}`
            : error.kind === 'read'
              ? `读取当前行程失败：${error.message}`
              : error.kind === 'discard'
                ? `丢弃草稿失败：${error.message}`
                : error.kind === 'create'
                  ? `创建草稿失败：${error.message}`
                  : error.message}
          {error.kind === 'load' ? (
            <Button
              size="small"
              variant="outlined"
              style={{ marginLeft: 10 }}
              onClick={() => void load()}
              data-testid="drafts-retry"
            >
              重试
            </Button>
          ) : null}
        </div>
      ) : null}

      {loading && drafts.length === 0 ? (
        <div className="ta-small ta-muted" style={{ marginTop: 16 }} data-testid="drafts-loading">
          正在读取草稿…
        </div>
      ) : error && drafts.length === 0 ? null : drafts.length === 0 ? (
        <div className="ta-drafts-empty" data-testid="drafts-empty">
          <span className="ta-drafts-empty__icon" aria-hidden="true">
            <Icon name="file-text" size={28} />
          </span>
          <b>还没有草稿</b>
          <p className="ta-small ta-muted" style={{ margin: '4px 0 0' }}>
            可以让 AI 基于计划生成一版行程，也可以从当前行程创建草稿。草稿仅自己可见，确认后再应用到当前行程。
          </p>
          <Button
            size="small"
            variant="contained"
            component={Link}
            to={`/templates?plan=${encodeURIComponent(planId)}`}
            state={buildReturnState(location)}
            data-testid="drafts-empty-generate"
          >
            去生成行程
          </Button>
        </div>
      ) : (
        <div className="ta-drafts-tab__sections">
          <section className="ta-drafts-section" data-testid="drafts-section-pending">
            <div className="ta-drafts-section__head">
              <h3 className="ta-drafts-tab__section-title">待应用</h3>
              <span className="ta-drafts-count">{pending.length}</span>
            </div>
            {pending.length > 0 ? (
              <ul className="ta-draft-list">{pending.map((draft) => renderCard(draft, true))}</ul>
            ) : (
              <div className="ta-drafts-none ta-small ta-muted">没有待应用的草稿。</div>
            )}
          </section>

          {handled.length > 0 ? (
            <details className="ta-drafts-handled" data-testid="drafts-section-handled">
              <summary className="ta-drafts-handled__summary">
                <span className="ta-drafts-tab__section-title">已处理</span>
                <span className="ta-drafts-count">{handled.length}</span>
              </summary>
              <ul className="ta-draft-list">{handled.map((draft) => renderCard(draft, false))}</ul>
            </details>
          ) : null}
        </div>
      )}

      <Dialog
        open={replaceConfirmOpen}
        onClose={() => (creating ? undefined : setReplaceConfirmOpen(false))}
        fullWidth
        maxWidth="xs"
        data-testid="draft-replace-confirm-dialog"
      >
        <DialogTitle>已有待应用草稿</DialogTitle>
        <DialogContent>
          <p className="ta-small" style={{ marginTop: 0 }}>
            每位作者同时只保留一份待应用草稿。继续创建会丢弃当前的待应用草稿，再生成一份基于当前行程的新草稿。
          </p>
        </DialogContent>
        <DialogActions>
          <Button
            size="small"
            variant="outlined"
            disabled={creating}
            onClick={() => setReplaceConfirmOpen(false)}
            data-testid="draft-replace-cancel"
          >
            取消
          </Button>
          <Button
            size="small"
            variant="contained"
            disabled={creating}
            onClick={() => void doCreateFromCurrent(true)}
            data-testid="draft-replace-confirm"
          >
            {creating ? '创建中…' : '丢弃旧草稿并创建'}
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog
        open={discardTarget !== null}
        onClose={() => (busyId === null ? setDiscardTarget(null) : undefined)}
        fullWidth
        maxWidth="xs"
        data-testid="draft-list-discard-dialog"
      >
        <DialogTitle>丢弃这份草稿？</DialogTitle>
        <DialogContent>
          <p className="ta-small" style={{ marginTop: 0 }}>
            「{discardTarget?.title?.trim() || '未命名行程'}」会移入已处理，不会改动当前行程。
          </p>
        </DialogContent>
        <DialogActions>
          <Button
            size="small"
            variant="outlined"
            onClick={() => setDiscardTarget(null)}
            disabled={busyId !== null}
            data-testid="draft-list-discard-cancel"
          >
            取消
          </Button>
          <Button
            size="small"
            variant="contained"
            color="error"
            onClick={() => void handleDiscard()}
            disabled={busyId !== null}
            data-testid="draft-list-discard-confirm"
          >
            {busyId ? '正在丢弃…' : '确认丢弃'}
          </Button>
        </DialogActions>
      </Dialog>
    </div>
  );
}

export default DraftsTab;
