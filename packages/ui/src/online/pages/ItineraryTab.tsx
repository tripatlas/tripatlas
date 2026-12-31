/**
 * 计划详情页 · 行程 Tab（当前行程活文档）。
 * ---------------------------------------------------------------
 * 【红线 · 同源渲染】行程内容**完全**由 `@tripatlas/core/renderer` 产出并挂载
 * （经 `ItineraryCanvas` → `TripSurface`）。本文件**不重画任何行程内容**：
 * 渲染输入只有 `editing.data` 这一份 `TripData`，改完之后仍然是渲染器自己把新数据画出来。
 *
 * 【本文件负责三件事】
 * 1. 把权限（`itinerary:write`）与「是否正在看历史版本」翻译成可切换的编辑模式：
 *    有写权限且在看当前行程时，默认仅查看；点工具栏「编辑」进入编辑态后，
 *    才显示行内文字 / 拖拽 / 添加地点和坐标修改入口；坐标确认即自动保存；
 *    查看历史版本恢复只读；
 * 2. 把编辑缓冲 hook（本地工作副本 + 显式保存快照）接到 `ItineraryCanvas`；
 *    编辑态工具栏提供撤销 / 重做 / 取消 / 保存，普通字段改动不会自动保存；
 * 3. 保存状态与错误通过悬浮提示反馈（成功自动消失，失败可重试并手动关闭），
 *    取消编辑、切换分区或离开页面时若有未保存修改会先确认（保存 / 不保存 / 继续编辑）。
 *    「记一笔」仍独立可用（只依赖 `expense:create`），在只读视图下也可记账。
 *
 * 【版本与筛选】工作区持久壳（`PlanDetailPage`）提供存档/分享等动作与离页守卫；
 * 当前版本由 `useTripShell` 一次取回的生效版本正文驱动，界面不提供页头版本切换器或直接导入按钮；
 * 日期筛选与视图 Tab 均由渲染器自带控件负责，状态提升到工作区 store 并在重挂后回放 —— 宿主不画第二套。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useInRouterContext, useLocation, useNavigate, type Location } from 'react-router-dom';
import Button from '@mui/material/Button';
import { BackDialog as Dialog } from '../components/BackOverlays.js';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogContentText from '@mui/material/DialogContentText';
import DialogTitle from '@mui/material/DialogTitle';
import { ItineraryCanvas } from '../components/ItineraryCanvas.js';
import { ItineraryEditToolbar } from '../components/ItineraryEditToolbar.js';
import { RecordOverlay } from '../components/RecordOverlay.js';
import { opForAttrsPatch } from '../lib/placeEditFields.js';
import { FloatingNotice, FloatingNotices } from '../components/FloatingNotice.js';
import type { TripNodeDetail } from '../components/TripSurface.js';
import { useTripShell, type TripShell } from '../hooks/useTripShell.js';
import { useItineraryEditing } from '../hooks/useItineraryEditing.js';
import { useLiveRecord } from '../hooks/useLiveRecord.js';
import { useActiveRefresh } from '../hooks/useActiveRefresh.js';
import { useDelayedSaving } from '../hooks/useDelayedSaving.js';
import { reviewCostActuals } from '@tripatlas/core/renderer';
import { BudgetReview } from './BudgetReview.js';
import { buildEmptyTrip } from '../lib/emptyTrip.js';
import type { Permissions } from '../hooks/usePermissions.js';
import type { Plan } from '../types/domain.js';
import { LIVE_SLOT_ORDER, type LiveSlot } from '@tripatlas/core/live';
import { buildReturnState, navigateWithReturn } from '../lib/navigation.js';
import { calendarDay, useCalendarDate } from '../lib/planEntry.js';
import { registerDirtyFlusher } from '../lib/planUiStore.js';
import type { WorkspaceLeaveGuard } from '../lib/workspaceContext.js';

/** 行程 Tab 属性。 */
export interface ItineraryTabProps {
  /** 计划 id。 */
  planId: string;
  /** 计划。 */
  plan: Plan;
  /** 权限。 */
  permissions: Permissions;
  /**
   * 行程外壳状态。
   * 工作区持久布局（`PlanDetailPage`）通过 Outlet context 注入，保证版本刷新与重挂同步；
   * 不传时组件自建一份（便于单测直接挂载本组件）。
   */
  shell?: TripShell;
  /** 路由指定的版本 id（仅在自建 shell 时生效）。 */
  versionId?: string | null;
  /** 工作区持久布局注册离开保护（dirty/conflict/flush/冲突选择）。 */
  registerLeaveGuard?: (guard: WorkspaceLeaveGuard | null) => void;
  /** 打开存档面板（空状态或提示动作复用）。 */
  openArchives?: (showAuto?: boolean) => void;
  /** 当前分区是否可见；从隐藏切回时静默重新校验行程与版本，避免保活展示过期数据。 */
  active?: boolean;
}

