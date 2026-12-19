import { useCallback, useEffect, useState } from 'react';
import type { SyncPort } from '@tripatlas/core';
import {
  describeLocalSyncError,
  describeSyncError,
  type SyncConflictView,
} from '@tripatlas/core/sync';

export interface SyncConflictsViewProps {
  readonly sync: SyncPort;
  readonly backLabel?: string;
  readonly onBack: () => void;
  readonly onDataChanged: () => Promise<void> | void;
}

function compactValue(value: unknown): string {
  try {
    const encoded = JSON.stringify(value, null, 2);
    return encoded === undefined ? '（空）' : encoded;
  } catch {
    return '（无法展示的内容）';
  }
}

/**
 * 本地壳冲突列表与解决页面（无路由，通过状态切换与 tripatlas:back 返回）。
 * 候选全部保留；只有用户显式选择后才提交解决命令并推送。
 */
export function SyncConflictsView({ sync, backLabel, onBack, onDataChanged }: SyncConflictsViewProps) {
  const [conflicts, setConflicts] = useState<SyncConflictView[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const reload = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      setConflicts(await sync.listConflicts());
      setError(null);
    } catch (err) {
      setError(describeLocalSyncError(err));
    } finally {
      setLoading(false);
    }
  }, [sync]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(
    () =>
      sync.subscribe((event) => {
        if (event.type === 'conflict' || event.type === 'binding' || event.type === 'data-changed') {
          void reload();
        }
      }),
    [sync, reload],
  );

  async function resolve(conflict: SyncConflictView, candidateId: string): Promise<void> {
    setBusyId(conflict.conflictId);
    setError(null);
    setNotice(null);
    try {
      const result = await sync.resolveConflict({
        planId: conflict.planId,
        register: conflict.register,
        conflictId: conflict.conflictId,
        resolvedCandidateIds: conflict.candidates.map((candidate) => candidate.candidateId),
        chosen: { candidateId },
      });
      setNotice(
        result.pushed
          ? '已保留所选候选并推送到账号计划库；冲突列表已刷新。'
          : '已在本机保留所选候选；推送将在下次同步时继续（当前待发送修改仍保留）。',
      );
      await reload();
      await Promise.resolve(onDataChanged());
    } catch (err) {
      setError(describeLocalSyncError(err));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="ta-sync-center" data-testid="sync-conflicts-view">
      <div className="ta-detail-head">
        <button type="button" onClick={onBack} data-testid="sync-conflicts-back">← {backLabel ?? '返回同步中心'}</button>
        <div className="ta-detail-title">
          <h2>同步冲突</h2>
          <p className="ta-muted ta-small">
            冲突未解决前不会丢失任何候选；请逐项核对并显式选择最终保留的内容。
          </p>
        </div>
        <button type="button" disabled={loading || busyId !== null} onClick={() => void reload()} data-testid="sync-conflicts-refresh">
          刷新
        </button>
      </div>

      {error && <p role="alert" className="ta-error" data-testid="sync-conflicts-error">{error}</p>}
      {notice && <p role="status" className="ta-notice" data-testid="sync-conflicts-notice">{notice}</p>}
      {loading && conflicts.length === 0 && <p className="ta-muted">正在读取冲突列表…</p>}
      {!loading && !error && conflicts.length === 0 && (
        <p className="ta-notice" role="status" data-testid="sync-conflicts-empty">
          当前没有未解决的同步冲突。
        </p>
      )}

      {conflicts.length > 0 && (
        <ul className="ta-record-list">
          {conflicts.map((conflict) => {
            const resolving = busyId === conflict.conflictId;
            return (
              <li key={conflict.conflictId} className="ta-sync-conflict" data-testid={`sync-conflict-${conflict.conflictId}`}>
                <div className="ta-sync-conflict-head">
                  <h3>{conflict.title}</h3>
                  <p className="ta-muted ta-small">计划 {conflict.planId} · 寄存器 {conflict.register}</p>
                  <p>{conflict.description}</p>
                  <p className="ta-muted ta-small">{conflict.resolutionHint}</p>
                </div>
                <div className="ta-sync-candidates">
                  {conflict.candidates.map((candidate) => (
                    <div key={candidate.candidateId} className="ta-sync-candidate">
                      <div className="ta-sync-candidate-head">
                        <strong>{candidate.summary}</strong>
                        <span className="ta-muted ta-small">{candidate.originLabel}</span>
                      </div>
                      <pre className="ta-sync-candidate-value">{compactValue(candidate.value)}</pre>
                      <div className="ta-actions">
                        <button
                          type="button"
                          className="ta-primary"
                          disabled={resolving || busyId !== null}
                          onClick={() => void resolve(conflict, candidate.candidateId)}
                          data-testid={`sync-conflict-candidate-${candidate.candidateId}`}
                        >
                          {resolving ? '正在保留…' : '保留此候选'}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
                {!conflict.canResolve && (
                  <p role="alert" className="ta-error">{describeSyncError('CONFLICT').message}</p>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
