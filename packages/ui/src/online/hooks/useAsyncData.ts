/**
 * 轻量异步数据 hook（服务端读取）。
 * ---------------------------------------------------------------
 * 【为什么不引 React Query】在线数据读取入口统一收敛在宿主注入的
 * `OnlineServices` 端口，页面只需「读 → 标记加载态 → 失败可重试」的最小实现，
 * 无需再叠加一层缓存库。
 *
 * 失败时暴露 `error`，消费者**必须**渲染「加载失败 + 重试」（调 `reload`）。
 */

import { useCallback, useEffect, useRef, useState } from 'react';

/** 异步数据状态。 */
export interface AsyncDataState<T> {
  /** 数据（未就绪时为 null）。 */
  data: T | null;
  /** 加载中。 */
  loading: boolean;
  /** 错误。 */
  error: Error | null;
  /** 重新加载。 */
  reload: () => void;
}

/**
 * 执行一次异步加载，并在依赖变化时重跑。
 *
 * @param loader 加载函数
 * @param deps 依赖数组
 * @param enabled 是否启用（false 时不加载）
 * @param initialData 首帧即可用的初始数据（如进入前预取的结果）；挂载后仍会后台重新校验
 */
export function useAsyncData<T>(
  loader: () => Promise<T>,
  deps: readonly unknown[],
  enabled = true,
  initialData?: T,
): AsyncDataState<T> {
  const [data, setData] = useState<T | null>(initialData ?? null);
  const [loading, setLoading] = useState(enabled && initialData === undefined);
  const [error, setError] = useState<Error | null>(null);
  const [nonce, setNonce] = useState(0);
  const loaderRef = useRef(loader);
  loaderRef.current = loader;

  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      return undefined;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    void loaderRef
      .current()
      .then((result) => {
        if (!cancelled) setData(result);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause : new Error(String(cause)));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [...deps, nonce, enabled]);

  const reload = useCallback(() => setNonce((value) => value + 1), []);
  return { data, loading, error, reload };
}
