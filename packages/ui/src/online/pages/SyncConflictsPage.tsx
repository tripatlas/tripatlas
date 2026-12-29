/**
 * 已同步计划的并发冲突列表与解决页（专注子页 · 普通滚动壳）。
 *
 * 冲突视图模型与错误文案来自不依赖 React / MUI 的共享纯模块 `@tripatlas/core/sync`；
 * 每条冲突是否可解决由服务端/本地端口按当前成员角色与本人账单归属计算后下发，
 * 页面只消费 `resolvable`，不再复制第二份权限矩阵或先给按钮再让服务端 403。
 */
import { useEffect, useId, useState } from 'react';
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

function CandidateSummary({ summary, label }: { summary: string; label: string }): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const characters = Array.from(summary);
  const long = characters.length > 36;
  const action = expanded ? '收起' : '展开全文';
  return (
    <Box>
      <Typography id={id} variant="subtitle1" component="p" sx={{ whiteSpace: 'pre-wrap' }}>
        {long && !expanded ? `${characters.slice(0, 36).join('')}…` : summary}
      </Typography>
      {long ? (
        <Button
          size="small"
          className="ta-touch-target"
          aria-controls={id}
          aria-expanded={expanded}
          aria-label={`${action}，${label}`}
          onClick={() => setExpanded(!expanded)}
        >
          {action}
        </Button>
      ) : null}
    </Box>
  );
}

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
        无法读取该版本详情（可能已被清理或尚未同步到当前设备），可展开“查看详情”核对版本 ID。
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
    <Typography variant="body2" component="div" data-testid={`sync-conflict-version-${versionId}`}>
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
  const [resolveError, setResolveError] = useState<{
    planId: string;
    conflictId: string;
    candidateId: string;
    message: string;
  } | null>(null);
  const resolveErrorId = useId();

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
    setResolveError(null);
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
      setResolveError({
        planId,
        conflictId: conflict.conflictId,
        candidateId,
        message: describeSyncErrorFromUnknown(err),
      });
    } finally {
      setBusy(null);
    }
  }

  const loadingBlock = state.loading || (!permissions.ready && !noAccess && !permissions.error && !state.error);
  const showResults = !state.loading && !state.error && state.data && permissions.ready && !permissions.error;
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
              disabled={loadingBlock}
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
      {loadingBlock ? (
        <Box role="status" sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 1.5, py: 6 }}>
          <CircularProgress size={20} aria-hidden="true" />
          <Typography variant="body2">{state.loading ? '正在读取同步冲突…' : '正在核对处理权限…'}</Typography>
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

      {showResults && views.length === 0 ? (
        <Alert severity="success" data-testid="sync-conflicts-empty">
          当前没有未解决的同步冲突。
        </Alert>
      ) : null}

      <Stack spacing={2}>
        {views.map((view, index) => {
          const conflict = conflicts[index];
          if (!conflict || !showResults) return null;
          const conflictLabel = views.length > 1 ? `冲突 ${index + 1} · ${view.fieldLabel}` : view.fieldLabel;
          return (
            <Paper
              key={view.conflictId}
              variant="outlined"
              sx={{ p: 2, overflowWrap: 'anywhere' }}
              data-testid={`sync-conflict-${view.conflictId}`}
            >
              <Stack spacing={1.5}>
                <Box>
                  <Typography variant="h6" component="h2">{conflictLabel}有不同的修改</Typography>
                  <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
                    {view.canResolve ? '只能保留一项。选择后，其他候选将不再生效。' : view.description}
                  </Typography>
                </Box>

                {view.candidates.map((candidate, position) => {
                  const key = `${conflict.conflictId}:${candidate.opId}`;
                  const number = `候选 ${position + 1}`;
                  const label = `${conflictLabel}，${number}`;
                  const action = busy === key ? `正在保留${number}…` : `保留${number}`;
                  const candidateError = resolveError?.planId === planId &&
                    resolveError.conflictId === conflict.conflictId &&
                    resolveError.candidateId === candidate.opId ? resolveError.message : null;
                  const origin = candidate.origin;
                  const device = origin && 'deviceLabel' in origin && typeof origin.deviceLabel === 'string'
                    ? origin.deviceLabel.trim() : '';
                  return (
                    <Paper key={candidate.candidateId} variant="outlined" sx={{ p: 1.5, bgcolor: 'action.hover' }}>
                      <Stack spacing={1}>
                        <Stack direction="row" alignItems="center" gap={1}>
                          <Chip size="small" label={number} />
                          <Typography variant="caption" color="text.secondary">{device || '设备名称未知'}</Typography>
                        </Stack>
                        {view.register === 'plan/activeVersionId' && typeof candidate.value === 'string' ? (
                          <VersionCandidatePreview planId={planId} versionId={candidate.value} services={services} />
                        ) : (
                          <CandidateSummary summary={candidate.summary} label={label} />
                        )}
                        {view.canResolve ? (
                          <Box>
                            <Button
                              size="small"
                              variant="outlined"
                              className="ta-touch-target"
                              disabled={busy !== null}
                              aria-label={`${action}，${conflictLabel}`}
                              aria-describedby={candidateError ? resolveErrorId : undefined}
                              onClick={() => void handleResolve(conflict, candidate.opId)}
                              data-testid={`sync-conflict-candidate-${candidate.opId}`}
                            >
                              {action}
                            </Button>
                          </Box>
                        ) : null}
                        {candidateError ? (
                          <Alert id={resolveErrorId} severity="error" onClose={() => setResolveError(null)}>
                            {candidateError}
                          </Alert>
                        ) : null}
                      </Stack>
                    </Paper>
                  );
                })}

                <Box component="details">
                  <Box
                    component="summary"
                    aria-label={`查看详情，${conflictLabel}`}
                    sx={{ cursor: 'pointer', typography: 'body2', color: 'text.secondary', py: 1.5 }}
                  >
                    查看详情
                  </Box>
                  <Stack spacing={1}>
                    <Typography variant="caption">寄存器：{view.register} · 冲突 ID：{view.conflictId}</Typography>
                    {view.candidates.map((candidate, position) => (
                      <Box key={candidate.candidateId}>
                        <Typography variant="caption">候选 {position + 1} · {candidate.originLabel} · 原始值</Typography>
                        <Box
                          component="pre"
                          tabIndex={0}
                          aria-label={`${conflictLabel}，候选 ${position + 1} 的原始值`}
                          sx={{ m: 0, p: 1, maxHeight: 220, overflow: 'auto', whiteSpace: 'pre-wrap',
                            borderRadius: 1, bgcolor: 'action.hover', fontSize: 12 }}
                        >
                          {formatSyncConflictValue(candidate.value)}
                        </Box>
                      </Box>
                    ))}
                  </Stack>
                </Box>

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
