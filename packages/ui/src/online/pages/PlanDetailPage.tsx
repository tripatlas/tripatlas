/**
 * 计划工作区持久布局（/plans/:planId 下的父路由）。
 * ---------------------------------------------------------------
 * - 独立工作区壳：不含全局顶栏/底栏、个人入口、平台管理或生成行程常驻入口；
 * - 移动端：紧凑顶栏（返回 + 标题/摘要 + 冲突徽标 + 更多）+ 底部分区栏；
 * - 桌面端：标题行（← 我的计划 + 标题/摘要 + 冲突 + 平铺动作 + 更多）+ 真实链接分区导航；
 * - plan / permissions / useTripShell / 草稿角标 / 存档、AI、删除、分享与同步控制器都提升到本布局，
 *   四分区作为子路由只替换 Outlet，壳 DOM 不重建、数据不重拉；
 * - 操作清单单一来源：桌面贪心平铺前可容纳的固定顺序动作，剩余与危险项进入「更多」。
 */
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEventHandler,
  type ReactNode,
} from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import Button from '@mui/material/Button';
import Divider from '@mui/material/Divider';
import { BackMenu as Menu } from '../components/BackOverlays.js';
import MenuItem from '@mui/material/MenuItem';
import useMediaQuery from '@mui/material/useMediaQuery';
import { useAsyncData } from '../hooks/useAsyncData.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { useTripShell } from '../hooks/useTripShell.js';
import { useManualPlanSync } from '../hooks/useManualPlanSync.js';
import { useAiGenerationTracker } from '../aiGenerationTracker.js';
import type { AiGenerationJob } from '../types/ai.js';
import { getHostPort } from '../host.js';
import type { Member } from '@tripatlas/core/types';
import {
  peekPrefetchedActiveTrip,
  peekPrefetchedDraftDetail,
  peekPrefetchedPlanMembers,
  peekPrefetchedPlanRecord,
  peekPrefetchedVersionDetail,
} from '../lib/prefetchWorkspace.js';
import {
  DraftsSection,
  ExpensesSection,
  ItinerarySection,
  TeamSection,
} from './PlanWorkspaceSections.js';
// 覆盖层页面与工作区同屏叠加且首帧要完整可用：不做 lazy/Suspense，避免切 URL 后先闪一帧骨架或空窗。
import { ArchivePreviewPage } from './ArchivePreviewPage.js';
import { DraftWorkspacePage } from './DraftWorkspacePage.js';
import { PlanProfilePage } from '../PlanProfilePage.js';
import { ErrorState, OnlineErrorBoundary } from '../components/ErrorBoundary.js';
import { useOnlineServices } from '../services.js';
import { useAppFeature } from '../appCapabilities.js';
import { useSessionUserId } from '../session.js';
import { classifyPlanAccessError } from '../lib/planAccess.js';
import { copyText } from '../lib/clipboard.js';
import { resolveShareUrl } from '../host.js';
import { useBackRoute } from '../hooks/useBackRoute.js';
import {
  buildReturnState,
  clearPendingReturnIntentKey,
  completePlanDeletion,
  navigateBackToTarget,
  navigateWithReturn,
  consumePendingReturnIntent,
} from '../lib/navigation.js';
import { bypassNextNavigationOnce } from '../lib/navigationGuard.js';
import {
  dismissPlanNotice,
  pushPlanNotice,
  updatePlanNotice,
  usePlanUiStore,
  type WorkspaceNotice,
} from '../lib/planUiStore.js';
import {
  actionablePendingCount,
  nearestPendingExpiry,
} from '../lib/draftBadge.js';
import {
  COPY_BUDGET_SHARE_EXPLANATION,
  COPY_BUDGET_SHARE_LABEL,
  pickReusableBudgetShareLink,
} from '../lib/shareCopy.js';
import type { PlanWorkspaceContext, WorkspaceLeaveGuard, WorkspaceTab } from '../lib/workspaceContext.js';
import { Icon, type IconName } from '../components/Icon.js';
import { AiDrawer } from '../components/AiDrawer.js';
import { OfflineCheckDialog } from '../components/OfflineCheckDialog.js';
import { RouteReuseDialog } from '../components/RouteReuseDialog.js';
import { DeletePlanDialog } from '../components/DeletePlanDialog.js';
import { ArchivesPanel } from '../components/ArchivesPanel.js';
import { FloatingNotice, FloatingNotices } from '../components/FloatingNotice.js';
import { SyncConflictBadge } from '../components/SyncConflictEntry.js';
import { RouteLeaveGuard } from '../components/RouteLeaveGuard.js';
import { isTextEntry, isViewportShrunkByKeyboard } from '../lib/keyboard.js';
import { useBeforeUnloadGuard } from '../hooks/useBeforeUnloadGuard.js';
import { BackDialog as Dialog } from '../components/BackOverlays.js';
import { usePlanBottomNavHeight, usePlanShellDocument } from '../components/PlanShell.js';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogContentText from '@mui/material/DialogContentText';
import DialogTitle from '@mui/material/DialogTitle';
import type { ItineraryVersionDetail, Plan } from '../types/domain.js';
import type { OnlinePlanDetail } from '../services.js';
import type { DraftView } from '../types/drafts.js';
import type { DraftSummary } from '../types/drafts.js';

/** 兼容旧引用。 */
export type DetailTab = WorkspaceTab;

/** 测试/视觉夹具可注入桌面动作容器宽度（不依赖 jsdom 布局计算）。 */
let injectedActionWidth: number | null = null;
export function setPlanActionsWidthForTests(width: number | null): void {
  injectedActionWidth = width;
}

const TAB_LABEL: Record<WorkspaceTab, string> = {
  itinerary: '行程',
  expenses: '记账',
  team: '团队',
  drafts: '草稿',
};
const TAB_ICON: Record<WorkspaceTab, IconName> = {
  itinerary: 'route',
  expenses: 'wallet',
  team: 'users',
  drafts: 'file-text',
};

type ActionId = 'reuse' | 'offline' | 'archives' | 'ai' | 'profile' | 'share' | 'sync' | 'delete';

interface ActionDescriptor {
  id: ActionId;
  group: 'section' | 'plan' | 'danger';
  label: string;
  testId: string;
}

const ACTION_WIDTH: Record<'archives' | 'ai' | 'share', number> = {
  archives: 72,
  ai: 92,
  share: 188,
};

const HEADER_RESERVED_WIDTH = 112 + 176 + 44 + 44 + 56;
const WORKSPACE_ENTRY_SKELETON_DELAY_MS = 180;

function formatShortDate(value: string | undefined): string {
  if (!value) return '';
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return value;
  return `${Number(match[2])}.${Number(match[3])}`;
}

function buildMetaText(plan: Plan | null, version: { data?: { meta?: { days?: number; nights?: number } } } | null, includeOrigin: boolean): string {
  const parts: string[] = [];
  if (includeOrigin && plan?.origin) parts.push(`${plan.origin} 出发`);
  const meta = version?.data?.meta;
  if (meta && typeof meta.days === 'number' && typeof meta.nights === 'number') {
    parts.push(`${meta.days}天${meta.nights}晚`);
  }
  if (plan?.date_from) {
    const from = formatShortDate(plan.date_from);
    const to = formatShortDate(plan.date_to);
    parts.push(to ? `${from}—${to}` : from);
  } else {
    parts.push('出发日期待定');
  }
  return parts.join(' · ');
}

/** 工作区子路由上的覆盖层子页：存档预览 / 草稿工作台 / 计划资料（压在工作区之上，返回时不重建工作区）。 */
type WorkspaceOverlayKind = 'archive' | 'draft' | 'profile';

function overlayKindOf(pathname: string): WorkspaceOverlayKind | null {
  if (/\/archives\/[^/]+\/?$/.test(pathname)) return 'archive';
  if (/\/drafts\/[^/]+\/?$/.test(pathname)) return 'draft';
  if (/\/profile\/?$/.test(pathname)) return 'profile';
  return null;
}

/** 覆盖层路由不属于任何底部分区（返回最后停留的分区）；其余返回对应分区。 */
function routeTab(pathname: string): WorkspaceTab | null {
  if (/\/expenses\/?$/.test(pathname)) return 'expenses';
  if (/\/team\/?$/.test(pathname)) return 'team';
  if (/\/drafts(\/[^/]+)?\/?$/.test(pathname)) return 'drafts';
  if (/\/itinerary\/?$/.test(pathname)) return 'itinerary';
  return null;
}

