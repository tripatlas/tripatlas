/**
 * 同步冲突数据的前台刷新机制。
 * ---------------------------------------------------------------
 * 冲突可能在另一台设备上产生或解决，页面停留在前台时需要能重新拉取：
 * 应用回到前台（宿主端口转发窗口聚焦 / 页面恢复可见 / pageshow），
 * 或本页解决冲突后通知共享冲突变更 store。
 */

import { useEffect, useRef } from 'react';

import { getHostPort } from '../host.js';
import { useOnlineServices } from '../services.js';

type SyncConflictsListener = () => void;

const conflictListeners = new Set<SyncConflictsListener>();

/** 订阅冲突集合变化通知；返回取消订阅函数。 */
export function subscribeSyncConflictsChanged(listener: SyncConflictsListener): () => void {
  conflictListeners.add(listener);
  return () => {
    conflictListeners.delete(listener);
  };
}

/** 通知当前挂载的冲突入口与冲突页刷新（不依赖全局 window 事件）。 */
export function notifySyncConflictsChanged(): void {
  for (const listener of [...conflictListeners]) listener();
}

/**
 * 在应用回到前台或冲突变更通知到达时调用 `reload`。
 *
 * @param reload 重新加载回调
 * @param enabled 是否启用监听
 */
export function useRefreshOnFocus(reload: () => void, enabled = true): void {
  const reloadRef = useRef(reload);
  reloadRef.current = reload;

  useEffect(() => {
    if (!enabled) return undefined;
    const trigger = (): void => reloadRef.current();
    const unsubscribeForeground = getHostPort().subscribeForeground?.(trigger);
    const unsubscribeConflicts = subscribeSyncConflictsChanged(trigger);
    return () => {
      unsubscribeForeground?.();
      unsubscribeConflicts();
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
