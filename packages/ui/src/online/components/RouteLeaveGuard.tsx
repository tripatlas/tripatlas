/**
 * 路由级离开守卫（浏览器 Back / POP）。
 * ---------------------------------------------------------------
 * 只在 data router（createBrowserRouter/createHashRouter/createMemoryRouter +
 * createOnlineRoutes）下挂载 blocker；裸 MemoryRouter/useRoutes 测试环境通过
 * 检测 DataRouterContext 优雅降级，不调用 useBlocker、不抛错。
 * 同步 blocker 先决定是否拦截；拦截后用 effect 执行异步 flush/冲突守卫：
 * 返回 true 调 blocker.proceed()，false 调 blocker.reset() 留在原页。
 */
import { useContext, useEffect, useRef } from 'react';
import { UNSAFE_DataRouterContext, useBlocker, type Blocker } from 'react-router-dom';
import { consumeNavigationBypassOnce } from '../lib/navigationGuard.js';

export interface RouteLeaveGuardProps {
  enabled?: boolean;
  /** 同步判定当前是否可能离开（通常检查 dirty/conflict 标记）。 */
  shouldBlock: () => boolean;
  /** 异步守卫：返回 true 表示允许离开；失败/取消返回 false。支持弹出冲突或三选一确认。 */
  onBlocked: () => Promise<boolean>;
}

function BlockerImpl({ enabled, shouldBlock, onBlocked }: RouteLeaveGuardProps): null {
  const enabledRef = useRef(enabled !== false);
  const shouldBlockRef = useRef(shouldBlock);
  const onBlockedRef = useRef(onBlocked);
  enabledRef.current = enabled !== false;
  shouldBlockRef.current = shouldBlock;
  onBlockedRef.current = onBlocked;

  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    if (consumeNavigationBypassOnce()) return false;
    if (!enabledRef.current) return false;
    if (
      currentLocation.pathname === nextLocation.pathname &&
      currentLocation.search === nextLocation.search &&
      currentLocation.hash === nextLocation.hash
    ) {
      return false;
    }
    return shouldBlockRef.current();
  });

  const processedRef = useRef<Blocker | null>(null);
  useEffect(() => {
    if (blocker.state !== 'blocked') {
      processedRef.current = null;
      return undefined;
    }
    if (processedRef.current === blocker) return undefined;
    processedRef.current = blocker;
    void (async () => {
      let allow = false;
      try {
        allow = await onBlockedRef.current();
      } catch {
        allow = false;
      }
      if (allow) blocker.proceed();
      else blocker.reset();
    })();
    return undefined;
  }, [blocker]);

  return null;
}

export function RouteLeaveGuard(props: RouteLeaveGuardProps): JSX.Element | null {
  const dataRouter = useContext(UNSAFE_DataRouterContext);
  if (!dataRouter) return null;
  return <BlockerImpl {...props} />;
}

export default RouteLeaveGuard;
