/**
 * 已同步计划的并发冲突列表与解决页（专注子页 · 普通滚动壳）。
 *
 * 冲突视图模型与错误文案来自不依赖 React / MUI 的共享纯模块 `@tripatlas/core/sync`；
 * 每条冲突是否可解决由服务端/本地端口按当前成员角色与本人账单归属计算后下发，
 * 页面只消费 `resolvable`，不再复制第二份权限矩阵或先给按钮再让服务端 403。
 */
import { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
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
import { usePermissions } from '../hooks/usePermissions.js';
import { useBackRoute } from '../hooks/useBackRoute.js';
import { navigateBackSafe } from '../lib/navigation.js';
import { classifyPlanAccessError } from '../lib/planAccess.js';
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
  const permissions = usePermissions(planId || null, state.data?.plan?.owner_user_id);
  useRefreshOnFocus(state.reload, Boolean(planId));
  useSyncPortRefresh(state.reload, Boolean(planId));

  const planAccess = state.error ? classifyPlanAccessError(state.error) : null;
  const noAccess =
    planAccess === 'forbidden' ||
    permissions.forbidden ||
    (permissions.ready &&
      !permissions.error &&
      permissions.role === null &&
      state.data?.plan !== undefined);
  const notFound = planAccess === 'notFound' || (Boolean(planId) && !state.loading && !state.data && !state.error);
  const transient = Boolean(state.error) && planAccess === 'transient';
  const permissionsError = Boolean(permissions.error) && !permissions.forbidden && !noAccess;

  const handleBack = (): void => {
    navigateBackSafe(navigate, location, { fallback: `/plans/${encodeURIComponent(planId)}/itinerary` });
  };
  useBackRoute(handleBack, Boolean(planId));

  if (noAccess) {
    return (
      <Box className="ta-page ta-page--pad" data-testid="sync-conflicts-no-access">
        <div className="ta-notice ta-notice--danger" data-testid="plan-no-access">
          当前账号不是该计划的有效成员，无法访问同步冲突。
        </div>
        <Button component={Link} to="/plans" variant="contained" style={{ marginTop: 14 }} data-testid="plan-no-access-back">
          回到我的计划
        </Button>
      </Box>
    );
  }

  if (notFound) {
    return (
      <Box className="ta-page ta-page--pad">
        <div className="ta-notice ta-notice--info" style={{ marginBottom: 14 }}>
          计划不存在或已被删除。
        </div>
        <Button component={Link} to="/plans" variant="contained">
          回到我的计划
        </Button>
      </Box>
    );
  }

  const conflicts: OnlineSyncConflict[] = state.data?.conflicts ?? [];
  const views = buildSyncConflictViews(
    conflicts.map((conflict) => ({
      conflictId: conflict.conflictId,
      planId: conflict.planId || planId,
      register: conflict.register,
      candidates: conflict.candidates,
      ...(conflict.resolvable !== undefined ? { resolvable: conflict.resolvable } : {}),
      ...(conflict.unresolvableReason !== undefined
        ? { unresolvableReason: conflict.unresolvableReason }
        : {}),
      ...(conflict.unresolvableReasonText !== undefined
        ? { unresolvableReasonText: conflict.unresolvableReasonText }
        : {}),
    })),
  );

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
      // 本页也通过 useRefreshOnFocus 订阅此通知，只发起一次刷新。
      notifySyncConflictsChanged();
    } catch (err) {
      setError(describeSyncErrorFromUnknown(err));
    } finally {
      setBusy(null);
    }
  }

  const loadingBlock = state.loading && !state.data;
  const showHeader = !noAccess;

  return (
    <>
      {showHeader ? (
        <PageHeader
          title="同步冲突"
          onBack={handleBack}
          backTestId="sync-conflicts-back"
          actions={
            <Button
              variant="outlined"
              size="small"
              className="ta-touch-target"
              onClick={state.reload}
              disabled={state.loading}
              data-testid="sync-conflicts-refresh"
            >
              刷新
            </Button>
          }
        />
      ) : null}

      <Box
        className="ta-conflicts-body"
        sx={{ maxWidth: 960, mx: 'auto', width: '100%', px: { xs: 2, md: 3 }, pt: 0, pb: 3 }}
        data-testid="sync-conflicts-page"
      >
        {error ? (
        <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError(null)}>
          {error}
        </Alert>
      ) : null}

      {loadingBlock || (!permissions.ready && !noAccess && !permissions.error && !state.error) ? (
        <Box sx={{ display: 'flex', justifyContent: 'center', py: 6 }}>
          <CircularProgress />
        </Box>
      ) : null}

      {transient && state.error ? (
        <Alert
          severity="error"
          sx={{ mb: 2 }}
          data-testid="sync-conflicts-error"
          action={
            <Button color="inherit" size="small" onClick={state.reload}>
              重试
            </Button>
          }
        >
          {describeSyncErrorFromUnknown(state.error)}
        </Alert>
      ) : null}

      {permissionsError ? (
        <Alert
          severity="error"
          sx={{ mb: 2 }}
          data-testid="sync-conflicts-permissions-error"
          action={
            <Button color="inherit" size="small" onClick={() => void permissions.refresh()}>
              重试
            </Button>
          }
        >
          读取计划权限失败：{permissions.error?.message}
        </Alert>
      ) : null}

      {!state.loading && state.data && permissions.ready && !permissions.error && views.length === 0 ? (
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
                          <summary style={{ cursor: 'pointer', fontSize: 12, color: 'var(--ta-text-muted)' }}>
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
                        {view.canResolve ? (
                          <Box>
                            <Button
                              size="small"
                              variant="contained"
                              className="ta-touch-target"
                              disabled={busy !== null}
                              onClick={() => void handleResolve(conflict, candidate.opId)}
                              data-testid={`sync-conflict-candidate-${candidate.opId}`}
                            >
                              {busy === key ? '正在保留…' : '保留此候选'}
                            </Button>
                          </Box>
                        ) : null}
                      </Stack>
                    </Paper>
                  );
                })}

                {!view.canResolve ? (
                  <Typography
                    variant="caption"
                    color="error"
                    role="alert"
                    data-testid="sync-conflict-unresolvable"
                  >
                    {view.resolutionHint}
                  </Typography>
                ) : (
                  <Typography variant="caption" color="text.secondary">
                    {view.resolutionHint}
                  </Typography>
                )}
              </Stack>
            </Paper>
          );
        })}
      </Stack>
      </Box>
    </>
  );
}

export default SyncConflictsPage;
