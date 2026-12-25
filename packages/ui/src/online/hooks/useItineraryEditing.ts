/**
 * 行程就地编辑缓冲（**立即生效 + 短防抖自动保存快照**）。
 * ---------------------------------------------------------------
 * 当前行程是一份可直接编辑的活文档：
 * - 每次提交（文字 / 拖拽 / 添加地点 / 详情栏字段）都**立即**改写本地工作副本并重算渲染视图；
 * - 改动后按短防抖（缺省 350ms）合并为一次快照保存（`mode: 'snapshot'`，不占版本号、不生成编号版本）；
 * - 保存状态只有四种：`idle`（与已保存内容一致）/ `saving`（有改动待保存或正在保存）/
 *   `saved`（最近一次保存成功）/ `error`（保存失败，本地修改保留，可重试）；
 * - 撤销 / 重做只操作本地会话栈，并把结果重新排队保存；
 * - 并发冲突（409 / CONFLICT）不静默覆盖远端：拉取最新生效行作为对照，保留本地工作副本，
 *   进入显式冲突态（不自动重试、不自动保存），等用户选择「使用最新版本」或「保留我的修改」；
 * - 切版本 / 卸载前把待保存修改按旧基准落库（flush）。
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
import { useContextAppServices, type OnlineServices } from '../services.js';

/** 自动保存防抖窗口缺省值（毫秒）：期间的新改动合并为一次快照保存。 */
export const AUTOSAVE_DEBOUNCE_MS = 350;

/** 保存失败（非冲突）时的界面文案；界面在其后追加「· 重试」。 */
export const EDIT_SNAPSHOT_ERROR = '保存失败';

/** 把底层错误整理成可展示的保存失败原因，不丢失服务端/网络给出的说明。 */
function snapshotErrorMessage(cause: unknown): string {
  const detail = cause instanceof Error ? cause.message.trim() : typeof cause === 'string' ? cause.trim() : '';
  return detail === '' ? `${EDIT_SNAPSHOT_ERROR}，请检查网络后重试` : `${EDIT_SNAPSHOT_ERROR}：${detail}`;
}

/** 并发冲突时的界面文案：本地修改保留，由用户选择使用最新版本或保留本地。 */
export const EDIT_CONFLICT_ERROR = '内容已在其他设备更新。请选择使用最新版本，或保留我的修改';

/** 非冲突保存失败后的自动退避重试间隔（毫秒）。 */
export const EDIT_SNAPSHOT_RETRY_DELAYS_MS = [2000, 5000, 15000] as const;

/** 保存状态。 */
export type SaveStatus = 'idle' | 'saving' | 'saved' | 'error';

/** 判断服务端错误是否为并发冲突（其他设备已更新生效行）。 */
function isConflictError(cause: unknown): boolean {
  if (!cause || typeof cause !== 'object') return false;
  const err = cause as { code?: unknown; status?: unknown; statusCode?: unknown; message?: unknown };
  // 只认明确的冲突错误码或并发提示，避免把 409 的其他业务错误误当成并发冲突。
  if (err.code === 'CONFLICT') return true;
  const message = typeof err.message === 'string' ? err.message : '';
  return message.includes('已被其他修改更新') || message.includes('生效行程版本已变化');
}

/** 行程编辑的显式冲突信息：remote 为拉取到的最新生效行（没有生效行时为 null）。 */
export interface ItineraryEditConflict {
  /** 远端最新生效行；界面用于对照展示。 */
  remote: ItineraryVersionDetail | null;
  /** 冲突提示文案。 */
  message: string;
}

/** 可注入的计时器（测试用假实现精确控制防抖窗口）。 */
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
  /** 是否拥有编辑能力（`itinerary:write` 且不是查看历史版本）。为 `false` 时一切 `apply` 为 no-op。 */
  enabled: boolean;
  /** 自动保存防抖窗口（毫秒，缺省 350）。 */
  debounceMs?: number;
  /** 兼容旧参数名：等价于 `debounceMs`。 */
  mergeWindowMs?: number;
  /** 可注入计时器（缺省用全局 `setTimeout`）。 */
  timers?: EditTimers;
  /** 快照保存成功回调（页面据此刷新当前内容 / 视图）。 */
  onSnapshotSaved?: (version: ItineraryVersionDetail) => void;
  /** 保存失败回调。 */
  onError?: (error: Error) => void;
}

