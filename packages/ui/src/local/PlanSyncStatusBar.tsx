import { useCallback, useEffect, useState } from 'react';
import type { SyncPort, SyncStatusView } from '@tripatlas/core';
import {
  buildLocalSyncStatusView,
  describeLocalSyncError,
} from '@tripatlas/core/sync';

export interface PlanSyncStatusBarProps {
  readonly sync: SyncPort;
  readonly planId: string;
  readonly onOpenConflicts: () => void;
}

/**
 * 计划页同步状态与冲突入口（只读展示；不提供绑定、登录或写操作）。
 * 未绑定账号计划库时不渲染，保持未绑定界面与纯本地模式一致。
 */
export function PlanSyncStatusBar({ sync, planId, onOpenConflicts }: PlanSyncStatusBarProps) {
  const [status, setStatus] = useState<SyncStatusView | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async (): Promise<void> => {
    try {
      setStatus(await sync.readStatus());
      setError(null);
    } catch (err) {
      setError(describeLocalSyncError(err));
    }
  }, [sync]);

  useEffect(() => {
    void reload();
  }, [reload, planId]);

  useEffect(
    () =>
      sync.subscribe((event) => {
        if (event.type === 'status') {
          setStatus(event.status);
          setError(null);
        } else if (event.type === 'binding') {
          if (event.state === 'unbound') {
            setStatus(null);
            setError(null);
          } else {
            void reload();
          }
        } else if (event.type === 'conflict' || event.type === 'maintenance') {
          void reload();
        }
      }),
    [sync, reload],
  );

  if (error) {
    return (
      <div className="ta-sync-plan-bar" role="status" data-testid="plan-sync-status">
        <span className="ta-muted">同步状态读取失败：{error}</span>
      </div>
    );
  }
  if (!status || status.binding !== 'bound') return null;

  const view = buildLocalSyncStatusView(status);
  return (
    <div className="ta-sync-plan-bar" data-testid="plan-sync-status">
      <div className="ta-sync-plan-bar-main">
        <span className="ta-badge">已同步计划库</span>
        <span>{view.runtimeLabel}</span>
        <span className="ta-muted ta-small">{view.pendingText} · {view.conflictText}</span>
        {status.maintenance.active && <span className="ta-badge ta-badge-warn">维护只读</span>}
        {status.runtime?.state === 'needs_relogin' && <span className="ta-badge ta-badge-warn">需要重新登录</span>}
        {view.failureText && <span className="ta-error-inline" role="status">{view.failureText}</span>}
        {!view.failureText && view.lastErrorText && <span className="ta-error-inline" role="status">{view.lastErrorText}</span>}
      </div>
      <button type="button" onClick={onOpenConflicts} data-testid="plan-sync-conflicts">
        同步冲突（{status.openConflictCount}）
      </button>
    </div>
  );
}