/** 桌面滚动侧栏，窄屏滚动渲染宿主。仅补偿键盘焦点被吸顶栏或草稿操作栏遮住的部分。 */
const revealPanelFocus: FocusEventHandler<HTMLDivElement> = ({ target }) => {
  if (!target.matches(':focus-visible') || isTextEntry(target) || !target.closest('.panel')) return;
  const side = target.closest<HTMLElement>('[data-sk="side"]');
  const host = side?.closest<HTMLElement>('.trip-render-host');
  const header = side?.querySelector('[data-sk="sidehead"]');
  if (!side || !host || !header) return;

  const scroller = side.scrollHeight > side.clientHeight ? side : host;
  const bounds = scroller.getBoundingClientRect();
  const top = Math.max(bounds.top, header.getBoundingClientRect().bottom);
  const dock = host.closest('.ta-workspace')?.querySelector('.ta-workspace__dock')?.getBoundingClientRect();
  const rect = target.getBoundingClientRect();
  const bottom = dock && dock.left < rect.right && dock.right > rect.left
    ? Math.min(bounds.bottom, dock.top) : bounds.bottom;
  if (rect.top < top) scroller.scrollTop -= Math.ceil(top - rect.top);
  else if (rect.bottom > bottom) scroller.scrollTop += Math.ceil(rect.bottom - bottom);
};

