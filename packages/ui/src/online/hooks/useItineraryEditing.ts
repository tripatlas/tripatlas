/**
 * 就地编辑缓冲（**乐观更新 + 30 秒窗口合并 + 撤销**）。
 * ---------------------------------------------------------------
 * 【真源与视图】版本的真源是 Trip v1（`version.trip`）；界面渲染的是编译器产出的只读
 * TripData 视图。所有编辑都以语义操作（TripOp）表达：本地 `applyTripOps` + `compileTrip`
 * 立即得到新视图，落库时只提交操作列表（服务端以基准版本重新应用并编译校验）。
 *
 * | 时机 | 行为 |
 * |---|---|
 * | 提交点（失焦 / Enter） | `apply` → 把返回的 op 应用到本地 `pendingTrip`，立即反映到界面（乐观） |
 * | 第一次改动起 30 秒 | 期间所有 `apply` 合并到同一个窗口，不落库 |
 * | 窗口到期 / `flush` | 提交累积的 ops（`baseVersionId = 当前版本`）落一个新版本 |
 * | 落库失败 | `pending` 回滚为 `null`（界面回到真源版本）+ 交 `onError` |
 * | 撤销 | 用 `restoreItineraryVersion` 把**保存前那版**重新落成新版本 |
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  applyTripOps,
  compileTrip,
  tripPlanContextFromPlan,
  type Trip,
  type TripOp,
  type TripPlanContext,
} from '@tripatlas/core';
import type { TripData } from '@tripatlas/core/types';
import type { ItineraryVersionDetail } from '../types/domain.js';
import {
  useContextAppServices,
  type OnlineServices,
} from '../services.js';

/** 合并窗口缺省值：30 秒。 */
export const DEFAULT_MERGE_WINDOW_MS = 30000;

/** 落库备注（版本列表里会显示这一句）。 */
export const EDIT_SAVE_NOTE = '就地编辑';

/** 保存失败时的界面文案（回滚已发生，这里只说明状态）。 */
export const EDIT_SAVE_ERROR = '保存失败，已还原';

/** 撤销失败时的界面文案。 */
export const EDIT_UNDO_ERROR = '撤销失败，请稍后重试';

/** 可注入的计时器（测试用假实现精确控制窗口）。 */
export interface EditTimers {
  /** 开一个定时器（返回值当句柄）。 */
  setTimeout: (callback: () => void, ms: number) => unknown;
  /** 清掉定时器。 */
  clearTimeout: (handle: unknown) => void;
}

/** 缺省计时器：运行时才取全局实现，`vi.useFakeTimers` 能直接接管。 */
const DEFAULT_TIMERS: EditTimers = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => {
    if (handle !== null && handle !== undefined) {
      globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>);
    }
  },
};

/** 编辑缓冲 hook 入参。 */
export interface UseItineraryEditingOptions {
  /** 计划 id。 */
  planId: string;
  /** 计划资料（编译 pendingTrip 用；缺省时从版本视图 meta 回退推导）。 */
  plan?: unknown;
  /** 当前查看的版本（= 真源）。 */
  version: ItineraryVersionDetail | null;
  /** 是否拥有编辑能力（`itinerary:write`）。为 `false` 时一切 `apply` 为 no-op。 */
  enabled: boolean;
  /** 合并窗口（毫秒，缺省 30000）。 */
  mergeWindowMs?: number;
  /** 可注入计时器（缺省用全局 `setTimeout`）。 */
  timers?: EditTimers;
  /** 落库成功回调（页面据此刷新版本列表 / 提示「已保存」）。 */
  onSaved?: (version: ItineraryVersionDetail) => void;
  /** 落库或撤销失败回调。 */
  onError?: (error: Error) => void;
}

