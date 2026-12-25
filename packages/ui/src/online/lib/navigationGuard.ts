/**
 * 路由级离开守卫的共享旁路信号。
 * ---------------------------------------------------------------
 * 历史 helper 发起导航前调用 `bypassNextNavigationOnce()`，`useLeaveGuard` 注册的
 * blocker 函数首先消费旁路标记，确保 flush 后放行的导航不会被自己的守卫二次拦截。
 */
let bypassCount = 0;
let activeGuards = 0;

export function registerNavigationGuard(): () => void {
  activeGuards += 1;
  return () => {
    activeGuards = Math.max(0, activeGuards - 1);
  };
}

export function bypassNextNavigationOnce(): void {
  if (activeGuards > 0) bypassCount += 1;
}

export function consumeNavigationBypassOnce(): boolean {
  if (bypassCount <= 0) return false;
  bypassCount -= 1;
  return true;
}

export function resetNavigationGuardForTests(): void {
  bypassCount = 0;
  activeGuards = 0;
}
