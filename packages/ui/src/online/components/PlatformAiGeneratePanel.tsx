/**
 * 平台内 AI 生成面板（「模板生成」页的默认方式）。
 *
 * 流程：表单提交 → 服务端异步任务 → 轮询 → 成功后打开草稿评审页。
 * 模型只返回行程数据，最终由人预览并采纳；这里不直接写行程真源。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type InputHTMLAttributes } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import FormControlLabel from '@mui/material/FormControlLabel';
import MenuItem from '@mui/material/MenuItem';
import Paper from '@mui/material/Paper';
import Radio from '@mui/material/Radio';
import RadioGroup from '@mui/material/RadioGroup';
import TextField from '@mui/material/TextField';
import type { AiGenerationSource } from '@tripatlas/core/ai';
import { useAsyncData } from '../hooks/useAsyncData.js';
import { useAppFeature } from '../appCapabilities.js';
import {
  OnlineApiError,
  useOnlineServices,
  type OnlineKeyValueStorage,
  type OnlinePlanDetail,
  type OnlinePlanSummary,
} from '../services.js';
import type { AiGenerationJob } from '../types/ai.js';
import { newId } from '../lib/format.js';
import { buildReturnState, navigateWithReturn } from '../lib/navigation.js';
import { usePlatformAiFormState } from '../lib/planUiStore.js';

/** 组件属性。 */
export interface PlatformAiGeneratePanelProps {
  plans: OnlinePlanSummary[];
  initialPlanId?: string;
  /** 面板选中计划变化时通知外层同步 URL/模板状态。 */
  onPlanChange?: (planId: string) => void;
}

/** 计算含首尾的行程天数；日期不合法返回 null。 */
function inclusiveDays(from: string | undefined, to: string | undefined): number | null {
  if (!from || !to) return null;
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return Math.floor((end - start) / 86_400_000) + 1;
}

/** 任务进行中？ */
function isActiveJob(job: AiGenerationJob | null): boolean {
  return job?.status === 'queued' || job?.status === 'running';
}

/** 来源展示名。 */
function sourceLabel(source: AiGenerationSource): string {
  return source === 'personal' ? '我的 AI 配置' : '平台 AI';
}

/** 当前计划进行中的任务 id（刷新页面后恢复轮询，避免草稿链接丢失）。 */
function jobStorageKey(planId: string): string {
  return `tripatlas.ai.job.${planId}`;
}

function readStoredJobId(storage: OnlineKeyValueStorage, planId: string): string | null {
  try {
    return storage.getItem(jobStorageKey(planId));
  } catch {
    return null;
  }
}

function writeStoredJobId(storage: OnlineKeyValueStorage, planId: string, jobId: string): void {
  try {
    storage.setItem(jobStorageKey(planId), jobId);
  } catch {
    // 存不下只影响刷新恢复，不影响当前页面轮询。
  }
}

function clearStoredJobId(storage: OnlineKeyValueStorage, planId: string): void {
  try {
    storage.removeItem(jobStorageKey(planId));
  } catch {
    // 同上。
  }
}

