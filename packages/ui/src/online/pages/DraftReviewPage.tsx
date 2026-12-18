/**
 * 草稿页（`/plans/:planId/drafts/:draftId`）。
 * ---------------------------------------------------------------
 * 按来源分流：
 * - 导入草稿（粘贴 / 文件）：轻量的「确认导入」页，只能采纳或放弃；
 * - AI / MCP / 手动草稿：单栏两视图（改动 / 完整行程），移动端与桌面共用一套布局。
 *
 * 性能约束：首屏只读草稿本身，不请求版本列表与版本内容；
 * 只有用户主动切到「改前」时才按需读取对应版本。行程正文由共享渲染器以
 * 静态只读模式挂载（不内联运行时脚本、不启动监听与地图、整页单滚动）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import type { DraftView } from '../types/drafts.js';
import { useOnlineServices } from '../services.js';
import { DraftReview, type DraftCompareTarget } from '../components/DraftReview.js';
import { DraftChangeList } from '../components/DraftChangeList.js';
import { DraftItineraryView } from '../components/DraftItineraryView.js';
import { DraftActionBar } from '../components/DraftActionBar.js';
import { Icon } from '../components/Icon.js';
import { ImportDraftConfirm } from './ImportDraftConfirm.js';
import { resolveBackTarget, scrollElementToTop } from '../lib/navigation.js';
import type { ItineraryVersionDetail, ItineraryVersionSummary } from '../types/domain.js';
import type { DiffTargets, TripDiff } from '@tripatlas/core/edit';

/** 改动总数（按行计）。 */
function countChanges(diff: TripDiff | null): number {
  if (!diff) return 0;
  const dayLines = diff.days
    .filter((day) => day.changed)
    .reduce((sum, day) => sum + day.lines.length, 0);
  const sectionLines = diff.sections.reduce((sum, section) => sum + section.lines.length, 0);
  return dayLines + sectionLines;
}

