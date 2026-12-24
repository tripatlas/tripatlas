/**
 * 就地编辑缓冲（**本地会话缓冲 + 自动暂存快照 + 完成编辑封存版本**）。
 * ---------------------------------------------------------------
 * 【两层模型】界面编辑的是本地工作副本（`Trip`），不是版本：
 * - 自动暂存（30 秒防抖 / `flush`）：把工作副本保存为**未封存快照**（不占版本号、不进版本列表），
 *   协作者看到的是「当前内容」；切 Tab / 离开页面只暂存，不封存版本。
 * - 完成编辑（`seal`）：把当前内容封存为下一个编号版本；内容与当前生效编号版本相同则不生成。
 * - 撤销 / 重做：只操作本地撤销栈，即时重算界面，不调用历史回退、不产生版本。
 * - 号内容改回基线版本：快照保存由服务端识别并直接回到基线，不新增快照。
 * - 暂存失败：保留本地修改与错误提示，可重试；不把用户改动回滚掉。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  applyTripOps,
  compileTrip,
  fingerprintTripData,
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

/** 自动暂存防抖窗口缺省值：30 秒（每次新改动重新计时）。 */
export const DEFAULT_MERGE_WINDOW_MS = 30000;

/** 封存版本时的备注（版本列表里会显示这一句）。 */
export const EDIT_SAVE_NOTE = '就地编辑';

/** 自动暂存失败时的界面文案（本地修改保留）。 */
export const EDIT_SNAPSHOT_ERROR = '自动暂存失败，修改已保留';

/** 封存版本失败时的界面文案（本地修改保留）。 */
export const EDIT_SAVE_ERROR = '保存失败，修改已保留';

/** 自动暂存失败后的自动重试间隔（毫秒，逐次退避；用尽后保留手动重试）。 */
export const EDIT_SNAPSHOT_RETRY_DELAYS_MS = [2000, 5000, 15000] as const;

/** 判断服务端错误是否为并发冲突（其他设备已更新生效行）。 */
function isConflictError(cause: unknown): boolean {
  if (!cause || typeof cause !== 'object') return false;
  const err = cause as { code?: unknown; status?: unknown; statusCode?: unknown; message?: unknown };
  if (err.code === 'CONFLICT' || err.status === 409 || err.statusCode === 409) return true;
  return typeof err.message === 'string' && err.message.includes('已被其他修改更新');
}

/** 撤销失败时的界面文案（保留导出兼容，当前撤销为本地操作不会失败）。 */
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
  /** 当前查看的行（生效快照/版本，或历史版本）。 */
  version: ItineraryVersionDetail | null;
  /** 当前生效行 id（并发校验用；缺省用 version.id）。 */
  activeVersionId?: string | null;
  /** 是否拥有编辑能力（`itinerary:write`）。为 `false` 时一切 `apply` 为 no-op。 */
  enabled: boolean;
  /** 自动暂存防抖窗口（毫秒，缺省 30000）。 */
  mergeWindowMs?: number;
  /** 可注入计时器（缺省用全局 `setTimeout`）。 */
  timers?: EditTimers;
  /** 封存成功回调（页面据此刷新版本列表 / 切换视角）。 */
  onSaved?: (version: ItineraryVersionDetail) => void;
  /** 自动暂存成功回调（通常只刷新页面，不切换版本视角）。 */
  onSnapshotSaved?: (version: ItineraryVersionDetail) => void;
  /** 暂存或封存失败回调。 */
  onError?: (error: Error) => void;
}