/** 编辑缓冲 hook 返回值。 */
export interface ItineraryEditing {
  /** 界面应当渲染的只读视图：`pending（编译结果） ?? committed ?? version.data`。 */
  data: TripData | null;
  /** 本地未落库的只读视图（`null` = 与真源一致）。 */
  pending: TripData | null;
  /** 是否有未落库改动。 */
  dirty: boolean;
  /** 正在落库 / 撤销。 */
  saving: boolean;
  /** 最近一次落库产生的版本 id。 */
  lastCommittedVersionId: string | null;
  /** 最近一次落库产生的版本（用于「已保存 vN」提示）。 */
  lastSaved: ItineraryVersionDetail | null;
  /** 是否可撤销（保存成功后为 `true`，撤销或保存失败后为 `false`）。 */
  canUndo: boolean;
  /** 错误文案（空串 = 无错误）。 */
  error: string;
  /**
   * 提交一处改动：只在**提交点**（失焦 / Enter / 拖拽落位 / 点选枚举）调用。
   *
   * `mutate` 返回要施加到 Trip v1 真源上的语义操作（可多个）；抛错时本函数原样抛出
   * （界面层据此还原 DOM），不会写入 `pending`。
   */
  apply: (mutate: (trip: Trip) => TripOp | TripOp[]) => void;
  /** 立刻落库（切版本 / 切 Tab / 卸载前调用）。 */
  flush: () => Promise<void>;
  /** 撤销最近一次保存（落一个新版本，`source = 'restore'`）。 */
  undo: () => Promise<void>;
  /** 重试上次失败的落库（把回滚掉的那组操作重新提交）。 */
  retry: () => Promise<void>;
  /** 是否还有可重试的失败快照。 */
  canRetry: boolean;
  /** 清掉错误提示。 */
  clearError: () => void;
}

/** 把 Trip v1 编译成只读视图（计划资料缺省时由当前版本视图的 meta 回退推导）。 */
function compilePendingView(trip: Trip, plan: unknown, fallback: TripData | null): TripData {
  const context: TripPlanContext = plan
    ? tripPlanContextFromPlan(plan)
    : ({
        title: fallback?.title ?? trip.title,
        origin: fallback?.meta?.origin ?? '',
        destinations: fallback?.meta?.destinations ?? [],
        ...(fallback?.meta?.date_from ? { date_from: fallback.meta.date_from } : {}),
        ...(fallback?.meta?.date_to ? { date_to: fallback.meta.date_to } : {}),
        days: trip.days.length,
        travelers: fallback?.meta?.travelers ?? 1,
      } as TripPlanContext);
  return compileTrip(trip, context).view;
}

/**
 * 行程就地编辑缓冲。
 *
 * @param options 见 {@link UseItineraryEditingOptions}
 * @returns 见 {@link ItineraryEditing}
 */
