/**
 * 坐标编辑会话（共享状态机）。
 * ---------------------------------------------------------------
 * 桌面端内联地图选点与手机端地图抽屉选点共用同一套状态与确认 / 解析逻辑：
 * - `start` 进入会话（单地点或交通卡片起终点两端）；
 * - `pick` 记录地图上拾取的候选坐标；`switchTarget` 在交通卡片两端间切换（清空候选）；
 * - `fallbackToManual` 在地图不可用时切到手工输入弹层（保留目标）；
 * - `confirm` / `confirmManual` / `clearManual` 调用宿主的保存 / 清除回调，
 *   回调返回 `false` 或抛错 / reject 时保留会话并显示错误；
 * - `cancel` 关闭会话且不写入。
 */
import { useCallback, useRef, useState } from 'react';
import type { CoordinatePickerTarget, CoordinatePoint } from './coordinateModel.js';

/** 一次坐标编辑会话。 */
export interface CoordinatePickSession {
  targets: readonly CoordinatePickerTarget[];
  /** 当前目标地点 key（交通卡片可在起点 / 终点间切换）。 */
  activeKey: string;
  /** 已拾取的候选坐标（null = 尚未选择）。 */
  picked: CoordinatePoint | null;
  /** true = 地图拾取模式（含等待地图就绪）；false = 手工输入弹层。 */
  map: boolean;
}

/** 进入会话的目标集合。 */
export interface CoordinatePickStartInput {
  targets: readonly CoordinatePickerTarget[];
  initialKey: string;
}

/** 宿主保存 / 清除回调的返回值：`false` 或 reject 表示失败。 */
export type CoordinateSaveResult = void | boolean | Promise<void | boolean>;

/** 会话 hook 选项。 */
export interface UseCoordinatePickOptions {
  /** 二次确认后保存手动坐标（不传则不可保存）。 */
  onSave?: (placeKey: string, point: CoordinatePoint) => CoordinateSaveResult;
  /** 二次确认后清除坐标（可选）。 */
  onClear?: (placeKey: string) => CoordinateSaveResult;
  /** 宿主回传的错误文案。 */
  error?: string | null;
}

/** 会话 hook 返回值。 */
export interface CoordinatePickController {
  session: CoordinatePickSession | null;
  /** 当前目标（targets 中匹配 activeKey 的一项）。 */
  target: CoordinatePickerTarget | null;
  busy: boolean;
  error: string | null;
  start: (input: CoordinatePickStartInput, options?: { manual?: boolean }) => void;
  pick: (point: CoordinatePoint) => void;
  switchTarget: (key: string) => void;
  fallbackToManual: () => void;
  cancel: () => void;
  confirm: () => void;
  confirmManual: (placeKey: string, point: CoordinatePoint) => void;
  clearManual: (placeKey: string) => void;
}

/** 坐标编辑会话 hook。 */
export function useCoordinatePick({
  onSave,
  onClear,
  error: hostError = null,
}: UseCoordinatePickOptions = {}): CoordinatePickController {
  const [session, setSession] = useState<CoordinatePickSession | null>(null);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const sessionRef = useRef(session);
  sessionRef.current = session;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const onClearRef = useRef(onClear);
  onClearRef.current = onClear;

  /** 执行宿主保存 / 清除：同步返回 false 或异步失败时保留会话并展示错误。 */
  const run = useCallback((action: () => CoordinateSaveResult): void => {
    let result: CoordinateSaveResult;
    try {
      result = action();
    } catch (cause) {
      setLocalError(cause instanceof Error ? cause.message : String(cause));
      return;
    }
    setLocalError(null);
    if (result && typeof (result as Promise<void | boolean>).then === 'function') {
      setBusy(true);
      Promise.resolve(result)
        .then((ok) => {
          if (ok === false) return;
          setSession(null);
          setLocalError(null);
        })
        .catch((cause) => {
          setLocalError(cause instanceof Error ? cause.message : String(cause));
        })
        .finally(() => setBusy(false));
      return;
    }
    if (result !== false) {
      setSession(null);
      setLocalError(null);
    }
  }, []);

  const start = useCallback(
    (input: CoordinatePickStartInput, options?: { manual?: boolean }): void => {
      const targets = input.targets;
      if (targets.length === 0) return;
      const activeKey = targets.some((target) => target.key === input.initialKey)
        ? input.initialKey
        : targets[0]!.key;
      setBusy(false);
      setLocalError(null);
      setSession({
        targets,
        activeKey,
        picked: null,
        map: options?.manual !== true,
      });
    },
    [],
  );

  const pick = useCallback((point: CoordinatePoint): void => {
    setLocalError(null);
    setSession((prev) => (prev && prev.map ? { ...prev, picked: point } : prev));
  }, []);

  const switchTarget = useCallback((key: string): void => {
    setLocalError(null);
    setSession((prev) =>
      prev && prev.targets.some((target) => target.key === key)
        ? { ...prev, activeKey: key, picked: null }
        : prev,
    );
  }, []);

  const fallbackToManual = useCallback((): void => {
    setSession((prev) => (prev && prev.map ? { ...prev, map: false } : prev));
  }, []);

  const cancel = useCallback((): void => {
    setBusy(false);
    setLocalError(null);
    setSession(null);
  }, []);

  const confirm = useCallback((): void => {
    const current = sessionRef.current;
    const save = onSaveRef.current;
    if (!current || !current.map || current.picked === null || busyRef.current || !save) return;
    const point = current.picked;
    run(() => save(current.activeKey, point));
  }, [run]);

  const confirmManual = useCallback(
    (placeKey: string, point: CoordinatePoint): void => {
      const save = onSaveRef.current;
      if (!save || busyRef.current) return;
      run(() => save(placeKey, point));
    },
    [run],
  );

  const clearManual = useCallback(
    (placeKey: string): void => {
      const clear = onClearRef.current;
      if (!clear || busyRef.current) return;
      run(() => clear(placeKey));
    },
    [run],
  );

  const activeTarget = session
    ? (session.targets.find((target) => target.key === session.activeKey) ??
      session.targets[0] ??
      null)
    : null;

  return {
    session,
    target: activeTarget,
    busy,
    error: localError ?? hostError,
    start,
    pick,
    switchTarget,
    fallbackToManual,
    cancel,
    confirm,
    confirmManual,
    clearManual,
  };
}

export default useCoordinatePick;
