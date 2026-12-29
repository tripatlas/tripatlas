/**
 * 草稿工作台（仅作者可见）
 * ---------------------------------------------------------------
 * - 行程：默认仅查看，点工具栏「编辑」进入编辑会话（与行程页共用撤销/重做/取消/保存工具栏）；
 *   普通字段只在显式点「保存」时写入草稿，不自动保存；切走/返回/应用/AI 前有未保存改动会先确认。
 * - 坐标：地图内选点、手动输入、清除坐标确认即自动保存，不依赖编辑会话；其它未保存字段不被顺带提交。
 * - 对比：只读差异，默认对比创建草稿时的基准行程，可切到当前行程；每项可「去修改」。
 * - 草稿只写自己，不改当前行程；应用需预览、处理冲突并自动存档当前内容。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import { BackDialog as Dialog } from '../components/BackOverlays.js';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import { applyTripOps, compileStoredTrip } from '@tripatlas/core/trip';
import { buildDraftReview, tripValuesEqual, diffTrips, summarizeTripDiff, type DiffLine, type TripDiff } from '@tripatlas/core/edit';
import { fingerprintTripData, type Trip } from '@tripatlas/core';
import { useOnlineServices } from '../services.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { useDelayedSaving } from '../hooks/useDelayedSaving.js';
import { ItineraryCanvas } from '../components/ItineraryCanvas.js';
import { DraftApplyDialog } from '../components/DraftApplyDialog.js';
import { DraftReview } from '../components/DraftReview.js';
import { DraftReviewWalk } from '../components/DraftReviewWalk.js';
import './draftReviewWalk.css';
import { DraftChangeList } from '../components/DraftChangeList.js';
import { DraftGeometryPanel } from '../components/DraftGeometryPanel.js';
import { DraftGeometryMapPicker } from '../components/DraftGeometryMapPicker.js';
import { DraftItineraryView } from '../components/DraftItineraryView.js';
import { handleHorizontalTabKeys } from '../lib/tabKeyboard.js';
import { ItineraryEditToolbar } from '../components/ItineraryEditToolbar.js';
import { ArchivesPanel } from '../components/ArchivesPanel.js';
import { AiDrawer } from '../components/AiDrawer.js';
import { opForAttrsPatch } from '../lib/placeEditFields.js';
import type { DiffTargets } from '@tripatlas/core/edit';
import { PageHeader } from '../components/PageHeader.js';
import { DraftPrivacyHint } from '../components/DraftPrivacyHint.js';
import { FloatingNotice, FloatingNotices } from '../components/FloatingNotice.js';
import { RouteLeaveGuard } from '../components/RouteLeaveGuard.js';
import { useBackRoute } from '../hooks/useBackRoute.js';
import { useBeforeUnloadGuard } from '../hooks/useBeforeUnloadGuard.js';
import { useSessionUserId } from '../session.js';
import {
  completeTo,
  consumePendingReturnIntent,
  navigateBackSafe,
  sanitizeReturnTo,
} from '../lib/navigation.js';
import { bypassNextNavigationOnce } from '../lib/navigationGuard.js';
import { classifyPlanAccessError } from '../lib/planAccess.js';
import {
  pushPlanNotice,
  registerDirtyFlusher,
} from '../lib/planUiStore.js';
import '../styles/draftPreview.css';
import type { Member } from '@tripatlas/core/types';
import type { DraftApplyResult, DraftView } from '../types/drafts.js';
import type { ItineraryVersionDetail, Plan } from '../types/domain.js';

type Mode = 'itinerary' | 'compare';
type CompareTarget = 'base' | 'current';
type SaveState = 'idle' | 'saving' | 'saved' | 'error';

interface Notice {
  text: string;
  undoAutoArchiveId?: string | null;
}

function draftStatusLabel(draft: DraftView): string {
  if (draft.status === 'pending') {
    if (draft.expired || (draft.expires_at && Date.parse(draft.expires_at) <= Date.now())) return '已过期';
    return '待应用';
  }
  if (draft.status === 'adopted') return '已应用';
  if (draft.status === 'rejected') return '已丢弃';
  if (draft.status === 'discarded') return '已丢弃';
  return '已过期';
}

function formatExpiry(value: string | undefined): string {
  if (!value) return '';
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return '';
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export interface DraftWorkspacePageProps {
  /** 宿主工作区已加载的计划：首帧直接渲染，避免再闪加载壳（随后仍会后台刷新）。 */
  initialPlan?: Plan;
  /** 宿主已加载的成员列表：首帧即具备权限判断。 */
  initialMembers?: Member[];
  /** 预取完成的草稿详情。 */
  initialDraft?: DraftView;
  /** 预取完成的当前生效行程（用于对比与画布展示）。 */
  initialCurrentDetail?: ItineraryVersionDetail | null;
}

