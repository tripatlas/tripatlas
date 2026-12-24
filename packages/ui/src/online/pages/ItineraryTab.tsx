/**
 * 计划详情页 · 行程 Tab（含就地编辑接线）。
 * ---------------------------------------------------------------
 * 【红线 · 同源渲染】行程内容**完全**由 `@tripatlas/core/renderer` 产出并挂载
 * （`TripSurface`）。本文件**不重画任何行程内容**：渲染输入只有 `editing.data`
 * 这一份 `TripData`，改完之后仍然是渲染器自己把新数据画出来。
 *
 * 【本文件负责三件事】
 * 1. 把权限（`itinerary:write`）翻译成 `enabled`，交给编辑缓冲 hook 与 DOM 交互层
 * —— 无权限时**一个监听器都不挂、一个按钮都不注入**；
 * 2. 把 DOM 事件（文字提交 / 拖拽 / 「添加地点」/ 方式标签 / 点 chip）
 * 翻译成 `@tripatlas/core/edit` 的纯函数变换；
 * 3. 顶部状态条：
 *    - 当前生效内容是未封存快照时，常驻「当前内容有未封存的修改」（+ 保存为版本）；
 *    - 编辑操作条（已修改自动暂存 / 已保存为 vN / 失败重试 / 本地撤销重做）。
 *
 * 【版本与筛选】版本切换、导入、分享都在页头（`PlanDetailPage`）；
 * 日期筛选、Tab 切换都由渲染器自带的控件负责 ——
 * 宿主不画第二套，避免同一个筛选出现两个控件、两份状态。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import Button from '@mui/material/Button';
import type { PlaceAttrsPatch, RatingPatch } from '@tripatlas/core/edit';
import {
  opsForAddPlaceToDay,
  opsForCycleSegmentMode,
  opsForMovePlaceToDay,
  opsForRemovePlaceFromDay,
  opsForReorderPlace,
  opsForTextEdit,
  opsForUpdateSegmentMove,
} from '@tripatlas/core';
import { TripSurface, type TripNodeDetail } from '../components/TripSurface.js';
import { RecordOverlay } from '../components/RecordOverlay.js';
import { AddPlaceSheet } from '../components/AddPlaceSheet.js';
import { PlaceDetailPanel } from '../components/PlaceDetailPanel.js';
import { SegmentDetailPanel } from '../components/SegmentDetailPanel.js';
import {
  segmentEditFields,
  segmentTransitDetail,
  toSegmentMovePatch,
} from '../lib/segmentEditFields.js';
import { isSyntheticPlaceKey } from '../components/coords/coordinateTargets.js';
import { Icon } from '../components/Icon.js';
import { useTripShell, type TripShell } from '../hooks/useTripShell.js';
import { useItineraryEditing } from '../hooks/useItineraryEditing.js';
import { useLiveRecord } from '../hooks/useLiveRecord.js';
import { useIsNarrowViewport } from '../hooks/useIsNarrowViewport.js';
import {
  attachInlineEdit,
  DAY_NOTE_INPUT_TESTID,
  DAY_NOTE_SAVE_TESTID,
  TEXT_INPUT_TESTID,
} from '../lib/inlineEdit.js';
import { opForAttrsPatch, opForRatingPatch } from '../lib/placeEditFields.js';
import { buildCostActualsForTrip } from '@tripatlas/core/renderer';
import { buildEmptyTrip } from '../lib/emptyTrip.js';
import type { Permissions } from '../hooks/usePermissions.js';
import type { Plan } from '../types/domain.js';
import { LIVE_SLOT_ORDER, type LiveSlot } from '@tripatlas/core/live';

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
   * 由页头（`PlanDetailPage`）持有，保证版本/筛选只有一份状态；
   * 不传时组件自建一份（便于单测直接挂载本组件）。
   */
  shell?: TripShell;
  /** 路由指定的版本 id（仅在自建 shell 时生效）。 */
  versionId?: string | null;
}

/** 详情栏当前选中的地点。 */
interface SelectedPlace {
  dayNo: number;
  placeKey: string;
}

/** 详情栏当前选中的交通段。 */
interface SelectedSegment {
  dayNo: number;
  segmentId: string;
}