/** 行程 Tab。 */
export function ItineraryTab(props: ItineraryTabProps): JSX.Element {
  return useInRouterContext() ? <RoutedItineraryTab {...props} /> : <ItineraryContent {...props} />;
}

function RoutedItineraryTab(props: ItineraryTabProps): JSX.Element {
  const location = useLocation();
  const navigate = useNavigate();
  const openProfile = (): void => {
    navigateWithReturn(navigate, location, `/plans/${encodeURIComponent(props.planId)}/profile`);
  };
  return <ItineraryContent {...props} location={location} openProfile={openProfile} />;
}

function ItineraryContent({
  location,
  openProfile,
  planId,
  plan,
  permissions,
  shell: injected,
  versionId = null,
  registerLeaveGuard,
  active = true,
}: ItineraryTabProps & { location?: Location; openProfile?: () => void }): JSX.Element {
  const today = useCalendarDate();
  const returnState = location ? buildReturnState(location) : undefined;
  // Hook 必须无条件调用：注入 shell 时用 null planId 让自建的那份保持惰性。
  const fallback = useTripShell(injected ? null : planId, versionId);
  const shell = injected ?? fallback;
  useActiveRefresh(active, () => {
    void shell.reload(true).catch(() => undefined);
  });
  const version = shell.state.version;

  /** 只有拿到 `itinerary:write` 才能编辑；查看历史版本时只读。 */
  const canWrite = permissions.can('itinerary:write');
  const canEdit = canWrite && !shell.state.isViewingHistory;
  /** 编辑模式默认关闭：避免每行编辑 / 定位入口常驻造成页面嘈杂。 */
  const [editMode, setEditMode] = useState(false);
  /** 取消编辑时若有未保存修改，先确认是否放弃。 */
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);
  const editingActive = canEdit && editMode;
  useEffect(() => {
    if (!canEdit) setEditMode(false);
  }, [canEdit]);
  /** 全屏地图浮层（窄屏从行程头部「地图」打开；地图状态由 TripSurface 统一持有）。 */
  const [mapOpen, setMapOpen] = useState(false);
  useEffect(() => {
    if (!active) setMapOpen(false);
  }, [active]);

  /** 保存成功后刷新生效内容（顺序：先刷新列表再切到新生效行，避免被自动纠偏弹回）。 */
  const reload = shell.reload;
  const selectVersion = shell.selectVersion;

  const activeVersionId = shell.state.activeVersion?.id ?? null;
  const editing = useItineraryEditing({
    planId,
    plan,
    version,
    // 必须传真实生效行 id：activeVersion 为 null 时不能把回退展示的历史版本伪装成生效行。
    activeVersionId,
    enabled: canEdit,
    onSnapshotSaved: (saved) => {
      void (async () => {
        await reload();
        selectVersion(saved.id);
      })();
    },
  });

  const editingRef = useRef(editing);
  editingRef.current = editing;

  /** 坐标修改独立自动保存，不顺带提交其它未保存字段。 */
  const [coordsError, setCoordsError] = useState<string | null>(null);
  const saveCoordsAuto = useCallback(
    async (placeKey: string, point: { lat: number; lng: number }): Promise<boolean> => {
      setCoordsError(null);
      const message = await editingRef.current.saveCoordinates((current) =>
        opForAttrsPatch(current, placeKey, { lat: point.lat, lng: point.lng }),
      );
      if (message) {
        setCoordsError(message);
        return false;
      }
      setCoordsError(null);
      return true;
    },
    [],
  );
  const clearCoordsAuto = useCallback(async (placeKey: string): Promise<boolean> => {
    setCoordsError(null);
    const message = await editingRef.current.saveCoordinates((current) =>
      opForAttrsPatch(current, placeKey, { lat: undefined, lng: undefined }),
    );
    if (message) {
      setCoordsError(message);
      return false;
    }
    setCoordsError(null);
    return true;
  }, []);

  /**
   * 离开前的未保存确认：保存并离开 / 不保存离开 / 继续编辑。
   * 工作区（PlanDetailPage）切换分区、返回或路由守卫调用 `leaveGuard.flush` 时弹出。
   */
  const [leavePromptOpen, setLeavePromptOpen] = useState(false);
  const [leaveSaving, setLeaveSaving] = useState(false);
  const leaveSavingRef = useRef(false);
  const retryRef = useRef<HTMLButtonElement>(null);
  const focusRetryOnClose = useRef(false);
  const leaveResolverRef = useRef<((ok: boolean) => void) | null>(null);
  const openLeavePrompt = useCallback((): Promise<boolean> => {
    return new Promise<boolean>((resolve) => {
      leaveResolverRef.current?.(false);
      leaveResolverRef.current = resolve;
      setLeavePromptOpen(true);
    });
  }, []);

  const settleLeavePrompt = useCallback((ok: boolean): void => {
    const resolve = leaveResolverRef.current;
    leaveResolverRef.current = null;
    setLeavePromptOpen(false);
    resolve?.(ok);
  }, []);

  const cancelLeavePrompt = useCallback((): void => {
    if (!leaveSavingRef.current) settleLeavePrompt(false);
  }, [settleLeavePrompt]);

  useEffect(() => {
    if (leavePromptOpen || !focusRetryOnClose.current) return;
    focusRetryOnClose.current = false;
    // 等 MUI 释放焦点；仅普通失败渲染重试按钮，已有焦点（含用户主动移动）不覆盖。
    const retry = retryRef.current;
    if (!retry) return;
    const frame = requestAnimationFrame(() => {
      const doc = retry.ownerDocument;
      if (retry.isConnected && (!doc.activeElement || doc.activeElement === doc.body)) {
        retry.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [leavePromptOpen]);

  useEffect(() => {
    if (!registerLeaveGuard) return undefined;
    registerLeaveGuard({
      hasUnsaved: () => {
        const current = editingRef.current;
        return leaveSavingRef.current || current.saving || current.dirty || current.conflict !== null;
      },
      hasConflict: () => editingRef.current.conflict !== null,
      flush: () => {
        const current = editingRef.current;
        if (leaveSavingRef.current || current.saving || current.conflict !== null) return Promise.resolve(false);
        if (!current.dirty) return Promise.resolve(true);
        return openLeavePrompt();
      },
      keepLocal: () => editingRef.current.keepLocal(),
      useRemote: () => editingRef.current.useRemote(),
    });
    return () => {
      registerLeaveGuard(null);
      leaveResolverRef.current?.(false);
      leaveResolverRef.current = null;
    };
  }, [openLeavePrompt, registerLeaveGuard]);

  useEffect(() => {
    if (!canEdit) return undefined;
    return registerDirtyFlusher(async () => {
      const current = editingRef.current;
      // 显式保存模型：有未保存修改或冲突时阻止内容在后台重挂（避免静默丢失），等用户保存或放弃。
      return !leaveSavingRef.current && !current.saving && !current.dirty && current.conflict === null;
    });
  }, [canEdit]);

  /** 退出编辑模式（不改动已保存内容）。 */
  const exitEditMode = useCallback((): void => {
    setEditMode(false);
  }, []);

  /** 取消编辑：有未保存修改先确认放弃，否则直接退出。 */
  const handleCancelEdit = useCallback((): void => {
    if (editingRef.current.saving) return;
    if (editingRef.current.dirty) {
      setDiscardConfirmOpen(true);
      return;
    }
    exitEditMode();
  }, [exitEditMode]);

  const confirmDiscardEdit = useCallback((): void => {
    if (editingRef.current.saving) return;
    editingRef.current.discard();
    setDiscardConfirmOpen(false);
    exitEditMode();
  }, [exitEditMode]);

  const handleLeaveSave = useCallback(async (): Promise<void> => {
    const resolve = leaveResolverRef.current;
    if (!resolve || leaveSavingRef.current || editingRef.current.saving) return;
    leaveSavingRef.current = true;
    setLeaveSaving(true);
    let ok = false;
    try {
      ok = await editingRef.current.save();
    } finally {
      leaveSavingRef.current = false;
      setLeaveSaving(false);
      // 保存失败或进入冲突：留在当前页，由保存提示展示原因与后续动作。
      if (leaveResolverRef.current === resolve) {
        focusRetryOnClose.current = !ok;
        settleLeavePrompt(ok);
      }
    }
  }, [settleLeavePrompt]);

  const handleLeaveDiscard = useCallback((): void => {
    if (!leaveResolverRef.current || leaveSavingRef.current || editingRef.current.saving) return;
    editingRef.current.discard();
    settleLeavePrompt(true);
  }, [settleLeavePrompt]);

  const inConflict = editing.conflict !== null;
  const { showSaving, dismissSaving } = useDelayedSaving(active && canEdit && !inConflict && editing.status === 'saving');
  const [dismissedSave, setDismissedSave] = useState<typeof editing.lastSaved>(null);
  useEffect(() => {
    // 分区会保活，但已离开的分区不能继续显示或带回一次性成功提示。
    if (!active) setDismissedSave(editing.lastSaved);
  }, [active, editing.lastSaved]);

  /**
   * 「记一笔」状态。
   * 与「记账」Tab 写的是同一份账单（`createExpense`），只依赖 `expense:create`，
   * 不要求行程写权限，也不受只读行程影响。
   */
  const tripData = editing.data ?? version?.data ?? null;
  const canRecord = permissions.can('expense:create');
  const emptyTrip = useMemo(() => buildEmptyTrip(), []);
  const live = useLiveRecord({
    planId,
    trip: tripData ?? emptyTrip,
    userId: permissions.userId ?? '',
    canRecord,
    ...(permissions.myMemberId ? { myMemberId: permissions.myMemberId } : {}),
  });
  /** 「实际记账」区块的数据（登录态由宿主注入；分享页不传 → 产物里连区块都不出现）。 */
  const reviewable = permissions.ready && permissions.can('expense:team_summary') &&
    permissions.can('expense:others_detail') && permissions.can('settlement:view') &&
    !shell.state.isViewingHistory && !!version && version.id === activeVersionId && !shell.state.activeConflict;
  const actuals = useMemo(() => reviewable && tripData && live.expenses
    ? reviewCostActuals(tripData, version.phases, live.expenses, live.members, !plan.sync_bound && !editingActive)
    : null, [reviewable, tripData, version, live.expenses, live.members, plan.sync_bound, editingActive]);

  /** 「记一笔」叠加层当前展开的节点（空串 = 收起）。 */
  const [openRecordKey, setOpenRecordKey] = useState('');

  /**
   * 宿主挂载点（每次渲染后重新解析）：`TripSurface` 的宿主元素，供「记一笔」叠加层定位。
   * 渲染器换数据时 `host.innerHTML` 会整体替换，ref 变化不触发重渲染，因此每次渲染后同步。
   */
  const [tripHost, setTripHost] = useState<HTMLElement | null>(null);
  useEffect(() => {
    const host = shell.hostRef.current ?? null;
    setTripHost((prev) => (prev === host ? prev : host));
  });

  /** 点中某个行程节点：把「记一笔」定位挪过去。 */
  const setLiveLocation = live.setLocation;
  const handleNodeSelect = useCallback(
    (detail: TripNodeDetail): void => {
      const slot = (LIVE_SLOT_ORDER as readonly string[]).includes(detail.slot)
        ? (detail.slot as LiveSlot)
        : undefined;
      setLiveLocation({
        day_no: detail.day_no > 0 ? detail.day_no : 1,
        ...(slot ? { slot } : {}),
        key: detail.key,
      });
    },
    [setLiveLocation],
  );

  if ((shell.state.loading || shell.state.detailLoading) && !version) {
    return (
      <div style={{ padding: 20 }}>
        <div className="ta-skeleton" style={{ height: 30, width: '50%', marginBottom: 12 }} />
        <div className="ta-skeleton" style={{ height: 120 }} />
      </div>
    );
  }

  if (shell.state.error && !version) {
    return (
      <div className="ta-page" style={{ padding: 20, maxWidth: 720 }}>
        <div className="ta-notice ta-notice--danger" style={{ marginBottom: 14 }} data-testid="itinerary-load-error">
          行程加载失败：{shell.state.error.message}
        </div>
        <Button
          variant="contained"
          onClick={() => void shell.reload()}
          data-testid="itinerary-load-retry"
        >
          重试
        </Button>
      </div>
    );
  }

  /** 生效指针为空：可能由多端并发写入冲突导致，需要去冲突页重新选择生效行程。 */
  const activeMissing =
    shell.state.activeVersion === null &&
    (shell.state.activeConflict === true || shell.state.versions.length > 0);

  if (!version) {
    if (activeMissing) {
      return (
        <div className="ta-page" style={{ padding: 20, maxWidth: 720 }}>
          <div className="ta-notice ta-notice--warning" style={{ marginBottom: 14 }} data-testid="itinerary-active-conflict">
            当前生效行程因多端并发修改处于冲突状态，需要重新选择生效版本后才能继续查看和编辑。
          </div>
          <Button
            variant="contained"
            component={Link}
            to={`/plans/${planId}/conflicts`}
            state={returnState}
            data-testid="itinerary-active-conflict-button"
          >
            去解决冲突
          </Button>
        </div>
      );
    }
    return (
      <div className="ta-page" style={{ padding: 20, maxWidth: 720 }}>
        <div className="ta-notice ta-notice--info" style={{ marginBottom: 14 }}>
          {canWrite
            ? '这个计划还没有行程，去「生成行程」页生成一版吧。'
            : '这个计划还没有行程，等待有编辑权限的成员生成或导入行程。'}
        </div>
        {canWrite ? (
          <Button
            variant="contained"
            component={Link}
            to={`/templates?mode=platform&plan=${planId}`}
            state={returnState}
            data-testid="empty-generate-button"
          >
            去生成行程
          </Button>
        ) : null}
      </div>
    );
  }

  const currentTrip = editing.trip ?? version.trip;
  const currentData = editing.data ?? version.data;
  const search = new URLSearchParams(location?.search);
  const day = search.get('day');
  const place = search.get('place') || shell.state.focusKeys[0] || '';
  const requestedDay = day !== null && /^\d+$/.test(day) ? Number(day) : shell.state.dayFilter;
  const placeDay = place && currentData.days.find((item) => item.place_keys?.includes(place));
  const entryDay = requestedDay ?? (placeDay ? placeDay.day_no : null);

  /** 保存状态以悬浮提示呈现：成功自动消失、失败保留到重试或关闭；冲突态必须由用户显式选择，不可关闭。 */
  const showSaveNotice =
    active &&
    canEdit &&
    (inConflict ||
      editing.status === 'error' ||
      showSaving ||
      (editing.status === 'saved' && editing.lastSaved !== dismissedSave));
  const saveNotice = showSaveNotice ? (
    <FloatingNotices testId="itinerary-save-bar">
      <FloatingNotice
        open
        tone={inConflict || editing.status === 'error' ? 'danger' : editing.status === 'saved' ? 'success' : 'info'}
        autoHideMs={editing.status === 'saving' ? 0 : undefined}
        onClose={inConflict ? undefined : () => {
          if (editing.status === 'error') editing.clearError();
          else if (editing.status === 'saving') dismissSaving();
          else setDismissedSave(editing.lastSaved);
        }}
        closeTestId="itinerary-save-dismiss"
        action={
          inConflict ? (
            <>
              <Button
                size="small"
                variant="text"
                color="inherit"
                onClick={() => editing.useRemote()}
                data-testid="itinerary-edit-use-remote"
              >
                使用最新版本
              </Button>
              <Button
                size="small"
                variant="text"
                color="inherit"
                onClick={() => {
                  void editing.keepLocal().catch(() => undefined);
                }}
                data-testid="itinerary-edit-keep-local"
              >
                保留我的修改
              </Button>
            </>
          ) : editing.status === 'error' && editing.canRetry ? (
            <Button
              ref={retryRef}
              size="small"
              variant="text"
              color="inherit"
              onClick={() => {
                void editing.retry();
              }}
              data-testid="itinerary-edit-retry"
            >
              重试
            </Button>
          ) : undefined
        }
      >
        {inConflict || editing.status === 'error' ? (
          <span data-testid="itinerary-edit-error">
            {editing.conflict?.message ?? (editing.error || '保存失败')}
          </span>
        ) : editing.status === 'saving' ? (
          <span data-testid="itinerary-edit-saving">保存中…</span>
        ) : (
          <span data-testid="itinerary-edit-saved">已保存</span>
        )}
      </FloatingNotice>
    </FloatingNotices>
  ) : null;

  return (
    <div
      className="ta-itinerary-tab"
      style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}
    >
      {saveNotice}

      {activeMissing ? (
        <div
          className="ta-notice ta-notice--warning"
          style={{ margin: '0 0 12px', display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}
          data-testid="itinerary-active-conflict"
        >
          <span>当前生效行程因多端并发修改处于冲突状态，当前显示的是历史版本（只读）。</span>
          <Button
            size="small"
            variant="outlined"
            component={Link}
            to={`/plans/${planId}/conflicts`}
            state={returnState}
            data-testid="itinerary-active-conflict-button"
          >
            去解决冲突
          </Button>
        </div>
      ) : null}

      <ItineraryCanvas
        trip={currentTrip}
        data={currentData}
        canEdit={editingActive}
        onSaveCoords={saveCoordsAuto}
        onClearCoords={clearCoordsAuto}
        coordsError={coordsError}
        onCoordPickStart={() => setCoordsError(null)}
        onApply={editing.apply}
        hostRef={shell.hostRef}
        focusKeys={shell.state.focusKeys}
        height="100%"
        layout="embedded"
        renderStateScope={planId}
        {...(!shell.state.isViewingHistory && !activeMissing ? {
          itineraryEntry: {
            today: calendarDay(plan.date_from, plan.date_to, today),
            day: entryDay,
            spot: placeDay && placeDay.day_no === entryDay ? place : '',
          },
        } : {})}
        actuals={actuals}
        onNodeSelect={handleNodeSelect}
        mapOpen={mapOpen}
        onMapClose={() => setMapOpen(false)}
        onMapOpen={() => setMapOpen(true)}
        mapToggleTestId="itinerary-map-toggle"
        toolbarAction={
          <ItineraryEditToolbar
            canEdit={canEdit}
            editing={editingActive}
            dirty={editing.dirty}
            saving={editing.saving}
            canUndo={editing.canUndo}
            canRedo={editing.canRedo}
            inConflict={inConflict}
            testIdPrefix="itinerary"
            onEdit={() => setEditMode(true)}
            onUndo={() => editing.undo()}
            onRedo={() => editing.redo()}
            onCancel={handleCancelEdit}
            onSave={() => void editing.save()}
          />
        }
        recordSlot={
          /* 「记一笔」叠加层：叠在渲染器画出的真实 DOM 上（不重画任何行程内容）。 */
          <RecordOverlay
            host={tripHost}
            active={active}
            trip={tripData ?? emptyTrip}
            nodes={live.nodes}
            canRecord={canRecord}
            canReadOthersDetail={permissions.can('expense:others_detail')}
            canEditBill={permissions.canEditExpense}
            canDeleteBill={permissions.canDeleteExpense}
            expenseMembers={live.expenseMembers}
            expenseSelfMemberId={live.expenseSelfMemberId}
            expenseRecordBlockedReason={live.expenseRecordBlockedReason}
            expensePayerId={live.expensePayerId}
            setExpensePayerId={live.setExpensePayerId}
            expenseParticipantIds={live.expenseParticipantIds}
            setExpenseParticipantIds={live.setExpenseParticipantIds}
            resetExpenseDraft={live.resetExpenseDraft}
            currentKey={live.currentNode?.key ?? null}
            spendOfNode={live.spendOfNode}
            spendOfDay={live.spendOfDay}
            spendOfGroup={live.spendOfGroup}
            billsOfNode={live.billsOfNode}
            billsOfDay={live.billsOfDay}
            expensesLoading={live.expensesLoading}
            expensesError={live.expensesError}
            reloadExpenses={live.reload}
            onUpdateBill={live.updateBill}
            onDeleteBill={live.deleteBill}
            openKey={openRecordKey}
            onOpenChange={setOpenRecordKey}
            onRecord={live.record}
            onRecordDay={live.recordDay}
            onSetDate={canEdit && permissions.ready ? openProfile : undefined}
            modes={live.modes}
            skipped={live.skipped}
            others={live.others}
            onMode={live.setMode}
            onToggleSkip={live.toggleSkip}
            onOther={live.setOther}
          />
        }
      />

      {reviewable && !editingActive && active && tripHost && (
        <BudgetReview key={`${planId}:${version.id}:${permissions.userId}`} host={tripHost} planId={planId}
          bound={!!plan.sync_bound} data={currentData} phases={version.phases} permissions={permissions}
          liveExpenses={live.expenses} />
      )}

      <Dialog
        open={discardConfirmOpen}
        onClose={() => setDiscardConfirmOpen(false)}
        maxWidth="xs"
        data-testid="itinerary-discard-dialog"
      >
        <DialogTitle>放弃未保存的修改？</DialogTitle>
        <DialogContent>
          <DialogContentText>
            取消编辑后，本次修改不会保存，行程保持为上次保存的内容。
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button
            variant="text"
            autoFocus
            onClick={() => setDiscardConfirmOpen(false)}
            data-testid="itinerary-discard-keep"
          >
            继续编辑
          </Button>
          <Button
            variant="contained"
            color="error"
            disabled={editing.saving}
            onClick={confirmDiscardEdit}
            data-testid="itinerary-discard-confirm"
          >
            放弃修改
          </Button>
        </DialogActions>
      </Dialog>

      {/* BackDialog 的即时过渡不触发 onExited，关闭时直接解除背景的 aria-hidden。 */}
      <Dialog
        open={leavePromptOpen}
        closeAfterTransition={false}
        onClose={cancelLeavePrompt}
        maxWidth="xs"
        data-testid="itinerary-leave-dialog"
      >
        <DialogTitle>有未保存的修改</DialogTitle>
        <DialogContent>
          <DialogContentText>离开前要把这次行程修改保存下来吗？</DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button
            variant="text"
            autoFocus
            disabled={leaveSaving}
            onClick={cancelLeavePrompt}
            data-testid="itinerary-leave-cancel"
          >
            继续编辑
          </Button>
          <Button
            variant="outlined"
            color="error"
            disabled={leaveSaving || editing.saving}
            onClick={handleLeaveDiscard}
            data-testid="itinerary-leave-discard"
          >
            不保存离开
          </Button>
          <Button
            variant="contained"
            disabled={leaveSaving || editing.saving}
            onClick={() => {
              void handleLeaveSave();
            }}
            data-testid="itinerary-leave-save"
          >
            {leaveSaving ? '保存中…' : '保存并离开'}
          </Button>
        </DialogActions>
      </Dialog>
    </div>
  );
}

export default ItineraryTab;
