/**
 * 已同步计划的并发冲突列表与解决页。
 *
 * 冲突视图模型与错误文案来自不依赖 React / MUI 的共享纯模块 `@tripatlas/core/sync`，
 * 与本地端语义一致；本页只负责拉取冲突、选择候选与调用解决命令。
 */

import { useEffect, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Paper,
  Stack,
  Typography,
} from '@mui/material';
import { newId } from '@tripatlas/core/format';
import {
  buildSyncConflictViews,
  describeSyncErrorFromUnknown,
  formatSyncConflictValue,
} from '@tripatlas/core/sync';

import { PageHeader } from '../components/PageHeader.js';
import { useAsyncData } from '../hooks/useAsyncData.js';
import {
  notifySyncConflictsChanged,
  useRefreshOnFocus,
  useSyncPortRefresh,
} from '../hooks/useRefreshOnFocus.js';
import { navigateBack } from '../lib/navigation.js';
import type { ItineraryVersionDetail } from '../types/domain.js';
import { useOnlineServices, type OnlineServices, type OnlineSyncConflict } from '../services.js';

/** 生效行程指针冲突的候选预览：把版本 id 还原成版本号、创建时间、备注与每日标题。 */
function VersionCandidatePreview({
  planId,
  versionId,
  services,
}: {
  planId: string;
  versionId: string;
  services: OnlineServices;
}): JSX.Element {
  const [detail, setDetail] = useState<ItineraryVersionDetail | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    setDetail(null);
    setFailed(false);
    void services.itinerary
      .getVersionDetail(planId, versionId)
      .then((value) => {
        if (!cancelled) setDetail(value);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [planId, services, versionId]);
  if (failed) {
    return (
      <Typography variant="caption" color="text.secondary" data-testid={`sync-conflict-version-${versionId}`}>
        无法读取该版本详情（可能已被清理或尚未同步到当前设备），将按版本 ID 保留所选内容。
      </Typography>
    );
  }
  if (!detail) {
    return (
      <Typography variant="caption" color="text.secondary" data-testid={`sync-conflict-version-${versionId}`}>
        正在读取选中版本的信息…
      </Typography>
    );
  }
  const days = detail.trip.days
    .slice(0, 3)
    .map((day, index) => `D${index + 1} ${day.title || '未命名'}`)
    .join(' · ');
  const moreDays = detail.trip.days.length > 3 ? ` 等 ${detail.trip.days.length} 天` : '';
  return (
    <Typography variant="caption" component="div" color="text.secondary" data-testid={`sync-conflict-version-${versionId}`}>
      {detail.kind === 'snapshot' ? '未编号快照' : `版本 v${detail.version_no}`} · 创建于 {detail.created_at}
      {detail.note ? ` · ${detail.note}` : ''}
      {days ? ` · ${days}${moreDays}` : ''}
    </Typography>
  );
}

export function SyncConflictsPage(): JSX.Element {
  const { planId = '' } = useParams<{ planId: string }>();
  const location = useLocation();
  const navigate = useNavigate();
  const services = useOnlineServices();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const state = useAsyncData(
    async () => {
      const [plan, conflicts] = await Promise.all([
        services.plans.getPlan(planId),
        services.plans.listSyncConflicts(planId),
      ]);
      return { plan, conflicts };
    },
    [planId, services],
    Boolean(planId),
  );

  useRefreshOnFocus(state.reload, Boolean(planId));
  useSyncPortRefresh(state.reload, Boolean(planId));

  const conflicts: OnlineSyncConflict[] = state.data?.conflicts ?? [];
  const views = buildSyncConflictViews(
    conflicts.map((conflict) => ({
      conflictId: conflict.conflictId,
      planId: conflict.planId || planId,
      register: conflict.register,
      candidates: conflict.candidates,
    })),
  );

  function handleBack() {
    navigateBack(location, navigate, `/plans/${encodeURIComponent(planId)}/profile`);
  }

  async function handleResolve(conflict: OnlineSyncConflict, candidateId: string) {
    setBusy(`${conflict.conflictId}:${candidateId}`);
    setError(null);
    try {
      await services.plans.resolveSyncConflict(
        planId,
        conflict.conflictId,
        { candidateId },
        newId('mut'),
      );
      state.reload();
      notifySyncConflictsChanged();
    } catch (err) {
      setError(describeSyncErrorFromUnknown(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <Box
      sx={{ maxWidth: 960, mx: 'auto', width: '100%', px: { xs: 2, md: 3 }, py: 3 }}
      data-testid="sync-conflicts-page"
    >
      <PageHeader
        title="同步冲突"
        onBack={handleBack}
        backTestId="sync-conflicts-back"
        actions={
          <Button
            variant="outlined"
            size="small"
            onClick={state.reload}
            disabled={state.loading}
            data-testid="sync-conflicts-refresh"
          >
            刷新
          </Button>
        }
      />

      {error ? (
        <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError(null)}>
          {error}
        </Alert>
      ) : null}

      {state.loading && !state.data ? (
        <Box sx={{ display: 'flex', justifyContent: 'center', py: 6 }}>
          <CircularProgress />
        </Box>
      ) : null}

      {state.error ? (
        <Alert severity="error" sx={{ mb: 2 }} data-testid="sync-conflicts-error">
          {describeSyncErrorFromUnknown(state.error)}
        </Alert>
      ) : null}

      {!state.loading && state.data && views.length === 0 ? (
        <Alert severity="success" data-testid="sync-conflicts-empty">
          当前没有未解决的同步冲突。
        </Alert>
      ) : null}

      <Stack spacing={2}>
        {views.map((view, index) => {
          const conflict = conflicts[index];
          if (!conflict) return null;
          return (
            <Paper
              key={view.conflictId}
              variant="outlined"
              sx={{ p: 2 }}
              data-testid={`sync-conflict-${view.conflictId}`}
            >
              <Stack spacing={1.5}>
                <Box>
                  <Stack direction="row" alignItems="center" spacing={1} flexWrap="wrap">
                    <Typography variant="h6">{view.title}</Typography>
                    <Chip size="small" label={view.fieldLabel} />
                  </Stack>
                  <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
                    {view.description}
                  </Typography>
                  <Typography variant="caption" color="text.secondary">
                    寄存器：{view.register} · 冲突 ID：{view.conflictId}
                  </Typography>
                </Box>

                {view.candidates.map((candidate) => {
                  const key = `${conflict.conflictId}:${candidate.opId}`;
                  return (
                    <Paper key={candidate.candidateId} variant="outlined" sx={{ p: 1.5, bgcolor: 'action.hover' }}>
                      <Stack spacing={1}>
                        <Stack direction="row" alignItems="center" spacing={1} flexWrap="wrap">
                          <Typography variant="subtitle2">{candidate.summary}</Typography>
                          <Chip size="small" variant="outlined" label={candidate.originLabel} />
                        </Stack>
                        {view.register === 'plan/activeVersionId' && typeof candidate.value === 'string' ? (
                          <VersionCandidatePreview planId={planId} versionId={candidate.value} services={services} />
                        ) : null}
                        <details>
                          <summary style={{ cursor: 'pointer', fontSize: 12, color: 'var(--ta-text-muted, #667085)' }}>
                            查看原始值
                          </summary>
                          <Box
                            component="pre"
                            sx={{
                              m: 0,
                              mt: 1,
                              p: 1,
                              maxHeight: 220,
                              overflow: 'auto',
                              borderRadius: 1,
                              bgcolor: 'background.paper',
                              fontSize: 12,
                            }}
                          >
                            {formatSyncConflictValue(candidate.value)}
                          </Box>
                        </details>
                        <Box>
                          <Button
                            size="small"
                            variant="contained"
                            disabled={busy !== null || !view.canResolve}
                            onClick={() => void handleResolve(conflict, candidate.opId)}
                            data-testid={`sync-conflict-candidate-${candidate.opId}`}
                          >
                            {busy === key ? '正在保留…' : '保留此候选'}
                          </Button>
                        </Box>
                      </Stack>
                    </Paper>
                  );
                })}

                <Typography
                  variant="caption"
                  color={view.canResolve ? 'text.secondary' : 'error'}
                  role={view.canResolve ? undefined : 'alert'}
                  data-testid={view.canResolve ? undefined : 'sync-conflict-unresolvable'}
                >
                  {view.resolutionHint}
                </Typography>
              </Stack>
            </Paper>
          );
        })}
      </Stack>
    </Box>
  );
}

export default SyncConflictsPage;
