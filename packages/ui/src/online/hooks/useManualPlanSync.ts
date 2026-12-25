/**
 * 计划手动同步与冲突列表共享 hook（工作区菜单、分享门禁与测试共用）。
 * 同步结果由调用方通过工作区 notice store 统一反馈，不在 hook 内渲染第二套 Snackbar。
 */
import { useState } from 'react';
import { useAsyncData } from './useAsyncData.js';
import { useRefreshOnFocus, useSyncPortRefresh } from './useRefreshOnFocus.js';
import { useOnlineServices, type OnlineSyncConflict } from '../services.js';

export interface ManualPlanSyncResult {
  ok: boolean;
  message: string;
}

export function useManualPlanSync(planId: string | null, syncBound: boolean): {
  enabled: boolean;
  conflictCount: number;
  conflicts: OnlineSyncConflict[];
  loading: boolean;
  syncing: boolean;
  hasSyncPort: boolean;
  reload: () => void;
  syncNow: () => Promise<ManualPlanSyncResult>;
} {
  const services = useOnlineServices();
  const enabled = Boolean(planId && syncBound);
  const hasSyncPort = Boolean(services.sync);
  const state = useAsyncData<OnlineSyncConflict[]>(
    () => (enabled && planId ? services.plans.listSyncConflicts(planId) : Promise.resolve([])),
    [planId, services, enabled],
    enabled,
  );
  useRefreshOnFocus(state.reload, enabled);
  useSyncPortRefresh(state.reload, enabled);
  const [syncing, setSyncing] = useState(false);

  async function syncNow(): Promise<ManualPlanSyncResult> {
    const syncPort = services.sync;
    if (!syncPort || !enabled) {
      return { ok: false, message: '当前环境未连接同步服务，无法立即同步' };
    }
    if (syncing) return { ok: false, message: '正在同步中，请稍候' };
    setSyncing(true);
    try {
      const result = await syncPort.syncNow({ reason: 'manual' });
      state.reload();
      if (result.failure) {
        return { ok: false, message: `同步失败：${result.failure.message}` };
      }
      if (
        result.changedPlanIds.length === 0 &&
        result.pushedOps === 0 &&
        result.pulledOps === 0 &&
        result.acceptedAcks === 0
      ) {
        return { ok: true, message: '已是最新，没有需要同步的更改。' };
      }
      if (result.changedPlanIds.length === 0) {
        return {
          ok: true,
          message: `同步完成：推送 ${result.pushedOps} 条，拉取 ${result.pulledOps} 条。`,
        };
      }
      return { ok: true, message: '同步完成。' };
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? `同步失败：${error.message}` : '同步失败，请重试',
      };
    } finally {
      setSyncing(false);
    }
  }

  return {
    enabled,
    conflictCount: state.data?.length ?? 0,
    conflicts: state.data ?? [],
    loading: state.loading,
    syncing,
    hasSyncPort,
    reload: state.reload,
    syncNow,
  };
}