/** 编辑缓冲 hook 返回值。 */
export interface ItineraryEditing {
  /** 界面应当渲染的只读视图（工作副本编译结果）。 */
  data: TripData | null;
  /** 有未暂存到当前生效行的本地改动时的视图（否则 null）。 */
  pending: TripData | null;
  /** 是否有尚未落入生效行（快照/版本）的改动。 */
  dirty: boolean;
  /** 正在暂存或封存。 */
  saving: boolean;
  /** 最近一次封存产生的版本 id。 */
  lastCommittedVersionId: string | null;
  /** 最近一次封存产生的版本（用于「已保存为 vN」提示）。 */
  lastSaved: ItineraryVersionDetail | null;
  /** 本地撤销栈是否可用。 */
  canUndo: boolean;
  /** 本地重做栈是否可用。 */
  canRedo: boolean;
  /** 错误文案（空串 = 无错误）。 */
  error: string;
  /**
   * 提交一处改动：只在**提交点**（失焦 / Enter / 拖拽落位 / 点选枚举）调用。
   *
   * `mutate` 返回要施加到行程真源上的语义操作（可多个）；抛错时本函数原样抛出
   * （界面层据此还原 DOM），不会写入工作副本。
   */
  apply: (mutate: (trip: Trip) => TripOp | TripOp[]) => void;
  /** 立即把本地改动暂存为快照（切版本 / 切 Tab / 卸载前调用），不封存版本。 */
  flush: () => Promise<void>;
  /** 完成编辑：把当前内容封存为一个编号版本；无变化时返回 null（不生成版本）。 */
  seal: () => Promise<ItineraryVersionDetail | null>;
  /** 撤销本地一步改动（不产生版本）。 */
  undo: () => void;
  /** 重做本地一步撤销。 */
  redo: () => void;
  /** 重试上次失败的暂存或封存。 */
  retry: () => Promise<void>;
  /** 是否还有可重试的失败操作。 */
  canRetry: boolean;
  /** 清掉错误提示。 */
  clearError: () => void;
}

