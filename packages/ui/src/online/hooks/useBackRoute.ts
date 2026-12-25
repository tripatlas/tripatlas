/**
 * 将当前页面的可见返回决策注册为 BackHandlerPort 的路由 resolver。
 * 可见 ← 与 Android 硬件返回共用同一个回调；卸载时清理自身注册。
 */
import { useEffect, useRef } from 'react';
import { getBackHandlerPort } from '../host.js';

export function useBackRoute(handler: () => void | Promise<void>, enabled = true): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  useEffect(() => {
    if (!enabled) return undefined;
    const port = getBackHandlerPort();
    const resolver = async (): Promise<boolean> => {
      await handlerRef.current();
      return true;
    };
    port.setRouteResolver(resolver);
    return () => {
      port.setRouteResolver(null);
    };
  }, [enabled]);
}