/** 草稿页。 */
export function DraftReviewPage(): JSX.Element {
  const services = useOnlineServices();
  const { planId, draftId } = useParams<{ planId: string; draftId: string }>();
  const navigate = useNavigate();
  const location = useLocation();

  const [draft, setDraft] = useState<DraftView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [rejectError, setRejectError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [compareTarget, setCompareTarget] = useState<DraftCompareTarget>('base');
  const [activeTab, setActiveTab] = useState<'changes' | 'itinerary'>('changes');
  /** 完整行程第一次打开后才挂载；之后切回改动视图时保留其状态（改前 / 改后选择不丢）。 */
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
  const contentRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const tabsRef = useRef<HTMLDivElement | null>(null);

  /** 切换「改动 / 完整行程」：只滚动一次到内容顶部，避开吸顶页签。 */
  const switchTab = useCallback((next: 'changes' | 'itinerary'): void => {
    if (next === 'itinerary') setItineraryVisited(true);
    setActiveTab(next);
    requestAnimationFrame(() => {
      scrollElementToTop(pageRef.current, bodyRef.current, (tabsRef.current?.offsetHeight ?? 46) + 20);
    });
  }, []);

  /** 按来源返回上一层；直接打开或刷新时回到草稿列表。 */
  const handleBack = useCallback((): void => {
    if (!planId) return;
    const target = resolveBackTarget(location, `/plans/${planId}/drafts`);
    navigate(target.to, { state: target.state });
  }, [location, navigate, planId]);

  /** 读草稿；不预取版本列表 / 版本内容。 */
  const load = useCallback(async (): Promise<void> => {
    if (!draftId) return;
    setLoading(true);
    setLoadError(null);
    setActionError(null);
    setRejectError(null);
    setNotice(null);
    setActiveDay(null);
    setJumpTargets(null);
    setJumpKey(0);
    setActiveTab('changes');
    setItineraryVisited(false);
    setBeforeRequested(false);
    setBeforeVersion(null);
    setBeforeLoading(false);
    setBeforeError(null);
    summariesRef.current = null;
    beforeCacheRef.current = {};
    beforeSeqRef.current += 1;
    try {
      const next = await services.drafts.getDraft(draftId);
      setDraft(next);
      setCompareTarget(next.conflict ? 'current' : 'base');
    } catch (cause) {
      setLoadError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [draftId, services]);

  useEffect(() => {
    void load();
  }, [load]);

  const isImportDraft = (draft?.source_channel ?? '').startsWith('inbox_');
  const isFirstVersion = draft?.base_version_no === 0;

  /** 当前最新版本号（冲突用；无需额外请求）。 */
  const currentVersionNo = useMemo<number | null>(() => {
    if (!draft) return null;
    if (draft.conflict) return draft.conflict.current_version_no;
    return draft.base_version_no;
  }, [draft]);

  /** 当前对比使用的差异（首版恒为 null）。 */
  const activeDiff = useMemo(() => {
    if (!draft || isFirstVersion) return null;
    return compareTarget === 'current' && draft.conflict ? draft.conflict_diff : draft.diff;
  }, [compareTarget, draft, isFirstVersion]);

  const changeTotal = useMemo(() => countChanges(activeDiff), [activeDiff]);
  /** 与当前生效版本比较的差异：用于“内容没变就不升级版本”的门禁。 */
  const currentDiff = useMemo(() => {
    if (!draft || isFirstVersion) return null;
    return draft.conflict ? draft.conflict_diff : draft.diff;
  }, [draft, isFirstVersion]);
  const noChanges = Boolean(currentDiff !== null && !currentDiff.has_changes);

  /** 按需读取某个对比目标对应的「改前」版本内容。 */
  const loadBefore = useCallback(
    async (target: DraftCompareTarget): Promise<void> => {
      if (!planId || !draft || isFirstVersion) return;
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
        const versionNo =
          target === 'current' && draft.conflict ? draft.conflict.current_version_no : draft.base_version_no;
        const summary = summaries.find((version) => version.version_no === versionNo);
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

  /** 切换对比目标。 */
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

  /** 用户主动切到改前视图。 */
  const handleRequestBefore = useCallback((): void => {
    setBeforeRequested(true);
    if (beforeVersion) return;
    void loadBefore(compareTarget);
  }, [beforeVersion, compareTarget, loadBefore]);

  /** 全部采纳。 */
  const handleAdopt = useCallback(async (): Promise<void> => {
    if (!draft || draft.expired || draft.status !== 'pending' || noChanges) return;
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      await services.drafts.adoptDraft(draft.id);
      if (planId) navigate(`/plans/${planId}/itinerary`);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }, [draft, planId, navigate, services, noChanges]);

  /** 打回（草稿保留）。 */
  const handleReject = useCallback(
    async (reply: string): Promise<void> => {
      if (!draft) return;
      setBusy(true);
      setRejectError(null);
      try {
        const updated = await services.drafts.rejectDraft(draft.id, reply);
        setDraft((prev) =>
          prev
            ? {
                ...prev,
                ...(updated && typeof updated === 'object' ? updated : {}),
                status: 'rejected',
                reply: updated?.reply ?? reply,
              }
            : prev,
        );
        setNotice('已打回并复制回话，可以把回话发给 AI 让它再改一版。');
      } catch (cause) {
        setRejectError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setBusy(false);
      }
    },
    [draft, services],
  );

  /** 跳到完整行程的某一天并高亮。 */
  const jumpToDay = useCallback((dayNo: number): void => {
    setItineraryVisited(true);
    setActiveTab('itinerary');
    setJumpTargets(null);
    setActiveDay(dayNo);
    setFocusTick((tick) => tick + 1);
  }, []);

  /** 跳到完整行程的具体位置（交通段 / 地点详情 / 预算 / 住宿 / 提醒等）。 */
  const handleJumpTargets = useCallback((targets: DiffTargets): void => {
    setItineraryVisited(true);
    setActiveTab('itinerary');
    setJumpTargets(targets);
    setJumpKey((key) => key + 1);
    const target = targets.after ?? targets.before;
    if (target && (target.kind === 'day' || target.kind === 'segment')) setActiveDay(target.day_no);
  }, []);

  /** 在完整行程视图里点日期（跳到该天）。 */
  const handleSelectDay = useCallback((dayNo: number | null): void => {
    setJumpTargets(null);
    setActiveDay(dayNo);
    setFocusTick((tick) => tick + 1);
  }, []);

  if (!planId || !draftId) return <div>缺少必要的地址参数</div>;

  if (loading) {
    return (
      <div data-testid="draft-review-page" className="ta-review-page ta-review-page--center">
        <CircularProgress size={28} />
      </div>
    );
  }

  if (loadError || !draft) {
    return (
      <div data-testid="draft-review-page" className="ta-review-page">
        <div className="ta-review-head">
          <h1>评审改动</h1>
        </div>
        <div className="ta-notice ta-notice--danger ta-notice--stack" data-testid="draft-review-load-error">
          <div className="ta-notice__body">读取失败：{loadError ?? '草稿不存在'}</div>
          <div className="ta-notice__actions">
            <Button
              type="button"
              size="small"
              variant="outlined"
              onClick={() => void load()}
              data-testid="draft-review-reload"
            >
              重新加载
            </Button>
          </div>
        </div>
      </div>
    );
  }

  /* 导入草稿：走轻量的「确认导入」页。 */
  if (isImportDraft) {
    return <ImportDraftConfirm planId={planId} draft={draft} onReload={() => void load()} />;
  }

  const tripTitle = (draft.payload && typeof draft.payload.title === 'string' && draft.payload.title.trim()) || '我的行程';
  const beforePayload = beforeVersion?.data ?? null;
  const beforeLabel =
    compareTarget === 'current'
      ? `当前 v${draft.conflict?.current_version_no ?? ''}`
      : `改前 v${draft.base_version_no}`;
  /** 当前对比目标是否有可看的「改前」。 */
  const canShowBefore = !isFirstVersion && activeDiff !== null;
  const missingBeforeText =
    compareTarget === 'current' ? '当前版本内容暂不可用，只能查看改后内容。' : '基准版本已删除，只能查看改后内容。';

  return (
    <div ref={pageRef} data-testid="draft-review-page" className="ta-review-page">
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
        <div>
          <h1 className="ta-review-title">{isFirstVersion ? '首版行程' : '修改草稿'}</h1>
          <p className="ta-muted ta-small ta-review-subtitle">
            {isFirstVersion
              ? `《${tripTitle}》首次生成：先完整看看内容，采纳后就会成为正式行程。`
              : `《${tripTitle}》的修改草稿：先看改了什么，再决定采纳或打回。`}
          </p>
        </div>
      </header>

      {draft.expired ? (
        <div className="ta-notice ta-notice--warn" style={{ marginBottom: 12 }} data-testid="draft-review-expired-banner">
          这份草稿已过期，仍可查看内容，但不能采纳或打回。
        </div>
      ) : null}

      <DraftReview
        draft={draft}
        currentVersionNo={currentVersionNo}
        expired={draft.expired}
        error={actionError}
        notice={notice}
        isFirstVersion={isFirstVersion}
        noChanges={noChanges}
        compareTarget={compareTarget}
        onCompareTargetChange={handleCompareTargetChange}
        onRetryAdopt={() => void handleAdopt()}
        onSelectIssueDay={jumpToDay}
      />

      {noChanges ? (
        <div className="ta-notice ta-notice--info" style={{ marginBottom: 12 }} data-testid="draft-no-changes">
          这份草稿与当前版本内容完全一致，不会生成新版本，可在草稿列表放弃。
        </div>
      ) : null}

      {!isFirstVersion ? (
        <div
          ref={tabsRef}
          className="ta-review-tabs"
          role="tablist"
          aria-label="草稿内容视图"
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

      <div ref={contentRef} className="ta-review-content">
        <div ref={bodyRef} className="ta-review-body">
        {isFirstVersion ? (
          <DraftItineraryView
            payload={draft.payload}
            beforePayload={null}
            beforeLabel=""
            showCompare={false}
            missingBeforeText=""
            changedDayNos={[]}
            activeDay={activeDay}
            focusKey={focusTick}
            onActiveDayChange={handleSelectDay}
            jumpTargets={jumpTargets}
            jumpKey={jumpKey}
            resetKey={draft.id}
          />
        ) : (
          <>
            <div style={{ display: activeTab === 'changes' ? undefined : 'none' }}>
              {activeDiff ? (
                <DraftChangeList
                  diff={activeDiff}
                  activeDay={activeDay}
                  onSelectDay={jumpToDay}
                  onJump={handleJumpTargets}
                />
              ) : (
                <section className="ta-card ta-review-changes" data-testid="draft-change-list">
                  <div className="ta-review-side__head">
                    <b>改了什么</b>
                  </div>
                  <p className="ta-muted ta-small">基准版本已删除，暂时无法对比改动，只能查看改后内容。</p>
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
                <DraftItineraryView
                  payload={draft.payload}
                  beforePayload={beforePayload}
                  beforeLabel={beforeLabel}
                  showCompare={canShowBefore}
                  loadingBefore={beforeLoading}
                  beforeError={beforeError}
                  onRetryBefore={() => {
                    delete beforeCacheRef.current[compareTarget];
                    void loadBefore(compareTarget);
                  }}
                  missingBeforeText={missingBeforeText}
                  onRequestBefore={handleRequestBefore}
                  changedDayNos={activeDiff?.changed_day_nos ?? []}
                  activeDay={activeDay}
                  focusKey={focusTick}
                  onActiveDayChange={handleSelectDay}
                  jumpTargets={jumpTargets}
                  jumpKey={jumpKey}
                  resetKey={draft.id}
                />
              </div>
            ) : null}
          </>
        )}
        </div>
      </div>

      <DraftActionBar
        draft={draft}
        diff={activeDiff}
        isFirstVersion={isFirstVersion}
        busy={busy}
        expired={draft.expired}
        onAdopt={() => void handleAdopt()}
        onReject={handleReject}
        noChanges={noChanges}
        rejectError={rejectError}
        onOpenReject={() => setRejectError(null)}
        replyBaseLabel={
          compareTarget === 'current' && draft.conflict
            ? `当前版本 v${draft.conflict.current_version_no}`
            : `基准版本 v${draft.base_version_no}`
        }
      />
    </div>
  );
}

export default DraftReviewPage;
