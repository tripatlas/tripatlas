/**
 * 已同步计划的冲突徽标与手动同步入口。
 * ---------------------------------------------------------------
 * - `SyncConflictBadge` 是纯展示徽标（计划工作区顶栏、资料页等复用）；
 * - `useManualPlanSync` 提供共享手动同步逻辑（计划工作区「立即同步」菜单项）；
 * - `SyncConflictEntry` 保留为独立页面组合入口（徽标 + 同步按钮），工作区壳不再使用它，
 *   避免出现两份 syncNow 与两套反馈。
 */
import { useState } from 'react';
import CircularProgress from '@mui/material/CircularProgress';
import IconButton from '@mui/material/IconButton';
import Stack from '@mui/material/Stack';
import Tooltip from '@mui/material/Tooltip';
import { Link, useLocation } from 'react-router-dom';
import { buildReturnState } from '../lib/navigation.js';
import { useManualPlanSync, type ManualPlanSyncResult } from '../hooks/useManualPlanSync.js';
import { FloatingNotice, FloatingNotices } from './FloatingNotice.js';
import { Icon } from './Icon.js';

export interface SyncConflictBadgeProps {
  planId: string;
  count: number;
  /** 无权限或未绑定时返回 null 由调用方控制。 */
  className?: string;
}

/** 纯展示冲突徽标：仅当 count > 0 时渲染。 */
export function SyncConflictBadge({ planId, count, className }: SyncConflictBadgeProps): JSX.Element | null {
  const location = useLocation();
  if (count <= 0) return null;
  return (
    <Tooltip title={`查看同步冲突（${count}）`}>
      <Link
        to={`/plans/${encodeURIComponent(planId)}/conflicts`}
        state={buildReturnState(location)}
        className={`ta-conflict-badge${className ? ` ${className}` : ''}`}
        aria-label={`同步冲突 ${count} 个`}
        data-testid="sync-conflict-link"
      >
        <Icon name="alert" size={18} />
        <span className="ta-conflict-badge__count" aria-hidden="true">
          {count > 99 ? '99+' : count}
        </span>
      </Link>
    </Tooltip>
  );
}

export interface SyncConflictEntryProps {
  planId: string;
  syncBound: boolean;
}

/** 独立组合入口（非工作区壳）：有冲突时显示徽标；有同步端口时显示手动同步图标。 */
export function SyncConflictEntry({ planId, syncBound }: SyncConflictEntryProps): JSX.Element | null {
  const sync = useManualPlanSync(planId, syncBound);
  const [notice, setNotice] = useState<(ManualPlanSyncResult & { id: number }) | null>(null);
  if (!sync.enabled) return null;
  if (!sync.hasSyncPort && sync.conflictCount === 0) return null;

  return (
    <>
      <Stack direction="row" spacing={0.25} alignItems="center" data-testid="sync-conflict-entry">
        <SyncConflictBadge planId={planId} count={sync.conflictCount} />
        {sync.hasSyncPort ? (
          <Tooltip title={sync.syncing ? '正在同步…' : '立即同步'}>
            <span>
              <IconButton
                size="small"
                aria-label="立即同步"
                aria-busy={sync.syncing}
                disabled={sync.syncing}
                onClick={() => {
                  void sync.syncNow().then((result) => {
                    setNotice((current) => ({ ...result, id: (current?.id ?? 0) + 1 }));
                  });
                }}
                data-testid="sync-conflict-sync"
              >
                {sync.syncing ? <CircularProgress size={16} /> : <Icon name="sync" size={18} />}
              </IconButton>
            </span>
          </Tooltip>
        ) : null}
      </Stack>
      {notice ? (
        <FloatingNotices>
          <FloatingNotice
            key={notice.id}
            open
            tone={notice.ok ? 'success' : 'danger'}
            onClose={() => setNotice(null)}
            closeLabel="关闭手动同步提示"
          >
            {notice.message}
          </FloatingNotice>
        </FloatingNotices>
      ) : null}
    </>
  );
}
