/**
 * 就地编辑缓冲（**乐观更新 + 30 秒窗口合并 + 撤销**）。
 * ---------------------------------------------------------------
 * 【它解决的问题】 要求「失焦即存」「连续编辑 30 秒内只产生 1 个版本」。
 * 如果每次失焦都直接落版本，改 5 处就产生 5 个版本，版本列表立刻变成噪音；
 * 如果等用户点「保存」又违背「失焦即存」。所以中间放一层**编辑缓冲**：
 *
 * | 时机 | 行为 |
 * |---|---|
 * | 提交点（失焦 / Enter） | `apply` → 只改本地 `pending`，立刻反映到界面（乐观） |
 * | 第一次改动起 30 秒 | 期间所有 `apply` 合并到同一个窗口，不落库 |
 * | 窗口到期 / `flush` | 落库一次（`source = 'manual'`），成功后清 `pending` |
 * | 落库失败 | `pending` 回滚为 `null`（界面回到真源版本）+ 交 `onError` |
 * | 撤销 | 用 `restoreItineraryVersion` 把**保存前那版**重新落成新版本 |
 *
 * 【为什么撤销走 restore 而不是删版本】：删版本会让「当前 = 版本号最大」失效，
 * 且用户看不到「我撤回过」。落新版本既保留痕迹，又让真源单调前进。
 *
 * 【计时器可注入】`timers` 缺省用 `globalThis.setTimeout`（运行时取，所以
 * `vi.useFakeTimers` 可直接控制）；测试也可以直接传假计时器，两种方式都行。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TripData } from '@tripatlas/core/types';
import type { ItineraryVersionDetail } from '../types/domain.js';
import {
  useOptionalOnlineServices,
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
  /** 界面应当渲染的数据：`pending ?? version.data`（**唯一渲染输入**）。 */
  data: TripData | null;
  /** 本地未落库的编辑结果（`null` = 与真源一致）。 */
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
   * 提交一处改动：只在**提交点**（失焦 / Enter / 拖拽落位 / 点选枚举）调用，
   * 不要在每次按键时调用。
   *
   * `mutate` 抛错时本函数原样抛出（界面层据此还原 DOM），不会写入 `pending`。
   */
  apply: (mutate: (trip: TripData) => TripData) => void;
  /** 立刻落库（切版本 / 切 Tab / 卸载前调用）。 */
  flush: () => Promise<void>;
  /** 撤销最近一次保存（落一个新版本，`source = 'restore'`）。 */
  undo: () => Promise<void>;
  /**
   * 重试上次失败的落库（把回滚掉的那份改动重新提交）。
   *
   * 【为什么保留失败快照】失败即回滚是为了「界面显示的一定是真源」，
   * 但把用户刚输的 5 处改动直接丢掉并不友好 —— 快照留在内存里，
   * 顶部红条的「重试」可以一键再来一次。
   */
  retry: () => Promise<void>;
  /** 是否还有可重试的失败快照。 */
  canRetry: boolean;
  /** 清掉错误提示。 */
  clearError: () => void;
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
  const contextServices = useOptionalOnlineServices();
  const services = servicesOverride ?? contextServices;
  if (!services) throw new Error('在线页面缺少应用服务，请先挂载 <OnlineServicesProvider>');
  const {
    planId,
    version,
    enabled,
    mergeWindowMs = DEFAULT_MERGE_WINDOW_MS,
    timers = DEFAULT_TIMERS,
  } = options;

  const [pending, setPending] = useState<TripData | null>(null);
  /**
   * 最近一次**已成功落库**的数据。
   *
   * 【为什么它也要参与渲染】落库成功后 `pending` 立刻清空，而新版本要等页面的
   * `onSaved → reload` 把版本列表拉回来才成为 `version`。这段空档里如果只看
   * `version.data`，刚改好的文字会**闪回旧值**再跳回来。所以保存结果先顶在这里，
   * 等 `version.id` 追上新版本（或页面换了版本）时再撤掉。
   */
  const [committedData, setCommittedData] = useState<TripData | null>(null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [lastCommittedVersionId, setLastCommittedVersionId] = useState<string | null>(null);
  const [lastSaved, setLastSaved] = useState<ItineraryVersionDetail | null>(null);
  const [canUndo, setCanUndo] = useState(false);
  const [canRetry, setCanRetry] = useState(false);
  const [error, setError] = useState('');

  // 回调与最新 props 一律走 ref：DOM 事件委托里拿到的是**当帧最新**的那份，
  // 不会因为闭包捕获旧 `version` 而把改动落到过期数据上。
  const versionRef = useRef<ItineraryVersionDetail | null>(version);
  versionRef.current = version;
  const pendingRef = useRef<TripData | null>(null);
  const timerRef = useRef<unknown>(null);
  const timersRef = useRef<EditTimers>(timers);
  timersRef.current = timers;
  const onSavedRef = useRef(options.onSaved);
  onSavedRef.current = options.onSaved;
  const onErrorRef = useRef(options.onError);
  onErrorRef.current = options.onError;
  /** 撤销目标：最近一次保存**之前**那一版（撤销 = 把它重新落成新版本）。 */
  const undoSourceRef = useRef<ItineraryVersionDetail | null>(null);
  /** 最近一次落库失败的那份数据（供「重试」按钮再提交一次）。 */
  const failedSnapshotRef = useRef<TripData | null>(null);

  /** 清掉窗口定时器。 */
  const clearTimer = useCallback((): void => {
    if (timerRef.current !== null) {
      timersRef.current.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  /**
   * 落库当前 `pending`（窗口到期 / `flush` 共用同一条路径）。
   *
   * 【状态机】先清 `pending` 再发请求：中途再来的改动会开新窗口、下一轮再落，
   * 不会被这一轮的成功回调覆盖成旧值。
   */
  const commit = useCallback(async (): Promise<void> => {
    clearTimer();
    const snapshot = pendingRef.current;
    const current = versionRef.current;
    if (!snapshot || !current) return;

    undoSourceRef.current = current;
    pendingRef.current = null;
    setPending(null);
    setDirty(false);
    setSaving(true);
    setError('');

    try {
      const saved = await services.itinerary.saveItineraryVersion({
        planId,
        trip: snapshot,
        source: 'manual',
        note: EDIT_SAVE_NOTE,
      });
      failedSnapshotRef.current = null;
      setCanRetry(false);
      setCommittedData(snapshot);
      setLastCommittedVersionId(saved.id);
      setLastSaved(saved);
      setCanUndo(undoSourceRef.current !== null);
      onSavedRef.current?.(saved);
    } catch (cause) {
      // 回滚：真源没变，本地缓冲一律作废（宁可让用户重改，也不留半成品）。
      undoSourceRef.current = null;
      pendingRef.current = null;
      failedSnapshotRef.current = snapshot;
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
    (mutate: (trip: TripData) => TripData): void => {
      if (!enabled) return;
      const base = pendingRef.current ?? versionRef.current?.data ?? null;
      if (!base) return;
      // `mutate` 抛错时直接向上抛（界面层据此还原 DOM），不写入 pending。
      const next = mutate(base);
      pendingRef.current = next;
      // 新的改动一旦开始，上一次失败的快照就过期了（重试它会覆盖用户刚输的内容）。
      failedSnapshotRef.current = null;
      setCanRetry(false);
      setPending(next);
      setDirty(true);
      setError('');
      scheduleWindow();
    },
    [enabled, scheduleWindow],
  );

  /** 立刻落库。 */
  const flush = useCallback(async (): Promise<void> => {
    if (!enabled) return;
    if (pendingRef.current === null) {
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
      pendingRef.current = null;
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

  /** 重试上次失败的落库（把回滚掉的那份改动重新提交）。 */
  const retry = useCallback(async (): Promise<void> => {
    const snapshot = failedSnapshotRef.current;
    if (!enabled || !snapshot) return;
    failedSnapshotRef.current = null;
    setCanRetry(false);
    pendingRef.current = snapshot;
    setPending(snapshot);
    setDirty(true);
    await commit();
  }, [commit, enabled]);

  // 卸载时清掉窗口定时器（不落库：宿主会在卸载前自己 `flush`）。
  useEffect(() => clearTimer, [clearTimer]);

  // 没有 `pending` 时清空「已保存」提示不归这里管：页面按 `canUndo` 展示撤销入口。

  /**
   * 页面切到「刚落库的那一版」后，`committedData` 就没用了（内容与 `version.data` 相同）。
   * 及时撤掉，避免它长期遮蔽后来从服务端拉回来的真源。
   */
  useEffect(() => {
    if (!committedData) return;
    if (lastCommittedVersionId && version?.id === lastCommittedVersionId) setCommittedData(null);
  }, [committedData, lastCommittedVersionId, version]);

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
