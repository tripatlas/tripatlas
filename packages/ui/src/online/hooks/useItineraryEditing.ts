/**
 * 行程就地编辑缓冲（**本地工作副本 + 显式保存**）。
 * ---------------------------------------------------------------
 * 当前行程是一份可直接编辑的活文档，但改动不再自动落库：
 * - 每次提交（文字 / 拖拽 / 添加地点 / 详情栏字段）只改写本地工作副本并立即重算渲染视图；
 * - 只有用户点击「保存」时，才把当前工作副本保存为一次快照（`mode: 'snapshot'`，不占版本号）；
 * - 保存状态：`idle`（无改动）/ `editing`（有未保存改动）/ `saving`（正在保存）/
 *   `saved`（最近一次保存成功且无新改动）/ `error`（保存失败，本地修改保留，可重试）；
 * - 撤销 / 重做只操作本地会话栈，不触发保存；
 * - 「取消 / 放弃」调用 `discard()` 丢弃本地工作副本，回到最近一次已保存内容；
 * - 并发冲突（409 / CONFLICT）不静默覆盖远端：拉取最新生效行作为对照，保留本地工作副本，
 *   进入显式冲突态，等用户选择「使用最新版本」或「保留我的修改」后再处理；
 * - 外部切换 / 刷新到其他行时，若本地有未保存修改，不自动保存也不静默丢弃，进入显式冲突态；
 * - 卸载 / 切后台都不自动保存，未保存修改的离开确认由页面的离开守卫负责。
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

/** 保存失败（非冲突）时的界面文案；界面在其后追加「· 重试」。 */
export const EDIT_SNAPSHOT_ERROR = '保存失败';

/** 把底层错误整理成可展示的保存失败原因，不丢失服务端/网络给出的说明。 */
function snapshotErrorMessage(cause: unknown): string {
  const detail = cause instanceof Error ? cause.message.trim() : typeof cause === 'string' ? cause.trim() : '';
  return detail === '' ? `${EDIT_SNAPSHOT_ERROR}，请检查网络后重试` : `${EDIT_SNAPSHOT_ERROR}：${detail}`;
}

/** 并发冲突时的界面文案：本地修改保留，由用户选择使用最新版本或保留本地。 */
export const EDIT_CONFLICT_ERROR = '内容已在其他设备更新。请选择使用最新版本，或保留我的修改';