/** 行程 Tab。 */
export function ItineraryTab({
  planId,
  plan,
  permissions,
  shell: injected,
  versionId = null,
}: ItineraryTabProps): JSX.Element {
  // Hook 必须无条件调用：注入 shell 时用 null planId 让自建的那份保持惰性。
  const fallback = useTripShell(injected ? null : planId, versionId);
  const shell = injected ?? fallback;
  const version = shell.state.version;
  const narrow = useIsNarrowViewport();

  /** 只有拿到 `itinerary:write` 才显示编辑入口（participant / 匿名访客完全无感）。 */
  const canWrite = permissions.can('itinerary:write');
  /** 默认只读；点铅笔进入编辑模式后才挂载就地编辑，避免查看/定位时误改并产生版本。 */
  const [editMode, setEditMode] = useState(false);
  /** 全屏地图浮层（窄屏从操作条「地图」打开；地图状态由 TripSurface 统一持有）。 */
  const [mapOpen, setMapOpen] = useState(false);
  const enabled = canWrite && editMode;

  /** 落库成功后刷新版本列表，再切到新版本（顺序不能反，否则会被自动纠偏弹回）。 */
  const reload = shell.reload;
  const selectVersion = shell.selectVersion;

  const activeVersionId = shell.state.activeVersion?.id ?? null;
  const editing = useItineraryEditing({
    planId,
    plan,
    version,
    activeVersionId: activeVersionId ?? version?.id ?? null,
    // 编辑缓冲按写权限启用：卡片悬浮坐标图标补全 / 修改坐标不要求先进入行内编辑模式，
    // 行内编辑监听仍由下面的 `enabled = canWrite && editMode` 控制。
    enabled: canWrite,
    onSaved: (saved) => {
      void (async () => {
        await reload();
        selectVersion(saved.id);
      })();
    },
    // 自动暂存只刷新生效内容（快照不占版本号）；切到新的生效行继续编辑会话。
    onSnapshotSaved: (saved) => {
      void (async () => {
        await reload();
        selectVersion(saved.id);
      })();
    },
  });

  const [selected, setSelected] = useState<SelectedPlace | null>(null);
  const [selectedSegment, setSelectedSegment] = useState<SelectedSegment | null>(null);
  /** 添加地点弹层当前对应的行程日（`null` = 关闭）。 */
  const [addPlaceDay, setAddPlaceDay] = useState<number | null>(null);

  /** 「记一笔」叠加层当前展开的节点（空串 = 收起）。 */
  const [openRecordKey, setOpenRecordKey] = useState('');

  /**
   * 「记一笔」状态。
   *
   * 【为什么在行程 Tab 里】需求要「在行程节点上当场记一笔」，与「记账」Tab
   * 写的是**同一份账单**（`createExpense`），不新开第二套数据。
   */
  const tripData = editing.data ?? version?.data ?? null;
  const canRecord = permissions.can('expense:create');
  /** 空行程占位：hook 必须无条件调用，`tripData` 为空时它只产出空节点序列。 */
  const emptyTrip = useMemo(() => buildEmptyTrip(), []);
  const live = useLiveRecord({
    planId,
    trip: tripData ?? emptyTrip,
    userId: permissions.userId ?? '',
    canRecord,
    ...(permissions.myMemberId ? { myMemberId: permissions.myMemberId } : {}),
  });
  /** 「实际记账」区块的数据（宿主注入；分享页不传 → 产物里连区块都不出现）。 */
  const actuals = useMemo(
    () => buildCostActualsForTrip(tripData, live.expenses, live.members),
    [tripData, live.expenses, live.members],
  );

  /**
   * 宿主挂载点（每次渲染后重新解析）：
   * - `tripHost`：「记一笔」叠加层的宿主元素（= `TripSurface` 的宿主）；
   * - `actionSlot`：渲染器行程子 Tab 吸顶头部的编辑入口槽位 `#trip-actions`。
   *
   * 【为什么用 state 存 ref 的值】宿主 DOM 在首帧渲染后才由 `TripSurface` 挂上，
   * 且编辑时数据一变 `host.innerHTML` 会整体替换、槽位元素随之重建；
   * ref 变化不触发重渲染，所以每次渲染后同步一次（值相同则 React 自动 bail out）。
   */
  const [tripHost, setTripHost] = useState<HTMLElement | null>(null);
  const [actionSlot, setActionSlot] = useState<HTMLElement | null>(null);
  useEffect(() => {
    const host = shell.hostRef.current ?? null;
    setTripHost(host);
    const slot = host?.querySelector<HTMLElement>('#trip-actions') ?? null;
    setActionSlot((prev) => (prev === slot ? prev : slot));
  });

  /** 点中某个行程节点：把定位挪过去（界面由叠加层自己画）。 */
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

  /**
   * 事件委托层需要读到**当帧最新**的编辑缓冲（数据 + 各方法），
   * 但它只在 `enabled` 变化时重挂一次 —— 中间一律走 ref，避免反复增删监听器。
   */
  const editingRef = useRef(editing);
  editingRef.current = editing;

  useEffect(() => {
    const host = shell.hostRef.current;
    if (!host) return undefined;
    host.setAttribute('data-ta-editing', enabled ? '1' : '0');
    return () => {
      host.removeAttribute('data-ta-editing');
    };
  }, [enabled, shell.hostRef]);

  // 挂载后把就地编辑交互叠到渲染器画出来的真实 DOM 上。
  useEffect(() => {
    if (!enabled) return undefined;
    const host = shell.hostRef.current;
    if (!host) return undefined;
    return attachInlineEdit(host, {
      enabled,
      getData: () => editingRef.current.data,
      onTextCommit: (eid, text) =>
        editingRef.current.apply((trip) => opsForTextEdit(trip, eid, text)),
      onReorder: (dayNo, fromIndex, toIndex) =>
        editingRef.current.apply((trip) => opsForReorderPlace(trip, dayNo, fromIndex, toIndex)),
      onMoveToDay: (fromDayNo, placeKey, toDayNo) =>
        editingRef.current.apply((trip) => opsForMovePlaceToDay(trip, fromDayNo, placeKey, toDayNo)),
      onRequestAddPlace: (dayNo) => setAddPlaceDay(dayNo),
      onCycleSegmentMode: (segmentId) =>
        editingRef.current.apply((trip) => opsForCycleSegmentMode(trip, segmentId)),
      // 合成地点（如起点 __origin）属于计划级数据，不提供地点详情编辑。
      onSelectPlace: (dayNo, placeKey) => {
        if (isSyntheticPlaceKey(placeKey)) return;
        setSelected({ dayNo, placeKey });
      },
      onSelectSegment: (dayNo, segmentId) => {
        // 编译器生成的接驳 / 返程段（__stay-* 等）只读，不打开可编辑面板。
        if (segmentId.startsWith('__')) return;
        setSelectedSegment({ dayNo, segmentId });
      },
    });
  }, [enabled, shell.hostRef]);

  /**
   * 切版本 / 切 Tab / 卸载前先把窗口里的改动落库。
   *
   * 【为什么清理函数就是 flush】React 在依赖变化与卸载时都会跑清理函数，
   * 正好覆盖「用户切走了，但 30 秒窗口还没到期」这一档。
   */
  const currentVersionId = version?.id ?? null;
  useEffect(() => {
    return () => {
      void editingRef.current.flush();
    };
  }, [currentVersionId]);

  // 退出编辑模式时收起添加地点弹层，避免回来时还停在半开的表单上。
  useEffect(() => {
    if (!enabled) setAddPlaceDay(null);
  }, [enabled]);

  // 封存成功（含失败后重试成功）统一退出编辑模式。
  const committedVersionId = editing.lastCommittedVersionId;
  useEffect(() => {
    if (committedVersionId) setEditMode(false);
  }, [committedVersionId]);

  /**
   * 封存成功后的短提示。
   * 窄屏退出编辑后编辑工具条整体收起，版本号不能跟着消失；
   * 用固定短提示明确告知「已保存为 vN」，几秒后自动收起。
   */
  const lastSaved = editing.lastSaved;
  const [savedToast, setSavedToast] = useState<string | null>(null);
  useEffect(() => {
    if (!lastSaved || lastSaved.version_no <= 0) {
      setSavedToast((prev) => (prev === null ? prev : null));
      return undefined;
    }
    const message = `已保存为 v${lastSaved.version_no}`;
    setSavedToast(message);
    const timer = setTimeout(() => setSavedToast(null), 4000);
    return () => clearTimeout(timer);
  }, [lastSaved]);

  /** 详情栏用的当前数据与选中地点。 */
  const data = editing.data;
  const selectedPlace = useMemo(() => {
    if (!selected || !data) return null;
    return data.places.find((place) => place.key === selected.placeKey) ?? null;
  }, [selected, data]);

  const panelRating = selected && data ? data.ratings[selected.placeKey] : undefined;

  const segmentPanel = useMemo(() => {
    const segment =
      selectedSegment && data
        ? data.segments.find((item) => item.id === selectedSegment.segmentId) ?? null
        : null;
    if (!segment) {
      return { found: false, fields: [], fromName: '', toName: '' };
    }
    const transit = segmentTransitDetail(data, segment);
    const nameOf = (key: string): string =>
      data?.places.find((place) => place.key === key)?.name ?? key;
    return {
      found: true,
      fields: segmentEditFields(segment, transit),
      fromName: nameOf(segment.from_key),
      toName: nameOf(segment.to_key),
    };
  }, [selectedSegment, data]);

  const handleClosePanel = useCallback((): void => setSelected(null), []);
  const handleCloseSegmentPanel = useCallback((): void => setSelectedSegment(null), []);

  const handleAttrsChange = useCallback(
    (patch: PlaceAttrsPatch): void => {
      const target = selected;
      if (!target) return;
      editingRef.current.apply((trip) => opForAttrsPatch(trip, target.placeKey, patch));
    },
    [selected],
  );

  const handleRatingChange = useCallback(
    (patch: RatingPatch): void => {
      const target = selected;
      if (!target) return;
      editingRef.current.apply((trip) => opForRatingPatch(trip, target.placeKey, patch));
    },
    [selected],
  );

  const handleRemoveFromDay = useCallback((): void => {
    const target = selected;
    if (!target) return;
    editingRef.current.apply((trip) => opsForRemovePlaceFromDay(trip, target.dayNo, target.placeKey));
    setSelected(null);
  }, [selected]);

  const handleSegmentFieldCommit = useCallback(
    (key: string, text: string): void => {
      const target = selectedSegment;
      if (!target) return;
      const patch = toSegmentMovePatch(data, target.segmentId, key, text);
      if (!patch) return;
      editingRef.current.apply((trip) =>
        opsForUpdateSegmentMove(trip, target.segmentId, patch),
      );
    },
    [selectedSegment, data],
  );

  /** 把手动坐标写进行程编辑草稿（patch {lat,lng} 生成 source = manual，不直接调高德）。 */
  const applyCoordPoint = useCallback(
    (placeKey: string, point: { lat: number; lng: number }): boolean => {
      editingRef.current.apply((trip) => opForAttrsPatch(trip, placeKey, { lat: point.lat, lng: point.lng }));
      return true;
    },
    [],
  );

  /** 清除坐标（patch 两个 undefined 生成 coords: null）。 */
  const clearCoordPoint = useCallback((placeKey: string): boolean => {
    editingRef.current.apply((trip) =>
      opForAttrsPatch(trip, placeKey, { lat: undefined, lng: undefined }),
    );
    return true;
  }, []);

  if (shell.state.loading && !version) {
    return (
      <div style={{ padding: 20 }}>
        <div className="ta-skeleton" style={{ height: 30, width: '50%', marginBottom: 12 }} />
        <div className="ta-skeleton" style={{ height: 120 }} />
      </div>
    );
  }

  if (!version) {
    return (
      <div className="ta-page" style={{ padding: 20, maxWidth: 720 }}>
        <div className="ta-notice ta-notice--info" style={{ marginBottom: 14 }}>
          这个计划还没有行程，去「生成行程」页生成一版吧。
        </div>
        <Button
          variant="contained"
          component={Link}
          to={`/templates?mode=platform&plan=${planId}`}
          data-testid="empty-generate-button"
        >
          去生成行程
        </Button>
      </div>
    );
  }

  /** 封存成功后显示的版本号（用于「已保存为 vN」）。 */
  const savedNo = editing.lastSaved?.version_no;
  /** 当前生效内容是未封存快照时，顶部常驻提示并提供「保存为版本」。 */
  const activeVersion = shell.state.activeVersion;
  const activeIsSnapshot = activeVersion?.kind === 'snapshot';
  const baselineVersion =
    activeIsSnapshot && activeVersion?.derived_from_version_id
      ? shell.state.versions.find((item) => item.id === activeVersion.derived_from_version_id)
      : undefined;
  const showUnsealedBanner =
    activeIsSnapshot && Boolean(version) && version?.id === activeVersion?.id;

  const handleSealFromBanner = (): void => {
    void editingRef.current.seal().catch(() => undefined);
  };

  const handleToggleEdit = (): void => {
    if (editMode) {
      // 先把正在编辑的行内输入框提交掉（失焦会触发文字提交），再封存为一个编号版本：
      // 否则点击「完成编辑」的 mousedown 先失焦重画行程，按钮节点被替换，click 会丢。
      // 无变化时 seal 直接返回 null，不生成版本；失败则保持编辑态等待重试。
      const active = typeof document !== 'undefined' ? document.activeElement : null;
      if (active instanceof HTMLElement) {
        if (active.closest(`[data-testid="${TEXT_INPUT_TESTID}"]`)) {
          active.blur();
        } else if (active.closest(`[data-testid="${DAY_NOTE_INPUT_TESTID}"]`)) {
          // 备注编辑器不会在失焦时自动提交；点「完成编辑」时先把正在写的备注保存掉。
          const editor = active.closest('[data-testid="ti-edit-note-editor"]');
          editor?.querySelector<HTMLElement>(`[data-testid="${DAY_NOTE_SAVE_TESTID}"]`)?.click();
        }
      }
      void editingRef.current
        .seal()
        .then(() => setEditMode(false))
        .catch(() => undefined);
      return;
    }
    setEditMode(true);
  };

  /**
   * 行程子 Tab 内的操作条（挂在行程面板顶部的 `#trip-actions` 槽位）：
   * - 「地图」按钮始终存在（只读 / 无编辑权限也可打开全屏地图）；
   * - 「编辑行程」及保存状态只在有 `itinerary:write` 时出现；
   * - 只属于每日行程面板，切到「预算 / 总览与提醒」随面板一起隐藏。
   */
  const mapButton = (
    <Button
      size="small"
      variant="outlined"
      startIcon={<Icon name="map-pin" size={15} />}
      className="ta-trip-map-toggle"
      data-testid="itinerary-map-toggle"
      aria-label="地图"
      title="地图"
      onClick={() => setMapOpen(true)}
      onMouseDown={(event) => event.preventDefault()}
      sx={{ minHeight: 27, minWidth: 76, py: 0.125, px: 1, fontSize: 12, justifyContent: 'center' }}
    >
      地图
    </Button>
  );

  /**
   * 吸顶头部只放「地图」与「编辑行程」入口；
   * 状态、撤销/重做只在编辑态出现，桌面放头部，窄屏放底部工具条，
   * 不再挤进与日期筛选同一行的 `#trip-actions` 槽位。
   */
  const editControls =
    actionSlot
      ? createPortal(
          <span className="ta-editbar" data-testid="itinerary-edit-bar">
            {mapButton}
            {canWrite ? (
              <>
                <Button
                  size="small"
                  variant={editMode ? 'contained' : 'outlined'}
                  startIcon={<Icon name={editMode ? 'check' : 'pencil'} size={15} />}
                  data-testid="itinerary-edit-toggle"
                  aria-label={editMode ? '完成编辑' : '编辑行程'}
                  title={editMode ? '完成编辑' : '编辑行程'}
                  aria-pressed={editMode}
                  onClick={handleToggleEdit}
                  onMouseDown={(event) => event.preventDefault()}
                  disabled={editing.saving}
                  sx={{ minHeight: 27, minWidth: 88, py: 0.125, px: 1, fontSize: 12, justifyContent: 'center' }}
                >
                  {editMode ? '完成编辑' : '编辑行程'}
                </Button>
                {!narrow && editMode && editing.error !== '' ? (
                  <span className="ta-editbar__status ta-editbar__status--error">
                    <span data-testid="itinerary-edit-error">{editing.error}</span>
                    {editing.canRetry ? (
                      <Button
                        size="small"
                        variant="text"
                        data-testid="itinerary-edit-retry"
                        onClick={() => {
                          void editingRef.current.retry();
                        }}
                        sx={{ minHeight: 24, py: 0, px: 0.5, fontSize: 12 }}
                      >
                        重试
                      </Button>
                    ) : null}
                  </span>
                ) : null}
                {!narrow && editMode && editing.saving && editing.error === '' ? (
                  <span className="ta-editbar__status" data-testid="itinerary-edit-saving">
                    正在保存…
                  </span>
                ) : null}
                {!narrow && editMode && !editing.saving && editing.error === '' && editing.dirty ? (
                  <span className="ta-editbar__status" data-testid="itinerary-edit-dirty">
                    已修改 · 30 秒内自动暂存（不生成版本）
                  </span>
                ) : null}
                {!narrow &&
                !editMode &&
                !editing.saving &&
                editing.error === '' &&
                !editing.dirty &&
                savedNo !== undefined ? (
                  <span className="ta-editbar__status" data-testid="itinerary-edit-saved">
                    已保存为 v{savedNo}
                  </span>
                ) : null}
                {!narrow && editMode && editing.canUndo ? (
                  <Button
                    size="small"
                    variant="text"
                    data-testid="itinerary-edit-undo"
                    onClick={() => editingRef.current.undo()}
                    sx={{ minHeight: 24, py: 0, px: 0.5, fontSize: 12 }}
                  >
                    撤销
                  </Button>
                ) : null}
                {!narrow && editMode && editing.canRedo ? (
                  <Button
                    size="small"
                    variant="text"
                    data-testid="itinerary-edit-redo"
                    onClick={() => editingRef.current.redo()}
                    sx={{ minHeight: 24, py: 0, px: 0.5, fontSize: 12 }}
                  >
                    重做
                  </Button>
                ) : null}
              </>
            ) : null}
          </span>,
          actionSlot,
        )
      : null;

  /** 窄屏编辑态：底部固定工具条，承接状态、撤销/重做与完成入口。 */
  const editDock =
    narrow && canWrite && editMode && typeof document !== 'undefined'
      ? createPortal(
          <div
            className="ta-edit-dock"
            data-testid="itinerary-edit-dock"
            role="toolbar"
            aria-label="行程编辑工具"
          >
            {editing.error !== '' ? (
              <span className="ta-edit-dock__status ta-edit-dock__status--error">
                <span data-testid="itinerary-edit-error">{editing.error}</span>
                {editing.canRetry ? (
                  <Button
                    size="small"
                    variant="text"
                    data-testid="itinerary-edit-retry"
                    onClick={() => {
                      void editingRef.current.retry();
                    }}
                    sx={{ minHeight: 32, py: 0, px: 0.5, fontSize: 12 }}
                  >
                    重试
                  </Button>
                ) : null}
              </span>
            ) : editing.saving ? (
              <span className="ta-edit-dock__status" data-testid="itinerary-edit-saving">
                正在保存…
              </span>
            ) : editing.dirty ? (
              <span className="ta-edit-dock__status" data-testid="itinerary-edit-dirty">
                已修改 · 自动暂存中
              </span>
            ) : (
              <span className="ta-edit-dock__status">编辑中</span>
            )}
            {editing.canUndo ? (
              <Button
                size="small"
                variant="text"
                startIcon={<Icon name="undo" size={15} />}
                data-testid="itinerary-edit-undo"
                onClick={() => editingRef.current.undo()}
                sx={{ minHeight: 36, py: 0, px: 0.75, fontSize: 12 }}
              >
                撤销
              </Button>
            ) : null}
            {editing.canRedo ? (
              <Button
                size="small"
                variant="text"
                startIcon={<Icon name="redo" size={15} />}
                data-testid="itinerary-edit-redo"
                onClick={() => editingRef.current.redo()}
                sx={{ minHeight: 36, py: 0, px: 0.75, fontSize: 12 }}
              >
                重做
              </Button>
            ) : null}
            <Button
              size="small"
              variant="contained"
              data-testid="itinerary-edit-done"
              aria-label="完成编辑"
              onClick={handleToggleEdit}
              disabled={editing.saving}
              sx={{ minHeight: 36, py: 0, px: 1.25, fontSize: 12, flex: 'none' }}
            >
              完成
            </Button>
          </div>,
          document.body,
        )
      : null;

  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      {editControls}
      {editDock}

      {showUnsealedBanner ? (
        <div
          className="ta-notice ta-notice--warn"
          data-testid="itinerary-unsealed-banner"
          style={{ display: 'flex', alignItems: 'center', gap: 10, margin: '8px 12px 0' }}
        >
          <span style={{ flex: 1, minWidth: 0 }}>
            当前内容有未封存的修改
            {baselineVersion ? ` · 基于 v${baselineVersion.version_no}` : ''}
          </span>
          {canWrite ? (
            <Button
              size="small"
              variant="contained"
              onClick={handleSealFromBanner}
              disabled={editing.saving}
              data-testid="itinerary-seal-button"
              sx={{ flex: 'none' }}
            >
              保存为版本
            </Button>
          ) : null}
        </div>
      ) : null}

      <div style={{ flex: 1, minHeight: 0 }}>
        <TripSurface
          data={editing.data ?? version.data}
          hostRef={shell.hostRef}
          focusKeys={shell.state.focusKeys}
          height="100%"
          layout="embedded"
          actuals={actuals}
          onNodeSelect={handleNodeSelect}
          mapOpen={mapOpen}
          onMapClose={() => setMapOpen(false)}
          {...(canWrite
            ? { onSaveCoords: applyCoordPoint, onClearCoords: clearCoordPoint }
            : { readOnlyCoords: true })}
        />
        {/* 「记一笔」叠加层：叠在渲染器画出的真实 DOM 上（不重画任何行程内容）。 */}
        <RecordOverlay
          host={tripHost}
          trip={tripData ?? emptyTrip}
          nodes={live.nodes}
          canRecord={canRecord}
          currentKey={live.currentNode?.key ?? null}
          spendOfNode={live.spendOfNode}
          spendOfDay={live.spendOfDay}
          spendOfGroup={live.spendOfGroup}
          billsOfNode={live.billsOfNode}
          billsOfDay={live.billsOfDay}
          onUpdateBill={live.updateBill}
          onDeleteBill={live.deleteBill}
          openKey={openRecordKey}
          onOpenChange={setOpenRecordKey}
          onRecord={live.record}
          onRecordDay={live.recordDay}
          modes={live.modes}
          skipped={live.skipped}
          others={live.others}
          onMode={live.setMode}
          onToggleSkip={live.toggleSkip}
          onOther={live.setOther}
        />
      </div>

      {enabled ? (
        <>
          <AddPlaceSheet
            open={addPlaceDay !== null}
            dayNo={addPlaceDay}
            onClose={() => setAddPlaceDay(null)}
            onSubmit={(dayNo, name, slot) =>
              editingRef.current.apply((trip) => opsForAddPlaceToDay(trip, dayNo, { name, slot }))
            }
          />
          <PlaceDetailPanel
            open={selected !== null}
            dayNo={selected?.dayNo ?? 1}
            place={selectedPlace}
            {...(panelRating ? { rating: panelRating } : {})}
            onClose={handleClosePanel}
            onAttrsChange={handleAttrsChange}
            onRatingChange={handleRatingChange}
            onRemoveFromDay={handleRemoveFromDay}
          />
          <SegmentDetailPanel
            open={selectedSegment !== null && segmentPanel.found}
            dayNo={selectedSegment?.dayNo ?? 1}
            fromName={segmentPanel.fromName}
            toName={segmentPanel.toName}
            fields={segmentPanel.fields}
            onClose={handleCloseSegmentPanel}
            onFieldCommit={handleSegmentFieldCommit}
          />
        </>
      ) : null}
      {narrow && savedToast && typeof document !== 'undefined'
        ? createPortal(
            <div className="ta-toast" role="status" data-testid="itinerary-saved-toast">
              {savedToast}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}

export default ItineraryTab;