export function DraftWorkspacePage({
  initialPlan,
  initialMembers,
  initialDraft,
  initialCurrentDetail,
}: DraftWorkspacePageProps = {}): JSX.Element {
  const { planId = '', draftId = '' } = useParams<{ planId: string; draftId: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const services = useOnlineServices();
  const userId = useSessionUserId();
  const [plan, setPlan] = useState<Plan | null>(initialPlan ?? null);
  const permissions = usePermissions(planId || null, plan?.owner_user_id, undefined, initialMembers);
  const leaveDraftRef = useRef<(action: () => void) => Promise<boolean>>(async () => true);
  const handleBack = useCallback((): void => {
    if (!planId) return;
    void leaveDraftRef.current(() => {
      navigateBackSafe(navigate, location, { fallback: `/plans/${encodeURIComponent(planId)}/drafts` });
    });
  }, [location, navigate, planId]);

  const [draft, setDraft] = useState<DraftView | null>(initialDraft ?? null);
  const [currentDetail, setCurrentDetail] = useState<ItineraryVersionDetail | null>(initialCurrentDetail ?? null);
  const [baseDetail, setBaseDetail] = useState<ItineraryVersionDetail | null>(null);
  const [baseError, setBaseError] = useState('');
  const [baseRetry, setBaseRetry] = useState(0);
  const [trip, setTrip] = useState<Trip | null>(initialDraft?.trip ?? null);
  const [loading, setLoading] = useState(!(initialPlan && initialDraft));
  const [loadError, setLoadError] = useState('');
  const [loadAccess, setLoadAccess] = useState<'forbidden' | 'notFound' | 'transient' | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  const [mode, setMode] = useState<Mode>('itinerary');
  /** 草稿普通字段的显式编辑会话；坐标修改由地图自动保存，不依赖此开关。 */
  const [editMode, setEditMode] = useState(false);
  const [undoStack, setUndoStack] = useState<Trip[]>([]);
  const [redoStack, setRedoStack] = useState<Trip[]>([]);
  const [discardEditConfirm, setDiscardEditConfirm] = useState(false);
  const [compareTarget, setCompareTarget] = useState<CompareTarget>(() =>
    initialDraft?.base_version_id ? 'base' : initialDraft ? 'current' : 'base',
  );
  const [compareView, setCompareView] = useState<'changes' | 'itinerary'>('changes');
  const [compareDay, setCompareDay] = useState<number | null>(null);
  const [jumpTargets, setJumpTargets] = useState<DiffTargets | null>(null);
  const [jumpKey, setJumpKey] = useState(0);
  const [resetKey, setResetKey] = useState(0);
  /** 改动清单分组收起状态：宿主保存，切去逐日对比再回来不丢。 */
  const [changesCollapsed, setChangesCollapsed] = useState<Record<string, boolean>>({});
  /** 上次从清单定位的条目键，回到清单时高亮该项。 */
  const [locatedChangeKey, setLocatedChangeKey] = useState<string | null>(null);
  const comparePaneRef = useRef<HTMLDivElement | null>(null);
  /** 改动清单 / 逐日对比各自的滚动位置；手动切回时恢复，避免每次都跳回顶部。 */
  const compareScrollRef = useRef<{ changes: number; itinerary: number }>({
    changes: 0,
    itinerary: 0,
  });
  const pendingCompareScrollRef = useRef<{ view: 'changes' | 'itinerary'; top: number } | null>(null);
  const [mapOpen, setMapOpen] = useState(false);
  const [mapPicker, setMapPicker] = useState<{ placeKey: string | null } | null>(null);
  const [mapBusy, setMapBusy] = useState(false);
  const [mapError, setMapError] = useState<string | null>(null);

  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [saveError, setSaveError] = useState('');
  const [saveNoticeDismissed, setSaveNoticeDismissed] = useState(false);
  const { showSaving } = useDelayedSaving(saveState === 'saving');

  useEffect(() => {
    setSaveNoticeDismissed(false);
  }, [saveState]);

  const [applyOpen, setApplyOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [aiReopenRequest, setAiReopenRequest] = useState<{
    target: 'drawer' | 'mcp' | 'config';
    nonce: number;
  } | null>(null);
  const appliedIntentKeyRef = useRef<string | null>(null);
  const [archivesOpen, setArchivesOpen] = useState(false);
  const [archivesShowAuto, setArchivesShowAuto] = useState(false);
  const [discardConfirm, setDiscardConfirm] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [discardError, setDiscardError] = useState('');
  const [notice, setNotice] = useState<Notice | null>(null);
  const [noWriteDismissed, setNoWriteDismissed] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [jumpFocus, setJumpFocus] = useState<{
    dayNo?: number;
    placeKey?: string;
    segmentId?: string;
  } | null>(null);

  const tripRef = useRef<Trip | null>(initialDraft?.trip ?? null);
  const draftRef = useRef<DraftView | null>(initialDraft ?? null);
  const draftIdRef = useRef(draftId);
  draftIdRef.current = draftId;
  const prevDraftIdRef = useRef(draftId);
  const canvasHostRef = useRef<HTMLDivElement>(null);
  const initializedRef = useRef(Boolean(initialDraft));
  const mountedRef = useRef(true);
  const savingRef = useRef(false);

  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, [draftId]);

  // 路由切换到另一份草稿（组件不卸载）时，清空上一份草稿的界面状态；首挂沿用注入的初始数据。
  useEffect(() => {
    if (prevDraftIdRef.current === draftId) return;
    prevDraftIdRef.current = draftId;
    initializedRef.current = false;
    setMode('itinerary');
    setEditMode(false);
    setUndoStack([]);
    setRedoStack([]);
    setDiscardEditConfirm(false);
    setCompareTarget('base');
    setCompareView('changes');
    setCompareDay(null);
    setJumpTargets(null);
    setChangesCollapsed({});
    setLocatedChangeKey(null);
    compareScrollRef.current = { changes: 0, itinerary: 0 };
    pendingCompareScrollRef.current = null;
    setMapPicker(null);
    setMapError(null);
    setMapBusy(false);
    setMapOpen(false);
    setApplyOpen(false);
    setAiOpen(false);
    setArchivesOpen(false);
    setArchivesShowAuto(false);
    setDiscardConfirm(false);
    setNotice(null);
    setJumpFocus(null);
    setDraft(null);
    setTrip(null);
    setPlan(null);
    setBaseDetail(null);
    setBaseError('');
    setSaveState('idle');
    setSaveError('');
    tripRef.current = null;
    draftRef.current = null;
  }, [draftId]);

  // 从存档预览 / AI 配置任务返回：消费一次性意图并清理 route state（StrictMode 只消费一次）。
  useEffect(() => {
    if (appliedIntentKeyRef.current === location.key) return;
    const pending = consumePendingReturnIntent(location);
    const stateRecord =
      location.state && typeof location.state === 'object'
        ? (location.state as { reopenArchives?: unknown; archivesShowAuto?: unknown })
        : null;
    const reopenArchives = pending?.intent.reopenArchives === true || stateRecord?.reopenArchives === true;
    const showAuto =
      pending?.intent.archivesShowAuto === true || stateRecord?.archivesShowAuto === true;
    let applied = false;
    const keysToClear: string[] = [];
    if (reopenArchives) {
      setArchivesShowAuto(showAuto);
      setArchivesOpen(true);
      applied = true;
      keysToClear.push('reopenArchives', 'archivesShowAuto');
    }
    if (pending?.intent.reopenAi) {
      const target = pending.intent.reopenAi;
      setAiReopenRequest((prev) => ({ target, nonce: (prev?.nonce ?? 0) + 1 }));
      setAiOpen(true);
      applied = true;
      keysToClear.push('reopenAi');
    }
    if (!applied && keysToClear.length === 0) return;
    appliedIntentKeyRef.current = location.key;
    let nextState: unknown = location.state;
    for (const key of keysToClear) {
      if (nextState && typeof nextState === 'object') {
        const rest = { ...(nextState as Record<string, unknown>) };
        delete rest[key];
        nextState = Object.keys(rest).length > 0 ? rest : null;
      }
    }
    if (applied) {
      bypassNextNavigationOnce();
      navigate(`${location.pathname}${location.search}`, { replace: true, state: nextState ?? null });
    }
  }, [location.key, location.pathname, location.search, location.state, navigate]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError('');
    setLoadAccess(null);
    void (async () => {
      const [loadedPlan, loadedDraft, active] = await Promise.all([
        services.plans.getPlanRecord(planId),
        services.drafts.getDraft(draftId),
        services.itinerary.getActiveItinerary(planId).catch(() => null),
      ]);
      if (cancelled) return;
      if (!loadedPlan) {
        setLoadAccess('notFound');
        setLoadError('计划不存在或已被删除');
        setLoading(false);
        return;
      }
      setPlan(loadedPlan);
      setDraft(loadedDraft);
      draftRef.current = loadedDraft;
      setCurrentDetail(active ?? null);
      tripRef.current = loadedDraft.trip;
      setTrip(loadedDraft.trip);
      setSaveState('idle');
      setSaveError('');
      if (!initializedRef.current) {
        initializedRef.current = true;
        setCompareTarget(loadedDraft.base_version_id ? 'base' : 'current');
        setMode('itinerary');
      }
      setBaseDetail(null);
      setBaseError('');
      setLoading(false);
    })().catch((cause: unknown) => {
      if (cancelled) return;
      setLoadAccess(classifyPlanAccessError(cause));
      setLoadError(cause instanceof Error ? cause.message : '读取草稿失败，请重试');
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [planId, draftId, reloadKey, services]);

  const view = useMemo(() => {
    if (!trip || !plan) return draft?.payload ?? null;
    try {
      return compileStoredTrip(trip, plan).view;
    } catch {
      return draft?.payload ?? null;
    }
  }, [trip, plan, draft?.payload]);

  const actionable = Boolean(
    draft &&
      draft.status === 'pending' &&
      !draft.expired &&
      !(draft.expires_at && Date.parse(draft.expires_at) <= Date.now()),
  );
  const canWriteDraft = permissions.can('itinerary:write') && actionable;
  const canEditCanvas = canWriteDraft && editMode && mode === 'itinerary' && Boolean(trip);

  // 未保存判定只看工作副本与已保存草稿内容的指纹差：保存、撤销、坐标自动保存后自动成立或消失。
  const savedView = useMemo(() => {
    if (!draft || !plan) return null;
    try {
      return compileStoredTrip(draft.trip, plan).view;
    } catch {
      return null;
    }
  }, [draft, plan]);
  const savedFingerprint = useMemo(
    () => (savedView ? fingerprintTripData(savedView) : null),
    [savedView],
  );
  const workingFingerprint = useMemo(
    () => (view && savedFingerprint !== null ? fingerprintTripData(view) : null),
    [view, savedFingerprint],
  );
  const workingDirty =
    workingFingerprint !== null &&
    savedFingerprint !== null &&
    workingFingerprint !== savedFingerprint;
  const workingDirtyRef = useRef(workingDirty);
  workingDirtyRef.current = workingDirty;
  const statusLabel = draft ? draftStatusLabel(draft) : '';

  const [leavePromptOpen, setLeavePromptOpen] = useState(false);
  const [leaveSaving, setLeaveSaving] = useState(false);
  const leaveResolverRef = useRef<((allow: boolean) => void) | null>(null);

  const discardWorkingEdits = useCallback((): void => {
    const base = draftRef.current?.trip ?? null;
    if (base) {
      tripRef.current = base;
      setTrip(base);
    }
    setUndoStack([]);
    setRedoStack([]);
    setEditMode(false);
    setSaveState('idle');
    setSaveError('');
  }, []);

  /** 显式保存工作副本到草稿；不自动保存，不提交未确认的修改。 */
  const saveDraftEdits = useCallback(async (): Promise<boolean> => {
    if (savingRef.current) return false;
    const next = tripRef.current;
    if (!next) return false;
    const requestedDraftId = draftId;
    savingRef.current = true;
    setSaveState('saving');
    setSaveError('');
    setSaveNoticeDismissed(false);
    try {
      const updated = await services.drafts.updateDraft(requestedDraftId, next);
      if (draftIdRef.current !== requestedDraftId) return true;
      const savedTrip = updated.trip ?? next;
      draftRef.current = updated;
      setDraft(updated);
      // 保存期间普通字段编辑被禁用；若当前工作副本仍是本次提交内容，校准为服务端结果。
      if (tripRef.current === next) {
        tripRef.current = savedTrip;
        setTrip(savedTrip);
      }
      setSaveState('saved');
      return true;
    } catch (cause) {
      if (draftIdRef.current === requestedDraftId && mountedRef.current) {
        setSaveState('error');
        setSaveError(cause instanceof Error ? cause.message : '保存失败，请重试');
      }
      return false;
    } finally {
      savingRef.current = false;
    }
  }, [draftId, services]);

  const openUnsavedPrompt = useCallback((): Promise<boolean> => {
    return new Promise<boolean>((resolve) => {
      leaveResolverRef.current?.(false);
      leaveResolverRef.current = resolve;
      setLeaveSaving(false);
      setLeavePromptOpen(true);
    });
  }, []);
  const openUnsavedPromptRef = useRef(openUnsavedPrompt);
  openUnsavedPromptRef.current = openUnsavedPrompt;

  const settleUnsavedPrompt = useCallback((allow: boolean): void => {
    const resolve = leaveResolverRef.current;
    leaveResolverRef.current = null;
    setLeavePromptOpen(false);
    setLeaveSaving(false);
    resolve?.(allow);
  }, []);

  const handlePromptSave = useCallback(async (): Promise<void> => {
    setLeaveSaving(true);
    const ok = await saveDraftEdits();
    if (!ok) {
      settleUnsavedPrompt(false);
      return;
    }
    settleUnsavedPrompt(true);
  }, [saveDraftEdits, settleUnsavedPrompt]);

  const handlePromptDiscard = useCallback((): void => {
    discardWorkingEdits();
    settleUnsavedPrompt(true);
  }, [discardWorkingEdits, settleUnsavedPrompt]);

  const runGuarded = useCallback(async (action: () => void): Promise<void> => {
    if (workingDirtyRef.current) {
      const allowed = await openUnsavedPromptRef.current();
      if (!allowed) return;
    }
    action();
  }, []);

  leaveDraftRef.current = async (action: () => void): Promise<boolean> => {
    if (workingDirtyRef.current) {
      const allowed = await openUnsavedPromptRef.current();
      if (!allowed) return false;
    }
    action();
    return true;
  };
  useBackRoute(handleBack, Boolean(planId));
  useBeforeUnloadGuard(() => workingDirtyRef.current, true);

  useEffect(() => {
    // 显式保存模型：有未保存修改时阻止工作区在后台重挂内容，等用户保存或放弃。
    return registerDirtyFlusher(async () => !workingDirtyRef.current);
  }, []);

  const handleStartEdit = useCallback((): void => {
    if (!canWriteDraft) return;
    setUndoStack([]);
    setRedoStack([]);
    setEditMode(true);
    setSaveState('idle');
    setSaveError('');
  }, [canWriteDraft]);

  const handleExitEdit = useCallback((): void => {
    const base = draftRef.current?.trip ?? null;
    if (base) {
      tripRef.current = base;
      setTrip(base);
    }
    setUndoStack([]);
    setRedoStack([]);
    setEditMode(false);
    setSaveState('idle');
    setSaveError('');
    setDiscardEditConfirm(false);
  }, []);

  const handleCancelEdit = useCallback((): void => {
    if (workingDirtyRef.current) {
      setDiscardEditConfirm(true);
      return;
    }
    handleExitEdit();
  }, [handleExitEdit]);

  const handleUndo = useCallback((): void => {
    const previous = undoStack[undoStack.length - 1];
    const current = tripRef.current;
    if (!previous || !current) return;
    setUndoStack(undoStack.slice(0, -1));
    setRedoStack([...redoStack, current]);
    tripRef.current = previous;
    setTrip(previous);
    setSaveState('idle');
    setSaveError('');
  }, [redoStack, undoStack]);

  const handleRedo = useCallback((): void => {
    const next = redoStack[redoStack.length - 1];
    const current = tripRef.current;
    if (!next || !current) return;
    setRedoStack(redoStack.slice(0, -1));
    setUndoStack([...undoStack, current]);
    tripRef.current = next;
    setTrip(next);
    setSaveState('idle');
    setSaveError('');
  }, [redoStack, undoStack]);

  /** 普通字段提交：只改工作副本并进入撤销栈，不落库。 */
  const handleApplyMutation = useCallback(
    (mutate: (current: Trip) => Trip): void => {
      if (!canEditCanvas || savingRef.current || !tripRef.current) return;
      const previous = tripRef.current;
      const next = mutate(previous);
      if (next === previous) return;
      tripRef.current = next;
      setTrip(next);
      setUndoStack((stack) => [...stack, previous]);
      setRedoStack([]);
      setSaveState('idle');
      setSaveError('');
      setSaveNoticeDismissed(false);
    },
    [canEditCanvas],
  );

  /**
   * 坐标自动保存（草稿）：直接持久化「已保存草稿 + 新坐标」，不依赖外部编辑态；
   * 若当前编辑会话还有其它未保存改动，只把坐标叠加到工作副本，其它字段继续待保存。
   */
  const saveDraftCoords = useCallback(
    async (placeKey: string, point: { lat: number; lng: number }): Promise<boolean> => {
      if (!canWriteDraft || savingRef.current) {
        setMapError('当前暂时无法保存坐标，请稍后重试。');
        return false;
      }
      const base = draftRef.current;
      if (!base) return false;
      const requestedDraftId = draftId;
      setMapBusy(true);
      setMapError(null);
      try {
        const nextBase = applyTripOps(base.trip, [
          opForAttrsPatch(base.trip, placeKey, { lat: point.lat, lng: point.lng }),
        ]);
        const updated = await services.drafts.updateDraft(requestedDraftId, nextBase);
        if (draftIdRef.current !== requestedDraftId) return true;
        const savedTrip = updated.trip ?? nextBase;
        draftRef.current = updated;
        setDraft(updated);
        const working = tripRef.current ?? savedTrip;
        const rebased = applyTripOps(working, [
          opForAttrsPatch(working, placeKey, { lat: point.lat, lng: point.lng }),
        ]);
        tripRef.current = rebased;
        setTrip(rebased);
        setSaveError('');
        setNotice({ text: '坐标已保存' });
        return true;
      } catch (cause) {
        if (draftIdRef.current === requestedDraftId) {
          setMapError(
            cause instanceof Error ? `坐标保存失败：${cause.message}` : '坐标保存失败，请检查网络后重试。',
          );
        }
        return false;
      } finally {
        if (draftIdRef.current === requestedDraftId) setMapBusy(false);
      }
    },
    [canWriteDraft, draftId, services],
  );

  const clearDraftCoords = useCallback(
    async (placeKey: string): Promise<boolean> => {
      if (!canWriteDraft || savingRef.current) {
        setMapError('当前暂时无法保存坐标，请稍后重试。');
        return false;
      }
      const base = draftRef.current;
      if (!base) return false;
      const requestedDraftId = draftId;
      setMapBusy(true);
      setMapError(null);
      try {
        const nextBase = applyTripOps(base.trip, [
          opForAttrsPatch(base.trip, placeKey, { lat: undefined, lng: undefined }),
        ]);
        const updated = await services.drafts.updateDraft(requestedDraftId, nextBase);
        if (draftIdRef.current !== requestedDraftId) return true;
        const savedTrip = updated.trip ?? nextBase;
        draftRef.current = updated;
        setDraft(updated);
        const working = tripRef.current ?? savedTrip;
        const rebased = applyTripOps(working, [
          opForAttrsPatch(working, placeKey, { lat: undefined, lng: undefined }),
        ]);
        tripRef.current = rebased;
        setTrip(rebased);
        setSaveError('');
        setNotice({ text: '坐标已清除并保存' });
        return true;
      } catch (cause) {
        if (draftIdRef.current === requestedDraftId) {
          setMapError(
            cause instanceof Error ? `清除坐标失败：${cause.message}` : '清除坐标失败，请检查网络后重试。',
          );
        }
        return false;
      } finally {
        if (draftIdRef.current === requestedDraftId) setMapBusy(false);
      }
    },
    [canWriteDraft, draftId, services],
  );

  const handleSwitchMode = useCallback(
    (nextMode: Mode): void => {
      if (nextMode === mode) return;
      if (nextMode === 'itinerary') {
        setMode('itinerary');
        return;
      }
      void runGuarded(() => {
        setEditMode(false);
        setUndoStack([]);
        setRedoStack([]);
        setMode('compare');
      });
    },
    [mode, runGuarded],
  );

  const handleOpenApply = useCallback(async (): Promise<void> => {
    if (!canWriteDraft) return;
    await runGuarded(() => setApplyOpen(true));
  }, [canWriteDraft, runGuarded]);

  const handleOpenAi = useCallback(async (): Promise<void> => {
    if (!canWriteDraft) return;
    await runGuarded(() => setAiOpen(true));
  }, [canWriteDraft, runGuarded]);

  const handleApplied = useCallback((result: DraftApplyResult): void => {
    const appliedDraft: DraftView = {
      ...result.draft,
      status: 'adopted',
      expired: false,
      trip: result.version.trip,
    };
    draftRef.current = appliedDraft;
    tripRef.current = result.version.trip;
    setTrip(result.version.trip);
    setDraft(appliedDraft);
    setCurrentDetail(result.version);
    setEditMode(false);
    setUndoStack([]);
    setRedoStack([]);
    setSaveState('idle');
    setSaveError('');
    setApplyOpen(false);
    // 应用后完成跳转到当前行程（不留旧草稿条目），提示写入工作区通知 store（重挂不丢）。
    pushPlanNotice(userId, planId, {
      id: `draft-apply-${draftId}`,
      tone: 'success',
      text: '已应用到当前行程 · 已自动存档应用前内容',
      autoHideMs: 0,
      undoAutoArchiveId: result.auto_archive_id,
      testId: 'itinerary-apply-notice',
      closeTestId: 'itinerary-apply-notice-close',
    });
    completeTo(navigate, location, `/plans/${encodeURIComponent(planId)}/itinerary`);
  }, [draftId, location, navigate, planId, userId]);

  const handleUndoApply = async (): Promise<void> => {
    const autoArchiveId = notice?.undoAutoArchiveId;
    if (!autoArchiveId || restoring) return;
    setRestoring(true);
    try {
      const restored = await services.itinerary.restoreArchive(planId, autoArchiveId);
      tripRef.current = restored.version.trip;
      setTrip(restored.version.trip);
      setCurrentDetail(restored.version);
      setNotice({
        text: '已撤销应用，当前行程已恢复到应用前内容',
        undoAutoArchiveId: restored.auto_archive_id,
      });
      const refreshed = await services.drafts.getDraft(draftId).catch(() => null);
      if (refreshed) {
        draftRef.current = refreshed;
        setDraft(refreshed);
      }
    } catch (cause) {
      setNotice({
      text: cause instanceof Error ? `撤销失败：${cause.message}` : '撤销失败，请重试',
        undoAutoArchiveId: autoArchiveId,
      });
    } finally {
      setRestoring(false);
    }
  };

  const handleDiscard = async (): Promise<void> => {
    if (!draft || !actionable || !permissions.can('itinerary:write')) return;
    setDiscarding(true);
    setDiscardError('');
    try {
      const updated = await services.drafts.discardDraft(draftId);
      draftRef.current = updated;
      setDraft(updated);
      setTrip(updated.trip);
      tripRef.current = updated.trip;
      setEditMode(false);
      setUndoStack([]);
      setRedoStack([]);
      setSaveState('idle');
      setSaveError('');
      setDiscardConfirm(false);
      setNotice({ text: '草稿已丢弃，不会影响当前行程' });
    } catch (cause) {
      setDiscardError(cause instanceof Error ? cause.message : '丢弃失败，请重试');
    } finally {
      setDiscarding(false);
    }
  };

  // 对比目标为基准行程时按需读取基准版本详情。
  useEffect(() => {
    const baseId = draft?.base_version_id;
    if (!baseId || baseDetail?.id === baseId) return undefined;
    let cancelled = false;
    setBaseError('');
    void services.itinerary
      .getVersionDetail(planId, baseId)
      .then((detail) => {
        if (!cancelled) setBaseDetail(detail);
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setBaseError(cause instanceof Error ? cause.message : '读取基准行程失败');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [planId, draft?.base_version_id, baseDetail?.id, baseRetry, services]);

  const effectiveTarget: CompareTarget = draft?.base_version_id ? compareTarget : 'current';
  const targetDetail = effectiveTarget === 'base' ? baseDetail : currentDetail;
  const targetLabel = effectiveTarget === 'base' ? '创建时行程' : '当前行程';
  const diff: TripDiff | null = useMemo(() => {
    if (!targetDetail || !view) return null;
    return diffTrips(targetDetail.data, view);
  }, [targetDetail, view]);
  const review = useMemo(() => {
    if (!targetDetail || !view || !diff) return null;
    return {
      content: { draftId, effectiveTarget, version: targetDetail.id, before: targetDetail.data, after: view, trip, base: targetDetail.trip },
      model: buildDraftReview(targetDetail.data, view, diff,
        trip && targetDetail.trip ? { before: targetDetail.trip, after: trip } : undefined),
    };
  }, [draftId, effectiveTarget, targetDetail, view, diff, trip]);
  const previousReview = useRef<NonNullable<typeof review>['content'] | null>(null);
  const [reviewRevision, setReviewRevision] = useState(0);
  const [reviewReset, setReviewReset] = useState(false);
  const [walking, setWalking] = useState(false);
  const [reviewActions, setReviewActions] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (!review) return;
    const previous = previousReview.current;
    previousReview.current = review.content;
    if (!previous || tripValuesEqual(previous, review.content)) return;
    setReviewRevision(revision => revision + 1);
    setReviewReset(previous.draftId === draftId && walking);
    if (walking) {
      setCompareView('changes');
      setJumpTargets(null);
      setCompareDay(null);
      setWalking(previous.draftId === draftId);
    }
  }, [review, draftId, walking]);
  useEffect(() => {
    if (!reviewReset) return;
    const timer = window.setTimeout(() => setReviewReset(false), 5000);
    return () => window.clearTimeout(timer);
  }, [reviewReset, reviewRevision]);
  const diffCounts = useMemo(() => {
    const lines = [
      ...(diff?.days ?? []).flatMap((day) => day.lines),
      ...(diff?.sections ?? []).flatMap((section) => section.lines),
    ];
    return {
      added: lines.filter((line) => line.kind === 'added').length,
      removed: lines.filter((line) => line.kind === 'removed').length,
      changed: lines.filter((line) => line.kind === 'value').length,
    };
  }, [diff]);

  const jumpToEdit = (line?: DiffLine): void => {
    setMode('itinerary');
    if (permissions.can('itinerary:write') && actionable) {
      setUndoStack([]);
      setRedoStack([]);
      setEditMode(true);
    }
    const target = line?.targets?.after ?? line?.targets?.before;
    if (!target || target.kind === 'meta' || target.kind === 'overview' || target.kind === 'stay' || target.kind === 'reminder' || target.kind === 'budget') {
      setJumpFocus({});
      return;
    }
    if (target.kind === 'place') {
      setJumpFocus({ placeKey: target.key });
      return;
    }
    if (target.kind === 'segment') {
      setJumpFocus({ dayNo: target.day_no, segmentId: target.segment_id });
      return;
    }
    setJumpFocus({ dayNo: target.day_no });
  };

  // 切回可编辑行程后，滚动到差异对应的日期 / 地点 / 交通段并高亮地点。
  useEffect(() => {
    if (!jumpFocus || mode !== 'itinerary') return undefined;
    const timer = window.setTimeout(() => {
      const host = canvasHostRef.current;
      if (!host) {
        setJumpFocus(null);
        return;
      }
      let target: Element | null = null;
      if (jumpFocus.placeKey) {
        target =
          host.querySelector(`.spot[data-key="${jumpFocus.placeKey}"]`) ??
          host.querySelector(`[data-eid$=":${jumpFocus.placeKey}"]`) ??
          host.querySelector(`[data-key="${jumpFocus.placeKey}"]`);
      }
      if (!target && jumpFocus.segmentId) {
        target = host.querySelector(`[data-segment-id="${jumpFocus.segmentId}"]`);
      }
      if (!target && jumpFocus.dayNo) {
        target = host.querySelector(`.daycard[data-d="${jumpFocus.dayNo}"]`);
      }
      if (target) {
        target.scrollIntoView({ block: 'center', behavior: 'smooth' });
        target.classList.add('ta-jump-focus');
        window.setTimeout(() => target?.classList.remove('ta-jump-focus'), 1800);
      } else {
        const side = host.querySelector<HTMLElement>('#side');
        const scroller =
          side && side.scrollHeight > side.clientHeight + 1 ? side : host;
        scroller.scrollTop = 0;
      }
      // 定位一次即消费，避免之后切回行程 / 切换仅查看时再次滚到旧差异项或让地图保持旧焦点。
      setJumpFocus(null);
    }, 90);
    return () => window.clearTimeout(timer);
  }, [jumpFocus, mode, editMode]);

  // 模式切换后收起地图弹层，并清理未执行的跳转目标。
  useEffect(() => {
    if (mode !== 'itinerary') {
      setMapOpen(false);
      setJumpFocus(null);
    }
  }, [mode]);

  // 手动切换「改动清单 / 逐日对比」时恢复该视图上次的滚动位置（定位跳转不走这里）。
  useLayoutEffect(() => {
    const pending = pendingCompareScrollRef.current;
    if (!pending || pending.view !== compareView) return;
    pendingCompareScrollRef.current = null;
    const pane = comparePaneRef.current;
    if (pane) pane.scrollTop = pending.top;
  }, [compareView]);

  /** 手动切换对比视图：记住当前滚动位置，回来时恢复。 */
  const switchCompareView = (next: 'changes' | 'itinerary'): void => {
    if (next === compareView) return;
    const pane = comparePaneRef.current;
    if (pane) compareScrollRef.current[compareView] = pane.scrollTop;
    pendingCompareScrollRef.current = { view: next, top: compareScrollRef.current[next] };
    if (next === 'itinerary') {
      // 从页签进入逐日对比时按上次位置阅读，不沿用旧定位目标或天标记自动跳走。
      setJumpTargets(null);
      setCompareDay(null);
      setResetKey((key) => key + 1);
    }
    setCompareView(next);
  };

  /** 进入逐日对比并定位到某天；清单来源时同时记住要回显高亮的分组/条目。 */
  const jumpToChangeDay = (dayNo: number, locatedKey: string | null): void => {
    const pane = comparePaneRef.current;
    if (pane) compareScrollRef.current.changes = pane.scrollTop;
    pendingCompareScrollRef.current = null;
    setLocatedChangeKey(locatedKey);
    setJumpTargets(null);
    setJumpKey((key) => key + 1);
    setCompareDay(dayNo);
    setResetKey((key) => key + 1);
    setCompareView('itinerary');
  };

  /** 改动清单里某条「定位」：记住来源滚动位置与条目，跳到逐日对比的目标位置。 */
  const jumpToChangeTarget = (targets: DiffTargets, locatedKey: string): void => {
    const pane = comparePaneRef.current;
    if (pane) compareScrollRef.current.changes = pane.scrollTop;
    pendingCompareScrollRef.current = null;
    setLocatedChangeKey(locatedKey);
    setJumpTargets(targets);
    setJumpKey((key) => key + 1);
    setCompareView('itinerary');
    setResetKey((key) => key + 1);
    const target = targets.after ?? targets.before;
    if (target?.kind === 'day' || target?.kind === 'segment') setCompareDay(target.day_no);
  };

  const stateReturnTo =
    location.state && typeof location.state === 'object'
      ? sanitizeReturnTo((location.state as { returnTo?: unknown }).returnTo)
      : null;
  const backLabel = stateReturnTo?.startsWith('/templates')
    ? '返回生成行程'
    : stateReturnTo && /\/plans\/[^/]+\/import/.test(stateReturnTo)
      ? '返回导入'
      : '返回草稿列表';

  const loadForbidden = loadAccess === 'forbidden' || permissions.forbidden;
  const roleNoAccess =
    permissions.ready && !permissions.error && permissions.role === null;
  const noAccess = loadForbidden || roleNoAccess;
  const permissionsTransientError =
    Boolean(permissions.error) && !permissions.forbidden && !noAccess;

  if (noAccess) {
    return (
      <div
        className="ta-workspace ta-workspace--center"
        data-testid="draft-workspace-no-access"
      >
        <div className="ta-workspace__state ta-workspace__state--center">
          <div className="ta-notice ta-notice--danger" data-testid="plan-no-access">
            当前账号不是该计划的有效成员，无法访问草稿工作台。
          </div>
          <Button
            component={Link}
            to="/plans"
            variant="contained"
            style={{ marginTop: 12 }}
            data-testid="plan-no-access-back"
          >
            回到我的计划
          </Button>
        </div>
      </div>
    );
  }

  const loadingShell = (
    <div className="ta-workspace ta-workspace--center" data-testid="draft-workspace-loading">
      <div className="ta-workspace__head">
        <PageHeader
          title="草稿"
          subtitle={<DraftPrivacyHint planId={planId} />}
          onBack={handleBack}
          backTestId="draft-workspace-back"
          backLabel={backLabel}
          backAriaLabel={backLabel}
        />
      </div>
      <div className="ta-workspace__state ta-workspace__state--center">
        <CircularProgress size={28} />
        <span className="ta-workspace__state-hint">正在读取草稿…</span>
      </div>
    </div>
  );

  if (
    (loading && !draft) ||
    (!permissions.ready && !permissions.error && !loadError && !noAccess)
  ) {
    return loadingShell;
  }

  if (loadError || permissionsTransientError || !draft || !plan || !trip) {
    return (
      <div className="ta-workspace" data-testid="draft-workspace-error">
        <div className="ta-workspace__head">
          <PageHeader
            title="草稿"
            subtitle={<DraftPrivacyHint planId={planId} />}
            onBack={handleBack}
            backTestId="draft-workspace-back"
            backLabel={backLabel}
            backAriaLabel={backLabel}
          />
        </div>
        <div className="ta-workspace__state ta-workspace__state--center">
          <div
            className="ta-notice ta-notice--danger ta-notice--stack ta-workspace__load-error"
            role="alert"
          >
            <div className="ta-notice__body">
              {loadError ||
                (permissionsTransientError
                  ? `读取计划权限失败：${permissions.error?.message ?? ''}`
                  : '草稿不存在或无法读取')}
            </div>
            <div className="ta-notice__actions" style={{ display: 'flex', gap: 8, marginTop: 10 }}>
              <Button
                variant="contained"
                onClick={() => {
                  setReloadKey((key) => key + 1);
                  if (permissions.error) void permissions.refresh();
                }}
                data-testid="draft-workspace-retry"
              >
                重试
              </Button>
              <Button
                component={Link}
                to={`/plans/${planId}/drafts`}
                data-testid="draft-workspace-back-list"
              >
                返回草稿列表
              </Button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const showDraftSaveNotice = !saveNoticeDismissed && (showSaving || saveState === 'saved' || saveState === 'error');
  const expiryText = draft.expires_at ? formatExpiry(draft.expires_at) : '';
  const statusTone = actionable ? 'pending' : 'warn';
  const headerSubtitle = (
    <span className="ta-workspace__subline">
      <span
        className={`ta-workspace__status ta-workspace__status--${statusTone}`}
        data-testid="draft-workspace-status"
      >
        {statusLabel}
      </span>
      <span className="ta-workspace__dot" aria-hidden="true">·</span>
      <DraftPrivacyHint planId={planId} compact />
      {mode === 'itinerary' && canWriteDraft && !editMode ? (
        <>
          <span className="ta-workspace__dot ta-workspace__dot--hint" aria-hidden="true">·</span>
          <span className="ta-workspace__only-view" data-testid="draft-only-view-hint">
            <span className="ta-workspace__only-view-text">仅查看模式，点「编辑」修改草稿</span>
          </span>
        </>
      ) : null}
      {actionable && expiryText ? (
        <span className="ta-workspace__sr" data-testid="draft-workspace-expiry">
          将于 {expiryText} 过期 · 仅在编辑或应用后顺延
        </span>
      ) : null}
    </span>
  );

  return (
    <div className="ta-workspace" data-testid="draft-workspace" data-mode={mode}>
      <RouteLeaveGuard
        enabled
        shouldBlock={() => workingDirtyRef.current}
        onBlocked={() => openUnsavedPromptRef.current()}
      />
      <div className="ta-workspace__head">
        <div className="ta-workspace__headrow">
          <PageHeader
            title={
              <span className="ta-workspace__heading">
                <span className="ta-workspace__trip-title" data-testid="draft-workspace-title">
                  {plan.title} · 草稿
                </span>
              </span>
            }
            subtitle={headerSubtitle}
            onBack={handleBack}
            backTestId="draft-workspace-back"
            backLabel={backLabel}
            backAriaLabel={backLabel}
          />
          <div className="ta-workspace__head-actions">
            <div
              className="ta-workspace__modes"
              role="tablist"
              aria-label="草稿视图"
              data-testid="draft-mode-switch"
              onKeyDown={(event) =>
                handleHorizontalTabKeys(
                  event,
                  ['itinerary', 'compare'] as const,
                  mode,
                  handleSwitchMode,
                  'draft-mode-tab',
                )
              }
            >
              <button
                type="button"
                role="tab"
                id="draft-mode-tab-itinerary"
                aria-selected={mode === 'itinerary'}
                aria-controls="draft-mode-panel-itinerary"
                tabIndex={mode === 'itinerary' ? 0 : -1}
                className={`ta-workspace__mode${mode === 'itinerary' ? ' ta-workspace__mode--on' : ''}`}
                onClick={() => handleSwitchMode('itinerary')}
                data-testid="draft-mode-itinerary"
              >
                <span className="ta-workspace__mode-label" data-short="行程">行程</span>
              </button>
              <button
                type="button"
                role="tab"
                id="draft-mode-tab-compare"
                aria-selected={mode === 'compare'}
                aria-controls="draft-mode-panel-compare"
                tabIndex={mode === 'compare' ? 0 : -1}
                className={`ta-workspace__mode${mode === 'compare' ? ' ta-workspace__mode--on' : ''}`}
                onClick={() => handleSwitchMode('compare')}
                data-testid="draft-mode-compare"
              >
                <span className="ta-workspace__mode-label" data-short="对比">对比</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      <div style={{ flex: 1, minHeight: 0, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        {mode === 'itinerary' ? (
          <div
            className="ta-workspace__preview"
            id="draft-mode-panel-itinerary"
            role="tabpanel"
            aria-labelledby="draft-mode-tab-itinerary"
            data-testid="draft-itinerary-pane"
            style={{ flex: 1, minHeight: 0, minWidth: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
          >
            {view ? (
              <ItineraryCanvas
                trip={trip}
                data={view}
                canEdit={canEditCanvas}
                canEditCoords={canWriteDraft && Boolean(trip)}
                onSaveCoords={saveDraftCoords}
                onClearCoords={clearDraftCoords}
                coordsError={mapError}
                onCoordPickStart={() => setMapError(null)}
                onApply={handleApplyMutation}
                hostRef={canvasHostRef}
                height="100%"
                showMapToggle
                mapToggleTestId="draft-map-toggle"
                mapOpen={mapOpen}
                onMapOpen={() => setMapOpen(true)}
                onMapClose={() => setMapOpen(false)}
                toolbarAction={
                  <ItineraryEditToolbar
                    canEdit={canWriteDraft && Boolean(view)}
                    editing={editMode}
                    dirty={workingDirty}
                    saving={saveState === 'saving'}
                    canUndo={undoStack.length > 0}
                    canRedo={redoStack.length > 0}
                    testIdPrefix="draft"
                    onEdit={handleStartEdit}
                    onUndo={handleUndo}
                    onRedo={handleRedo}
                    onCancel={handleCancelEdit}
                    onSave={() => void saveDraftEdits()}
                  />
                }
              />
            ) : null}
          </div>
        ) : (
          <div
            className="ta-review-page ta-workspace__compare"
            id="draft-mode-panel-compare"
            role="tabpanel"
            aria-labelledby="draft-mode-tab-compare"
            data-testid="draft-compare-pane"
            ref={comparePaneRef}
          >
            <div className="ta-workspace__compare-head">
              <div className="ta-compare-target" role="group" aria-label="对比基准">
                <button
                  type="button"
                  className={`ta-compare-target__btn${effectiveTarget === 'base' ? ' ta-compare-target__btn--on' : ''}`}
                  aria-pressed={effectiveTarget === 'base'}
                  disabled={!draft.base_version_id}
                  onClick={() => {
                    setCompareTarget('base');
                    setLocatedChangeKey(null);
                  }}
                  data-testid="draft-compare-base"
                >
                  创建时行程
                </button>
                <button
                  type="button"
                  className={`ta-compare-target__btn${effectiveTarget === 'current' ? ' ta-compare-target__btn--on' : ''}`}
                  aria-pressed={effectiveTarget === 'current'}
                  onClick={() => {
                    setCompareTarget('current');
                    setLocatedChangeKey(null);
                  }}
                  data-testid="draft-compare-current"
                >
                  当前行程
                </button>
              </div>
            </div>

            {effectiveTarget === 'base' && baseError ? (
              <div className="ta-notice ta-notice--danger" role="alert" data-testid="draft-compare-error">
                读取创建时行程失败：{baseError}{' '}
                <Button size="small" onClick={() => setBaseRetry((n) => n + 1)} data-testid="draft-compare-retry">
                  重试
                </Button>
              </div>
            ) : null}
            {!targetDetail && effectiveTarget === 'base' && !baseError ? (
              <div className="ta-muted ta-small" data-testid="draft-compare-loading">
                正在读取创建时行程…
              </div>
            ) : null}
            {!targetDetail && effectiveTarget === 'current' ? (
              <div className="ta-notice" data-testid="draft-compare-no-current">
                当前行程为空或暂未读取，暂时无法对比。
              </div>
            ) : null}

            <DraftReview
              draft={draft}
              isFirstVersion={!draft.base_version_id}
              noChanges={Boolean(diff && !diff.has_changes)}
              onSelectIssueDay={(dayNo) => jumpToChangeDay(dayNo, null)}
            />

            <DraftGeometryPanel
              draft={draft}
              busy={mapBusy}
              readOnly={!canWriteDraft}
              onOpenMap={(placeKey) => {
                setMapError(null);
                setMapPicker({ placeKey: placeKey ?? null });
              }}
            />

            {diff && !diff.has_changes ? (
              <div className="ta-notice" data-testid="draft-compare-unchanged">
                草稿与「{targetLabel}」没有差异。
              </div>
            ) : null}

            {diff && diff.has_changes ? (
              <div data-testid="draft-compare-result">
                <div
                  className="ta-review-tabs"
                  role="tablist"
                  aria-label="对比方式"
                  data-testid="draft-review-tabs"
                  onKeyDown={(event) =>
                    handleHorizontalTabKeys(
                      event,
                      ['changes', 'itinerary'] as const,
                      compareView,
                      switchCompareView,
                      'draft-review-tab',
                    )
                  }
                >
                  <button
                    type="button"
                    role="tab"
                    id="draft-review-tab-changes"
                    aria-selected={compareView === 'changes'}
                    aria-controls="draft-compare-panel"
                    tabIndex={compareView === 'changes' ? 0 : -1}
                    className={`ta-review-tab${compareView === 'changes' ? ' ta-review-tab--on' : ''}`}
                    onClick={() => switchCompareView('changes')}
                    data-testid="draft-tab-changes"
                  >
                    改动清单
                    <span className="ta-review-tab__count">{walking ? review?.model.entries.length : diffCounts.added + diffCounts.removed + diffCounts.changed}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    id="draft-review-tab-itinerary"
                    aria-selected={compareView === 'itinerary'}
                    aria-controls="draft-compare-panel"
                    tabIndex={compareView === 'itinerary' ? 0 : -1}
                    className={`ta-review-tab${compareView === 'itinerary' ? ' ta-review-tab--on' : ''}`}
                    onClick={() => switchCompareView('itinerary')}
                    data-testid="draft-tab-itinerary"
                  >
                    逐日对比
                  </button>
                </div>

                <div className="ta-notice ta-compare-summary" data-testid="draft-compare-summary">
                  <div className="ta-compare-summary__main">
                    {walking && review ? <>
                      <strong>对比{targetLabel} · 共 {review.model.entries.length} 处变化</strong>
                      <span className="ta-muted ta-small ta-compare-summary__text">
                        已看只记录审阅进度，应用时仍会确认整份草稿。
                      </span>
                    </> : <>
                    <div className="ta-compare-summary__stats">
                      <strong>草稿差异</strong>
                      <span className="ta-diff-added">新增 {diffCounts.added}</span>
                      <span className="ta-diff-removed">删除 {diffCounts.removed}</span>
                      <span className="ta-diff-changed">修改 {diffCounts.changed}</span>
                    </div>
                    <span className="ta-muted ta-small ta-compare-summary__text">
                      {summarizeTripDiff(diff)}
                    </span>
                    </>}
                  </div>
                  <div className="ta-compare-summary__action ta-review-walk__entry" ref={setReviewActions}>
                    {actionable && permissions.can('itinerary:write') ? (
                      <Button
                        size="small"
                        variant="outlined"
                        onClick={() => jumpToEdit()}
                        data-testid="draft-compare-jump-edit"
                      >
                        去修改
                      </Button>
                    ) : null}
                  </div>
                </div>

                {reviewReset && <p role="status">对比内容已更新，审阅进度已重新计算。</p>}
                {review && <DraftReviewWalk
                  key={reviewRevision}
                  model={review.model}
                  entryHost={reviewActions}
                  started={walking}
                  onStart={setWalking}
                  inDetails={compareView === 'itinerary'}
                  onReturn={() => switchCompareView('changes')}
                  onInspect={(day, key, targets) => {
                    if (targets) jumpToChangeTarget(targets, key);
                    else if (day !== null) jumpToChangeDay(day, key);
                  }}
                />}
                <div
                  id="draft-compare-panel"
                  role="tabpanel"
                  aria-labelledby={
                    compareView === 'changes'
                      ? 'draft-review-tab-changes'
                      : 'draft-review-tab-itinerary'
                  }
                >
                  {compareView === 'changes' ? walking ? null : (
                  <DraftChangeList
                    diff={diff}
                    activeDay={compareDay}
                    collapsed={changesCollapsed}
                    onToggleCollapsed={(id) =>
                      setChangesCollapsed((prev) => ({ ...prev, [id]: !prev[id] }))
                    }
                    locatedKey={locatedChangeKey}
                    onSelectDay={jumpToChangeDay}
                    onJump={jumpToChangeTarget}
                  />
                ) : targetDetail ? (
                  <DraftItineraryView
                    payload={view ?? draft.payload}
                    beforePayload={targetDetail.data}
                    beforeLabel={targetLabel}
                    showCompare
                    changedDayNos={diff.days.filter((day) => day.changed || day.added || day.removed).map((day) => day.day_no)}
                    activeDay={compareDay}
                    focusKey={compareDay ?? 0}
                    onActiveDayChange={(dayNo) => setCompareDay(dayNo)}
                    jumpTargets={jumpTargets}
                    jumpKey={jumpKey}
                    resetKey={String(resetKey)}
                    readOnlyCoords
                  />
                ) : null}
                </div>

              </div>
            ) : null}
          </div>
        )}
      </div>

      {canWriteDraft ? (
        <div
          className="ta-workspace__dock"
          data-testid="draft-workspace-actions"
        >
          <div className="ta-decision-bar">
            <div className="ta-decision-bar__buttons">
              <Button
                size="small"
                variant="outlined"
                onClick={() => void handleOpenAi()}
                disabled={discarding}
                data-testid="draft-ai-rework"
              >
                让 AI 再改
              </Button>
              <Button
                size="small"
                variant="outlined"
                color="error"
                onClick={() => {
                  setDiscardError('');
                  setDiscardConfirm(true);
                }}
                disabled={discarding}
                data-testid="draft-discard"
              >
                丢弃草稿
              </Button>
              <Button
                size="small"
                variant="contained"
                onClick={() => void handleOpenApply()}
                disabled={discarding}
                data-testid="draft-apply-open"
              >
                应用到当前行程
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      {mapPicker && canWriteDraft ? (
        <DraftGeometryMapPicker
          draft={{ ...draft, payload: view ?? draft.payload }}
          initialPlaceKey={mapPicker.placeKey}
          error={mapError}
          onClose={() => {
            setMapPicker(null);
            setMapError(null);
          }}
          onSave={saveDraftCoords}
          onClear={clearDraftCoords}
          geocodingEnabled={false}
          busy={mapBusy}
          readOnly={!canWriteDraft}
        />
      ) : null}

      <DraftApplyDialog
        draft={draft}
        planId={planId}
        plan={plan}
        open={applyOpen}
        onClose={() => setApplyOpen(false)}
        onApplied={handleApplied}
      />

      <AiDrawer
        open={aiOpen}
        onClose={() => setAiOpen(false)}
        trip={view ?? draft.payload}
        baseTrip={trip}
        plan={plan}
        planId={planId}
        baseVersionId={draft.base_version_id ?? currentDetail?.id ?? undefined}
        baseVersionNo={draft.base_version_id ? draft.base_version_no : currentDetail?.version_no}
        permissions={permissions}
        reopenRequest={aiReopenRequest}
      />

      <ArchivesPanel
        planId={planId}
        planTitle={plan.title}
        open={archivesOpen}
        onClose={() => setArchivesOpen(false)}
        permissions={permissions}
        onChanged={() => {
          setReloadKey((key) => key + 1);
        }}
        showAuto={archivesShowAuto}
        onShowAutoChange={setArchivesShowAuto}
      />

      <Dialog
        open={leavePromptOpen}
        onClose={() => {
          if (!leaveSaving) settleUnsavedPrompt(false);
        }}
        fullWidth
        maxWidth="xs"
        data-testid="draft-unsaved-dialog"
      >
        <DialogTitle>保存修改？</DialogTitle>
        <DialogContent>
          <p style={{ margin: 0 }}>
            当前草稿有未保存的修改。保存后继续，或放弃这些修改。
          </p>
        </DialogContent>
        <DialogActions>
          <Button
            color="inherit"
            onClick={handlePromptDiscard}
            disabled={leaveSaving}
            data-testid="draft-unsaved-discard"
          >
            不保存
          </Button>
          <Button
            onClick={() => settleUnsavedPrompt(false)}
            disabled={leaveSaving}
            data-testid="draft-unsaved-cancel"
          >
            继续编辑
          </Button>
          <Button
            variant="contained"
            onClick={() => void handlePromptSave()}
            disabled={leaveSaving}
            data-testid="draft-unsaved-save"
          >
            {leaveSaving ? '保存中…' : '保存并继续'}
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog
        open={discardEditConfirm}
        onClose={() => setDiscardEditConfirm(false)}
        fullWidth
        maxWidth="xs"
        data-testid="draft-discard-edit-dialog"
      >
        <DialogTitle>放弃未保存的修改？</DialogTitle>
        <DialogContent>
          <p style={{ margin: 0 }}>
            放弃后草稿会回到最近一次保存的内容，地图里已自动保存的坐标不受影响。
          </p>
        </DialogContent>
        <DialogActions>
          <Button
            onClick={() => setDiscardEditConfirm(false)}
            data-testid="draft-discard-edit-cancel"
          >
            继续编辑
          </Button>
          <Button
            color="error"
            variant="contained"
            onClick={handleExitEdit}
            data-testid="draft-discard-edit-confirm"
          >
            放弃修改
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog
        open={discardConfirm}
        onClose={() => (discarding ? undefined : setDiscardConfirm(false))}
        fullWidth
        maxWidth="xs"
        data-testid="draft-discard-dialog"
      >
        <DialogTitle>丢弃草稿？</DialogTitle>
        <DialogContent>
          <p style={{ margin: 0 }}>
            丢弃后这份草稿不能再编辑或应用，也不会影响当前行程。
          </p>
          {discardError ? (
            <div className="ta-notice ta-notice--danger" role="alert" data-testid="draft-discard-error" style={{ marginTop: 10 }}>
              {discardError}
            </div>
          ) : null}
        </DialogContent>
        <DialogActions>
          <Button
            onClick={() => setDiscardConfirm(false)}
            disabled={discarding}
            data-testid="draft-discard-cancel"
          >
            取消
          </Button>
          <Button
            color="error"
            variant="contained"
            onClick={() => void handleDiscard()}
            disabled={discarding}
            data-testid="draft-discard-confirm"
          >
            {discarding ? '丢弃中…' : '丢弃草稿'}
          </Button>
        </DialogActions>
      </Dialog>

      <FloatingNotices>
        <FloatingNotice
          open={showDraftSaveNotice}
          tone={saveState === 'error' ? 'danger' : saveState === 'saved' ? 'success' : 'info'}
          autoHideMs={saveState === 'saving' ? 0 : undefined}
          onClose={() => setSaveNoticeDismissed(true)}
          testId="draft-save-status"
          closeTestId="draft-save-dismiss"
          action={
            saveState === 'error' ? (
              <Button
                size="small"
                variant="text"
                color="inherit"
                onClick={() => void saveDraftEdits()}
                data-testid="draft-save-retry"
              >
                重试
              </Button>
            ) : undefined
          }
        >
          {saveState === 'error' ? (
            <>
              <span>草稿保存失败</span>
              <span className="ta-workspace__sr" data-testid="draft-save-error">
                {saveError || '保存失败'}
              </span>
            </>
          ) : saveState === 'saving' ? (
            '草稿保存中…'
          ) : (
            '草稿已保存'
          )}
        </FloatingNotice>
        <FloatingNotice
          open={actionable && !permissions.can('itinerary:write') && !noWriteDismissed}
          tone="info"
          autoHideMs={0}
          onClose={() => setNoWriteDismissed(true)}
          testId="draft-no-write-notice"
        >
          当前账号只可查看此草稿，没有编辑或应用到当前行程的权限。
        </FloatingNotice>
        <FloatingNotice
          open={notice !== null}
          tone={notice?.text.includes('失败') ? 'danger' : 'success'}
          autoHideMs={notice?.undoAutoArchiveId ? 0 : undefined}
          onClose={() => setNotice(null)}
          testId="draft-workspace-notice"
          closeTestId="draft-workspace-notice-close"
          action={
            notice?.undoAutoArchiveId ? (
              <>
                <Button
                  size="small"
                  variant="text"
                  disabled={restoring}
                  onClick={() => void handleUndoApply()}
                  data-testid="draft-apply-undo"
                >
                  {restoring ? '撤销中…' : '撤销'}
                </Button>
                <Button
                  size="small"
                  variant="text"
                  onClick={() => setArchivesOpen(true)}
                  data-testid="draft-apply-view-archives"
                >
                  查看存档
                </Button>
              </>
            ) : undefined
          }
        >
          {notice?.text}
        </FloatingNotice>
      </FloatingNotices>
    </div>
  );
}

export default DraftWorkspacePage;