/** 一次编辑提交函数：接收当前行程，返回新行程（或语义操作）。 */
export type TripMutator = (trip: Trip) => Trip | TripOp | TripOp[];

/** 编辑缓冲 hook 返回值。 */
export interface ItineraryEditing {
  /** 当前工作副本（作者态）；未加载时为 null。 */
  trip: Trip | null;
  /** 界面应当渲染的只读视图（工作副本编译结果）。 */
  data: TripData | null;
  /** 与已保存内容不一致时的视图（否则 null）。 */
  pending: TripData | null;
  /** 是否有尚未保存成功的本地改动。 */
  dirty: boolean;
  /** 是否有保存在途。 */
  saving: boolean;
  /** 保存状态：idle / saving / saved / error。 */
  status: SaveStatus;
  /** 错误文案（空串 = 无错误）。 */
  error: string;
  /** 是否还有可重试的失败保存。 */
  canRetry: boolean;
  /** 本地撤销栈是否可用。 */
  canUndo: boolean;
  /** 本地重做栈是否可用。 */
  canRedo: boolean;
  /** 最近一次成功保存的快照详情。 */
  lastSaved: ItineraryVersionDetail | null;
  /**
   * 提交一处改动：只在**提交点**（回车 / 失焦 / 拖拽落位 / 点选枚举 / 弹层确认）调用。
   *
   * `mutate` 接收当前工作副本，返回新行程或语义操作；抛错时本函数原样抛出
   * （界面层据此还原 DOM），不会写入工作副本。写入后立即生效并排队自动保存。
   */
  apply: (mutate: TripMutator) => void;
  /** 立即把待保存改动落库（切版本 / 卸载前调用）。 */
  flush: () => Promise<void>;
  /** 离开前 flush 并按最新 ref 确认已无未保存修改/冲突（守卫用）。 */
  flushForLeave: () => Promise<boolean>;
  /** 撤销本地一步改动并重新排队保存。 */
  undo: () => void;
  /** 重做本地一步撤销并重新排队保存。 */
  redo: () => void;
  /** 重试上次失败的保存。 */
  retry: () => Promise<void>;
  /** 清掉错误提示。 */
  clearError: () => void;
  /** 当前是否处于显式并发冲突态；非冲突时为 null。 */
  conflict: ItineraryEditConflict | null;
  /** 显式解决冲突：采用远端最新生效行，丢弃本地未保存修改。 */
  useRemote: () => void;
  /** 显式解决冲突：以最新生效行为基线，把本地修改重新保存为快照。 */
  keepLocal: () => Promise<void>;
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

/** 把 mutator 的返回值（整份行程 / 单个操作 / 操作数组）归一为下一次行程。 */
function nextTripFrom(trip: Trip, produced: Trip | TripOp | TripOp[]): Trip {
  if (Array.isArray(produced)) return applyTripOps(trip, produced);
  if (produced && typeof produced === 'object' && 'op' in produced) {
    return applyTripOps(trip, [produced]);
  }
  return produced as Trip;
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
    debounceMs = options.debounceMs ?? options.mergeWindowMs ?? AUTOSAVE_DEBOUNCE_MS,
    timers = DEFAULT_TIMERS,
  } = options;

  const versionRef = useRef<ItineraryVersionDetail | null>(version);
  versionRef.current = version;
  const planRef = useRef(plan);
  planRef.current = plan;
  const timersRef = useRef<EditTimers>(timers);
  timersRef.current = timers;
  const onSnapshotSavedRef = useRef(options.onSnapshotSaved);
  onSnapshotSavedRef.current = options.onSnapshotSaved;
  const onErrorRef = useRef(options.onError);
  onErrorRef.current = options.onError;

  const initialTrip = version?.trip ?? null;
  const initialView = version?.data ?? null;
  const initialFingerprint =
    version?.fingerprint ?? (initialTrip && initialView ? fingerprintTripData(initialView) : null);

