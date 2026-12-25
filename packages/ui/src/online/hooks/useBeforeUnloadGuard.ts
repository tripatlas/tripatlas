/**
 * 刷新/关闭页面前的尽力提示（经宿主端口注册 beforeunload，不直接触碰浏览器 API）。
 */
import { useEffect, useRef } from 'react';
import { getHostPort } from '../host.js';

export function useBeforeUnloadGuard(shouldWarn: () => boolean, enabled = true): void {
  const shouldWarnRef = useRef(shouldWarn);
  shouldWarnRef.current = shouldWarn;
  useEffect(() => {
    if (!enabled) return undefined;
    const register = getHostPort().registerBeforeUnloadGuard;
    if (!register) return undefined;
    return register(() => shouldWarnRef.current());
  }, [enabled]);
}