/** 保存状态。 */
export type SaveStatus = 'idle' | 'editing' | 'saving' | 'saved' | 'error';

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
  /** 保存状态：idle / editing / saving / saved / error。 */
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
   * （界面层据此还原 DOM），不会写入工作副本。写入后立即生效，但**不会自动保存**。
   */
  apply: (mutate: TripMutator) => void;
  /** 显式保存当前工作副本；返回是否已全部保存成功（失败或冲突返回 false）。 */
  save: () => Promise<boolean>;
  /**
   * 坐标自动保存：在最近一次已保存内容上只落库本次坐标改动，返回 null 表示成功、否则为错误文案。
   * 若工作副本里还有其它未保存字段，只把坐标改动同步到工作副本，其它字段继续保持未保存。
   */
  saveCoordinates: (mutate: TripMutator) => Promise<string | null>;
  /** 丢弃本地未保存修改，回到最近一次已保存内容（冲突时等同选择远端内容）。 */
  discard: () => void;
  /** 撤销本地一步改动（不触发保存）。 */
  undo: () => void;
  /** 重做本地一步撤销（不触发保存）。 */
  redo: () => void;
  /** 重试上次失败的保存（非冲突失败时等同再次调用 `save`）。 */
  retry: () => Promise<boolean>;
  /** 清掉错误提示。 */
  clearError: () => void;
  /** 当前是否处于显式并发冲突态；非冲突时为 null。 */
  conflict: ItineraryEditConflict | null;
  /** 显式解决冲突：采用远端最新生效行，丢弃本地未保存修改。 */
  useRemote: () => void;
  /**
   * 显式解决冲突：以最新生效行为基线，把本地修改重新保存为快照。
   * 保存失败、二次冲突或保存后仍有未保存改动时 reject，调用方不得据此放行离开。
   */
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
 * 行程就地编辑缓冲（本地工作副本 + 显式保存）。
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
  const { planId, plan, version, enabled } = options;

  const versionRef = useRef<ItineraryVersionDetail | null>(version);
  versionRef.current = version;
  const planRef = useRef(plan);
  planRef.current = plan;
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
  /** 最近一次已保存内容的行程与视图，供 `discard()` 还原。 */
  const persistedTripRef = useRef<Trip | null>(initialTrip);
  const persistedViewRef = useRef<TripData | null>(initialView);
  /** 服务端当前生效行 id（并发校验 expectedActiveVersionId）。 */
  const activeIdRef = useRef<string | null>(
    options.activeVersionId !== undefined ? options.activeVersionId : (version?.id ?? null),
  );
  const undoStackRef = useRef<Trip[]>([]);
  const redoStackRef = useRef<Trip[]>([]);
  /** 保存失败后是否有待重试的修改。 */
  const failedRef = useRef(false);
  /** 上次失败是否为并发冲突（冲突不自动重试，由用户显式选择）。 */
  const conflictRef = useRef(false);
  /** 会话代数：外部切换版本 / 放弃 / 采用远端后递增，旧会话的在途保存不再回写新会话状态。 */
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
      conflictRemoteRef.current = remote;
      if (remote) {
        const view = remote.data ?? computeFingerprint(remote.trip).view;
        const fp = remote.fingerprint ?? fingerprintTripData(view);
        persistedIdRef.current = remote.id;
        persistedFingerprintRef.current = fp;
        persistedTripRef.current = remote.trip;
        persistedViewRef.current = view;
        activeIdRef.current = remoteActiveId ?? remote.id;
      } else {
        persistedIdRef.current = null;
        persistedFingerprintRef.current = null;
        persistedTripRef.current = null;
        persistedViewRef.current = null;
        activeIdRef.current = remoteActiveId;
      }
      failedRef.current = true;
      conflictRef.current = true;
      setCanRetry(false);
      setConflict({ remote, message: EDIT_CONFLICT_ERROR });
      setError(EDIT_CONFLICT_ERROR);
      onErrorRef.current?.(cause instanceof Error ? cause : new Error(EDIT_CONFLICT_ERROR));
    },
    [computeFingerprint],
  );

  const enqueue = useCallback(<T,>(work: () => Promise<T>): Promise<T> => {
    inFlightRef.current += 1;
    if (aliveRef.current) setSaving(true);
    const run = queueRef.current.then(async () => {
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

  /**
   * 把当前工作副本保存为快照（仅由显式保存 / 重试 / 保留我的修改调用）。串行执行；
   * 失败只记录错误并保留本地修改，不抛给界面。
   */
  const runSave = useCallback(async (): Promise<void> => {
    if (conflictRef.current) return;
    const tripAtCall = workingTripRef.current;
    if (!tripAtCall) return;
    const genAtCall = generationRef.current;
    const { fingerprint: fpAtCall } = computeFingerprint(tripAtCall);
    if (fpAtCall === persistedFingerprintRef.current) {
      if (workingFingerprintRef.current === persistedFingerprintRef.current) setDirty(false);
      return;
    }

    await enqueue(async () => {
      const gen = genAtCall;
      // 会话已切换 / 已放弃 / 已采用远端：不再提交旧副本。
      if (!aliveRef.current || gen !== generationRef.current) return;
      const trip = workingTripRef.current;
      if (!trip) return;
      const baseId = persistedIdRef.current;
      const expectedId = activeIdRef.current;
      const { fingerprint } = computeFingerprint(trip);
      if (fingerprint === persistedFingerprintRef.current) {
        setDirty(false);
        return;
      }

      try {
        const saved = await services.itinerary.saveItineraryVersion({
          planId,
          trip,
          ...(baseId !== null ? { baseVersionId: baseId } : {}),
          expectedActiveVersionId: expectedId,
          source: 'manual',
          mode: 'snapshot',
        });
        if (!aliveRef.current || gen !== generationRef.current) return;
        failedRef.current = false;
        conflictRef.current = false;
        conflictRemoteRef.current = null;
        setConflict(null);
        const savedView = saved.data ?? computeFingerprint(saved.trip ?? trip).view;
        const savedFp = saved.fingerprint ?? fingerprintTripData(savedView);
        persistedIdRef.current = saved.id;
        persistedFingerprintRef.current = savedFp;
        persistedTripRef.current = saved.trip ?? trip;
        persistedViewRef.current = savedView;
        activeIdRef.current = saved.id;
        setCanRetry(false);
        setError('');
        setLastSaved(saved);
        setSavedOnce(true);
        const currentFp = workingFingerprintRef.current;
        const stillDirty = currentFp !== savedFp;
        if (!stillDirty) {
          // 用服务端规范化后的结果校准本地工作副本；撤销栈保留（会话内仍可撤销）。
          workingTripRef.current = saved.trip ?? trip;
          workingFingerprintRef.current = savedFp;
          setData(savedView);
          setDirty(false);
        } else {
          // 保存在途期间又有新改动：保留新改动，等待用户再次保存（不自动保存）。
          setDirty(true);
        }
        onSnapshotSavedRef.current?.(saved);
      } catch (cause) {
        if (!aliveRef.current || gen !== generationRef.current) return;
        // 并发冲突：不静默覆盖远端、也不自动重放。拉取最新生效行作为对照，保留本地修改等待用户选择。
        if (isConflictError(cause)) {
          const latest = await fetchLatestActive();
          if (!aliveRef.current || gen !== generationRef.current) return;
          enterConflict(cause, latest?.detail ?? null, latest?.activeId ?? null);
          return;
        }
        failedRef.current = true;
        conflictRef.current = false;
        setCanRetry(true);
        setError(snapshotErrorMessage(cause));
        onErrorRef.current?.(cause instanceof Error ? cause : new Error(String(cause)));
      }
    });
  }, [computeFingerprint, enqueue, enterConflict, fetchLatestActive, planId, services]);

  const runSaveRef = useRef<() => Promise<void>>(async () => undefined);
  runSaveRef.current = runSave;

  /** 提交一处改动（只在提交点调用）：立即生效到本地工作副本，不自动保存。 */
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
      setLastSaved(null);
      // 冲突态下继续编辑只更新本地工作副本，不静默清除冲突。
      if (!conflictRef.current) {
        failedRef.current = false;
        setCanRetry(false);
        setError('');
      }
      commitWorking(nextTrip, next.fingerprint, next.view);
    },
    [commitWorking, computeFingerprint, enabled],
  );

  /** 显式保存当前工作副本。 */
  const save = useCallback(async (): Promise<boolean> => {
    if (!enabled) return false;
    // 冲突态必须走 keepLocal / useRemote 显式解决，普通保存不能覆盖远端。
    if (conflictRef.current) return false;
    const trip = workingTripRef.current;
    if (!trip) return false;
    const fp = workingFingerprintRef.current ?? computeFingerprint(trip).fingerprint;
    if (fp === persistedFingerprintRef.current) {
      failedRef.current = false;
      setCanRetry(false);
      setError('');
      setDirty(false);
      return true;
    }
    failedRef.current = false;
    setCanRetry(false);
    setError('');
    await runSaveRef.current();
    return (
      !conflictRef.current &&
      !failedRef.current &&
      workingFingerprintRef.current === persistedFingerprintRef.current
    );
  }, [computeFingerprint, enabled]);

  /**
   * 坐标自动保存：以最近一次已保存内容为底，只应用本次坐标变更并立即落库；
   * 成功后把同一坐标变更叠加到当前工作副本（保留其它未保存字段），不进入外部编辑态。
   * 返回 null 表示成功，否则返回可展示的错误文案（冲突时同时进入显式冲突态）。
   */
  const saveCoordinates = useCallback(
    async (mutate: TripMutator): Promise<string | null> => {
      if (!enabled) return '当前无法编辑坐标';
      if (conflictRef.current) return EDIT_CONFLICT_ERROR;
      if (!persistedTripRef.current) return '当前没有可保存的行程';
      const genAtCall = generationRef.current;
      let errorMessage: string | null = null;
      await enqueue(async () => {
        if (!aliveRef.current || genAtCall !== generationRef.current) return;
        const baseTrip = persistedTripRef.current;
        if (!baseTrip) {
          errorMessage = '当前没有可保存的行程';
          return;
        }
        let baseNext: Trip;
        try {
          baseNext = nextTripFrom(baseTrip, mutate(baseTrip));
        } catch (cause) {
          errorMessage = cause instanceof Error ? cause.message : '坐标修改无效';
          return;
        }
        const baseComputed = computeFingerprint(baseNext);
        if (baseComputed.fingerprint === persistedFingerprintRef.current) return;
        try {
          const baseId = persistedIdRef.current;
          const saved = await services.itinerary.saveItineraryVersion({
            planId,
            trip: baseNext,
            ...(baseId !== null ? { baseVersionId: baseId } : {}),
            expectedActiveVersionId: activeIdRef.current,
            source: 'manual',
            note: '修改坐标',
            mode: 'snapshot',
          });
          if (!aliveRef.current || genAtCall !== generationRef.current) return;
          const savedView = saved.data ?? computeFingerprint(saved.trip ?? baseNext).view;
          const savedFp = saved.fingerprint ?? fingerprintTripData(savedView);
          const savedTrip = saved.trip ?? baseNext;
          persistedIdRef.current = saved.id;
          persistedFingerprintRef.current = savedFp;
          persistedTripRef.current = savedTrip;
          persistedViewRef.current = savedView;
          activeIdRef.current = saved.id;
          failedRef.current = false;
          conflictRef.current = false;
          conflictRemoteRef.current = null;
          setConflict(null);
          setCanRetry(false);
          setError('');
          setLastSaved(saved);
          setSavedOnce(true);
          // 工作副本叠加同一坐标改动：只有坐标改动时与已保存一致（变干净），其它未保存字段继续保留。
          const workingNow = workingTripRef.current ?? savedTrip;
          let rebased = workingNow;
          try {
            rebased = nextTripFrom(workingNow, mutate(workingNow));
          } catch {
            // 坐标变更无法套用到工作副本时退回已保存内容，避免工作副本停留在旧坐标。
            rebased = savedTrip;
          }
          const rebasedComputed = computeFingerprint(rebased);
          workingTripRef.current = rebased;
          workingFingerprintRef.current = rebasedComputed.fingerprint;
          setData(rebasedComputed.view);
          setDirty(rebasedComputed.fingerprint !== savedFp);
          onSnapshotSavedRef.current?.(saved);
        } catch (cause) {
          if (!aliveRef.current || genAtCall !== generationRef.current) return;
          if (isConflictError(cause)) {
            const latest = await fetchLatestActive();
            if (!aliveRef.current || genAtCall !== generationRef.current) return;
            enterConflict(cause, latest?.detail ?? null, latest?.activeId ?? null);
            errorMessage = EDIT_CONFLICT_ERROR;
          } else {
            errorMessage = `坐标保存失败：${cause instanceof Error ? cause.message : '请检查网络后重试'}`;
            onErrorRef.current?.(cause instanceof Error ? cause : new Error(String(cause)));
          }
        }
      });
      return errorMessage;
    },
    [computeFingerprint, enabled, enqueue, enterConflict, fetchLatestActive, planId, services],
  );

  /** 丢弃本地未保存修改，回到最近一次已保存内容。 */
  const discard = useCallback((): void => {
    generationRef.current += 1;
    failedRef.current = false;
    conflictRef.current = false;
    conflictRemoteRef.current = null;
    setConflict(null);
    setCanRetry(false);
    setError('');
    setLastSaved(null);
    undoStackRef.current = [];
    redoStackRef.current = [];
    setCanUndo(false);
    setCanRedo(false);
    const current = versionRef.current;
    // 从未成功保存过（或冲突时远端为空）：回到当前查看行；否则回到已保存基线。
    let baseTrip = persistedTripRef.current;
    let baseView = persistedViewRef.current;
    let baseFp = persistedFingerprintRef.current;
    if (baseTrip === null || baseView === null) {
      baseTrip = current?.trip ?? null;
      baseView = current?.data ?? null;
      baseFp =
        current?.fingerprint ??
        (baseTrip && baseView ? fingerprintTripData(baseView) : null);
      persistedIdRef.current = current?.id ?? null;
      persistedFingerprintRef.current = baseFp;
      persistedTripRef.current = baseTrip;
      persistedViewRef.current = baseView;
    }
    workingTripRef.current = baseTrip;
    workingFingerprintRef.current = baseFp;
    setData(baseView);
    setDirty(false);
    setSavedOnce(false);
  }, []);

  const undo = useCallback((): void => {
    if (!enabled) return;
    const previous = undoStackRef.current.pop();
    const current = workingTripRef.current;
    if (!previous || !current) return;
    redoStackRef.current.push(current);
    const next = computeFingerprint(previous);
    setLastSaved(null);
    if (!conflictRef.current) {
      failedRef.current = false;
      setCanRetry(false);
      setError('');
    }
    commitWorking(previous, next.fingerprint, next.view);
  }, [commitWorking, computeFingerprint, enabled]);

  const redo = useCallback((): void => {
    if (!enabled) return;
    const nextTrip = redoStackRef.current.pop();
    const current = workingTripRef.current;
    if (!nextTrip || !current) return;
    undoStackRef.current.push(current);
    const next = computeFingerprint(nextTrip);
    setLastSaved(null);
    if (!conflictRef.current) {
      failedRef.current = false;
      setCanRetry(false);
      setError('');
    }
    commitWorking(nextTrip, next.fingerprint, next.view);
  }, [commitWorking, computeFingerprint, enabled]);

  const retry = useCallback((): Promise<boolean> => {
    if (!enabled) return Promise.resolve(false);
    return save();
  }, [enabled, save]);

  const clearError = useCallback((): void => {
    // 冲突提示承载解决动作，不能只清文案（否则后续保存会在旧基线上覆盖远端）。
    if (conflictRef.current) return;
    setError('');
  }, []);

  /** 显式采用远端最新生效行：丢弃本地工作副本，恢复到远端（或当前行）内容。 */
  const useRemote = useCallback((): void => {
    const remote = conflictRemoteRef.current;
    conflictRemoteRef.current = null;
    conflictRef.current = false;
    failedRef.current = false;
    setConflict(null);
    setCanRetry(false);
    setError('');
    setLastSaved(null);
    generationRef.current += 1;
    undoStackRef.current = [];
    redoStackRef.current = [];
    setCanUndo(false);
    setCanRedo(false);
    const fallback = remote ?? versionRef.current;
    if (!fallback) {
      persistedIdRef.current = null;
      persistedFingerprintRef.current = null;
      persistedTripRef.current = null;
      persistedViewRef.current = null;
      workingTripRef.current = null;
      workingFingerprintRef.current = null;
      setData(null);
      setDirty(false);
      setSavedOnce(false);
      return;
    }
    const view = fallback.data ?? computeFingerprint(fallback.trip).view;
    const fp = fallback.fingerprint ?? fingerprintTripData(view);
    persistedIdRef.current = fallback.id;
    persistedFingerprintRef.current = fp;
    persistedTripRef.current = fallback.trip;
    persistedViewRef.current = view;
    activeIdRef.current = remote ? remote.id : fallback.id;
    workingTripRef.current = fallback.trip;
    workingFingerprintRef.current = fp;
    setData(view);
    setDirty(false);
    setSavedOnce(true);
    setLastSaved(remote);
    onSnapshotSavedRef.current?.(fallback);
  }, [computeFingerprint]);

  /** 显式保留本地修改：清除冲突态，以刚拉取的最新生效行为基线重新保存。 */
  const keepLocal = useCallback(async (): Promise<void> => {
    if (!enabled || !conflictRef.current) {
      throw new Error(EDIT_CONFLICT_ERROR);
    }
    conflictRef.current = false;
    failedRef.current = false;
    setConflict(null);
    setCanRetry(false);
    setError('');
    await runSaveRef.current();
    // 只有保存成功、没有二次冲突且本地工作副本已与已保存内容一致时才允许调用方放行。
    if (conflictRef.current) {
      throw new Error(EDIT_CONFLICT_ERROR);
    }
    if (failedRef.current) {
      throw new Error(EDIT_SNAPSHOT_ERROR);
    }
    if (workingFingerprintRef.current !== persistedFingerprintRef.current) {
      failedRef.current = true;
      setCanRetry(true);
      setError(`${EDIT_SNAPSHOT_ERROR}：保存期间内容又有改动，请再次保存后再离开`);
      throw new Error(EDIT_SNAPSHOT_ERROR);
    }
  }, [enabled]);

  // 卸载只做标记，不自动保存：未保存修改由离开守卫在离开前确认。
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  // 外部切换查看的行（历史版本 / 选择其他快照或版本 / 远端刷新到新行）：
  // - 本地没有未保存修改：缓冲区与撤销栈作废，开始新会话（自己的保存回调命中 persistedId 会提前返回）；
  // - 本地有未保存修改：不自动保存、不静默丢弃，保留本地工作副本并进入显式冲突态，
  //   把新行作为远端对照与保存基线，由用户选择使用最新版本或保留我的修改。
  const versionId = version?.id ?? null;
  const dateFrom = version?.data.meta.date_from;
  useEffect(() => {
    // 仅更新同一版本的日期视图，不重置撤销栈，也不替换本地未落定的编辑。
    const current = versionRef.current;
    if (!current || current.id !== persistedIdRef.current || dirty || saving || conflict ||
        workingFingerprintRef.current !== persistedFingerprintRef.current ||
        persistedViewRef.current?.meta.date_from === dateFrom) return;
    persistedViewRef.current = current.data;
    workingFingerprintRef.current = persistedFingerprintRef.current = current.fingerprint ?? fingerprintTripData(current.data);
    setData(current.data);
  }, [versionId, dateFrom, dirty, saving, conflict]);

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
    const localDirty =
      workingTripRef.current !== null &&
      workingFingerprintRef.current !== persistedFingerprintRef.current;
    if (localDirty) {
      generationRef.current += 1;
      setLastSaved(null);
      setError('');
      setCanRetry(false);
      setDirty(true);
      enterConflict(
        new Error(EDIT_CONFLICT_ERROR),
        current,
        options.activeVersionId !== undefined ? options.activeVersionId : versionId,
      );
      return;
    }
    generationRef.current += 1;
    persistedIdRef.current = versionId;
    persistedFingerprintRef.current = fp;
    persistedTripRef.current = trip;
    persistedViewRef.current = view;
    failedRef.current = false;
    conflictRef.current = false;
    conflictRemoteRef.current = null;
    setConflict(null);
    setCanRetry(false);
    setError('');
    setLastSaved(null);
    workingTripRef.current = trip;
    workingFingerprintRef.current = fp;
    undoStackRef.current = [];
    redoStackRef.current = [];
    setData(view);
    setDirty(false);
    setSavedOnce(false);
    setCanUndo(false);
    setCanRedo(false);
  }, [enterConflict, options.activeVersionId, versionId]);

  // 父级生效指针更新（含本次保存后的刷新）同步到并发校验基准；冲突态以拉取到的最新生效行为准。
  const activeVersionIdOption = options.activeVersionId;
  useEffect(() => {
    if (activeVersionIdOption !== undefined && !conflictRef.current) {
      activeIdRef.current = activeVersionIdOption;
    }
  }, [activeVersionIdOption]);

  const status: SaveStatus =
    error !== '' ? 'error' : saving ? 'saving' : dirty ? 'editing' : savedOnce ? 'saved' : 'idle';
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
    save,
    saveCoordinates,
    discard,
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
