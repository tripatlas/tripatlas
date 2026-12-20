/**
 * 已同步计划的冲突与手动同步入口。
 * ---------------------------------------------------------------
 * 只在已绑定同步空间且存在未解决冲突时显示冲突图标；
 * 移动端有同步端口时同时提供手动同步图标（同步后刷新冲突数量）；
 * Web 无同步端口，不显示同步图标。
 */

import { useState } from 'react';
import Badge from '@mui/material/Badge';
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
  if (count === 0) return null;

  const handleSync = async (): Promise<void> => {
    if (!syncPort || syncing) return;
    setSyncing(true);
    setSyncError('');
    try {
      await syncPort.syncNow({ reason: 'manual' });
      state.reload();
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
          <Tooltip title="立即同步">
            <span>
              <IconButton
                size="small"
                aria-label="立即同步"
                disabled={syncing || state.loading}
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
        autoHideDuration={3200}
        message={`同步失败：${syncError}`}
        onClose={() => setSyncError('')}
        sx={{ bottom: { xs: 76, sm: 24 } }}
      />
    </>
  );
}
