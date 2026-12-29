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
  /** 初始值或最近成功值。刷新中和失败时均保留，不能单凭非空判断数据有效。 */
  data: T | null;
  /** 加载中。 */
  loading: boolean;
  /** 错误。 */
  error: Error | null;
  /** 可等待本次读取。失败返回 error 而非抛出；被新请求取代、停用或卸载后返回 stale，不覆盖状态。 */
  reload: () => Promise<AsyncReloadResult>;
}

/** 一次主动刷新相对于调用方的结果。 */
export type AsyncReloadResult =
  | { status: 'success' }
  | { status: 'error'; error: Error }
  | { status: 'stale' };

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
  const loaderRef = useRef(loader);
  const requestRef = useRef(0);
  const mountedRef = useRef(true);
  loaderRef.current = loader;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestRef.current += 1;
    };
  }, []);

  const runLoad = useCallback(async (): Promise<AsyncReloadResult> => {
    const request = requestRef.current + 1;
    requestRef.current = request;
    if (mountedRef.current) {
      setLoading(true);
      setError(null);
    }
    try {
      const result = await loaderRef.current();
      if (!mountedRef.current || request !== requestRef.current) return { status: 'stale' };
      setData(result);
      return { status: 'success' };
    } catch (cause: unknown) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      if (!mountedRef.current || request !== requestRef.current) return { status: 'stale' };
      setError(error);
      return { status: 'error', error };
    } finally {
      if (mountedRef.current && request === requestRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!enabled) {
      requestRef.current += 1;
      setLoading(false);
      return undefined;
    }
    void runLoad();
    return undefined;
  }, [...deps, enabled, runLoad]);

  const reload = useCallback(() => runLoad(), [runLoad]);
  return { data, loading, error, reload };
}
