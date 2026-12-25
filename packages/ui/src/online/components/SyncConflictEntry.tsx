/**
 * 已同步计划的冲突与手动同步入口。
 * ---------------------------------------------------------------
 * 只在已绑定同步空间时显示：存在未解决冲突时显示冲突入口；只要注入了同步端口
 * 就显示手动同步图标（无冲突时也可立即同步并给出结果反馈）。Web 无同步端口，
 * 不显示同步图标。
 */

import { useState } from 'react';
import Badge from '@mui/material/Badge';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import IconButton from '@mui/material/IconButton';
import Snackbar from '@mui/material/Snackbar';
import Stack from '@mui/material/Stack';
import Tooltip from '@mui/material/Tooltip';
import { Link, useLocation } from 'react-router-dom';
import { useAsyncData } from '../hooks/useAsyncData.js';
import { useRefreshOnFocus, useSyncPortRefresh } from '../hooks/useRefreshOnFocus.js';
import { buildOriginState } from '../lib/navigation.js';
import { useOnlineServices, type OnlineSyncConflict } from '../services.js';
import { Icon } from './Icon.js';

export interface SyncConflictEntryProps {
  planId: string;
  syncBound: boolean;
}

/** 冲突与同步入口：有冲突时显示图标；有同步端口时显示手动同步图标。 */
export function SyncConflictEntry({ planId, syncBound }: SyncConflictEntryProps): JSX.Element | null {
  const services = useOnlineServices();
  const location = useLocation();
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState('');
  const [syncHint, setSyncHint] = useState('');
  const enabled = Boolean(planId && syncBound);
  const state = useAsyncData<OnlineSyncConflict[]>(
    () => (enabled ? services.plans.listSyncConflicts(planId) : Promise.resolve([])),
    [planId, services, enabled],
    enabled,
  );
  useRefreshOnFocus(state.reload, enabled);
  useSyncPortRefresh(state.reload, enabled);

  if (!enabled) return null;

  const count = state.data?.length ?? 0;
  const syncPort = services.sync;
  if (!enabled || (!syncPort && count === 0)) return null;

  const handleSync = async (): Promise<void> => {
    if (!syncPort || syncing) return;
    setSyncing(true);
    setSyncError('');
    setSyncHint('');
    try {
      const result = await syncPort.syncNow({ reason: 'manual' });
      state.reload();
      if (result.failure) {
        setSyncError(result.failure.message);
      } else if (result.changedPlanIds.length === 0) {
        if (result.pushedOps === 0 && result.pulledOps === 0 && result.acceptedAcks === 0) {
          setSyncHint('已是最新，没有需要同步的更改。');
        } else {
          setSyncHint(`同步完成：推送 ${result.pushedOps} 条，拉取 ${result.pulledOps} 条。`);
        }
      }
    } catch (error) {
      setSyncError(error instanceof Error ? error.message : '同步失败，请重试');
    } finally {
      setSyncing(false);
    }
  };

  return (
    <>
      <Stack direction="row" spacing={0.25} alignItems="center" data-testid="sync-conflict-entry">
        {count > 0 ? (
          <Tooltip title={`查看同步冲突（${count}）`}>
            <IconButton
              component={Link}
              to={`/plans/${encodeURIComponent(planId)}/conflicts`}
              state={buildOriginState(location)}
              size="small"
              aria-label={`同步冲突 ${count} 个`}
              data-testid="sync-conflict-link"
              sx={{ color: 'var(--warn-ink)' }}
            >
              <Badge badgeContent={count} color="warning" max={99} overlap="circular">
                <Icon name="alert" size={18} />
              </Badge>
            </IconButton>
          </Tooltip>
        ) : null}
        {syncPort ? (
          <Tooltip title={syncing ? '正在同步…' : '立即同步'}>
            <span>
              <IconButton
                size="small"
                aria-label="立即同步"
                aria-busy={syncing}
                disabled={syncing}
                onClick={() => void handleSync()}
                data-testid="sync-conflict-sync"
              >
                {syncing ? <CircularProgress size={16} /> : <Icon name="sync" size={18} />}
              </IconButton>
            </span>
          </Tooltip>
        ) : null}
      </Stack>
      <Snackbar
        open={Boolean(syncError)}
        autoHideDuration={null}
        message={`同步失败：${syncError}`}
        onClose={() => setSyncError('')}
        action={
          <Button color="inherit" size="small" onClick={() => setSyncError('')}>
            关闭
          </Button>
        }
        sx={{ bottom: { xs: 76, sm: 24 } }}
      />
      <Snackbar
        open={Boolean(syncHint)}
        autoHideDuration={2400}
        message={syncHint}
        onClose={() => setSyncHint('')}
        sx={{ bottom: { xs: 76, sm: 24 } }}
      />
    </>
  );
}
