/**
 * 导入草稿确认页（来源为粘贴 / 文件的草稿）。
 * ---------------------------------------------------------------
 * - 首版导入：看完整行程、确认保留项，采纳或放弃；
 * - 已有行程的导入：先看改动与冲突提醒，再决定采纳为哪个版本；
 * - 不可采纳草稿（只认出文字 / 空行程）：只能查看或放弃；
 * - 过期 / 已处理草稿状态明确，不再出现没有任何可操作按钮的死路。
 * - 行程正文用共享渲染器的静态只读模式；改前版本仅在用户主动切换时按需读取。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import Button from '@mui/material/Button';
import { IMPORT_DRAFT_NOT_ADOPTABLE_CODE } from '@tripatlas/core';
import type { DiffTargets, TripDiff } from '@tripatlas/core/edit';
import { DraftChangeList } from '../components/DraftChangeList.js';
import { DraftConflictNotice } from '../components/DraftConflictNotice.js';
import { DraftItineraryView } from '../components/DraftItineraryView.js';
import { Icon } from '../components/Icon.js';
import type { DraftCompareTarget } from '../components/DraftReview.js';
import { sanitizeImportCopy } from '../lib/importIssueCopy.js';
import { clearImportSession } from '../lib/importSession.js';
import { resolveBackTarget, scrollElementToTop } from '../lib/navigation.js';
import { useOnlineServices } from '../services.js';
import type { DraftView } from '../types/drafts.js';
import type { ItineraryVersionDetail, ItineraryVersionSummary } from '../types/domain.js';

/** 改动总数（按行计）。 */
function countChanges(diff: TripDiff | null): number {
  if (!diff) return 0;
  const dayLines = diff.days
    .filter((day) => day.changed)
    .reduce((sum, day) => sum + day.lines.length, 0);
  const sectionLines = diff.sections.reduce((sum, section) => sum + section.lines.length, 0);
  return dayLines + sectionLines;
}

/** 状态文案。 */
function statusText(draft: DraftView): string | null {
  if (draft.status === 'rejected') return '已打回';
  if (draft.status === 'adopted') return '已采纳';
  if (draft.status === 'discarded') return '已放弃';
  if (draft.expired || draft.status === 'expired') return '已过期';
  return null;
}

/** 导入草稿确认页属性。 */
export interface ImportDraftConfirmProps {
  planId: string;
  draft: DraftView;
  /** 操作失败且草稿状态可能已变化时重新读取草稿。 */
  onReload?: () => void;
}