/** 把行程编译成只读视图（计划资料缺省时由当前版本视图的 meta 回退推导）。 */
function compileWorkingView(trip: Trip, plan: unknown, fallback: TripData | null): TripData {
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

  const versionRef = useRef<ItineraryVersionDetail | null>(version);
  versionRef.current = version;
  const planRef = useRef(plan);
  planRef.current = plan;
  const timersRef = useRef<EditTimers>(timers);
  timersRef.current = timers;
  const onSavedRef = useRef(options.onSaved);
  onSavedRef.current = options.onSaved;
  const onSnapshotSavedRef = useRef(options.onSnapshotSaved);
  onSnapshotSavedRef.current = options.onSnapshotSaved;
  const onErrorRef = useRef(options.onError);
  onErrorRef.current = options.onError;

  const initialTrip = version?.trip ?? null;
  const initialView = version?.data ?? null;
  const initialFingerprint =
    version?.fingerprint ?? (initialTrip && initialView ? fingerprintTripData(initialView) : null);
  const initialBaselineId = version
    ? version.kind === 'snapshot'
      ? (version.derived_from_version_id ?? null)
      : version.id
    : null;

  /** 本地工作副本（界面渲染来源）。 */
  const workingTripRef = useRef<Trip | null>(initialTrip);
  const workingFingerprintRef = useRef<string | null>(initialFingerprint);
  /** 最近一次服务端确认的生效行（编号版本或快照）。 */
  const persistedTripRef = useRef<Trip | null>(initialTrip);
  const persistedIdRef = useRef<string | null>(version?.id ?? null);
  const persistedKindRef = useRef<'version' | 'snapshot'>(version?.kind ?? 'version');
  const persistedFingerprintRef = useRef<string | null>(initialFingerprint);
  /** 快照的基线编号版本 id（用于展示「基于 vN」/ 回退判断）。 */
  const baselineIdRef = useRef<string | null>(initialBaselineId);
  /** 服务端当前生效行 id（并发校验 expected_active_version_id）。 */
  const activeIdRef = useRef<string | null>(
    options.activeVersionId !== undefined ? options.activeVersionId : (version?.id ?? null),
  );
  const undoStackRef = useRef<Trip[]>([]);
  const redoStackRef = useRef<Trip[]>([]);
  const timerRef = useRef<unknown>(null);
  const retryTimerRef = useRef<unknown>(null);
  const retryAttemptRef = useRef(0);
  const failedActionRef = useRef<'snapshot' | 'seal' | null>(null);
  /** 会话代数：外部切换版本后递增，旧会话的在途保存不再回写新会话状态。 */
  const generationRef = useRef(0);
  /** 串行队列：暂存与封存按顺序执行，避免版本编号/生效指针交错。 */
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const inFlightRef = useRef(0);

  const [data, setData] = useState<TripData | null>(initialView);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  const [lastCommittedVersionId, setLastCommittedVersionId] = useState<string | null>(null);
  const [lastSaved, setLastSaved] = useState<ItineraryVersionDetail | null>(null);
  const [error, setError] = useState('');
  const [canRetry, setCanRetry] = useState(false);

  const clearTimer = useCallback((): void => {
    if (timerRef.current !== null) {
      timersRef.current.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const clearRetryTimer = useCallback((): void => {
    if (retryTimerRef.current !== null) {
      timersRef.current.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  /** 失败后按退避间隔自动重试；次数用尽或已卸载时返回 false。 */
  const scheduleSnapshotRetry = useCallback((): boolean => {
    clearRetryTimer();
    const attempt = retryAttemptRef.current;
    if (attempt >= EDIT_SNAPSHOT_RETRY_DELAYS_MS.length) return false;
    retryAttemptRef.current = attempt + 1;
    const delay = EDIT_SNAPSHOT_RETRY_DELAYS_MS[attempt]!;
    retryTimerRef.current = timersRef.current.setTimeout(() => {
      retryTimerRef.current = null;
      if (failedActionRef.current === 'snapshot') void runSnapshotRef.current();
    }, delay);
    return true;
  }, [clearRetryTimer]);

  const computeFingerprint = useCallback((trip: Trip): { view: TripData; fingerprint: string } => {
    const view = compileWorkingView(trip, planRef.current, versionRef.current?.data ?? null);
    return { view, fingerprint: fingerprintTripData(view) };
  }, []);

  /**
   * 冲突后拉取服务端最新生效行作为新基线（保留本地工作副本）。
   *
   * @returns 新的基线与生效行 id；服务端没有生效行或拉取失败时返回 null
   */
  const refreshLatestActive = useCallback(async (): Promise<{
    baseId: string;
    expectedId: string | null;
  } | null> => {
    if (typeof services.itinerary.getItineraryBundle !== 'function') return null;
    try {
      const bundle = await services.itinerary.getItineraryBundle(planId);
      const detail = bundle.activeDetail;
      if (!detail) return null;
      const fp = detail.fingerprint ?? computeFingerprint(detail.trip).fingerprint;
      persistedTripRef.current = detail.trip;
      persistedIdRef.current = detail.id;
      persistedKindRef.current = detail.kind ?? 'version';
      persistedFingerprintRef.current = fp;
      baselineIdRef.current =
        (detail.kind ?? 'version') === 'snapshot'
          ? (detail.derived_from_version_id ?? detail.id)
          : detail.id;
      const expectedId = bundle.active?.id ?? detail.id;
      activeIdRef.current = expectedId;
      return { baseId: detail.id, expectedId };
    } catch {
      return null;
    }
  }, [computeFingerprint, planId, services]);

  const enqueue = useCallback(<T,>(work: () => Promise<T>): Promise<T> => {
    const run = queueRef.current.then(async () => {
      inFlightRef.current += 1;
      setSaving(true);
      try {
        return await work();
      } finally {
        inFlightRef.current -= 1;
        if (inFlightRef.current === 0) setSaving(false);
      }
    });
    queueRef.current = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }, []);

  /** 把工作副本内容更新到 React 状态，并重算 dirty / 撤销可用性。 */
  const commitWorking = useCallback(
    (trip: Trip, fingerprint: string, view: TripData): boolean => {
      workingTripRef.current = trip;
      workingFingerprintRef.current = fingerprint;
      const isDirty = fingerprint !== persistedFingerprintRef.current;
      setData(view);
      setDirty(isDirty);
      setCanUndo(undoStackRef.current.length > 0);
      setCanRedo(redoStackRef.current.length > 0);
      return isDirty;
    },
    [],
  );

  /** 定时器 / 外部回调总是调用最新实现。 */
  const runSnapshotRef = useRef<() => Promise<void>>(async () => undefined);
  const scheduleWindow = useCallback((): void => {
    clearTimer();
    timerRef.current = timersRef.current.setTimeout(() => {
      timerRef.current = null;
      void runSnapshotRef.current();
    }, mergeWindowMs);
  }, [clearTimer, mergeWindowMs]);

  /**
   * 把当前工作副本暂存为快照。串行执行；失败只记录错误并保留本地修改，不抛给界面。
   */
  const runSnapshot = useCallback(async (): Promise<void> => {
    clearTimer();
    clearRetryTimer();
    const tripAtCall = workingTripRef.current;
    if (!tripAtCall) return;
    const genAtCall = generationRef.current;
    const fallbackBaseId = persistedIdRef.current;
    const fallbackExpectedId = activeIdRef.current;
    const { fingerprint: fpAtCall } = computeFingerprint(tripAtCall);
    if (fpAtCall === persistedFingerprintRef.current) return;

    await enqueue(async () => {
      const gen = genAtCall;
      const sameSession = gen === generationRef.current;
      const baseId = sameSession ? persistedIdRef.current : fallbackBaseId;
      const expectedId = sameSession ? activeIdRef.current : fallbackExpectedId;
      const trip = sameSession ? workingTripRef.current : tripAtCall;
      if (!trip) return;
      const { fingerprint } = computeFingerprint(trip);
      if (fingerprint === persistedFingerprintRef.current) return;

      try {
        const saveSnapshot = (nextBaseId: string | null, nextExpectedId: string | null | undefined) =>
          services.itinerary.saveItineraryVersion({
            planId,
            trip,
            ...(nextBaseId !== null ? { baseVersionId: nextBaseId } : {}),
            ...(nextExpectedId !== undefined ? { expectedActiveVersionId: nextExpectedId } : {}),
            source: 'manual',
            mode: 'snapshot',
          });
        let saved: Awaited<ReturnType<typeof saveSnapshot>>;
        try {
          saved = await saveSnapshot(baseId, expectedId);
        } catch (cause) {
          // 并发冲突：远端已更新生效行。以最新生效行为基线重放本地修改，避免反复失败。
          if (!isConflictError(cause)) throw cause;
          const latest = await refreshLatestActive();
          if (!latest) throw cause;
          saved = await saveSnapshot(latest.baseId, latest.expectedId);
        }
        // 会话代数变了：若本地工作副本已被切走（如查看历史版本），这次旧保存不再回写；
        // 若只是自动刷新换基线且本地修改仍原样保留，则仍记录已落库结果，避免重复暂存。
        if (gen !== generationRef.current && workingTripRef.current !== trip) return;
        retryAttemptRef.current = 0;
        clearRetryTimer();
        const savedFp = saved.fingerprint ?? computeFingerprint(saved.trip).fingerprint;
        persistedTripRef.current = saved.trip;
        persistedIdRef.current = saved.id;
        persistedKindRef.current = saved.kind ?? 'version';
        persistedFingerprintRef.current = savedFp;
        baselineIdRef.current =
          (saved.kind ?? 'version') === 'snapshot'
            ? (saved.derived_from_version_id ?? null)
            : saved.id;
        activeIdRef.current = saved.id;
        failedActionRef.current = null;
        setCanRetry(false);
        setError('');
        const currentFp = workingFingerprintRef.current;
        const stillDirty = currentFp !== savedFp;
        if (!stillDirty) {
          clearTimer();
          // 用服务端规范化后的结果校准本地工作副本；撤销栈保留（会话内仍可撤销）。
          workingTripRef.current = trip;
          setDirty(false);
        } else {
          setDirty(true);
          scheduleWindow();
        }
        onSnapshotSavedRef.current?.(saved);
      } catch (cause) {
        if (gen !== generationRef.current) return;
        failedActionRef.current = 'snapshot';
        setCanRetry(true);
        setError(EDIT_SNAPSHOT_ERROR);
        scheduleSnapshotRetry();
        onErrorRef.current?.(cause instanceof Error ? cause : new Error(String(cause)));
      }
    });
  }, [clearRetryTimer, clearTimer, computeFingerprint, enqueue, planId, refreshLatestActive, scheduleSnapshotRetry, scheduleWindow, services]);

  runSnapshotRef.current = runSnapshot;

  /** 提交一处改动（只在提交点调用）。 */
  const apply = useCallback(
    (mutate: (trip: Trip) => TripOp | TripOp[]): void => {
      if (!enabled) return;
      clearRetryTimer();
      retryAttemptRef.current = 0;
      const current = versionRef.current;
      const baseTrip = workingTripRef.current ?? current?.trip ?? null;
      if (!baseTrip || !current) return;
      // `mutate` 抛错时直接向上抛（界面层据此还原 DOM），不写入工作副本。
      const produced = mutate(baseTrip);
      const ops = Array.isArray(produced) ? produced : [produced];
      if (ops.length === 0) return;
      const previous = computeFingerprint(baseTrip);
      const nextTrip = applyTripOps(baseTrip, ops);
      const next = computeFingerprint(nextTrip);
      if (next.fingerprint === previous.fingerprint) return;
      undoStackRef.current.push(baseTrip);
      redoStackRef.current = [];
      failedActionRef.current = null;
      setCanRetry(false);
      setError('');
      setLastCommittedVersionId(null);
      setLastSaved(null);
      const isDirty = commitWorking(nextTrip, next.fingerprint, next.view);
      if (isDirty) scheduleWindow();
      else {
        clearTimer();
        clearRetryTimer();
      }
    },
    [clearRetryTimer, clearTimer, commitWorking, computeFingerprint, enabled, scheduleWindow],
  );

  /** 立即暂存（不封存版本）。 */
  const flush = useCallback(async (): Promise<void> => {
    if (!enabled) return;
    const trip = workingTripRef.current;
    if (!trip) {
      clearTimer();
      return;
    }
    const fp = workingFingerprintRef.current ?? computeFingerprint(trip).fingerprint;
    if (fp === persistedFingerprintRef.current) {
      clearTimer();
      return;
    }
    await runSnapshot();
  }, [clearTimer, computeFingerprint, enabled, runSnapshot]);

  /** 完成编辑：把当前内容封存为下一个编号版本（无变化不生成）。 */
  const seal = useCallback(async (): Promise<ItineraryVersionDetail | null> => {
    if (!enabled) return null;
    clearTimer();
    clearRetryTimer();
    const genAtCall = generationRef.current;
    const fallbackBaseId = persistedIdRef.current;
    const fallbackExpectedId = activeIdRef.current;

    return enqueue(async () => {
      const sameSession = genAtCall === generationRef.current;
      const trip = sameSession ? workingTripRef.current : workingTripRef.current;
      if (!trip) return null;
      const { fingerprint } = computeFingerprint(trip);
      const persistedFp = persistedFingerprintRef.current;
      const persistedKind = persistedKindRef.current;
      // 与当前生效编号版本内容相同：无变化，不生成新版本；本次编辑会话随之结束。
      if (fingerprint === persistedFp && persistedKind !== 'snapshot') {
        clearTimer();
        undoStackRef.current = [];
        redoStackRef.current = [];
        setCanUndo(false);
        setCanRedo(false);
        setDirty(false);
        setError('');
        setCanRetry(false);
        return null;
      }
      const baseId = sameSession ? persistedIdRef.current : fallbackBaseId;
      const expectedId = sameSession ? activeIdRef.current : fallbackExpectedId;
      failedActionRef.current = null;
      setCanRetry(false);
      setError('');
      try {
        const saveVersion = (nextBaseId: string | null, nextExpectedId: string | null | undefined) =>
          services.itinerary.saveItineraryVersion({
            planId,
            trip,
            ...(nextBaseId !== null ? { baseVersionId: nextBaseId } : {}),
            ...(nextExpectedId !== undefined ? { expectedActiveVersionId: nextExpectedId } : {}),
            source: 'manual',
            note: EDIT_SAVE_NOTE,
          });
        let saved: Awaited<ReturnType<typeof saveVersion>>;
        try {
          saved = await saveVersion(baseId, expectedId);
        } catch (cause) {
          // 并发冲突：远端已更新生效行。以最新生效行为基线重新封存本地修改。
          if (!isConflictError(cause)) throw cause;
          const latest = await refreshLatestActive();
          if (!latest) throw cause;
          saved = await saveVersion(latest.baseId, latest.expectedId);
        }
        if (!sameSession || genAtCall !== generationRef.current) {
          return (saved.kind ?? 'version') === 'version' ? saved : null;
        }
        retryAttemptRef.current = 0;
        const savedFp = saved.fingerprint ?? computeFingerprint(saved.trip).fingerprint;
        persistedTripRef.current = saved.trip;
        persistedIdRef.current = saved.id;
        persistedKindRef.current = saved.kind ?? 'version';
        persistedFingerprintRef.current = savedFp;
        baselineIdRef.current =
          (saved.kind ?? 'version') === 'snapshot'
            ? (saved.derived_from_version_id ?? null)
            : saved.id;
        activeIdRef.current = saved.id;
        const currentFp = workingFingerprintRef.current;
        const sealedCurrent = currentFp === savedFp;
        if (sealedCurrent) {
          workingTripRef.current = saved.trip;
          workingFingerprintRef.current = savedFp;
          undoStackRef.current = [];
          redoStackRef.current = [];
          setData(saved.data);
          setDirty(false);
          setCanUndo(false);
          setCanRedo(false);
        } else {
          setDirty(true);
          scheduleWindow();
        }
        if ((saved.kind ?? 'version') !== 'version') {
          onSnapshotSavedRef.current?.(saved);
          return null;
        }
        if (sealedCurrent) {
          setLastCommittedVersionId(saved.id);
          setLastSaved(saved);
          onSavedRef.current?.(saved);
        }
        return saved;
      } catch (cause) {
        if (genAtCall === generationRef.current) {
          clearRetryTimer();
          failedActionRef.current = 'seal';
          setCanRetry(true);
          setError(EDIT_SAVE_ERROR);
          onErrorRef.current?.(cause instanceof Error ? cause : new Error(String(cause)));
        }
        throw cause;
      }
    });
  }, [clearRetryTimer, clearTimer, computeFingerprint, enqueue, planId, refreshLatestActive, scheduleWindow, services]);

  const undo = useCallback((): void => {
    if (!enabled) return;
    clearRetryTimer();
    retryAttemptRef.current = 0;
    const previous = undoStackRef.current.pop();
    const current = workingTripRef.current;
    if (!previous || !current) return;
    redoStackRef.current.push(current);
    const next = computeFingerprint(previous);
    failedActionRef.current = null;
    setCanRetry(false);
    setError('');
    setLastCommittedVersionId(null);
    setLastSaved(null);
    const isDirty = commitWorking(previous, next.fingerprint, next.view);
    if (isDirty) scheduleWindow();
    else {
      clearTimer();
      clearRetryTimer();
    }
  }, [clearRetryTimer, clearTimer, commitWorking, computeFingerprint, enabled, scheduleWindow]);

  const redo = useCallback((): void => {
    if (!enabled) return;
    clearRetryTimer();
    retryAttemptRef.current = 0;
    const nextTrip = redoStackRef.current.pop();
    const current = workingTripRef.current;
    if (!nextTrip || !current) return;
    undoStackRef.current.push(current);
    const next = computeFingerprint(nextTrip);
    failedActionRef.current = null;
    setCanRetry(false);
    setError('');
    setLastCommittedVersionId(null);
    setLastSaved(null);
    const isDirty = commitWorking(nextTrip, next.fingerprint, next.view);
    if (isDirty) scheduleWindow();
    else {
      clearTimer();
      clearRetryTimer();
    }
  }, [clearRetryTimer, clearTimer, commitWorking, computeFingerprint, enabled, scheduleWindow]);

  const retry = useCallback(async (): Promise<void> => {
    if (!enabled) return;
    const action = failedActionRef.current;
    failedActionRef.current = null;
    clearRetryTimer();
    retryAttemptRef.current = 0;
    setCanRetry(false);
    if (action === 'seal') {
      try {
        await seal();
      } catch {
        // 错误已由 seal 写入状态，界面保持编辑态等待重试。
      }
      return;
    }
    await runSnapshot();
  }, [enabled, runSnapshot, seal]);

  const clearError = useCallback((): void => setError(''), []);

  // 卸载时清掉定时器（宿主会在卸载前自己 `flush`）。
  useEffect(
    () => () => {
      clearTimer();
      clearRetryTimer();
    },
    [clearRetryTimer, clearTimer],
  );

  // 网络恢复 / 回到前台时，若有失败的自动暂存则立即重试（不打断手动重试流程）。
  useEffect(() => {
    if (!enabled) return undefined;
    const retryFailedSnapshot = (): void => {
      if (failedActionRef.current !== 'snapshot') return;
      if (workingFingerprintRef.current === persistedFingerprintRef.current) return;
      retryAttemptRef.current = 0;
      clearRetryTimer();
      void runSnapshotRef.current();
    };
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') retryFailedSnapshot();
    };
    window.addEventListener('online', retryFailedSnapshot);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('online', retryFailedSnapshot);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [clearRetryTimer, enabled]);

  // 外部切换查看的行（历史版本 / 选择其他快照或版本）：
  // - 本地没有未保存修改：缓冲区与撤销栈作废，开始新会话；
  // - 本地有未保存修改（如其他设备已更新、自动刷新拉到新生效行）：保留本地工作副本与撤销栈，
  //   只把新行记为远端基线，随后自动暂存会以最新生效行为基线保存本地修改。
  const versionId = version?.id ?? null;
  const lastSeenVersionRef = useRef<string | null>(versionId);
  useEffect(() => {
    if (versionId === lastSeenVersionRef.current) return;
    lastSeenVersionRef.current = versionId;
    const own = versionId !== null && versionId === persistedIdRef.current;
    if (own) return;
    generationRef.current += 1;
    clearRetryTimer();
    retryAttemptRef.current = 0;
    const current = versionRef.current;
    const trip = current?.trip ?? null;
    const view = current?.data ?? null;
    const fp = current?.fingerprint ?? (trip && view ? fingerprintTripData(view) : null);
    // 仅当新行就是当前生效行（自动刷新跟随生效行）时保留本地修改；
    // 用户主动切到历史版本仍按「切换查看版本」丢弃本地缓冲。
    const activeOption = options.activeVersionId;
    const followsActive =
      activeOption === undefined || activeOption === null || activeOption === versionId;
    const hasLocalChanges =
      enabled &&
      followsActive &&
      workingTripRef.current !== null &&
      workingFingerprintRef.current !== persistedFingerprintRef.current;
    persistedTripRef.current = trip;
    persistedIdRef.current = versionId;
    persistedKindRef.current = current?.kind ?? 'version';
    persistedFingerprintRef.current = fp;
    baselineIdRef.current = current
      ? current.kind === 'snapshot'
        ? (current.derived_from_version_id ?? null)
        : current.id
      : null;
    failedActionRef.current = null;
    setCanRetry(false);
    setError('');
    setLastCommittedVersionId(null);
    setLastSaved(null);
    if (hasLocalChanges) {
      setDirty(true);
      scheduleWindow();
      return;
    }
    clearTimer();
    workingTripRef.current = trip;
    workingFingerprintRef.current = fp;
    undoStackRef.current = [];
    redoStackRef.current = [];
    setData(view);
    setDirty(false);
    setCanUndo(false);
    setCanRedo(false);
  }, [clearRetryTimer, clearTimer, enabled, scheduleWindow, versionId]);

  // 父级生效指针更新（含本次自动暂存后的刷新）同步到并发校验基准。
  const activeVersionIdOption = options.activeVersionId;
  useEffect(() => {
    if (activeVersionIdOption !== undefined) activeIdRef.current = activeVersionIdOption;
  }, [activeVersionIdOption]);

  const pending = dirty ? data : null;

  return {
    data,
    pending,
    dirty,
    saving,
    lastCommittedVersionId,
    lastSaved,
    canUndo,
    canRedo,
    error,
    apply,
    flush,
    seal,
    undo,
    redo,
    retry,
    canRetry,
    clearError,
  };
}

export default useItineraryEditing;