  /** 本地工作副本（界面渲染来源）。 */
  const workingTripRef = useRef<Trip | null>(initialTrip);
  const workingFingerprintRef = useRef<string | null>(initialFingerprint);
  /** 最近一次服务端确认的生效行（编号版本或快照）。 */
  const persistedIdRef = useRef<string | null>(version?.id ?? null);
  const persistedFingerprintRef = useRef<string | null>(initialFingerprint);
  /** 服务端当前生效行 id（并发校验 expectedActiveVersionId）。 */
  const activeIdRef = useRef<string | null>(
    options.activeVersionId !== undefined ? options.activeVersionId : (version?.id ?? null),
  );
  const undoStackRef = useRef<Trip[]>([]);
  const redoStackRef = useRef<Trip[]>([]);
  const timerRef = useRef<unknown>(null);
  const retryTimerRef = useRef<unknown>(null);
  const retryAttemptRef = useRef(0);
  /** 保存失败后是否有待重试的修改。 */
  const failedRef = useRef(false);
  /** 上次失败是否为并发冲突（冲突不自动重试，由用户显式重试）。 */
  const conflictRef = useRef(false);
  /** 会话代数：外部切换版本后递增，旧会话的在途保存不再回写新会话状态。 */
  const generationRef = useRef(0);
  /** 串行队列：多次保存按顺序执行，避免生效指针交错。 */
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const inFlightRef = useRef(0);
  const aliveRef = useRef(true);

