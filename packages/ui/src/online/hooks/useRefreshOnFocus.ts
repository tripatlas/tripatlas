/**
 * 同步冲突数据的前台刷新机制。
 * ---------------------------------------------------------------
 * 冲突可能在另一台设备上产生或解决，页面停留在前台时需要能重新拉取：
 * 窗口重新聚焦、标签页重新可见，或本页解决冲突后广播变更事件。
 */

import { useEffect, useRef } from 'react';

/** 冲突集合发生变化时在 window 上广播的事件名。 */
export const SYNC_CONFLICTS_CHANGED_EVENT = 'tripatlas:sync-conflicts-changed';

/** 广播冲突集合已变化，通知当前挂载的冲突入口与冲突页刷新。 */
export function notifySyncConflictsChanged(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new Event(SYNC_CONFLICTS_CHANGED_EVENT));
}

/**
 * 在窗口重新聚焦、页面恢复可见或冲突变更事件到达时调用 `reload`。
 *
 * @param reload 重新加载回调
 * @param enabled 是否启用监听
 */
export function useRefreshOnFocus(reload: () => void, enabled = true): void {
  const reloadRef = useRef(reload);
  reloadRef.current = reload;

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return undefined;
    const trigger = (): void => reloadRef.current();
    const handleVisibility = (): void => {
      if (document.visibilityState === 'visible') trigger();
    };
    window.addEventListener('focus', trigger);
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener(SYNC_CONFLICTS_CHANGED_EVENT, trigger);
    return () => {
      window.removeEventListener('focus', trigger);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener(SYNC_CONFLICTS_CHANGED_EVENT, trigger);
    };
  }, [enabled]);
}