/** 平台内生成面板。 */
export function PlatformAiGeneratePanel({
  plans,
  initialPlanId = '',
  onPlanChange,
}: PlatformAiGeneratePanelProps): JSX.Element {
  const services = useOnlineServices();
  const accountsEnabled = useAppFeature('accounts');
  const accountTarget = accountsEnabled ? '/account?focus=ai' : '/settings?focus=ai';
  const accountLabel = accountsEnabled ? '个人管理' : '设置';
  const jobStorage = services.storage.session;
  const navigate = useNavigate();
  const location = useLocation();
  const platformForm = usePlatformAiFormState();
  const restored = platformForm.state;
  const [planId, setPlanId] = useState(() => initialPlanId || restored.planId || '');
  const [extra, setExtra] = useState(() => restored.extra ?? '');
  const [daysInput, setDaysInput] = useState(() => restored.daysInput ?? '');
  const [source, setSource] = useState<AiGenerationSource | ''>(() => {
    const value = restored.source;
    return value === 'personal' || value === 'platform' ? value : '';
  });
  const [job, setJob] = useState<AiGenerationJob | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const [submitFailure, setSubmitFailure] = useState(0);
  useLayoutEffect(() => {
    if (submitFailure) errorRef.current?.scrollIntoView?.({ block: 'center' });
  }, [submitFailure]);
  const mutationRef = useRef<string | null>(null);
  const previousPlanIdRef = useRef<string | null>(null);

  // 表单值提升到路由外 store：跨账号页/资料页返回模板后原值仍在。
  useEffect(() => {
    platformForm.update({ planId, extra, daysInput, source });
  }, [platformForm.identity, planId, extra, daysInput, source]);

  useEffect(() => {
    if (!planId) return;
    onPlanChange?.(planId);
  }, [onPlanChange, planId]);

  /** 计划列表异步到达后选定一个默认计划；已有 initialPlanId/恢复值不被 plans[0] 覆盖。 */
  useEffect(() => {
    if (planId && (plans.some((item) => item.id === planId) || planId === initialPlanId)) return;
    if (planId && plans.length > 0 && !plans.some((item) => item.id === planId)) return;
    if (plans.length === 0) return;
    const preferred = plans.find((item) => item.id === initialPlanId);
    setPlanId(preferred?.id ?? plans[0]!.id);
  }, [plans, initialPlanId, planId]);

  const detailState = useAsyncData<OnlinePlanDetail | undefined>(
    () => (planId ? services.plans.getPlan(planId) : Promise.resolve(undefined)),
    [planId, services],
    Boolean(planId),
  );
  const optionsState = useAsyncData(
    () => services.ai.getGenerationOptions(planId),
    [planId, services],
    Boolean(planId),
  );
  const detail = detailState.data ?? null;
  const options = optionsState.data ?? null;

  useEffect(() => {
    if (previousPlanIdRef.current === planId) return;
    const isInitial = previousPlanIdRef.current === null;
    previousPlanIdRef.current = planId;
    setJob(null);
    setActionError(null);
    mutationRef.current = null;
    // 用户主动切换计划时清空来源/补充要求/天数；首次挂载或从 store 恢复不清空。
    if (isInitial) return;
    setSource('');
    setExtra('');
    setDaysInput('');
  }, [planId]);

  /** 刷新 / 重新进入页面时接回本计划进行中的任务。 */
  useEffect(() => {
    if (!planId) return undefined;
    const storedId = readStoredJobId(jobStorage, planId);
    if (!storedId) return undefined;
    let cancelled = false;
    void services.ai
      .getGeneration(storedId)
      .then((next) => {
        if (cancelled) return;
        if (next.plan_id !== planId) {
          clearStoredJobId(jobStorage, planId);
          return;
        }
        if (next.status === 'queued' || next.status === 'running') {
          setJob(next);
        } else if (next.status === 'succeeded' && next.draft_id) {
          clearStoredJobId(jobStorage, planId);
          navigateWithReturn(navigate, location, `/plans/${encodeURIComponent(next.plan_id)}/drafts/${next.draft_id}`);
        } else {
          clearStoredJobId(jobStorage, planId);
        }
      })
      .catch(() => {
        if (!cancelled) clearStoredJobId(jobStorage, planId);
      });
    return () => {
      cancelled = true;
    };
  }, [planId, navigate, services, jobStorage]);

  /** 其他页面或设备发起生成时，自动接上进行中的任务并展示生成中状态。 */
  useEffect(() => {
    if (!planId || isActiveJob(job)) return undefined;
    let cancelled = false;
    const discover = async (): Promise<void> => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      try {
        const next = await services.ai.getActiveGeneration(planId);
        if (cancelled || !next || (next.status !== 'queued' && next.status !== 'running')) return;
        writeStoredJobId(jobStorage, planId, next.id);
        setJob((previous) => (isActiveJob(previous) ? previous : next));
        setActionError(null);
      } catch {
        // 发现失败不打断当前页面，继续等待下一次轮询。
      }
    };
    void discover();
    const timer = window.setInterval(() => void discover(), 2000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [planId, job, services, jobStorage]);

  useEffect(() => {
    if (!options) return;
    const available = (candidate: AiGenerationSource | ''): candidate is AiGenerationSource =>
      candidate === 'personal'
        ? options.personal_configured
        : candidate === 'platform'
          ? options.platform_available
          : false;
    if (available(source)) return;
    if (options.default_source && available(options.default_source)) setSource(options.default_source);
    else if (options.personal_configured) setSource('personal');
    else if (options.platform_available) setSource('platform');
    else setSource('');
  }, [options, source]);

  const fullDates = Boolean(detail?.date_from && detail?.date_to);
  const partialDate = Boolean(
    detail?.date_from !== undefined &&
      detail?.date_to !== undefined &&
      Boolean(detail?.date_from) !== Boolean(detail?.date_to),
  );
  const computedDays = fullDates ? inclusiveDays(detail?.date_from, detail?.date_to) : null;
  const invalidFullDates = fullDates && computedDays === null;
  const needsDaysInput = !fullDates && !partialDate;
  const enteredDays = Number(daysInput);
  const effectiveDays = fullDates ? computedDays : Number.isInteger(enteredDays) ? enteredDays : null;
  const daysOutOfRange = invalidFullDates || effectiveDays === null || effectiveDays < 1 || effectiveDays > 30;

  const active = isActiveJob(job);
  const busy = submitting || active;
  const destinations = detail?.destinations ?? [];
  const missingDestination = detail !== null && destinations.length === 0;
  const hasSource = source === 'personal' ? Boolean(options?.personal_configured) : Boolean(options?.platform_available);

  /** 轮询任务状态并在成功后进入草稿评审。 */
  useEffect(() => {
    if (!job || (job.status !== 'queued' && job.status !== 'running')) return undefined;
    let cancelled = false;
    const tick = async (): Promise<void> => {
      try {
        const next = await services.ai.getGeneration(job.id);
        if (cancelled) return;
        setJob(next);
        if (next.status === 'succeeded' && next.draft_id) {
          clearStoredJobId(jobStorage, next.plan_id);
          navigateWithReturn(navigate, location, `/plans/${encodeURIComponent(next.plan_id)}/drafts/${next.draft_id}`);
        } else if (next.status === 'failed' || next.status === 'cancelled') {
          clearStoredJobId(jobStorage, next.plan_id);
        }
      } catch (cause) {
        if (!cancelled) setActionError(cause instanceof Error ? cause.message : String(cause));
      }
    };
    const timer = window.setInterval(() => void tick(), 1000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [job, navigate, services, jobStorage]);

  const handleSubmit = useCallback(async (button: HTMLButtonElement): Promise<void> => {
    if (!planId || !options || !source) {
      setActionError('请先选择计划和可用的生成来源。');
      return;
    }
    if (!options.can_generate) {
      setActionError('只有计划拥有者或管理可以发起平台内生成。');
      return;
    }
    if (missingDestination) {
      setActionError('计划缺少目的地，请先补充计划资料。');
      return;
    }
    if (partialDate) {
      setActionError('计划只填写了一个日期，请先补齐出发和返回日期，或清空日期后填写天数。');
      return;
    }
    if (invalidFullDates) {
      setActionError('计划的出发 / 返回日期不合法，请先到计划资料调整。');
      return;
    }
    if (daysOutOfRange) {
      setActionError('请填写 1–30 天的行程天数。');
      return;
    }
    if (!hasSource) {
      setActionError('所选的生成来源当前不可用，请重新选择。');
      return;
    }
    setSubmitting(true);
    setActionError(null);
    setJob(null);
    try {
      const mutationId = mutationRef.current ?? newId('aigen');
      mutationRef.current = mutationId;
      const created = await services.ai.startGeneration(planId, {
        source,
        extra_requirements: extra.trim(),
        ...(needsDaysInput ? { days: effectiveDays ?? undefined } : {}),
        client_mutation_id: mutationId,
      });
      mutationRef.current = null;
      writeStoredJobId(jobStorage, planId, created.id);
      setJob(created);
    } catch (cause) {
      // 网络中断时保留幂等键：用户再次点击会复用同一键，避免重复创建付费任务。
      if (!(cause instanceof OnlineApiError && cause.status === 0)) mutationRef.current = null;
      // 在错误插入并推开按钮前判断用户是否还在提交处；轮询失败不触发滚动。
      const rect = button.getBoundingClientRect();
      if (button.isConnected && rect.bottom > 0 && rect.top < window.innerHeight &&
          (document.activeElement === document.body || document.activeElement === button)) {
        setSubmitFailure(count => count + 1);
      }
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSubmitting(false);
    }
  }, [
    planId,
    options,
    source,
    missingDestination,
    partialDate,
    invalidFullDates,
    daysOutOfRange,
    hasSource,
    extra,
    needsDaysInput,
    effectiveDays,
    services,
    jobStorage,
  ]);

  const handleCancel = useCallback(async (): Promise<void> => {
    if (!job) return;
    setSubmitting(true);
    setActionError(null);
    try {
      const cancelled = await services.ai.cancelGeneration(job.id);
      clearStoredJobId(jobStorage, job.plan_id);
      setJob(cancelled);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSubmitting(false);
    }
  }, [job, services, jobStorage]);

  const handleRetry = useCallback((): void => {
    mutationRef.current = null;
    if (job) clearStoredJobId(jobStorage, job.plan_id);
    setJob(null);
    setActionError(null);
  }, [job, jobStorage]);

  const canSubmit =
    Boolean(planId) &&
    Boolean(options) &&
    Boolean(detail) &&
    Boolean(source) &&
    hasSource &&
    Boolean(options?.can_generate) &&
    !missingDestination &&
    !partialDate &&
    !invalidFullDates &&
    !daysOutOfRange &&
    extra.length <= (options?.max_extra_requirements ?? 2000) &&
    !busy;

  const selectedSourceModel = useMemo(() => {
    if (source === 'personal') return options?.personal_model ?? '';
    return '';
  }, [source, options]);

  if (plans.length === 0) {
    return (
      <Paper variant="outlined" sx={{ p: 2 }} data-testid="platform-ai-no-plans">
        <div style={{ fontWeight: 700, marginBottom: 6 }}>平台内 AI 生成</div>
        <div className="ta-small ta-muted">还没有可选的计划。请先创建一个计划并补充目的地与日期 / 天数。</div>
        <Button variant="contained" component={Link} to="/plans/new" sx={{ mt: 1.5 }}>
          新建计划
        </Button>
      </Paper>
    );
  }

  return (
    <div data-testid="platform-ai-panel">
      <Paper variant="outlined" sx={{ p: 2 }}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap', marginBottom: 10 }}>
          <div style={{ fontWeight: 700 }}>平台内 AI 生成</div>
          <span className="ta-muted ta-small">
            填好要求后由平台调用模型生成，成功只进入待应用草稿，应用到当前行程后生效
          </span>
        </div>

        <div className="ta-filterbar" style={{ marginBottom: 12 }}>
          <TextField
            select
            size="small"
            label="选择计划"
            value={planId}
            onChange={(event) => setPlanId(event.target.value)}
            disabled={busy}
            sx={{ width: { xs: '100%', sm: 280 } }}
            SelectProps={{ inputProps: { 'data-testid': 'platform-ai-plan-select' } }}
          >
            {plans.map((item) => (
              <MenuItem key={item.id} value={item.id}>
                {item.title}
              </MenuItem>
            ))}
          </TextField>
          <div style={{ flex: 1 }} />
          <Button
            variant="outlined"
            component={Link}
            to={accountTarget}
            state={buildReturnState(location)}
            size="small"
            data-testid="platform-ai-config-link"
          >
            个人 AI 配置
          </Button>
        </div>

        {detailState.loading || optionsState.loading ? (
          <div className="ta-skeleton" style={{ height: 90 }} />
        ) : detailState.error ? (
          <div className="ta-notice ta-notice--danger" data-testid="platform-ai-detail-error">
            读取计划资料失败：{detailState.error.message}
            <Button size="small" sx={{ ml: 1 }} onClick={() => void detailState.reload()}>
              重试
            </Button>
          </div>
        ) : optionsState.error ? (
          <div className="ta-notice ta-notice--danger" data-testid="platform-ai-options-error">
            读取生成选项失败：{optionsState.error.message}
            <Button size="small" sx={{ ml: 1 }} onClick={() => void optionsState.reload()}>
              重试
            </Button>
          </div>
        ) : detail && options ? (
          <>
            <div className="ta-small" style={{ lineHeight: 1.9, marginBottom: 12 }} data-testid="platform-ai-plan-summary">
              <b>{detail.title}</b>
              {' · '}
              出发地：{detail.origin || '未填'}
              {' · '}
              目的地：{destinations.join('、') || '未填'}
              {' · '}
              {fullDates
                ? `${detail.date_from} 至 ${detail.date_to}（${invalidFullDates ? '日期范围不合法' : `${computedDays} 天`}）`
                : partialDate
                  ? '日期不完整'
                  : '日期待定'}
              {' · '}
              {detail.travelers} 人
              {detail.budget_min !== undefined || detail.budget_max !== undefined
                ? ` · 预算 ${detail.budget_min ?? '未填'}–${detail.budget_max ?? '未填'} 元`
                : ''}
            </div>

            {!options.can_generate ? (
              <div className="ta-notice ta-notice--warn" style={{ marginBottom: 12 }} data-testid="platform-ai-no-permission">
                只有计划拥有者或管理可以发起平台内生成；当前账号只能查看。
              </div>
            ) : null}

            {missingDestination ? (
              <div className="ta-notice ta-notice--warn" style={{ marginBottom: 12 }} data-testid="platform-ai-missing-destination">
                <span>
                  计划还没有目的地，请先到{' '}
                  <Link
                    to={`/plans/${encodeURIComponent(planId)}/profile`}
                    state={buildReturnState(location)}
                    data-testid="platform-ai-missing-destination-profile-link"
                  >
                    计划资料
                  </Link>{' '}
                  补充后再生成。
                </span>
              </div>
            ) : null}
            {partialDate ? (
              <div className="ta-notice ta-notice--warn" style={{ marginBottom: 12 }} data-testid="platform-ai-partial-date">
                <span>
                  计划只填写了一个日期，请先到{' '}
                  <Link
                    to={`/plans/${encodeURIComponent(planId)}/profile`}
                    state={buildReturnState(location)}
                    data-testid="platform-ai-partial-date-profile-link"
                  >
                    计划资料
                  </Link>{' '}
                  补齐出发和返回日期（或清空日期后在下面填写天数）。
                </span>
              </div>
            ) : null}
            {invalidFullDates ? (
              <div className="ta-notice ta-notice--warn" style={{ marginBottom: 12 }} data-testid="platform-ai-invalid-dates">
                <span>
                  计划的出发 / 返回日期不合法，请先到{' '}
                  <Link
                    to={`/plans/${encodeURIComponent(planId)}/profile`}
                    state={buildReturnState(location)}
                    data-testid="platform-ai-invalid-dates-profile-link"
                  >
                    计划资料
                  </Link>{' '}
                  调整日期。
                </span>
              </div>
            ) : null}

            {!options.personal_configured && !options.platform_available ? (
              <div className="ta-notice ta-notice--warn" style={{ marginBottom: 12 }} data-testid="platform-ai-no-source">
                <span>
                  还没有可用的 AI 服务。你可以先到{' '}
                  <Link
                    to={accountTarget}
                    state={buildReturnState(location)}
                    data-testid="platform-ai-no-source-config-link"
                  >
                    {accountLabel}
                  </Link>{' '}
                  配置自己的 API Key；平台 AI 若已开放会显示在这里。
                </span>
              </div>
            ) : (
              <div style={{ marginBottom: 8 }}>
                <div className="ta-small" style={{ fontWeight: 600, marginBottom: 2 }}>使用哪个 AI</div>
                <RadioGroup
                  row
                  value={source}
                  onChange={(event) => {
                    setSource(event.target.value as AiGenerationSource);
                    setActionError(null);
                  }}
                  data-testid="platform-ai-source-group"
                >
                  <FormControlLabel
                    value="personal"
                    disabled={!options.personal_configured || busy}
                    control={
                      <Radio
                        size="small"
                        inputProps={{ 'data-testid': 'platform-ai-source-personal' } as InputHTMLAttributes<HTMLInputElement>}
                      />
                    }
                    label={
                      <span className="ta-small">
                        我的 AI 配置{options.personal_configured && options.personal_model ? `（${options.personal_model}）` : '（未配置）'}
                      </span>
                    }
                  />
                  <FormControlLabel
                    value="platform"
                    disabled={!options.platform_available || busy}
                    control={
                      <Radio
                        size="small"
                        inputProps={{ 'data-testid': 'platform-ai-source-platform' } as InputHTMLAttributes<HTMLInputElement>}
                      />
                    }
                    label={
                      <span className="ta-small">
                        平台 AI
                        {options.platform_available
                          ? `（由平台统一提供 · 今日剩余 ${options.platform_remaining ?? 0} 次）`
                          : '（暂未开放）'}
                      </span>
                    }
                  />
                </RadioGroup>
                <div className="ta-small" style={{ color: 'var(--body-ink)', overflowWrap: 'anywhere' }} data-testid="platform-ai-source-note">
                  {source
                    ? `本次将使用「${sourceLabel(source)}」${selectedSourceModel ? ` · ${selectedSourceModel}` : ''}；如果调用失败不会自动改用另一个来源。`
                    : '请选择一个可用的来源。'}
                </div>
              </div>
            )}

            {options.geocoding_enabled === false ? (
              <p className="ta-small" style={{ color: 'var(--body-ink)' }} data-testid="platform-ai-geocoding-off">
                未启用在线坐标解析。地点将使用 AI 坐标或离线城市中心，可在草稿中通过「地图选点」调整。
              </p>
            ) : null}

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, marginTop: 10 }}>
              {needsDaysInput ? (
                <TextField
                  size="small"
                  type="number"
                  label="行程天数"
                  value={daysInput}
                  onChange={(event) => {
                    setDaysInput(event.target.value);
                    setActionError(null);
                  }}
                  disabled={busy}
                  placeholder="1–30"
                  helperText={daysInput && daysOutOfRange ? '请输入 1–30 的整数' : '计划日期待定，请填写天数'}
                  error={Boolean(daysInput) && daysOutOfRange}
                  inputProps={{ min: 1, max: 30, 'data-testid': 'platform-ai-days' }}
                  sx={{ width: 170 }}
                />
              ) : (
                <div className="ta-small ta-muted" style={{ alignSelf: 'center' }} data-testid="platform-ai-days-fixed">
                  {computedDays ? `按计划日期生成 ${computedDays} 天行程` : '请先修正计划日期'}
                </div>
              )}
            </div>

            <TextField
              size="small"
              multiline
              minRows={3}
              maxRows={8}
              fullWidth
              label="补充要求（可选）"
              value={extra}
              onChange={(event) => {
                setExtra(event.target.value);
                setActionError(null);
              }}
              disabled={busy}
              placeholder="例如：节奏慢一点、带老人少爬山、想去当地菜市场、住宿想要安静"
              helperText={`${extra.length} / ${options.max_extra_requirements} 字 · 只会发送计划资料与这段要求，不包含账单、结算或成员账号信息`}
              error={extra.length > options.max_extra_requirements}
              inputProps={{ 'data-testid': 'platform-ai-extra', maxLength: options.max_extra_requirements }}
              sx={{ mt: 1.5 }}
            />

            {actionError ? (
              <div ref={errorRef} role="alert" className="ta-notice ta-notice--danger" style={{ marginTop: 12 }} data-testid="platform-ai-error">
                {actionError}
              </div>
            ) : null}

            {/* 任务状态 */}
            {job ? (
              <div
                className={
                  job.status === 'failed'
                    ? 'ta-notice ta-notice--danger'
                    : job.status === 'cancelled'
                      ? 'ta-notice ta-notice--warn'
                      : 'ta-notice ta-notice--info'
                }
                style={{ marginTop: 12 }}
                data-testid="platform-ai-job"
              >
                {job.status === 'queued' || job.status === 'running' ? (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                    <CircularProgress size={16} />
                    {job.status === 'queued' ? '已提交，排队中…' : '正在生成行程，请稍候…'}（{sourceLabel(job.source)}{job.source === 'personal' && job.model ? ` · ${job.model}` : ''}）
                  </span>
                ) : job.status === 'succeeded' ? (
                  '生成成功，正在打开待审草稿…'
                ) : job.status === 'cancelled' ? (
                  '已取消本次生成，不会产生草稿。'
                ) : (
                  `生成失败：${job.error_message ?? '请稍后重试'}`
                )}
              </div>
            ) : null}

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 14 }}>
              {!active ? (
                <Button
                  variant="contained"
                  onClick={(event) => {
                    mutationRef.current = null;
                    void handleSubmit(event.currentTarget);
                  }}
                  disabled={!canSubmit}
                  data-testid="platform-ai-submit"
                >
                  {submitting ? '提交中…' : job && (job.status === 'failed' || job.status === 'cancelled') ? '重新生成' : '开始生成'}
                </Button>
              ) : (
                <Button
                  variant="outlined"
                  color="warning"
                  onClick={() => void handleCancel()}
                  disabled={submitting}
                  data-testid="platform-ai-cancel"
                >
                  取消生成
                </Button>
              )}
              {job && (job.status === 'failed' || job.status === 'cancelled') ? (
                <Button variant="text" onClick={handleRetry} data-testid="platform-ai-dismiss" disabled={submitting}>
                  收起提示
                </Button>
              ) : null}
            </div>
          </>
        ) : (
          <div className="ta-small ta-muted">请选择一个计划。</div>
        )}
      </Paper>
    </div>
  );
}

export default PlatformAiGeneratePanel;