  const [data, setData] = useState<TripData | null>(initialView);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedOnce, setSavedOnce] = useState(false);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  const [lastSaved, setLastSaved] = useState<ItineraryVersionDetail | null>(null);
  const [error, setError] = useState('');
  const [canRetry, setCanRetry] = useState(false);
  const [conflict, setConflict] = useState<ItineraryEditConflict | null>(null);
  /** 冲突对照用的远端最新生效行（不直接覆盖工作副本）。 */
  const conflictRemoteRef = useRef<ItineraryVersionDetail | null>(null);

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

  const scheduleRetry = useCallback((): void => {
    clearRetryTimer();
    const index = Math.min(retryAttemptRef.current, EDIT_SNAPSHOT_RETRY_DELAYS_MS.length - 1);
    retryAttemptRef.current += 1;
    retryTimerRef.current = timersRef.current.setTimeout(() => {
      retryTimerRef.current = null;
      void runSnapshotRef.current();
    }, EDIT_SNAPSHOT_RETRY_DELAYS_MS[index] ?? 2000);
  }, [clearRetryTimer]);

  const computeFingerprint = useCallback((trip: Trip): { view: TripData; fingerprint: string } => {
    const view = compileWorkingView(trip, planRef.current, versionRef.current?.data ?? null);
    return { view, fingerprint: fingerprintTripData(view) };
  }, []);

  /** 拉取服务端最新生效行（只读，不改本地状态）；用于冲突时提供远端对照。 */
  const fetchLatestActive = useCallback(async (): Promise<{
    detail: ItineraryVersionDetail;
    activeId: string;
  } | null> => {
    if (typeof services.itinerary.getItineraryBundle !== 'function') return null;
    try {
      const bundle = await services.itinerary.getItineraryBundle(planId);
      const detail = bundle.activeDetail;
      if (!detail) return null;
      return { detail, activeId: bundle.active?.id ?? detail.id };
    } catch {
      return null;
    }
  }, [planId, services]);

  /**
   * 进入显式冲突态：保留本地工作副本，把远端最新生效行记为新的保存基线（不自动重放）。
   * 用户后续选择「保留我的修改」时，才以该最新基线重新提交；选择「使用最新版本」则丢弃本地改动。
   */
  const enterConflict = useCallback(
    (cause: unknown, remote: ItineraryVersionDetail | null, remoteActiveId: string | null): void => {
      clearTimer();
      clearRetryTimer();
      retryAttemptRef.current = 0;
      conflictRemoteRef.current = remote;
      if (remote) {
        const fp = remote.fingerprint ?? computeFingerprint(remote.trip).fingerprint;
        persistedIdRef.current = remote.id;
        persistedFingerprintRef.current = fp;
        activeIdRef.current = remoteActiveId ?? remote.id;
      } else {
        persistedIdRef.current = null;
        persistedFingerprintRef.current = null;
        activeIdRef.current = remoteActiveId;
      }
      failedRef.current = true;
      conflictRef.current = true;
      setCanRetry(false);
      setConflict({ remote, message: EDIT_CONFLICT_ERROR });
      setError(EDIT_CONFLICT_ERROR);
      onErrorRef.current?.(cause instanceof Error ? cause : new Error(EDIT_CONFLICT_ERROR));
    },
    [clearRetryTimer, clearTimer, computeFingerprint],
  );

  const enqueue = useCallback(<T,>(work: () => Promise<T>): Promise<T> => {
    const run = queueRef.current.then(async () => {
      inFlightRef.current += 1;
      if (aliveRef.current) setSaving(true);
      try {
        return await work();
      } finally {
        inFlightRef.current -= 1;
        if (inFlightRef.current === 0 && aliveRef.current) setSaving(false);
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
  const scheduleSave = useCallback((): void => {
    clearTimer();
    timerRef.current = timersRef.current.setTimeout(() => {
      timerRef.current = null;
      void runSnapshotRef.current();
    }, debounceMs);
  }, [clearTimer, debounceMs]);

  /**
   * 把当前工作副本保存为快照。串行执行；失败只记录错误并保留本地修改，不抛给界面。
   */
  const runSnapshot = useCallback(async (): Promise<void> => {
    clearTimer();
    if (conflictRef.current) return;
    const tripAtCall = workingTripRef.current;
    if (!tripAtCall) return;
    const genAtCall = generationRef.current;
    const fallbackBaseId = persistedIdRef.current;
    const fallbackExpectedId = activeIdRef.current;
    const { fingerprint: fpAtCall } = computeFingerprint(tripAtCall);
    if (fpAtCall === persistedFingerprintRef.current) {
      if (workingFingerprintRef.current === persistedFingerprintRef.current) setDirty(false);
      return;
    }

    await enqueue(async () => {
      const gen = genAtCall;
      const sameSession = gen === generationRef.current;
      const baseId = sameSession ? persistedIdRef.current : fallbackBaseId;
      const expectedId = sameSession ? activeIdRef.current : fallbackExpectedId;
      const trip = sameSession ? workingTripRef.current : tripAtCall;
      if (!trip) return;
      const { fingerprint, view } = computeFingerprint(trip);
      if (fingerprint === persistedFingerprintRef.current) {
        if (sameSession && workingFingerprintRef.current === persistedFingerprintRef.current) {
          setDirty(false);
        }
        return;
      }

      try {
        const saveSnapshot = (nextBaseId: string | null, nextExpectedId: string | null) =>
          services.itinerary.saveItineraryVersion({
            planId,
            trip,
            ...(nextBaseId !== null ? { baseVersionId: nextBaseId } : {}),
            expectedActiveVersionId: nextExpectedId,
            source: 'manual',
            mode: 'snapshot',
          });
        let saved: ItineraryVersionDetail;
        try {
          saved = await saveSnapshot(baseId, expectedId);
        } catch (cause) {
          // 并发冲突：不静默覆盖远端、也不自动重放。拉取最新生效行作为对照，保留本地修改等待用户选择。
          if (!isConflictError(cause)) throw cause;
          if (!aliveRef.current || gen !== generationRef.current) return;
          const latest = await fetchLatestActive();
          if (!aliveRef.current || gen !== generationRef.current) return;
          enterConflict(cause, latest?.detail ?? null, latest?.activeId ?? null);
          return;
        }
        if (!aliveRef.current) return;
        // 旧会话（已切到别的版本 / 历史行）的保存已落库，但不再回写新会话的状态与回调。
        if (gen !== generationRef.current) return;
        clearRetryTimer();
        retryAttemptRef.current = 0;
        failedRef.current = false;
        conflictRef.current = false;
        conflictRemoteRef.current = null;
        setConflict(null);
        const savedFp = saved.fingerprint ?? computeFingerprint(saved.trip).fingerprint;
        persistedIdRef.current = saved.id;
        persistedFingerprintRef.current = savedFp;
        activeIdRef.current = saved.id;
        setCanRetry(false);
        setError('');
        setLastSaved(saved);
        const currentFp = workingFingerprintRef.current;
        const stillDirty = currentFp !== savedFp;
        if (!stillDirty) {
          clearTimer();
          // 用服务端规范化后的结果校准本地工作副本；撤销栈保留（会话内仍可撤销）。
          workingTripRef.current = saved.trip ?? trip;
          workingFingerprintRef.current = savedFp;
          setData(saved.data ?? view);
          setDirty(false);
          setSavedOnce(true);
        } else {
          setDirty(true);
          scheduleSave();
        }
        onSnapshotSavedRef.current?.(saved);
      } catch (cause) {
        if (!aliveRef.current || gen !== generationRef.current) return;
        failedRef.current = true;
        conflictRef.current = false;
        setCanRetry(true);
        setError(snapshotErrorMessage(cause));
        onErrorRef.current?.(cause instanceof Error ? cause : new Error(String(cause)));
        if (
          aliveRef.current &&
          gen === generationRef.current &&
          retryAttemptRef.current < EDIT_SNAPSHOT_RETRY_DELAYS_MS.length
        ) {
          scheduleRetry();
        }
      }
    });
  }, [clearRetryTimer, clearTimer, computeFingerprint, enqueue, enterConflict, fetchLatestActive, planId, scheduleRetry, scheduleSave, services]);

  runSnapshotRef.current = runSnapshot;

  /** 提交一处改动（只在提交点调用）：立即生效并排队自动保存。 */
  const apply = useCallback(
    (mutate: TripMutator): void => {
      if (!enabled) return;
      const current = versionRef.current;
      const baseTrip = workingTripRef.current ?? current?.trip ?? null;
      if (!baseTrip) return;
      // `mutate` 抛错时直接向上抛（界面层据此还原 DOM），不写入工作副本。
      const produced = mutate(baseTrip);
      const nextTrip = nextTripFrom(baseTrip, produced);
      if (nextTrip === baseTrip) return;
      const previous = computeFingerprint(baseTrip);
      const next = computeFingerprint(nextTrip);
      if (next.fingerprint === previous.fingerprint) return;
      undoStackRef.current.push(baseTrip);
      redoStackRef.current = [];
      clearRetryTimer();
      retryAttemptRef.current = 0;
      setLastSaved(null);
      // 冲突态下继续编辑只更新本地工作副本，不自动保存、不静默清除冲突。
      const inConflict = conflictRef.current;
      if (!inConflict) {
        failedRef.current = false;
        conflictRef.current = false;
        setCanRetry(false);
        setError('');
      }
      const isDirty = commitWorking(nextTrip, next.fingerprint, next.view);
      if (isDirty && !inConflict) scheduleSave();
      else clearTimer();
    },
    [clearRetryTimer, clearTimer, commitWorking, computeFingerprint, enabled, scheduleSave],
  );

  /** 立即保存（切版本 / 卸载前调用）。冲突态不自动提交，需用户显式选择。 */
  const flush = useCallback(async (): Promise<void> => {
    if (!enabled) return;
    if (conflictRef.current) return;
    clearTimer();
    const trip = workingTripRef.current;
    if (!trip) return;
    const fp = workingFingerprintRef.current ?? computeFingerprint(trip).fingerprint;
    if (fp === persistedFingerprintRef.current) return;
    await runSnapshotRef.current();
  }, [clearTimer, computeFingerprint, enabled]);

  const flushForLeave = useCallback(async (): Promise<boolean> => {
    if (!enabled) return true;
    if (conflictRef.current) return false;
    await flush();
    if (conflictRef.current) return false;
    return workingFingerprintRef.current === persistedFingerprintRef.current;
  }, [flush, enabled]);

  const undo = useCallback((): void => {
    if (!enabled) return;
    const previous = undoStackRef.current.pop();
    const current = workingTripRef.current;
    if (!previous || !current) return;
    redoStackRef.current.push(current);
    const next = computeFingerprint(previous);
    clearRetryTimer();
    retryAttemptRef.current = 0;
    setLastSaved(null);
    const inConflict = conflictRef.current;
    if (!inConflict) {
      failedRef.current = false;
      conflictRef.current = false;
      setCanRetry(false);
      setError('');
    }
    const isDirty = commitWorking(previous, next.fingerprint, next.view);
    if (isDirty && !inConflict) scheduleSave();
    else clearTimer();
  }, [clearRetryTimer, clearTimer, commitWorking, computeFingerprint, enabled, scheduleSave]);

  const redo = useCallback((): void => {
    if (!enabled) return;
    const nextTrip = redoStackRef.current.pop();
    const current = workingTripRef.current;
    if (!nextTrip || !current) return;
    undoStackRef.current.push(current);
    const next = computeFingerprint(nextTrip);
    clearRetryTimer();
    retryAttemptRef.current = 0;
    setLastSaved(null);
    const inConflict = conflictRef.current;
    if (!inConflict) {
      failedRef.current = false;
      conflictRef.current = false;
      setCanRetry(false);
      setError('');
    }
    const isDirty = commitWorking(nextTrip, next.fingerprint, next.view);
    if (isDirty && !inConflict) scheduleSave();
    else clearTimer();
  }, [clearRetryTimer, clearTimer, commitWorking, computeFingerprint, enabled, scheduleSave]);

  const retry = useCallback(async (): Promise<void> => {
    if (!enabled) return;
    // 冲突态必须走 keepLocal/useRemote 显式解决，普通「重试」不能自动覆盖远端。
    if (conflictRef.current) return;
    clearRetryTimer();
    retryAttemptRef.current = 0;
    failedRef.current = false;
    setCanRetry(false);
    setError('');
    await runSnapshotRef.current();
  }, [clearRetryTimer, enabled]);

  const clearError = useCallback((): void => {
    // 冲突提示承载解决动作，不能只清文案（否则后续编辑会在旧基线上自动保存）。
    if (conflictRef.current) return;
    setError('');
  }, []);

  /** 显式采用远端最新生效行：丢弃本地工作副本，恢复到远端内容。 */
  const useRemote = useCallback((): void => {
    const remote = conflictRemoteRef.current;
    conflictRemoteRef.current = null;
    conflictRef.current = false;
    failedRef.current = false;
    clearTimer();
    clearRetryTimer();
    retryAttemptRef.current = 0;
    setConflict(null);
    setCanRetry(false);
    setError('');
    setLastSaved(null);
    generationRef.current += 1;
    undoStackRef.current = [];
    redoStackRef.current = [];
    setCanUndo(false);
    setCanRedo(false);
    if (!remote) {
      setDirty(false);
      setSavedOnce(false);
      return;
    }
    const fp = remote.fingerprint ?? computeFingerprint(remote.trip).fingerprint;
    persistedIdRef.current = remote.id;
    persistedFingerprintRef.current = fp;
    activeIdRef.current = remote.id;
    workingTripRef.current = remote.trip;
    workingFingerprintRef.current = fp;
    setData(remote.data ?? computeFingerprint(remote.trip).view);
    setDirty(false);
    setSavedOnce(true);
    setLastSaved(remote);
    onSnapshotSavedRef.current?.(remote);
  }, [clearRetryTimer, clearTimer, computeFingerprint]);

  /** 显式保留本地修改：清除冲突态，以刚拉取的最新生效行为基线重新保存。 */
  const keepLocal = useCallback(async (): Promise<void> => {
    if (!enabled || !conflictRef.current) return;
    conflictRef.current = false;
    failedRef.current = false;
    clearTimer();
    clearRetryTimer();
    retryAttemptRef.current = 0;
    setConflict(null);
    setCanRetry(false);
    setError('');
    await runSnapshotRef.current();
  }, [clearRetryTimer, clearTimer, enabled]);

  // 卸载：待保存的修改仍按当前基准落库（不丢最后一次编辑），随后清掉定时器。
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      clearRetryTimer();
      // 冲突态的本地副本必须由用户显式选择，不能借卸载/定时器自动提交覆盖远端。
      if (conflictRef.current) return;
      if (timerRef.current !== null) {
        clearTimer();
        void runSnapshotRef.current();
      } else if (
        failedRef.current &&
        workingFingerprintRef.current !== persistedFingerprintRef.current
      ) {
        // 离开页面前对失败未同步的本机修改做一次尽力而为的保存，避免无提示丢失。
        void runSnapshotRef.current();
      }
    };
  }, [clearRetryTimer, clearTimer]);

  // 网络恢复 / 回到前台时，若有待重试的保存则立即重试（不打断用户操作）。
  useEffect(() => {
    if (!enabled) return undefined;
    const retryFailed = (): void => {
      if (!failedRef.current || conflictRef.current) return;
      if (workingFingerprintRef.current === persistedFingerprintRef.current) return;
      if (error === '') return;
      clearRetryTimer();
      retryAttemptRef.current = 0;
      void runSnapshotRef.current();
    };
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') retryFailed();
    };
    window.addEventListener('online', retryFailed);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('online', retryFailed);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [clearRetryTimer, enabled, error]);

  // 外部切换查看的行（历史版本 / 选择其他快照或版本）：
  // - 本地没有未保存修改：缓冲区与撤销栈作废，开始新会话；
  // - 本地有未保存修改且要离开当前生效行（如切到历史版本）：先按旧基准保存，再开始新会话；
  // - 本地有未保存修改且远端生效行已被其他设备更新（自动刷新到新行）：不自动覆盖，
  //   保留本地工作副本与撤销栈，进入显式冲突态，由用户选择使用最新版本或保留本地修改。
  const versionId = version?.id ?? null;
  const lastSeenVersionRef = useRef<string | null>(versionId);
  useEffect(() => {
    if (versionId === lastSeenVersionRef.current) return;
    lastSeenVersionRef.current = versionId;
    const own = versionId !== null && versionId === persistedIdRef.current;
    if (own) return;
    // 已在冲突态：忽略后续自动刷新，避免把用户的冲突副本重置掉。
    if (conflictRef.current) return;
    const current = versionRef.current;
    const trip = current?.trip ?? null;
    const view = current?.data ?? null;
    const fp = current?.fingerprint ?? (trip && view ? fingerprintTripData(view) : null);
    const activeOption = options.activeVersionId;
    const followsActive =
      activeOption === undefined || (activeOption !== null && activeOption === versionId);
    const localDirty =
      workingTripRef.current !== null &&
      workingFingerprintRef.current !== persistedFingerprintRef.current;
    const hasLocalChanges = localDirty && followsActive && versionId !== null;
    if (hasLocalChanges) {
      generationRef.current += 1;
      failedRef.current = false;
      conflictRef.current = false;
      setCanRetry(false);
      setError('');
      setLastSaved(null);
      setDirty(true);
      enterConflict(new Error(EDIT_CONFLICT_ERROR), current, versionId);
      return;
    }
    // 离开当前会话去看别的行（历史版本）：先把未保存修改按旧基准保存（runSnapshot 同步捕获旧基准）。
    if (localDirty && !followsActive) {
      void runSnapshotRef.current();
    }
    generationRef.current += 1;
    persistedIdRef.current = versionId;
    persistedFingerprintRef.current = fp;
    failedRef.current = false;
    conflictRef.current = false;
    conflictRemoteRef.current = null;
    setConflict(null);
    setCanRetry(false);
    setError('');
    setLastSaved(null);
    clearTimer();
    workingTripRef.current = trip;
    workingFingerprintRef.current = fp;
    undoStackRef.current = [];
    redoStackRef.current = [];
    setData(view);
    setDirty(false);
    setSavedOnce(false);
    setCanUndo(false);
    setCanRedo(false);
  }, [clearTimer, enterConflict, options.activeVersionId, versionId]);

  // 父级生效指针更新（含本次保存后的刷新）同步到并发校验基准；冲突态以拉取到的最新生效行为准。
  const activeVersionIdOption = options.activeVersionId;
  useEffect(() => {
    if (activeVersionIdOption !== undefined && !conflictRef.current) {
      activeIdRef.current = activeVersionIdOption;
    }
  }, [activeVersionIdOption]);

  const status: SaveStatus =
    error !== '' ? 'error' : saving || dirty ? 'saving' : savedOnce ? 'saved' : 'idle';
  const pending = dirty ? data : null;
  const trip = workingTripRef.current;

  return {
    trip,
    data,
    pending,
    dirty,
    saving,
    status,
    error,
    canRetry,
    canUndo,
    canRedo,
    lastSaved,
    apply,
    flush,
    flushForLeave,
    undo,
    redo,
    retry,
    clearError,
    conflict,
    useRemote,
    keepLocal,
  };
}

export default useItineraryEditing;