export function useItineraryEditing(
  options: UseItineraryEditingOptions,
  servicesOverride?: OnlineServices,
): ItineraryEditing {
  const contextServices = useContextAppServices();
  const services = servicesOverride ?? contextServices;
  if (!services) throw new Error('在线页面缺少应用服务，请先挂载 <OnlineServicesProvider>');
  const {
    planId,
    plan,
    version,
    enabled,
    mergeWindowMs = DEFAULT_MERGE_WINDOW_MS,
    timers = DEFAULT_TIMERS,
  } = options;

  /** 未落库的 Trip v1 真源（ops 依次应用后的结果）。 */
  const [, setPendingTrip] = useState<Trip | null>(null);
  /** 未落库的只读视图（由 pendingTrip 编译）。 */
  const [pending, setPending] = useState<TripData | null>(null);
  /**
   * 最近一次**已成功落库**的只读视图：落库成功后 pending 立刻清空，而新版本要等
   * 页面的 `onSaved → reload` 拉回来才成为 `version`，先顶在这里避免闪回旧值。
   */
  const [committedData, setCommittedData] = useState<TripData | null>(null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [lastCommittedVersionId, setLastCommittedVersionId] = useState<string | null>(null);
  const [lastSaved, setLastSaved] = useState<ItineraryVersionDetail | null>(null);
  const [canUndo, setCanUndo] = useState(false);
  const [canRetry, setCanRetry] = useState(false);
  const [error, setError] = useState('');

  // 回调与最新 props 一律走 ref：DOM 事件委托里拿到的是当帧最新的那份。
  const versionRef = useRef<ItineraryVersionDetail | null>(version);
  versionRef.current = version;
  const planRef = useRef(plan);
  planRef.current = plan;
  const pendingTripRef = useRef<Trip | null>(null);
  const pendingOpsRef = useRef<TripOp[]>([]);
  const timerRef = useRef<unknown>(null);
  const timersRef = useRef<EditTimers>(timers);
  timersRef.current = timers;
  const onSavedRef = useRef(options.onSaved);
  onSavedRef.current = options.onSaved;
  const onErrorRef = useRef(options.onError);
  onErrorRef.current = options.onError;
  /** 撤销目标：最近一次保存**之前**那一版（撤销 = 把它重新落成新版本）。 */
  const undoSourceRef = useRef<ItineraryVersionDetail | null>(null);
  /** 最近一次落库失败的修改（供「重试」按钮再提交一次）。 */
  const failedSnapshotRef = useRef<{ trip: Trip; ops: TripOp[] } | null>(null);

  /** 清掉窗口定时器。 */
  const clearTimer = useCallback((): void => {
    if (timerRef.current !== null) {
      timersRef.current.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  /**
   * 落库当前 pending 的 ops（窗口到期 / `flush` 共用同一条路径）。
   */
  const commit = useCallback(async (): Promise<void> => {
    clearTimer();
    const snapshotTrip = pendingTripRef.current;
    const ops = pendingOpsRef.current;
    const current = versionRef.current;
    if (!snapshotTrip || !current || ops.length === 0) return;

    undoSourceRef.current = current;
    pendingTripRef.current = null;
    pendingOpsRef.current = [];
    setPendingTrip(null);
    setPending(null);
    setDirty(false);
    setSaving(true);
    setError('');

    try {
      const saved = await services.itinerary.saveItineraryVersion({
        planId,
        ops,
        baseVersionId: current.id,
        source: 'manual',
        note: EDIT_SAVE_NOTE,
      });
      failedSnapshotRef.current = null;
      setCanRetry(false);
      setCommittedData(saved.data);
      setLastCommittedVersionId(saved.id);
      setLastSaved(saved);
      setCanUndo(undoSourceRef.current !== null);
      onSavedRef.current?.(saved);
    } catch (cause) {
      // 回滚：真源没变，本地缓冲一律作废；失败的操作保留供重试。
      undoSourceRef.current = null;
      pendingTripRef.current = null;
      pendingOpsRef.current = [];
      failedSnapshotRef.current = { trip: snapshotTrip, ops };
      setPendingTrip(null);
      setPending(null);
      setDirty(false);
      setCanUndo(false);
      setCanRetry(true);
      setError(EDIT_SAVE_ERROR);
      onErrorRef.current?.(cause instanceof Error ? cause : new Error(String(cause)));
    } finally {
      setSaving(false);
    }
  }, [clearTimer, planId, services]);

  // 定时器回调要拿到最新 `commit`，但又不能让 `commit` 的引用变化重排窗口。
  const commitRef = useRef(commit);
  commitRef.current = commit;

  /** 开/续 30 秒窗口：**第一次**改动开窗，窗口内后续改动只顺延计时。 */
  const scheduleWindow = useCallback((): void => {
    if (timerRef.current !== null) return;
    timerRef.current = timersRef.current.setTimeout(() => {
      timerRef.current = null;
      void commitRef.current();
    }, mergeWindowMs);
  }, [mergeWindowMs]);

  /** 提交一处改动（只在提交点调用）。 */
  const apply = useCallback(
    (mutate: (trip: Trip) => TripOp | TripOp[]): void => {
      if (!enabled) return;
      const current = versionRef.current;
      const baseTrip = pendingTripRef.current ?? current?.trip ?? null;
      if (!baseTrip || !current) return;
      // `mutate` 抛错时直接向上抛（界面层据此还原 DOM），不写入 pending。
      const produced = mutate(baseTrip);
      const ops = Array.isArray(produced) ? produced : [produced];
      if (ops.length === 0) return;
      const nextTrip = applyTripOps(baseTrip, ops);
      const nextView = compilePendingView(nextTrip, planRef.current, current.data);
      pendingTripRef.current = nextTrip;
      pendingOpsRef.current = [...pendingOpsRef.current, ...ops];
      // 新的改动一旦开始，上一次失败的快照就过期了。
      failedSnapshotRef.current = null;
      setCanRetry(false);
      setPendingTrip(nextTrip);
      setPending(nextView);
      setDirty(true);
      setError('');
      scheduleWindow();
    },
    [enabled, scheduleWindow],
  );

  /** 立刻落库。 */
  const flush = useCallback(async (): Promise<void> => {
    if (!enabled) return;
    if (pendingTripRef.current === null) {
      clearTimer();
      return;
    }
    await commit();
  }, [clearTimer, commit, enabled]);

  /** 撤销最近一次保存。 */
  const undo = useCallback(async (): Promise<void> => {
    const target = undoSourceRef.current;
    if (!enabled || !target) return;
    clearTimer();
    setSaving(true);
    setError('');
    try {
      const created = await services.itinerary.restoreItineraryVersion(planId, target);
      pendingTripRef.current = null;
      pendingOpsRef.current = [];
      setPendingTrip(null);
      setPending(null);
      setDirty(false);
      setCommittedData(created.data);
      setLastCommittedVersionId(created.id);
      setLastSaved(created);
      undoSourceRef.current = null;
      setCanUndo(false);
      onSavedRef.current?.(created);
    } catch (cause) {
      setError(EDIT_UNDO_ERROR);
      onErrorRef.current?.(cause instanceof Error ? cause : new Error(String(cause)));
    } finally {
      setSaving(false);
    }
  }, [clearTimer, enabled, planId, services]);

  const clearError = useCallback((): void => setError(''), []);

  /** 重试上次失败的落库（把回滚掉的那组操作重新提交）。 */
  const retry = useCallback(async (): Promise<void> => {
    const snapshot = failedSnapshotRef.current;
    const current = versionRef.current;
    if (!enabled || !snapshot || !current) return;
    failedSnapshotRef.current = null;
    setCanRetry(false);
    pendingTripRef.current = snapshot.trip;
    pendingOpsRef.current = snapshot.ops;
    setPendingTrip(snapshot.trip);
    setPending(compilePendingView(snapshot.trip, planRef.current, current.data));
    setDirty(true);
    await commit();
  }, [commit, enabled]);

  // 卸载时清掉窗口定时器（不落库：宿主会在卸载前自己 `flush`）。
  useEffect(() => clearTimer, [clearTimer]);

  /**
   * 页面切到「刚落库的那一版」后，committedData 就没用了（内容与 version.data 相同）。
   */
  useEffect(() => {
    if (!committedData) return;
    if (lastCommittedVersionId && version?.id === lastCommittedVersionId) setCommittedData(null);
  }, [committedData, lastCommittedVersionId, version]);

  // 外部换了版本（切版本 / 重新加载）：本地未落库的 Trip v1 缓冲作废，避免串版。
  const versionId = version?.id ?? null;
  const pendingBaseVersionRef = useRef<string | null>(null);
  if (pendingTripRef.current === null) pendingBaseVersionRef.current = versionId;
  useEffect(() => {
    if (pendingTripRef.current && pendingBaseVersionRef.current !== versionId) {
      pendingTripRef.current = null;
      pendingOpsRef.current = [];
      setPendingTrip(null);
      setPending(null);
      setDirty(false);
      clearTimer();
    }
    pendingBaseVersionRef.current = versionId;
  }, [versionId, clearTimer]);

  const data = useMemo(
    () => pending ?? committedData ?? version?.data ?? null,
    [pending, committedData, version],
  );

  return {
    data,
    pending,
    dirty,
    saving,
    lastCommittedVersionId,
    lastSaved,
    canUndo,
    error,
    apply,
    flush,
    undo,
    retry,
    canRetry,
    clearError,
  };
}

export default useItineraryEditing;