/** 导入草稿确认页。 */
export function ImportDraftConfirm({ planId, draft, onReload }: ImportDraftConfirmProps): JSX.Element {
  const services = useOnlineServices();
  const navigate = useNavigate();
  const location = useLocation();
  const [busy, setBusy] = useState<'adopt' | 'discard' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [compareTarget, setCompareTarget] = useState<DraftCompareTarget>(() =>
    draft.conflict ? 'current' : 'base',
  );
  const [activeTab, setActiveTab] = useState<'changes' | 'itinerary'>(() =>
    draft.base_version_id !== null ? 'changes' : 'itinerary',
  );
  const [itineraryVisited, setItineraryVisited] = useState(false);
  const [activeDay, setActiveDay] = useState<number | null>(null);
  const [focusTick, setFocusTick] = useState(0);
  const [jumpTargets, setJumpTargets] = useState<DiffTargets | null>(null);
  const [jumpKey, setJumpKey] = useState(0);

  /** 改前内容：按需加载并按对比目标缓存。 */
  const [beforeRequested, setBeforeRequested] = useState(false);
  const [beforeVersion, setBeforeVersion] = useState<ItineraryVersionDetail | null>(null);
  const [beforeLoading, setBeforeLoading] = useState(false);
  const [beforeError, setBeforeError] = useState<string | null>(null);
  const summariesRef = useRef<ItineraryVersionSummary[] | null>(null);
  const beforeCacheRef = useRef<Partial<Record<DraftCompareTarget, ItineraryVersionDetail | null>>>({});
  const beforeSeqRef = useRef(0);
  const pageRef = useRef<HTMLDivElement | null>(null);
  const tabsRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLElement | null>(null);

  /**
   * 切换「改动 / 完整行程」：只把新内容顶部对齐到吸顶页签下方一次。
   * 按天定位由 DraftItineraryView 自己滚动，避免两次滚动互相打架。
   */
  const switchTab = useCallback((next: 'changes' | 'itinerary'): void => {
    if (next === 'itinerary') setItineraryVisited(true);
    setActiveTab(next);
    requestAnimationFrame(() => {
      const offset = (tabsRef.current?.offsetHeight ?? 46) + 20;
      scrollElementToTop(pageRef.current, bodyRef.current, offset);
    });
  }, []);

  const handleBack = useCallback((): void => {
    const target = resolveBackTarget(location, `/plans/${planId}/drafts`);
    navigate(target.to, { state: target.state });
  }, [location, navigate, planId]);

  /* 切到另一份草稿时重置本地视图状态。 */
  useEffect(() => {
    setCompareTarget(draft.conflict ? 'current' : 'base');
    setActiveTab(draft.base_version_id !== null ? 'changes' : 'itinerary');
    setItineraryVisited(false);
    setActiveDay(null);
    setFocusTick(0);
    setJumpTargets(null);
    setJumpKey(0);
    setActionError(null);
    setBeforeRequested(false);
    setBeforeVersion(null);
    setBeforeLoading(false);
    setBeforeError(null);
    summariesRef.current = null;
    beforeCacheRef.current = {};
    beforeSeqRef.current += 1;
  }, [draft.id, draft.conflict, draft.base_version_id]);

  const trip = draft.payload;
  const placeCount = trip?.places?.length ?? 0;
  const segmentCount = trip?.segments?.length ?? 0;
  const budgetCount = trip?.budget_items?.length ?? 0;
  const days = trip?.days?.length ?? 0;
  const status = statusText(draft);
  const isFirstVersion = draft.base_version_id === null;
  const isExpired = draft.expired || draft.status === 'expired';
  /** 过期草稿在仓储里仍是 pending，可以放弃；已采纳/已打回/已放弃不可放弃。 */
  const isPendingStored = draft.status === 'pending' || draft.status === 'expired';
  const isReferenceOnly =
    draft.issues.some((issue) => issue.code === IMPORT_DRAFT_NOT_ADOPTABLE_CODE) || days === 0;
  const currentDiff = draft.conflict ? draft.conflict_diff : draft.diff;
  /** 与当前生效版本完全一致：不需要生成新版本。 */
  const noChanges = !isFirstVersion && currentDiff !== null && !currentDiff.has_changes;
  const canAdopt = draft.status === 'pending' && !isExpired && !isReferenceOnly && !noChanges;
  const canDiscard = isPendingStored;

  const keptIssues = useMemo(() => draft.issues.filter((issue) => issue.kept), [draft.issues]);
  const otherIssues = useMemo(
    () =>
      draft.issues.filter(
        (issue) => !issue.kept && issue.code !== IMPORT_DRAFT_NOT_ADOPTABLE_CODE,
      ),
    [draft.issues],
  );

  const currentVersionNo = draft.conflict?.current_version_no ?? draft.base_version_no;
  const targetVersionNo = currentVersionNo + 1;

  /** 当前对比使用的差异（首版恒为 null）。 */
  const activeDiff = useMemo(() => {
    if (isFirstVersion) return null;
    return compareTarget === 'current' && draft.conflict ? draft.conflict_diff : draft.diff;
  }, [compareTarget, draft, isFirstVersion]);
  const changeTotal = useMemo(() => countChanges(activeDiff), [activeDiff]);

  /** 按需读取某个对比目标对应的「改前」版本内容。 */
  const loadBefore = useCallback(
    async (target: DraftCompareTarget): Promise<void> => {
      if (!planId || isFirstVersion) return;
      const cached = beforeCacheRef.current;
      if (Object.prototype.hasOwnProperty.call(cached, target)) {
        setBeforeVersion(cached[target] ?? null);
        setBeforeError(null);
        setBeforeLoading(false);
        return;
      }
      const seq = beforeSeqRef.current + 1;
      beforeSeqRef.current = seq;
      setBeforeLoading(true);
      setBeforeError(null);
      try {
        let summaries = summariesRef.current;
        if (!summaries) {
          summaries = await services.itinerary.listVersions(planId);
          summariesRef.current = summaries;
        }
        const versionId =
          target === 'current' && draft.conflict ? draft.conflict.current_version_id : draft.base_version_id;
        const summary = summaries.find((version) => version.id === versionId);
        let detail: ItineraryVersionDetail | null = null;
        if (summary) detail = await services.itinerary.getVersionDetail(planId, summary.id);
        beforeCacheRef.current[target] = detail;
        if (seq === beforeSeqRef.current) setBeforeVersion(detail);
      } catch (cause) {
        if (seq === beforeSeqRef.current) {
          setBeforeError(cause instanceof Error ? cause.message : String(cause));
        }
      } finally {
        if (seq === beforeSeqRef.current) setBeforeLoading(false);
      }
    },
    [draft, isFirstVersion, planId, services],
  );

  const handleCompareTargetChange = useCallback(
    (target: DraftCompareTarget): void => {
      setJumpTargets(null);
      setCompareTarget(target);
      const cached = beforeCacheRef.current;
      if (beforeRequested) {
        if (Object.prototype.hasOwnProperty.call(cached, target)) {
          setBeforeVersion(cached[target] ?? null);
          setBeforeError(null);
        } else {
          setBeforeVersion(null);
          void loadBefore(target);
        }
      }
    },
    [beforeRequested, loadBefore],
  );

  const handleRequestBefore = useCallback((): void => {
    setBeforeRequested(true);
    if (beforeVersion) return;
    void loadBefore(compareTarget);
  }, [beforeVersion, compareTarget, loadBefore]);

  const handleJumpDay = useCallback((dayNo: number): void => {
    setItineraryVisited(true);
    setActiveTab('itinerary');
    setJumpTargets(null);
    setActiveDay(dayNo);
    setFocusTick((tick) => tick + 1);
  }, []);

  const handleJumpTargets = useCallback((targets: DiffTargets): void => {
    setItineraryVisited(true);
    setActiveTab('itinerary');
    setJumpTargets(targets);
    setJumpKey((key) => key + 1);
    const target = targets.after ?? targets.before;
    if (target && (target.kind === 'day' || target.kind === 'segment')) setActiveDay(target.day_no);
  }, []);

  const handleSelectDay = useCallback((dayNo: number | null): void => {
    setJumpTargets(null);
    setActiveDay(dayNo);
    setFocusTick((tick) => tick + 1);
  }, []);

  const handleAdopt = async (): Promise<void> => {
    if (!canAdopt || noChanges || busy) return;
    setBusy('adopt');
    setActionError(null);
    try {
      await services.drafts.adoptDraft(draft.id);
      clearImportSession(planId);
      navigate(`/plans/${planId}/itinerary`);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setActionError(message);
      // 过期 / 已被处理 / 不可采纳：刷新草稿状态，避免按钮继续可点。
      if (/过期|已打回|已放弃|已采纳|不完整|不能采纳/.test(message)) onReload?.();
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
      clearImportSession(planId);
      setDiscardOpen(false);
      const target = resolveBackTarget(location, `/plans/${planId}/drafts`);
      navigate(target.to, { state: target.state });
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
      setDiscardOpen(false);
    } finally {
      setBusy(null);
    }
  };

  const beforePayload = beforeVersion?.data ?? null;
  const beforeLabel =
    compareTarget === 'current'
      ? `当前 v${draft.conflict?.current_version_no ?? ''}`
      : `改前 v${draft.base_version_no}`;
  const canShowBefore = !isFirstVersion && activeDiff !== null;
  const missingBeforeText =
    compareTarget === 'current' ? '当前版本内容暂不可用，只能查看改后内容。' : '基准版本已删除，只能查看改后内容。';
  const adoptLabel = isFirstVersion ? '采纳为正式行程' : `采纳为 v${targetVersionNo}`;

  const itineraryView = (showCompare: boolean) => (
    <DraftItineraryView
      payload={trip}
      beforePayload={beforePayload}
      beforeLabel={beforeLabel}
      showCompare={showCompare}
      loadingBefore={beforeLoading}
      beforeError={beforeError}
      onRetryBefore={() => {
        delete beforeCacheRef.current[compareTarget];
        void loadBefore(compareTarget);
      }}
      missingBeforeText={isFirstVersion ? '' : missingBeforeText}
      onRequestBefore={handleRequestBefore}
      changedDayNos={activeDiff?.changed_day_nos ?? []}
      activeDay={activeDay}
      focusKey={focusTick}
      onActiveDayChange={handleSelectDay}
      jumpTargets={jumpTargets}
      jumpKey={jumpKey}
      resetKey={draft.id}
    />
  );

  return (
    <div ref={pageRef} data-testid="import-draft-confirm" className="ta-review-page ta-import-confirm">
      <header className="ta-review-head">
        <Button
          variant="outlined"
          size="small"
          className="ta-back-button"
          startIcon={<Icon name="arrow-left" size={16} />}
          data-testid="draft-review-back"
          onClick={handleBack}
        >
          返回
        </Button>
        <h1 className="ta-review-title">确认导入</h1>
      </header>

      {isExpired && isPendingStored ? (
        <div className="ta-notice ta-notice--warn" style={{ marginBottom: 12 }} data-testid="draft-review-expired-banner">
          这份导入草稿已过期，仍可查看内容或放弃，但不能再采纳。
        </div>
      ) : null}

      <section className="ta-card ta-import-confirm__summary" data-testid="draft-review">
        <div className="ta-review-summary__row">
          <b>导入内容概览</b>
          <span className="ta-muted ta-small" data-testid="draft-review-source">
            来源：导入
          </span>
          {status ? (
            <span className="ta-chip" data-testid="draft-review-status">
              {status}
            </span>
          ) : null}
        </div>
        <div className="ta-small ta-import-summary" data-testid="import-summary">
          {days} 天 · {placeCount} 个地点 · {segmentCount} 段交通 · {budgetCount} 条预算
        </div>

        {isReferenceOnly ? (
          <div className="ta-notice ta-notice--warn" style={{ marginTop: 10 }} data-testid="draft-review-reference-notice">
            这份草稿内容不完整，只能查看，不能采纳为正式行程。请整理成完整行程后重新导入。
          </div>
        ) : null}

        {noChanges && isPendingStored ? (
          <div className="ta-notice ta-notice--info" style={{ marginTop: 10 }} data-testid="draft-no-changes">
            这份草稿与当前版本内容完全一致，不会生成新版本，可以直接放弃。
          </div>
        ) : null}

        {keptIssues.length > 0 ? (
          <div className="ta-import-confirm__notes" data-testid="draft-review-kept">
            <div className="ta-import-confirm__notes-title">已选择原样保留（{keptIssues.length} 项）</div>
            <ul>
              {keptIssues.map((issue, index) => (
                <li key={`${issue.code}-${index}`} data-testid="draft-review-kept-item">
                  {sanitizeImportCopy(issue.message)}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {otherIssues.length > 0 ? (
          <div className="ta-import-confirm__notes" data-testid="draft-review-issues">
            <div className="ta-import-confirm__notes-title">还需要留意（{otherIssues.length} 项）</div>
            <ul>
              {otherIssues.map((issue, index) => (
                <li key={`${issue.code}-${index}`} data-testid="draft-review-issue">
                  {sanitizeImportCopy(issue.message)}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {draft.status === 'rejected' || draft.status === 'adopted' || draft.status === 'discarded' ? (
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

      {draft.conflict && !isFirstVersion && draft.conflict_diff ? (
        <DraftConflictNotice
          baseVersionNo={draft.conflict.base_version_no}
          currentVersionNo={draft.conflict.current_version_no}
          compareTarget={compareTarget}
          onCompareTargetChange={handleCompareTargetChange}
        />
      ) : null}

      {!isFirstVersion ? (
        <div
          ref={tabsRef}
          className="ta-review-tabs"
          role="tablist"
          aria-label="导入草稿内容视图"
          data-testid="draft-review-tabs"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'changes'}
            className={activeTab === 'changes' ? 'ta-review-tab ta-review-tab--on' : 'ta-review-tab'}
            data-testid="draft-tab-changes"
            onClick={() => switchTab('changes')}
          >
            改动{activeDiff && changeTotal > 0 ? ` (${changeTotal})` : ''}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'itinerary'}
            className={activeTab === 'itinerary' ? 'ta-review-tab ta-review-tab--on' : 'ta-review-tab'}
            data-testid="draft-tab-itinerary"
            onClick={() => switchTab('itinerary')}
          >
            完整行程
          </button>
        </div>
      ) : null}

      <section ref={bodyRef} className="ta-import-confirm__body">
        {isFirstVersion ? (
          itineraryView(false)
        ) : (
          <>
            <div style={{ display: activeTab === 'changes' ? undefined : 'none' }}>
              {activeDiff ? (
                <DraftChangeList
                  diff={activeDiff}
                  activeDay={activeDay}
                  onSelectDay={handleJumpDay}
                  onJump={handleJumpTargets}
                />
              ) : (
                <section className="ta-card ta-review-changes" data-testid="draft-change-list">
                  <p className="ta-muted ta-small" style={{ margin: '0 0 8px' }}>
                    基准版本已删除，暂时无法对比改动，只能查看改后内容。
                  </p>
                  <Button
                    type="button"
                    size="small"
                    variant="outlined"
                    onClick={() => switchTab('itinerary')}
                    data-testid="draft-open-itinerary"
                  >
                    查看完整行程
                  </Button>
                </section>
              )}
            </div>
            {itineraryVisited ? (
              <div style={{ display: activeTab === 'itinerary' ? undefined : 'none' }}>
                {itineraryView(canShowBefore)}
              </div>
            ) : null}
          </>
        )}
      </section>

      <div className="ta-import-actions ta-review-actions" data-testid="draft-action-bar">
        <div className="ta-review-actions__inner">
          {canAdopt ? (
            <div className="ta-review-actions__summary ta-small">
              {isFirstVersion ? '采纳后成为正式行程 v1' : `采纳后生成 v${targetVersionNo}，替换当前 v${currentVersionNo}`}
            </div>
          ) : null}
          <div className="ta-review-actions__buttons">
            {canDiscard ? (
              <Button
                size="small"
                variant={noChanges ? 'contained' : 'outlined'}
                color="error"
                onClick={() => setDiscardOpen(true)}
                disabled={busy !== null}
                data-testid="draft-discard"
              >
                放弃草稿
              </Button>
            ) : null}
            {!isReferenceOnly ? (
              <Button
                size="small"
                variant="contained"
                onClick={() => void handleAdopt()}
                disabled={!canAdopt || busy !== null}
                data-testid="draft-review-adopt"
              >
                {busy === 'adopt' ? '正在采纳…' : noChanges ? '无需采纳' : adoptLabel}
              </Button>
            ) : null}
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
