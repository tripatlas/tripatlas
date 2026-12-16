/**
 * 草稿评审页（`/plans/:planId/drafts/:draftId`）。
 * ---------------------------------------------------------------
 * 两种形态：
 * - 首版草稿（base_version_no = 0）：没有“改前”，不加载基准版本、不展示改动清单和对比视图；
 *   只展示完整行程、需确认事项与「采纳为首版」。
 * - 更新草稿：左侧「改了什么」（结构化 diff，原值 → 新值），右侧同源预览（改后 / 改前），
 *   底部固定操作栏；存在版本冲突时可切换「和基准版本比 / 和当前版本比」。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import CircularProgress from '@mui/material/CircularProgress';
import type { DraftView } from '../types/drafts.js';
import { useOnlineServices } from '../services.js';
import { DraftReview, type DraftCompareTarget } from '../components/DraftReview.js';
import { DraftChangeList } from '../components/DraftChangeList.js';
import { DraftPreview } from '../components/DraftPreview.js';
import { DraftActionBar } from '../components/DraftActionBar.js';
import type { ItineraryVersionDetail, ItineraryVersionSummary } from '../types/domain.js';

/** 草稿评审页。 */
export function DraftReviewPage(): JSX.Element {
  const services = useOnlineServices();
  const { planId, draftId } = useParams<{ planId: string; draftId: string }>();
  const navigate = useNavigate();

  const [draft, setDraft] = useState<DraftView | null>(null);
  const [versions, setVersions] = useState<ItineraryVersionSummary[]>([]);
  const [baseVersion, setBaseVersion] = useState<ItineraryVersionDetail | null>(null);
  const [currentVersion, setCurrentVersion] = useState<ItineraryVersionDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [compareTarget, setCompareTarget] = useState<DraftCompareTarget>('base');
  const [activeDay, setActiveDay] = useState<number | null>(null);
  const [focusTick, setFocusTick] = useState(0);

  const previewRef = useRef<HTMLDivElement>(null);

  /** 加载草稿；只有更新草稿才需要基准版本 / 当前版本内容。 */
  const load = useCallback(async (): Promise<void> => {
    if (!draftId) return;
    setLoading(true);
    setLoadError(null);
    setBaseVersion(null);
    setCurrentVersion(null);
    setCompareTarget('base');
    setActiveDay(null);
    setActionError(null);
    setNotice(null);
    try {
      const next = await services.drafts.getDraft(draftId);
      setDraft(next);
      if (!planId) return;
      if (next.base_version_no <= 0) {
        // 首版草稿：不需要版本列表，也就不请求基准版本。
        setVersions([]);
        return;
      }
      const summaries = await services.itinerary.listVersions(planId);
      setVersions(summaries);
      const baseSummary = summaries.find((version) => version.version_no === next.base_version_no);
      if (baseSummary) setBaseVersion(await services.itinerary.getVersionDetail(planId, baseSummary.id));
      if (next.conflict) {
        const currentSummary = summaries.find(
          (version) => version.version_no === next.conflict?.current_version_no,
        );
        if (currentSummary) {
          setCurrentVersion(await services.itinerary.getVersionDetail(planId, currentSummary.id));
        }
      }
    } catch (cause) {
      setLoadError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [draftId, planId, services]);

  useEffect(() => {
    void load();
  }, [load]);

  const isFirstVersion = draft?.base_version_no === 0;

  /** 当前最新版本号（提示冲突用）。 */
  const currentVersionNo = useMemo<number | null>(() => {
    if (versions.length > 0) return versions.reduce((max, version) => Math.max(max, version.version_no), 0);
    if (draft?.conflict) return draft.conflict.current_version_no;
    return draft ? draft.base_version_no : null;
  }, [versions, draft]);

  /** 当前对比使用的差异（首版恒为 null）。 */
  const activeDiff = useMemo(() => {
    if (!draft || isFirstVersion) return null;
    return compareTarget === 'current' ? draft.conflict_diff : draft.diff;
  }, [compareTarget, draft, isFirstVersion]);

  /** 当前对比目标对应的“改前”内容。 */
  const beforeVersion = compareTarget === 'current' ? currentVersion : baseVersion;
  const beforePayload = beforeVersion?.data ?? null;
  const beforeLabel =
    compareTarget === 'current' ? `当前 v${draft?.conflict?.current_version_no ?? ''}` : `改前 v${draft?.base_version_no ?? ''}`;
  const showCompare = !isFirstVersion && beforePayload !== null;

  /** 全部采纳。 */
  const handleAdopt = useCallback(async (): Promise<void> => {
    if (!draft || draft.expired || draft.status !== 'pending') return;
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
  }, [draft, planId, navigate, services]);

  /** 打回（草稿保留，可再采纳）。 */
  const handleReject = useCallback(
    async (reply: string): Promise<void> => {
      if (!draft) return;
      setBusy(true);
      setActionError(null);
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
        setActionError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setBusy(false);
      }
    },
    [draft, services],
  );

  /** 定位到预览区。 */
  const handlePreview = useCallback((): void => {
    previewRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  }, []);

  /** 聚焦某一天：即使重复点击同一天也重新滚动并高亮。 */
  const handleSelectDay = useCallback((dayNo: number): void => {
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
        <div className="ta-notice ta-notice--danger" data-testid="draft-review-load-error">
          读取失败：{loadError ?? '草稿不存在'}
        </div>
        <button type="button" className="ta-chip" onClick={() => void load()} data-testid="draft-review-reload">
          重新加载
        </button>
      </div>
    );
  }

  const tripTitle = (draft.payload && typeof draft.payload.title === 'string' && draft.payload.title.trim()) || '我的行程';

  return (
    <div data-testid="draft-review-page" className="ta-review-page">
      <header className="ta-review-head">
        <Link to={`/plans/${planId}/itinerary`} className="ta-review-back" data-testid="draft-review-back">
          ← 返回行程
        </Link>
        <div>
          <h1 className="ta-review-title">{isFirstVersion ? '首版行程' : '评审改动'}</h1>
          <p className="ta-muted ta-small ta-review-subtitle">
            {isFirstVersion
              ? `《${tripTitle}》首次导入：先完整看看内容，采纳后就会成为正式行程。`
              : `《${tripTitle}》的修改草稿：先看改了什么，再决定采纳或打回。`}
          </p>
        </div>
      </header>

      {draft.expired ? (
        <div className="ta-notice ta-notice--warn" style={{ marginBottom: 12 }} data-testid="draft-review-expired-banner">
          这份草稿已过期（保留 30 天）。可查看内容，但不能采纳或打回。
        </div>
      ) : null}

      <DraftReview
        draft={draft}
        currentVersionNo={currentVersionNo}
        expired={draft.expired}
        error={actionError}
        notice={notice}
        isFirstVersion={isFirstVersion}
        compareTarget={compareTarget}
        onCompareTargetChange={setCompareTarget}
        onRetryAdopt={() => void handleAdopt()}
      />

      <div className={isFirstVersion ? 'ta-review-layout ta-review-layout--single' : 'ta-review-layout'}>
        {!isFirstVersion ? (
          activeDiff ? (
            <DraftChangeList diff={activeDiff} activeDay={activeDay} onSelectDay={handleSelectDay} />
          ) : (
            <aside className="ta-card ta-review-side" data-testid="draft-change-list">
              <div className="ta-review-side__head">
                <b>改了什么</b>
              </div>
              <p className="ta-muted ta-small">基准版本已删除，暂时无法对比改动，只能查看改后内容。</p>
            </aside>
          )
        ) : null}

        <div ref={previewRef} className="ta-review-preview">
          <DraftPreview
            payload={draft.payload}
            beforePayload={beforePayload}
            beforeLabel={beforeLabel}
            showCompare={showCompare}
            isFirstVersion={isFirstVersion}
            missingBeforeText={
              compareTarget === 'current'
                ? '当前版本内容暂不可用，只能查看改后内容。'
                : '基准版本已删除，只能查看改后内容。'
            }
            changedDayNos={activeDiff?.changed_day_nos ?? []}
            activeDay={activeDay}
            focusKey={focusTick}
            onActiveDayChange={handleSelectDay}
          />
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
        onPreview={handlePreview}
      />
    </div>
  );
}

export default DraftReviewPage;
