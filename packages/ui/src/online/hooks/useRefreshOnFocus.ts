/**
 * 同步冲突数据的前台刷新机制。
 * ---------------------------------------------------------------
 * 冲突可能在另一台设备上产生或解决，页面停留在前台时需要能重新拉取：
 * 窗口重新聚焦、标签页重新可见，或本页解决冲突后广播变更事件。
 */

import { useEffect, useRef } from 'react';

import { useOnlineServices } from '../services.js';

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

/**
 * 订阅宿主同步端口的变更事件（拉到远端修改、解决冲突、绑定/解绑），
 * 在后台同步或回前台自动同步完成后刷新依赖冲突数据的界面。
 *
 * Web 端不注入 `sync` 端口，此时退化为无操作，仍由焦点/可见性刷新兜底。
 */
export function useSyncPortRefresh(reload: () => void, enabled = true): void {
  const services = useOnlineServices();
  const sync = services.sync;
  const reloadRef = useRef(reload);
  reloadRef.current = reload;

  useEffect(() => {
    if (!enabled || !sync || typeof sync.subscribe !== 'function') return undefined;
    return sync.subscribe((event) => {
      if (event.type === 'data-changed' || event.type === 'conflict' || event.type === 'binding') {
        reloadRef.current();
      }
    });
  }, [sync, enabled]);
}