/** 持久工作区布局（默认导出供懒加载 chunk 保持 PlanDetailPage- 前缀）。 */
export function PlanWorkspaceLayout(): JSX.Element {
  const services = useOnlineServices();
  const accountsEnabled = useAppFeature('accounts');
  const [offlinePlan, setOfflinePlan] = useState<string | null>(null);
  const [reuseVersion, setReuseVersion] = useState<string | null>(null);
  const publicShareEnabled = useAppFeature('publicShare');
  const aiEnabled = useAppFeature('externalAi');
  const { planId = '' } = useParams<{ planId: string }>();
  const location = useLocation();
  const navigate = useNavigate();
  const leaveOverlay = useCallback((): void => {
    navigate(planId ? `/plans/${encodeURIComponent(planId)}/itinerary` : '/plans', {
      replace: true,
    });
  }, [navigate, planId]);
  const userId = useSessionUserId();
  const uiStore = usePlanUiStore();
  const isMobile = useMediaQuery('(max-width:768px)');
  const rawTab = routeTab(location.pathname);
  const overlayKind = overlayKindOf(location.pathname);
  // 覆盖层（存档 / 草稿 / 计划资料）打开时底下的分区保持原样（返回最后停留的分区）。
  const [lastBaseTab, setLastBaseTab] = useState<WorkspaceTab>(rawTab ?? 'itinerary');
  useEffect(() => {
    if (rawTab) setLastBaseTab(rawTab);
  }, [rawTab]);
  const tab = rawTab ?? lastBaseTab;
  // 持久工作区自己渲染分区、不渲染子路由 Outlet：未知子路径 / 裸计划地址在这里归位到行程分区，
  // 否则会保留未知 hash 同时显示行程面板。覆盖层地址（存档 / 草稿 / 资料）不在此处理。
  const unknownSection = rawTab === null && overlayKind === null;
  useEffect(() => {
    if (!planId || !unknownSection) return;
    navigate(`/plans/${encodeURIComponent(planId)}/itinerary`, {
      replace: true,
      state: location.state ?? undefined,
    });
  }, [location.state, navigate, planId, unknownSection]);
  // 分区保活：访问过的分区保持挂载（hidden + inert），切回时恢复滚动位置。
  const [visitedTabs, setVisitedTabs] = useState<WorkspaceTab[]>([]);
  const panelScrollRef = useRef<Partial<Record<WorkspaceTab, number>>>({});
  const panelsPlanIdRef = useRef(planId);
  const overlayRef = useRef<HTMLDivElement | null>(null);

  // 覆盖层打开时文档壳切到专注态（隐藏底栏高度变量等），关闭后回到工作区态。
  usePlanShellDocument(overlayKind ? 'focus' : 'workspace');

  // 列表预取命中时，计划记录与成员权限直接作为首帧初始数据（进入不闪骨架）；随后仍会重新校验。
  const prefetchedRecord = planId ? peekPrefetchedPlanRecord<Plan>(planId, services) : null;
  const prefetchedMembers = planId ? peekPrefetchedPlanMembers<Member[]>(planId, services) : null;
  const {
    data: plan,
    loading: planLoading,
    error: planError,
    reload: reloadPlan,
  } = useAsyncData<Plan | undefined>(
    () => (planId ? services.plans.getPlanRecord(planId) : Promise.resolve(undefined)),
    [planId, services],
    true,
    prefetchedRecord ?? undefined,
  );
  const shell = useTripShell(planId || null, null);
  const permissions = usePermissions(
    planId || null,
    plan?.owner_user_id,
    undefined,
    prefetchedMembers ?? undefined,
  );
  const version = shell.state.version;
  const activeVersion = shell.state.activeVersion;
  const canWriteItinerary = permissions.can('itinerary:write');
  const readyMember = Boolean(plan) && permissions.ready && !permissions.error && !permissions.forbidden && permissions.role !== null;

  /* ── 草稿角标 ─────────────────────────────────────────── */
  const pendingDraftState = useAsyncData<DraftSummary[]>(
    () =>
      planId && permissions.ready && canWriteItinerary
        ? services.drafts.listDrafts(planId, 'pending')
        : Promise.resolve([]),
    [planId, permissions.ready, canWriteItinerary, services, version?.id],
    Boolean(planId && permissions.ready && canWriteItinerary),
  );
  const reloadPendingDrafts = pendingDraftState.reload;
  const pendingDraftRows = pendingDraftState.data ?? [];
  const [draftTick, setDraftTick] = useState(() => Date.now());
  const draftCount = useMemo(
    () => actionablePendingCount(pendingDraftRows, Math.max(draftTick, Date.now())),
    [pendingDraftRows, draftTick],
  );
  useEffect(() => {
    const refresh = (): void => {
      setDraftTick(Date.now());
      reloadPendingDrafts();
    };
    const unsubscribeForeground = getHostPort().subscribeForeground?.(refresh);
    const sync = services.sync;
    const unsubscribe =
      sync && typeof sync.subscribe === 'function'
        ? sync.subscribe((event) => {
            if (event.type === 'data-changed' || event.type === 'conflict' || event.type === 'binding') refresh();
          })
        : undefined;
    return () => {
      unsubscribeForeground?.();
      unsubscribe?.();
    };
  }, [reloadPendingDrafts, services]);
  useEffect(() => {
    const now = Date.now();
    const nearest = nearestPendingExpiry(pendingDraftRows, now);
    if (nearest === null) return undefined;
    const delay = Math.max(0, Math.min(nearest - now + 50, 2_147_000_000));
    const timer = setTimeout(() => {
      setDraftTick(Date.now());
      reloadPendingDrafts();
    }, delay);
    return () => clearTimeout(timer);
  }, [pendingDraftRows, reloadPendingDrafts]);

  /* ── 操作、共享同步与通知 ─────────────────────────────── */
  const sync = useManualPlanSync(planId || null, plan?.sync_bound === true);
  const canReadItinerary = permissions.can('itinerary:read');
  useEffect(() => {
    if (offlinePlan !== planId || !readyMember || !canReadItinerary) setOfflinePlan(null);
  }, [offlinePlan, planId, readyMember, canReadItinerary]);
  const showConflictBadge = readyMember && canReadItinerary && sync.conflictCount > 0;
  const canShare =
    readyMember &&
    publicShareEnabled &&
    permissions.can('itinerary:export') &&
    Boolean(activeVersion?.id);
  const showProfileAction = readyMember && permissions.role !== null && canReadItinerary;
  const canReuse = readyMember && canReadItinerary && permissions.can('itinerary:export') &&
    Boolean(services.plans.createFromRoute && version?.trip?.days?.length && version.id === activeVersion?.id);
  useEffect(() => {
    if (!canReuse || version?.id !== reuseVersion) setReuseVersion(null);
  }, [canReuse, reuseVersion, version?.id]);
  const showDeleteAction = readyMember && permissions.can('plan:delete');
  const showArchivesAction = readyMember && tab === 'itinerary' && canReadItinerary;
  const showAiAction = readyMember && tab === 'itinerary' && aiEnabled && Boolean(version) && canReadItinerary;
  const showSyncAction = readyMember && plan?.sync_bound === true && Boolean(services.sync) && canReadItinerary;
  const aiTracker = useAiGenerationTracker();
  const aiJob = planId ? aiTracker.jobForPlan(planId) : null;
  const activeAiJob = planId ? aiTracker.activeJobForPlan(planId) : null;
  const { discoverActive: discoverAiJob, trackJob: trackAiJob } = aiTracker;
  useEffect(() => {
    if (!planId || !aiEnabled || !canReadItinerary) return;
    void discoverAiJob(planId, plan?.title ?? '');
  }, [planId, aiEnabled, canReadItinerary, plan?.title, discoverAiJob]);
  const handleAiJobStarted = useCallback(
    (job: AiGenerationJob) => {
      if (!planId) return;
      trackAiJob(planId, plan?.title ?? '', job);
    },
    [planId, plan?.title, trackAiJob],
  );

  const noticeKey = `${uiStore.identity}::${planId}`;
  const notices = uiStore.notices[noticeKey] ?? [];
  const pushNotice = useCallback(
    (notice: WorkspaceNotice) => {
      if (!planId) return;
      pushPlanNotice(userId, planId, notice);
    },
    [planId, userId],
  );
  const dismissNotice = useCallback(
    (noticeId: string) => {
      if (!planId) return;
      dismissPlanNotice(userId, planId, noticeId);
    },
    [planId, userId],
  );

  /* ── 面板与菜单状态 ───────────────────────────────────── */
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  const [aiOpen, setAiOpen] = useState(false);
  const [aiReopenRequest, setAiReopenRequest] = useState<{ target: 'drawer' | 'mcp' | 'config'; nonce: number } | null>(null);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [archivesOpen, setArchivesOpen] = useState(false);
  const [archivesShowAuto, setArchivesShowAuto] = useState(false);
  const [undoingApply, setUndoingApply] = useState(false);
  const [conflictLeaveOpen, setConflictLeaveOpen] = useState(false);
  const [resolvingConflict, setResolvingConflict] = useState(false);
  const resolvingConflictRef = useRef(false);
  const pendingLeaveResolveRef = useRef<((allow: boolean) => void) | null>(null);
  const lastShareUrlRef = useRef<string | null>(null);
  const appliedIntentKeyRef = useRef<string | null>(null);
  const draftsRedirectedRef = useRef<{ key: string; planId: string } | null>(null);

  const openArchives = useCallback((showAuto = false) => {
    setArchivesShowAuto(showAuto);
    setArchivesOpen(true);
  }, []);

  /* ── 一次性返回意图（StrictMode 幂等） ────────────────── */
  useEffect(() => {
    if (!planId) return;
    if (appliedIntentKeyRef.current === location.key) return;
    const pending = consumePendingReturnIntent(location);
    let applied = false;
    let keysToClear: string[] = [];
    if (pending?.intent.reopenArchives) {
      setArchivesShowAuto(pending.intent.archivesShowAuto === true);
      setArchivesOpen(true);
      applied = true;
      keysToClear = ['reopenArchives', 'archivesShowAuto'];
    }
    if (pending?.intent.reopenAi) {
      setAiReopenRequest((prev) => ({ target: pending.intent.reopenAi!, nonce: (prev?.nonce ?? 0) + 1 }));
      setAiOpen(true);
      applied = true;
      keysToClear = [...keysToClear, 'reopenAi'];
    }
    if (!applied && !pending) return;
    appliedIntentKeyRef.current = location.key;
    if (keysToClear.length > 0) {
      let nextState = location.state;
      for (const key of keysToClear) nextState = clearPendingReturnIntentKey(nextState, [key]);
      navigate(`${location.pathname}${location.search}`, { replace: true, state: nextState ?? null });
    }
  }, [location.key, location.pathname, location.search, navigate, planId]);

  /* ── 只读成员深链 /drafts：等权限 ready 后 replace 到行程 ─ */
  useEffect(() => {
    // 草稿工作台覆盖层（/drafts/:draftId）由草稿页自身处理权限，不在这里重定向。
    if (!planId || overlayKind !== null || !readyMember || tab !== 'drafts' || canWriteItinerary) return;
    const key = `${planId}:${location.key}`;
    if (draftsRedirectedRef.current?.key === key) return;
    draftsRedirectedRef.current = { key, planId };
    bypassNextNavigationOnce();
    navigate(`/plans/${encodeURIComponent(planId)}/itinerary`, { replace: true, state: location.state ?? null });
  }, [planId, overlayKind, readyMember, tab, canWriteItinerary]);

  // 提示属于重定向后的行程页，等路由落定再显示，避免被离页清理消费。
  useEffect(() => {
    const pending = draftsRedirectedRef.current;
    if (!pending || pending.key === `${planId}:${location.key}`) return;
    draftsRedirectedRef.current = null;
    if (pending.planId !== planId || rawTab !== 'itinerary') return;
    pushNotice({
      id: 'drafts-readonly-redirect',
      tone: 'info',
      text: '当前角色为行程只读成员，草稿仅对可编辑成员开放，已返回行程。',
      autoHideMs: 5000,
    });
  }, [planId, location.key, rawTab, pushNotice]);

  /* ── 离开保护 ─────────────────────────────────────────── */
  const leaveGuardRef = useRef<WorkspaceLeaveGuard | null>(null);
  const registerLeaveGuard = useCallback((guard: WorkspaceLeaveGuard | null) => {
    leaveGuardRef.current = guard;
  }, []);

  const ensureCanLeave = useCallback(async (): Promise<boolean> => {
    if (pendingLeaveResolveRef.current) return false;
    const guard = leaveGuardRef.current;
    if (!guard || !guard.hasUnsaved()) return true;
    if (guard.hasConflict()) {
      return new Promise<boolean>((resolve) => {
        pendingLeaveResolveRef.current = resolve;
        setConflictLeaveOpen(true);
      });
    }
    // 未保存确认（保存并离开 / 不保存离开 / 继续编辑）与保存失败、冲突提示
    // 都由行程编辑器自己的弹窗与保存提示展示，这里只接收最终是否放行。
    return guard.flush();
  }, []);

  const resolveConflictLeave = async (choice: 'keep' | 'remote' | 'cancel'): Promise<void> => {
    const resolver = pendingLeaveResolveRef.current;
    if (!resolver || resolvingConflictRef.current) return;
    const settle = (allow: boolean): void => {
      pendingLeaveResolveRef.current = null;
      setConflictLeaveOpen(false);
      resolver(allow);
    };
    if (choice === 'cancel') {
      settle(false);
      return;
    }
    if (choice === 'remote') {
      leaveGuardRef.current?.useRemote?.();
      settle(true);
      return;
    }
    const guard = leaveGuardRef.current;
    if (!guard?.keepLocal) {
      settle(false);
      pushNotice({
        id: 'leave-conflict-save-error',
        tone: 'danger',
        text: '无法保存本地修改，已留在当前页，请重试。',
        autoHideMs: 0,
      });
      return;
    }
    resolvingConflictRef.current = true;
    setResolvingConflict(true);
    try {
      await guard.keepLocal();
      settle(true);
    } catch {
      // 保存失败、二次冲突或保存后仍有未保存改动：保留编辑器错误并阻止离开。
      settle(false);
      pushNotice({
        id: 'leave-conflict-save-error',
        tone: 'danger',
        text: '保留修改失败，已留在当前页，请重试。',
        autoHideMs: 0,
      });
    } finally {
      resolvingConflictRef.current = false;
      setResolvingConflict(false);
    }
  };

  const handleBackToPlans = useCallback(async (): Promise<void> => {
    if (!(await ensureCanLeave())) return;
    navigateBackToTarget(navigate, location, '/plans');
  }, [ensureCanLeave, location, navigate]);

  // 覆盖层打开时由覆盖页（存档预览 / 草稿工作台）自己注册返回解析器；工作区解析器让位，
  // 关闭覆盖层后（效果清理再创建）自动恢复为「返回我的计划」。
  useBackRoute(() => {
    // 守卫若打开确认框，结束本次系统返回，下一次才可交给新打开的模态层。
    void handleBackToPlans();
  }, Boolean(planId) && overlayKind === null);

  const navigateTab = useCallback(
    async (next: WorkspaceTab): Promise<void> => {
      if (next === tab || !planId) return;
      if (!(await ensureCanLeave())) return;
      // 保住当前分区的滚动位置，切回时由面板恢复。
      const body = document.getElementById('ta-plan-body');
      if (body) panelScrollRef.current[tab] = body.scrollTop;
      bypassNextNavigationOnce();
      navigate(`/plans/${encodeURIComponent(planId)}/${next}`, {
        replace: true,
        state: location.state ?? null,
      });
    },
    [ensureCanLeave, location.state, navigate, planId, tab],
  );

  /* ── 分享 ─────────────────────────────────────────────── */
  const performCopyShare = useCallback(async (): Promise<void> => {
    if (!planId || !publicShareEnabled || !services.share || !activeVersion?.id) return;
    setMenuAnchor(null);
    const retryUrl = lastShareUrlRef.current;
    if (retryUrl) {
      const ok = await copyText(retryUrl);
      if (ok) {
        lastShareUrlRef.current = null;
        dismissNotice('share-copy');
        pushNotice({
          id: 'share-copy-success',
          tone: 'success',
          text: '已复制分享链接',
          testId: 'share-copy-notice',
          closeTestId: 'share-copy-close',
        });
      }
      return;
    }
    try {
      if (services.sync) {
        const status = await services.sync.readStatus().catch(() => null);
        if (status && (status.pendingCount > 0 || status.openConflictCount > 0)) {
          const parts: string[] = [];
          if (status.pendingCount > 0) parts.push(`${status.pendingCount} 条修改待同步`);
          if (status.openConflictCount > 0) parts.push(`${status.openConflictCount} 个冲突待处理`);
          pushNotice({
            id: 'share-sync-gate',
            tone: 'warn',
            text: `本机还有${parts.join('、')}（可能包含其他计划），请先完成同步后再创建分享链接。`,
            autoHideMs: 0,
            syncGate: true,
            conflictLink: status.openConflictCount > 0,
            testId: 'share-sync-gate-notice',
            closeTestId: 'share-sync-gate-close',
          });
          return;
        }
      }
      const links = await services.share.listShareLinks(planId);
      const reusable = pickReusableBudgetShareLink(links, activeVersion.id);
      let url: string;
      if (reusable?.token) {
        url = resolveShareUrl(`/s/${reusable.token}`);
      } else {
        const created = await services.share.createShareLink(planId, {
          include_budget: true,
          show_members: false,
          include_notes: true,
          mode: 'frozen',
          show_map: true,
        });
        url = resolveShareUrl(created.url);
      }
      const ok = await copyText(url);
      if (ok) {
        lastShareUrlRef.current = null;
        dismissNotice('share-copy');
        dismissNotice('share-sync-gate');
        pushNotice({
          id: 'share-copy-success',
          tone: 'success',
          text: '已复制分享链接',
          testId: 'share-copy-notice',
          closeTestId: 'share-copy-close',
        });
      } else {
        lastShareUrlRef.current = url;
        pushNotice({
          id: 'share-copy',
          tone: 'danger',
          text: '复制失败，请选中下方链接手动复制，或点击「再试一次」。',
          autoHideMs: 0,
          selectableUrl: url,
          retry: 'share',
          testId: 'share-copy-notice',
          closeTestId: 'share-copy-close',
        });
      }
    } catch (cause) {
      pushNotice({
        id: 'share-copy',
        tone: 'danger',
        text: cause instanceof Error ? cause.message : '复制分享链接失败，请重试',
        autoHideMs: 0,
        retry: 'share',
        testId: 'share-copy-notice',
        closeTestId: 'share-copy-close',
      });
    }
  }, [activeVersion?.id, dismissNotice, planId, publicShareEnabled, pushNotice, services]);

  const handleManualSync = useCallback(async (): Promise<void> => {
    setMenuAnchor(null);
    const result = await sync.syncNow();
    pushNotice({
      id: 'manual-sync',
      tone: result.ok ? 'success' : 'danger',
      text: result.message,
      autoHideMs: result.ok ? 3000 : 0,
      testId: 'manual-sync-notice',
    });
  }, [pushNotice, sync]);

  const handleGateSync = useCallback(async (): Promise<void> => {
    updatePlanNotice(userId, planId, 'share-sync-gate', {
      text: '正在同步，请稍候…',
    });
    const result = await sync.syncNow();
    if (result.ok) {
      dismissNotice('share-sync-gate');
      await performCopyShare();
    } else {
      updatePlanNotice(userId, planId, 'share-sync-gate', {
        text: result.message,
      });
    }
  }, [dismissNotice, performCopyShare, planId, sync, userId]);

  const handleUndoApply = async (noticeId: string, autoArchiveId: string): Promise<void> => {
    if (!planId || undoingApply) return;
    setUndoingApply(true);
    try {
      await services.itinerary.restoreArchive(planId, autoArchiveId);
      dismissNotice(noticeId);
      pushNotice({
        id: 'undo-apply-success',
        tone: 'success',
        text: '已撤销应用，当前行程已恢复到应用前内容',
        autoHideMs: 3000,
      });
      await shell.reload();
      reloadPlan();
    } catch (cause) {
      dismissNotice(noticeId);
      pushNotice({
        id: `undo-apply-error-${Date.now()}`,
        tone: 'danger',
        text: cause instanceof Error ? `撤销失败：${cause.message}` : '撤销失败，请重试',
        autoHideMs: 0,
        undoAutoArchiveId: autoArchiveId,
      });
    } finally {
      setUndoingApply(false);
    }
  };

  const handleDelete = async (): Promise<void> => {
    if (!planId) return;
    setMenuAnchor(null);
    setDeleteConfirmOpen(false);
    try {
      await services.plans.deletePlan(planId);
      completePlanDeletion(navigate, location, planId);
    } catch (cause) {
      pushNotice({
        id: 'delete-plan-error',
        tone: 'danger',
        text: cause instanceof Error ? cause.message : '删除失败，请重试',
        autoHideMs: 0,
      });
    }
  };

  /* ── 状态判定（固定优先级） ───────────────────────────── */
  const planErrorKind = planError ? classifyPlanAccessError(planError) : null;
  const planForbidden = planErrorKind === 'forbidden';
  const planNotFound =
    planErrorKind === 'notFound' || (!plan && !planLoading && !planError && Boolean(planId));
  const noAccess =
    planForbidden ||
    permissions.forbidden ||
    (Boolean(plan) && permissions.ready && !permissions.error && permissions.role === null);
  const transientPlanError = Boolean(planError) && planErrorKind === 'transient';
  const permissionsTransientError = Boolean(permissions.error) && !permissions.forbidden;
  const showLoading = !noAccess && !planNotFound && !transientPlanError && !permissionsTransientError && (!plan || !permissions.ready);
  const showNormal = readyMember && !noAccess && !planNotFound && !transientPlanError && !permissionsTransientError;
  const [readyWorkspaceId, setReadyWorkspaceId] = useState<string | null>(null);
  const [showEntrySkeleton, setShowEntrySkeleton] = useState(false);
  const entersItinerary = tab === 'itinerary' && overlayKind === null && readyWorkspaceId !== planId;
  const itineraryPending = !version && (shell.state.loading || shell.state.detailLoading);
  const entryPending = entersItinerary && (showLoading || (showNormal && itineraryPending));
  const showWorkspaceChrome = showNormal && !entryPending;

  useEffect(() => {
    if (showWorkspaceChrome) setReadyWorkspaceId(planId);
  }, [planId, showWorkspaceChrome]);

  useEffect(() => {
    if (!entryPending) {
      setShowEntrySkeleton(false);
      return undefined;
    }
    const timer = window.setTimeout(() => setShowEntrySkeleton(true), WORKSPACE_ENTRY_SKELETON_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [entryPending, planId]);

  useBeforeUnloadGuard(() => {
    const guard = leaveGuardRef.current;
    return resolvingConflictRef.current || Boolean(guard && guard.hasUnsaved());
  }, showNormal);

  const metaTextDesktop = useMemo(
    () => buildMetaText(plan ?? null, version, true),
    [plan, version],
  );
  const metaTextMobile = useMemo(
    () => buildMetaText(plan ?? null, version, false),
    [plan, version],
  );

  /* ── 动作清单 ─────────────────────────────────────────── */
  const allActions: ActionDescriptor[] = [];
  if (showArchivesAction) {
    allActions.push({ id: 'archives', group: 'section', label: '存档', testId: 'menu-archives' });
  }
  if (showAiAction) {
    allActions.push({
      id: 'ai',
      group: 'section',
      label: activeAiJob ? '和 AI 改（生成中…）' : '和 AI 改',
      testId: 'menu-ai-open',
    });
  }
  if (showProfileAction) {
    allActions.push({ id: 'profile', group: 'plan', label: '计划资料', testId: 'menu-profile' });
  }
  if (canShare) {
    allActions.push({
      id: 'share',
      group: 'plan',
      label: COPY_BUDGET_SHARE_LABEL,
      testId: 'menu-copy-share-link',
    });
  }
  if (canReuse) {
    allActions.push({ id: 'reuse', group: 'plan', label: '用这条路线创建新计划', testId: 'menu-reuse-route' });
  }
  if (services.offlineCheck && readyMember && canReadItinerary) {
    allActions.push({ id: 'offline', group: 'plan', label: '检查离线可用性', testId: 'menu-offline-check' });
  }
  if (showSyncAction) {
    allActions.push({
      id: 'sync',
      group: 'plan',
      label: sync.syncing ? '同步中…' : '立即同步',
      testId: 'sync-conflict-sync',
    });
  }
  if (showDeleteAction) {
    allActions.push({ id: 'delete', group: 'danger', label: '删除计划', testId: 'delete-plan' });
  }

  const inlineCandidates = allActions
    .filter((action): action is ActionDescriptor & { id: 'archives' | 'ai' | 'share' } =>
      action.id === 'archives' || action.id === 'ai' || action.id === 'share',
    )
    .map((action) => action.id);

  const headerRowRef = useRef<HTMLDivElement | null>(null);
  const [actionWidth, setActionWidth] = useState<number>(() => injectedActionWidth ?? 1440);
  useEffect(() => {
    const measure = (): void => {
      if (injectedActionWidth !== null) {
        setActionWidth(injectedActionWidth);
        return;
      }
      const el = headerRowRef.current;
      const raw = el ? el.getBoundingClientRect().width || el.clientWidth : 0;
      setActionWidth(raw > 0 ? raw : 1440);
    };
    measure();
    if (typeof ResizeObserver === 'undefined' || !headerRowRef.current) return undefined;
    const observer = new ResizeObserver(() => measure());
    observer.observe(headerRowRef.current);
    return () => observer.disconnect();
  }, []);

  const inlineIds = useMemo(() => {
    if (isMobile) return [] as Array<'archives' | 'ai' | 'share'>;
    const width = injectedActionWidth ?? actionWidth;
    let available = width - HEADER_RESERVED_WIDTH - (showConflictBadge ? 44 : 0);
    const shown: Array<'archives' | 'ai' | 'share'> = [];
    for (const id of inlineCandidates) {
      const need = ACTION_WIDTH[id] + (shown.length > 0 ? 8 : 0);
      if (need > available) break;
      available -= need;
      shown.push(id);
    }
    return shown;
  }, [actionWidth, inlineCandidates, isMobile, showConflictBadge]);

  const menuActions = isMobile
    ? allActions
    : allActions.filter((action) => !inlineIds.includes(action.id as 'archives' | 'ai' | 'share'));
  const showMoreButton = showNormal && menuActions.length > 0;
  const detailMoreMenuId = 'detail-more-menu';

  const runAction = (id: ActionId): void => {
    if (id === 'archives') {
      setMenuAnchor(null);
      setArchivesOpen(true);
    } else if (id === 'ai') {
      setMenuAnchor(null);
      setAiOpen(true);
    } else if (id === 'profile') {
      setMenuAnchor(null);
      // 资料页已静态随工作区加载，切 URL 当帧即挂载模态并复用当前计划/成员作为首帧数据。
      navigateWithReturn(navigate, location, `/plans/${encodeURIComponent(planId)}/profile`);
    } else if (id === 'share') {
      void performCopyShare();
    } else if (id === 'reuse' && canReuse && version) {
      setMenuAnchor(null);
      void ensureCanLeave().then((ok) => { if (ok) setReuseVersion(version.id); });
    } else if (id === 'offline') {
      setMenuAnchor(null);
      setOfflinePlan(planId);
    } else if (id === 'sync') {
      void handleManualSync();
    } else if (id === 'delete') {
      setMenuAnchor(null);
      setDeleteConfirmOpen(true);
    }
  };

  const renderMenuAction = (action: ActionDescriptor): JSX.Element => {
    const isShare = action.id === 'share';
    const isSync = action.id === 'sync';
    return (
      <MenuItem
        key={action.id}
        className={`ta-plan-menu-item${action.group === 'danger' ? ' ta-plan-menu-item--danger' : ''}`}
        data-testid={action.testId}
        disabled={isSync && sync.syncing}
        title={isShare ? COPY_BUDGET_SHARE_EXPLANATION : undefined}
        aria-description={isShare ? COPY_BUDGET_SHARE_EXPLANATION : undefined}
        onClick={() => runAction(action.id)}
        sx={action.group === 'danger' ? { color: 'error.main' } : undefined}
      >
        {action.label}
      </MenuItem>
    );
  };

  /* ── 分区导航项 ───────────────────────────────────────── */
  const tabItems: Array<{ tab: WorkspaceTab; label: string; icon: IconName; count?: number }> = [];
  if (showNormal) {
    if (canReadItinerary) tabItems.push({ tab: 'itinerary', label: TAB_LABEL.itinerary, icon: TAB_ICON.itinerary });
    if (permissions.role !== null) tabItems.push({ tab: 'expenses', label: TAB_LABEL.expenses, icon: TAB_ICON.expenses });
    if (canReadItinerary) tabItems.push({ tab: 'team', label: TAB_LABEL.team, icon: TAB_ICON.team });
    if (canWriteItinerary) {
      tabItems.push({ tab: 'drafts', label: TAB_LABEL.drafts, icon: TAB_ICON.drafts, count: draftCount });
    }
  }
  const tabAriaLabel = (item: { tab: WorkspaceTab; label: string; count?: number }): string =>
    item.tab === 'drafts' && (item.count ?? 0) > 0
      ? `${item.label}，${item.count} 个待确认`
      : item.label;
  const tabBadgeText = (count: number): string => (count > 9 ? '9+' : String(count));


  /* ── 高度与渲染 ───────────────────────────────────────── */
  const bottomRef = useRef<HTMLElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  usePlanBottomNavHeight(bottomRef, isMobile && showWorkspaceChrome && overlayKind === null);

  // 权限就绪时底栏可能晚于覆盖层挂载，随节点渲染同步隔离背景。
  const background = overlayKind ? { inert: '' } : {};
  useEffect(() => {
    const overlay = overlayRef.current;
    if (overlay && !overlay.contains(document.activeElement)) overlay.focus({ preventScroll: true });
  }, [overlayKind]);

  useEffect(() => {
    if (!isMobile) return undefined;
    const root = rootRef.current;
    if (!root) return undefined;
    const setOpen = (open: boolean): void => {
      if (open) {
        root.dataset.keyboardOpen = 'true';
        document.body.dataset.keyboardOpen = 'true';
      } else {
        delete root.dataset.keyboardOpen;
        delete document.body.dataset.keyboardOpen;
      }
    };
    /**
     * 软键盘是否弹出只以「可视视口真的被压矮 + 焦点在文本输入」为准（口径见 lib/keyboard.ts）。
     * 旧实现只要聚焦任意 INPUT 就隐藏底栏，切换到「每日行程 / 预算」时 radio 聚焦
     * 也会触发 → 底栏消失；现在按钮、页签 radio、自动聚焦的弹层都不会再误藏底栏。
     */
    const syncKeyboard = (): void => {
      setOpen(isViewportShrunkByKeyboard() && isTextEntry(document.activeElement));
    };
    const onFocusIn = (event: FocusEvent): void => {
      if (!isTextEntry(event.target)) return;
      if (!window.visualViewport) {
        setOpen(true);
        return;
      }
      syncKeyboard();
    };
    const onFocusOut = (): void => {
      if (!window.visualViewport) {
        setOpen(false);
        return;
      }
      // 软键盘收起是异步的：稍后再按真实视口判断，避免焦点刚离开文本框就误恢复底栏。
      window.setTimeout(syncKeyboard, 0);
    };
    const onViewportResize = (): void => {
      syncKeyboard();
    };
    root.addEventListener('focusin', onFocusIn);
    root.addEventListener('focusout', onFocusOut);
    window.visualViewport?.addEventListener('resize', onViewportResize);
    window.addEventListener('resize', onViewportResize);
    return () => {
      root.removeEventListener('focusin', onFocusIn);
      root.removeEventListener('focusout', onFocusOut);
      window.visualViewport?.removeEventListener('resize', onViewportResize);
      window.removeEventListener('resize', onViewportResize);
      delete root.dataset.keyboardOpen;
      delete document.body.dataset.keyboardOpen;
    };
  }, [isMobile]);

  const renderNotices = (): JSX.Element => (
    <FloatingNotices>
      {notices.map((notice) => {
        const action: ReactNode = (() => {
          if (notice.undoAutoArchiveId) {
            return (
              <>
                <Button
                  size="small"
                  variant="outlined"
                  onClick={() => void handleUndoApply(notice.id, notice.undoAutoArchiveId!)}
                  disabled={undoingApply}
                  data-testid="itinerary-apply-undo"
                >
                  撤销
                </Button>
                <Button
                  size="small"
                  variant="text"
                  onClick={() => setArchivesOpen(true)}
                  data-testid="itinerary-apply-view-archives"
                >
                  查看存档
                </Button>
              </>
            );
          }
          if (notice.retry === 'share') {
            return (
              <Button
                size="small"
                variant="outlined"
                onClick={() => void performCopyShare()}
                data-testid="share-copy-retry"
              >
                再试一次
              </Button>
            );
          }
          if (notice.syncGate || notice.retry === 'sync') {
            return (
              <>
                <Button
                  size="small"
                  variant="outlined"
                  onClick={() => void handleGateSync()}
                  disabled={sync.syncing}
                  data-testid="share-sync-now"
                >
                  立即同步
                </Button>
                <Link
                  className="ta-plan-notice-link"
                  to={`/plans/${encodeURIComponent(planId)}/conflicts`}
                  state={buildReturnState(location)}
                  data-testid="share-view-conflicts"
                  onClick={() => dismissNotice(notice.id)}
                >
                  查看冲突
                </Link>
              </>
            );
          }
          if (notice.conflictLink) {
            return (
              <Link
                className="ta-plan-notice-link"
                to={`/plans/${encodeURIComponent(planId)}/conflicts`}
                state={buildReturnState(location)}
                data-testid="share-view-conflicts"
                onClick={() => dismissNotice(notice.id)}
              >
                查看冲突
              </Link>
            );
          }
          return undefined;
        })();
        return (
          <FloatingNotice
            key={notice.id}
            open
            tone={notice.tone}
            autoHideMs={notice.autoHideMs}
            onClose={() => dismissNotice(notice.id)}
            closeTestId={notice.closeTestId}
            testId={notice.testId}
            action={action}
          >
            <span>{notice.text}</span>
            {notice.selectableUrl ? (
              <span className="ta-notice-selectable" data-testid="share-copy-url" tabIndex={0}>
                {notice.selectableUrl}
              </span>
            ) : null}
          </FloatingNotice>
        );
      })}
    </FloatingNotices>
  );

  const renderConflictMenu = (): JSX.Element | null => {
    if (!menuAnchor || menuActions.length === 0) return null;
    return (
      <Menu
        id={detailMoreMenuId}
        anchorEl={menuAnchor}
        open
        onClose={() => setMenuAnchor(null)}
        data-testid="detail-more-menu"
        className="ta-plan-more-menu"
        PaperProps={{ sx: { minWidth: 224, maxWidth: 'calc(100vw - 24px)', zIndex: 1300 } }}
        MenuListProps={{ 'aria-labelledby': 'detail-more-trigger' }}
      >
        {menuActions.map((action, index) => {
          const previous = index > 0 ? menuActions[index - 1] : undefined;
          const divider = previous && previous.group !== action.group ? <Divider key={`divider-${action.id}`} /> : null;
          return (
            <Fragment key={action.id}>
              {divider}
              {renderMenuAction(action)}
            </Fragment>
          );
        })}
      </Menu>
    );
  };

  const renderDesktopInlineAction = (id: 'archives' | 'ai' | 'share'): JSX.Element | null => {
    if (id === 'archives') {
      return (
        <Button
          key="archives"
          size="small"
          variant="outlined"
          className="ta-plan-inline-action"
          onClick={() => setArchivesOpen(true)}
          data-testid="archives-open"
        >
          存档
        </Button>
      );
    }
    if (id === 'ai') {
      return (
        <Button
          key="ai"
          size="small"
          variant="outlined"
          className="ta-plan-inline-action"
          onClick={() => setAiOpen(true)}
          data-testid="ai-drawer-open"
          aria-label={activeAiJob ? '和 AI 改（生成中）' : '和 AI 改'}
        >
          {activeAiJob ? '和 AI 改 · 生成中' : '和 AI 改'}
        </Button>
      );
    }
    return (
      <Button
        key="share"
        size="small"
        variant="outlined"
        className="ta-plan-inline-action"
        onClick={() => void performCopyShare()}
        data-testid="export-button"
        title={COPY_BUDGET_SHARE_EXPLANATION}
        aria-description={COPY_BUDGET_SHARE_EXPLANATION}
      >
        {COPY_BUDGET_SHARE_LABEL}
      </Button>
    );
  };

  const headerTitle = entryPending ? null : (
    plan?.title ?? (planLoading ? '加载计划中…' : planError ? '计划加载失败' : '计划')
  );
  const moreTrigger = showMoreButton ? (
    <button
      id="detail-more-trigger"
      type="button"
      className="ta-plan-iconbtn ta-plan-more-trigger"
      aria-label="更多操作"
      aria-haspopup="menu"
      aria-expanded={menuAnchor !== null}
      aria-controls={detailMoreMenuId}
      onClick={(event) => setMenuAnchor(event.currentTarget)}
      data-testid="detail-more"
    >
      <Icon name="more" size={20} />
    </button>
  ) : null;
  const conflictBadge = showConflictBadge ? (
    <SyncConflictBadge planId={planId} count={sync.conflictCount} className="ta-plan-conflict-badge" />
  ) : null;

  const outletContext: PlanWorkspaceContext | null =
    showNormal && plan
      ? {
          planId,
          plan,
          permissions,
          shell,
          registerLeaveGuard,
          openArchives,
          reloadPendingDrafts,
        }
      : null;

  const canRenderPanels =
    outletContext !== null && !(tab === 'drafts' && showNormal && !canWriteItinerary);

  // 记录访问过的分区；只在切换计划时清空保活。权限/刷新瞬态不丢已访问分区及滚动位置。
  useEffect(() => {
    if (panelsPlanIdRef.current !== planId) {
      panelsPlanIdRef.current = planId;
      panelScrollRef.current = {};
      setVisitedTabs(canRenderPanels ? [tab] : []);
      return;
    }
    if (!canRenderPanels) return;
    setVisitedTabs((prev) => (prev.includes(tab) ? prev : [...prev, tab]));
  }, [canRenderPanels, planId, tab]);

  // 切回分区时恢复它的滚动位置；首访分区从顶部开始。
  useLayoutEffect(() => {
    if (!canRenderPanels) return;
    const body = document.getElementById('ta-plan-body');
    if (body) body.scrollTop = panelScrollRef.current[tab] ?? 0;
  }, [canRenderPanels, tab]);

  // 进入存档/草稿覆盖层即收起底层存档面板：覆盖层接管与面板卸载发生在同一次提交，
  // 不像旧流程那样先 onClose 再等路由提交，中间漏出底下的行程页面。
  useEffect(() => {
    if (overlayKind !== null) setArchivesOpen(false);
  }, [overlayKind]);

  // 覆盖层关闭回到工作区：静默回填行程/版本与草稿角标（不切加载态、不闪骨架）。
  const overlayWasOpenRef = useRef(false);
  const reloadTrip = shell.reload;
  useEffect(() => {
    if (overlayKind) {
      overlayWasOpenRef.current = true;
      return;
    }
    if (!overlayWasOpenRef.current) return;
    overlayWasOpenRef.current = false;
    void reloadTrip(true);
    reloadPendingDrafts();
    // 资料/存档/草稿都可能改了计划标题/日期等基本信息，静默回填（数据保留期间不闪骨架）。
    reloadPlan();
  }, [overlayKind, reloadPendingDrafts, reloadPlan, reloadTrip]);

  const overlayParam = overlayKind
    ? decodeURIComponent(location.pathname.split('/')[4] ?? '')
    : '';
  const initialArchiveDetail =
    overlayKind === 'archive' && planId && overlayParam
      ? peekPrefetchedVersionDetail(planId, overlayParam, services)
      : null;
  const initialDraft =
    overlayKind === 'draft' && planId && overlayParam
      ? peekPrefetchedDraftDetail<DraftView>(planId, overlayParam, services)
      : null;
  const initialActiveTrip =
    overlayKind === 'draft' && planId
      ? peekPrefetchedActiveTrip<ItineraryVersionDetail>(planId, services)
      : null;
  const sharedInitialMembers = permissions.ready ? permissions.members : undefined;

  const panels: WorkspaceTab[] = canRenderPanels
    ? visitedTabs.includes(tab)
      ? visitedTabs
      : [...visitedTabs, tab]
    : [];

  const renderStateBody = (): JSX.Element => {
    if (noAccess) {
      return (
        <div className="ta-page ta-page--pad ta-plan-state">
          <div className="ta-notice ta-notice--danger" data-testid="plan-no-access">
            当前账号不是该计划的有效成员，无法访问该计划。
          </div>
          <Button
            component={Link}
            to="/plans"
            variant="contained"
            style={{ marginTop: 14 }}
            data-testid="plan-no-access-back"
          >
            回到我的计划
          </Button>
        </div>
      );
    }
    if (planNotFound) {
      return (
        <div className="ta-page ta-page--pad ta-plan-state">
          <p style={{ marginBottom: 12 }}>计划不存在或已被删除。</p>
          <Button component={Link} to="/plans" variant="contained" data-testid="plan-not-found-back">
            回到我的计划
          </Button>
        </div>
      );
    }
    if (transientPlanError && planError) {
      return (
        <div className="ta-page ta-page--pad ta-plan-state" style={{ maxWidth: 520 }}>
          <div className="ta-notice ta-notice--danger" data-testid="plan-load-error">
            加载失败：{planError.message}
          </div>
          <Button
            variant="contained"
            style={{ marginTop: 14 }}
            onClick={() => reloadPlan()}
            data-testid="plan-load-retry"
          >
            重试
          </Button>
        </div>
      );
    }
    if (permissionsTransientError && permissions.error) {
      return (
        <div className="ta-page ta-page--pad ta-plan-state" style={{ maxWidth: 520 }}>
          <div className="ta-notice ta-notice--danger" data-testid="plan-permissions-error">
            加载权限失败：{permissions.error.message}
          </div>
          <Button
            variant="contained"
            style={{ marginTop: 14 }}
            onClick={() => void permissions.refresh()}
            data-testid="plan-permissions-retry"
          >
            重试
          </Button>
        </div>
      );
    }
    if (entryPending || showLoading) {
      return (
        <div className="ta-page ta-page--pad ta-plan-state" data-testid="plan-loading">
          {(!entryPending || showEntrySkeleton) && (
            <>
              {entryPending && <span className="ta-sr-only" role="status">正在加载行程…</span>}
              <div className="ta-skeleton" style={{ height: 28, width: '42%', marginBottom: 14 }} />
              <div className="ta-skeleton" style={{ height: 160 }} />
            </>
          )}
        </div>
      );
    }
    if (tab === 'drafts' && showNormal && !canWriteItinerary) {
      return (
        <div className="ta-page ta-page--pad ta-plan-state" data-testid="plan-drafts-redirecting">
          <div className="ta-skeleton" style={{ height: 120 }} />
        </div>
      );
    }
    if (!outletContext) {
      return <div className="ta-skeleton" style={{ height: 160, margin: 20 }} />;
    }
    const context = outletContext;
    return (
      <div className="ta-plan-panels">
        {panels.map((panelTab) => {
          const isVisible = panelTab === tab;
          // 覆盖层打开时面板仍显示在下面（不重新播放淡入），但视为非活跃：关闭后触发重新校验。
          const isActive = isVisible && overlayKind === null;
          return (
            <div
              key={panelTab}
              className={
                isVisible
                  ? 'ta-tab-panel ta-plan-tab-panel'
                  : 'ta-tab-panel ta-plan-tab-panel ta-plan-tab-panel--hidden'
              }
              hidden={!isVisible}
              data-tab-panel={panelTab}
              ref={(node) => {
                if (!node) return;
                if (isVisible) node.removeAttribute('inert');
                else node.setAttribute('inert', '');
              }}
            >
              {panelTab === 'itinerary' ? (
                <ItinerarySection context={context} active={isActive} />
              ) : panelTab === 'expenses' ? (
                <ExpensesSection context={context} active={isActive} />
              ) : panelTab === 'team' ? (
                <TeamSection context={context} active={isActive} />
              ) : (
                <DraftsSection context={context} active={isActive} />
              )}
            </div>
          );
        })}
      </div>
    );
  };

  return (
    <div ref={rootRef} className="ta-shell ta-plan-shell" data-testid="plan-workspace" onFocusCapture={revealPanelFocus}>
      <RouteLeaveGuard
        enabled={showNormal}
        shouldBlock={() => {
          const guard = leaveGuardRef.current;
          return resolvingConflictRef.current || Boolean(guard && guard.hasUnsaved());
        }}
        onBlocked={ensureCanLeave}
      />

      {isMobile ? (
        <header {...background} className="ta-plan-topbar" data-testid="plan-workspace-header">
          <button
            type="button"
            className="ta-plan-back ta-plan-back--mobile"
            aria-label="返回我的计划"
            title="返回我的计划"
            onClick={() => void handleBackToPlans()}
            data-testid="workspace-back"
          >
            <Icon name="arrow-left" size={22} />
          </button>
          <div className="ta-plan-topbar__identity">
            <h1 className="ta-plan-topbar__title">{headerTitle}</h1>
            <div className="ta-plan-topbar__meta" data-testid="detail-meta">
              {entryPending ? '\u00a0' : plan ? metaTextMobile : showLoading ? '\u00a0' : ''}
            </div>
          </div>
          <div className="ta-plan-topbar__actions">
            {entryPending ? null : conflictBadge}
            {entryPending ? null : moreTrigger}
          </div>
        </header>
      ) : (
        <header {...background} className="ta-plan-header" data-testid="plan-workspace-header">
          <div className="ta-plan-header__row" ref={headerRowRef}>
            <button
              type="button"
              className="ta-plan-back ta-plan-back--desktop"
              aria-label="返回我的计划"
              title="返回我的计划"
              onClick={() => void handleBackToPlans()}
              data-testid="workspace-back"
            >
              <Icon name="arrow-left" size={20} />
              <span>我的计划</span>
            </button>
            <div className="ta-plan-header__identity">
              <h1 className="ta-plan-header__title">{headerTitle}</h1>
              <div className="ta-plan-header__meta" data-testid="detail-meta">
                {entryPending ? '\u00a0' : plan ? metaTextDesktop : showLoading ? '\u00a0' : ''}
              </div>
            </div>
            <div className="ta-plan-header__actions" data-testid="plan-header-actions">
              {entryPending ? null : conflictBadge}
              {showWorkspaceChrome ? inlineIds.map((id) => renderDesktopInlineAction(id)) : null}
              {entryPending ? null : moreTrigger}
            </div>
          </div>
          {showWorkspaceChrome ? (
            <nav className="ta-plan-nav" aria-label="计划分区" data-testid="detail-tabs">
              {tabItems.map((item) => {
                const active = item.tab === tab;
                return (
                  <Link
                    key={item.tab}
                    to={`/plans/${encodeURIComponent(planId)}/${item.tab}`}
                    replace
                    state={location.state ?? undefined}
                    className={`ta-plan-nav__item${active ? ' ta-plan-nav__item--active' : ''}`}
                    aria-label={tabAriaLabel(item)}
                    aria-current={active ? 'page' : undefined}
                    data-testid={`detail-tab-${item.tab}`}
                    onClick={(event) => {
                      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
                        return;
                      }
                      event.preventDefault();
                      void navigateTab(item.tab);
                    }}
                  >
                    <span>{item.label}</span>
                    {item.tab === 'drafts' && (item.count ?? 0) > 0 ? (
                      <span className="ta-plan-tab-count" aria-hidden="true" data-testid="drafts-tab-count">
                        {tabBadgeText(item.count ?? 0)}
                      </span>
                    ) : null}
                  </Link>
                );
              })}
            </nav>
          ) : null}
        </header>
      )}

      <main {...background} id="ta-plan-body" className="ta-plan-body">
        {renderStateBody()}
      </main>

      {isMobile && showWorkspaceChrome ? (
        <nav {...(menuAnchor ? { inert: '' } : background)} ref={bottomRef} className="ta-plan-bottombar" aria-label="计划分区" data-testid="detail-tabs">
          {tabItems.map((item) => {
            const active = item.tab === tab;
            const ariaLabel = tabAriaLabel(item);
            return (
              <button
                key={item.tab}
                type="button"
                className={`ta-plan-tab${active ? ' ta-plan-tab--active' : ''}`}
                aria-label={ariaLabel}
                aria-current={active ? 'page' : undefined}
                data-testid={`detail-tab-${item.tab}`}
                onClick={() => void navigateTab(item.tab)}
              >
                <span className="ta-plan-tab__icon" aria-hidden="true">
                  <Icon name={item.icon} size={22} />
                </span>
                <span className="ta-plan-tab__label" aria-hidden="true">
                  {item.label}
                </span>
                {item.tab === 'drafts' && (item.count ?? 0) > 0 ? (
                  <span className="ta-plan-tab__badge" aria-hidden="true" data-testid="drafts-tab-count">
                    {tabBadgeText(item.count ?? 0)}
                  </span>
                ) : null}
              </button>
            );
          })}
        </nav>
      ) : null}

      {renderConflictMenu()}
      {canReuse && version && version.id === reuseVersion && (
        <RouteReuseDialog
          trip={version.trip}
          onClose={() => setReuseVersion(null)}
          onCreate={async (input) => {
            if (!services.plans.createFromRoute) throw new Error('当前环境暂不支持创建路线');
            const created = await services.plans.createFromRoute(input);
            setReuseVersion(null);
            navigate(`/plans/${encodeURIComponent(created.id)}/itinerary`);
          }}
        />
      )}
      {offlinePlan === planId && services.offlineCheck && readyMember && canReadItinerary && (
        <OfflineCheckDialog
          planId={planId}
          check={services.offlineCheck}
          sync={services.sync}
          onClose={() => setOfflinePlan(null)}
          onViewRoute={() => {
            setOfflinePlan(null);
            void navigateTab('itinerary');
          }}
          onViewSync={async () => {
            setOfflinePlan(null);
            if (!(await ensureCanLeave())) return;
            navigateWithReturn(navigate, location, accountsEnabled ? '/account' : '/settings');
          }}
        />
      )}

      {showNormal && aiEnabled && tab === 'itinerary' && version && canReadItinerary ? (
        <AiDrawer
          open={aiOpen}
          onClose={() => setAiOpen(false)}
          trip={version.data}
          baseTrip={version.trip}
          plan={plan}
          planId={planId}
          baseVersionId={version.id}
          baseVersionNo={version.version_no}
          permissions={permissions}
          reopenRequest={aiReopenRequest}
          aiJob={aiJob}
          onAiJobStarted={handleAiJobStarted}
        />
      ) : null}

      <DeletePlanDialog
        open={deleteConfirmOpen}
        planTitle={plan?.title ?? ''}
        onClose={() => setDeleteConfirmOpen(false)}
        onConfirm={() => void handleDelete()}
      />

      {showNormal && plan ? (
        <ArchivesPanel
          planId={planId}
          planTitle={plan.title}
          open={archivesOpen && overlayKind === null}
          onClose={() => setArchivesOpen(false)}
          permissions={permissions}
          onChanged={() => {
            void shell.reload();
            reloadPlan();
            reloadPendingDrafts();
          }}
          showAuto={archivesShowAuto}
          onShowAutoChange={setArchivesShowAuto}
        />
      ) : null}

      {renderNotices()}

      <Dialog
        open={conflictLeaveOpen}
        onClose={() => void resolveConflictLeave('cancel')}
        maxWidth="xs"
        data-testid="itinerary-conflict-leave-dialog"
      >
        <DialogTitle>行程有未解决冲突</DialogTitle>
        <DialogContent>
          <DialogContentText>
            离开前请先决定如何处理本地修改；选择「继续编辑」会留在当前页并保留内容。
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button variant="text" disabled={resolvingConflict} onClick={() => void resolveConflictLeave('cancel')} data-testid="conflict-leave-continue">
            继续编辑
          </Button>
          <Button variant="outlined" disabled={resolvingConflict} onClick={() => void resolveConflictLeave('remote')} data-testid="conflict-leave-use-remote">
            使用最新版本
          </Button>
          <Button
            variant="contained"
            disabled={resolvingConflict}
            onClick={() => void resolveConflictLeave('keep')}
            data-testid="conflict-leave-keep-local"
          >
            {resolvingConflict ? '保存中…' : '保留我的修改'}
          </Button>
        </DialogActions>
      </Dialog>

      {overlayKind === 'profile' ? (
        // 计划资料自带 BackDialog（PC 居中弹窗 / 手机全屏任务弹层）：直接浮在工作区之上，
        // 不套不透明覆盖层，关闭后底下还是原来的工作区。
        <OnlineErrorBoundary
          resetKeys={[location.pathname]}
          fallback={(error, reset) => (
            <div className="ta-shell ta-focus-shell ta-plan-overlay">
              <main className="ta-content">
                <div className="ta-page ta-page--pad ta-plan-state">
                  <ErrorState
                    error={error}
                    title="计划资料加载失败"
                    testId="overlay-error"
                    onRetry={reset}
                    onBack={leaveOverlay}
                    backLabel="返回计划"
                  />
                </div>
              </main>
            </div>
          )}
        >
          <PlanProfilePage
            initialPlan={plan as unknown as OnlinePlanDetail | undefined}
            initialMembers={sharedInitialMembers}
          />
        </OnlineErrorBoundary>
      ) : overlayKind ? (
        <div
          ref={overlayRef}
          className="ta-shell ta-focus-shell ta-plan-overlay"
          data-testid="plan-overlay"
          data-overlay-kind={overlayKind}
          tabIndex={-1}
        >
          <main className="ta-content ta-content--flush">
            <OnlineErrorBoundary
              resetKeys={[location.pathname]}
              fallback={(error, reset) => (
                <div className="ta-page ta-page--pad ta-plan-state">
                  <ErrorState
                    error={error}
                    title="页面加载失败"
                    testId="overlay-error"
                    onRetry={reset}
                    onBack={leaveOverlay}
                    backLabel="返回计划"
                  />
                </div>
              )}
            >
              {overlayKind === 'archive' ? (
                <ArchivePreviewPage
                  initialPlan={plan ?? undefined}
                  initialMembers={sharedInitialMembers}
                  initialDetail={initialArchiveDetail ?? undefined}
                />
              ) : (
                <DraftWorkspacePage
                  initialPlan={plan ?? undefined}
                  initialMembers={sharedInitialMembers}
                  initialDraft={initialDraft ?? undefined}
                  initialCurrentDetail={initialActiveTrip ?? shell.state.version ?? null}
                />
              )}
            </OnlineErrorBoundary>
          </main>
        </div>
      ) : null}
    </div>
  );
}

/** 兼容导出名。 */
export const PlanDetailPage = PlanWorkspaceLayout;
export default PlanWorkspaceLayout;
