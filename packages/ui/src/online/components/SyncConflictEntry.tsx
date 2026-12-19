/**
 * 已同步计划的冲突入口。
 * ---------------------------------------------------------------
 * 只对已绑定同步空间的计划显示；进入冲突列表页，也可就地刷新冲突数量。
 * 未绑定计划不发起冲突查询，保持原有页面行为不变。
 */

import Button from '@mui/material/Button';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import { Link } from 'react-router-dom';
import { useAsyncData } from '../hooks/useAsyncData.js';
import { useRefreshOnFocus, useSyncPortRefresh } from '../hooks/useRefreshOnFocus.js';
import { useOnlineServices, type OnlineSyncConflict } from '../services.js';

export interface SyncConflictEntryProps {
  planId: string;
  syncBound: boolean;
}

/** 冲突入口：显示未解决冲突数量、跳转链接与刷新按钮。 */
export function SyncConflictEntry({ planId, syncBound }: SyncConflictEntryProps): JSX.Element | null {
  const services = useOnlineServices();
  const enabled = Boolean(planId && syncBound);
  const state = useAsyncData<OnlineSyncConflict[]>(
    () => (enabled ? services.plans.listSyncConflicts(planId) : Promise.resolve([])),
    [planId, services, enabled],
    enabled,
  );
  useRefreshOnFocus(state.reload, enabled);
  useSyncPortRefresh(state.reload, enabled);

  if (!enabled) return null;

  const conflicts = state.data ?? [];
  const count = conflicts.length;
  const loadingFirst = state.loading && state.data === null;
  return (
    <Stack
      direction="row"
      spacing={1}
      alignItems="center"
      flexWrap="wrap"
      useFlexGap
      data-testid="sync-conflict-entry"
    >
      <Button
        component={Link}
        to={`/plans/${encodeURIComponent(planId)}/conflicts`}
        size="small"
        variant={count > 0 ? 'contained' : 'outlined'}
        color={count > 0 ? 'warning' : 'primary'}
        data-testid="sync-conflict-link"
      >
        {loadingFirst ? '同步冲突…' : count > 0 ? `同步冲突 (${count})` : '同步冲突'}
      </Button>
      <Button
        size="small"
        variant="text"
        onClick={state.reload}
        disabled={state.loading}
        data-testid="sync-conflict-refresh"
      >
        刷新
      </Button>
      {state.error ? (
        <Typography variant="caption" color="error" data-testid="sync-conflict-error">
          冲突状态加载失败，请刷新重试
        </Typography>
      ) : null}
    </Stack>
  );
}
