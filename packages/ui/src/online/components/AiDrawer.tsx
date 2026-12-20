/**
 * 「和 AI 改」抽屉。
 *
 * 两种方式：
 * 1. 平台 AI：基于当前行程整份改写，生成待审草稿后进入评审页；
 * 2. 外部 AI：按通道展示 MCP 直接连接、HTML 任务包、只读文本与只读链接。
 *
 * 局部范围（某一天 / 交通 / 住宿 / 预算 / 只要样式）暂不支持整份改写，统一置灰。
 */
import { useCallback, useEffect, useMemo, useState, type InputHTMLAttributes } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Checkbox from '@mui/material/Checkbox';
import Divider from '@mui/material/Divider';
import Drawer from '@mui/material/Drawer';
import FormControlLabel from '@mui/material/FormControlLabel';
import IconButton from '@mui/material/IconButton';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import useMediaQuery from '@mui/material/useMediaQuery';
import { Icon } from './Icon.js';

import type { TripData } from '@tripatlas/core/types';

import type {
  AiChannels,
  AiGenerationOptionsView,
  AiGenerationSource,
} from '../types/ai.js';
import { useOnlineServices } from '../services.js';
import { useAppFeature } from '../appCapabilities.js';
import { useMcpAccess } from '../hooks/useMcpAccess.js';
import { McpConnectionPanel } from './McpConnectionPanel.js';
import { McpPromptBlock } from './McpPromptBlock.js';
import { copyText, downloadText } from '../lib/clipboard.js';
import { resolveShareUrl } from '../host.js';
import { buildMcpPrompt, buildReadonlyLink } from '../lib/aiAccess.js';
import { buildOriginState } from '../lib/navigation.js';
import { newId } from '../lib/format.js';
import {
  buildTaskPackage,
  SCENARIO_GUIDE,
  SCENARIO_LABELS,
  type ScenarioId,
  type TaskPackage,
} from '../lib/taskPackage.js';
import type { Permissions } from '../hooks/usePermissions.js';

/** 抽屉属性。 */
export interface AiDrawerProps {
  open: boolean;
  onClose: () => void;
  trip: TripData;
  planId: string;
  /** 当前生效版本 ID；基于当前行程改写时作为基准版本。 */
  baseVersionId?: string;
  /** 当前生效版本号（仅用于界面展示）。 */
  baseVersionNo?: number;
  permissions: Permissions;
}

/** 场景卡顺序。 */
const SCENARIO_ORDER: readonly ScenarioId[] = ['plan', 'tired', 'rain', 'budget', 'restyle', 'recolor'];

/** 暂不支持的局部范围（显示但置灰）。 */
const DISABLED_SCOPES: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'day', label: '某一天' },
  { value: 'transport', label: '交通' },
  { value: 'stay', label: '住宿' },
  { value: 'budget', label: '预算' },
  { value: 'style', label: '只要样式' },
];

/** 默认通道状态。 */
const DEFAULT_CHANNELS: AiChannels = {
  mcp: { enabled: false, endpoint: '/api/mcp', token_ready: false },
  html: true,
  readonly_text: true,
};

function selectedBoxSx(selected: boolean, disabled = false): Record<string, unknown> {
  return {
    cursor: disabled ? 'not-allowed' : 'pointer',
    userSelect: 'none',
    px: 1.5,
    py: 1,
    borderRadius: 1,
    border: '1px solid',
    borderColor: selected ? 'var(--accent)' : 'var(--line-strong)',
    background: selected ? 'color-mix(in srgb, var(--accent) 10%, transparent)' : 'transparent',
    color: disabled ? 'var(--muted)' : selected ? 'var(--accent)' : 'var(--ink)',
    fontWeight: selected ? 600 : 400,
    fontSize: 13,
    opacity: disabled ? 0.55 : 1,
    transition: 'all .12s',
  };
}

/** 「和 AI 改」抽屉。 */
export function AiDrawer({
  open,
  onClose,
  trip,
  planId,
  baseVersionId,
  baseVersionNo,
  permissions,
}: AiDrawerProps): JSX.Element {
  const navigate = useNavigate();
  const location = useLocation();
  const accountsEnabled = useAppFeature('accounts');
  const accountTarget = accountsEnabled ? '/account' : '/settings';
  const accountLabel = accountsEnabled ? '个人管理' : '设置';
  const isMobile = useMediaQuery('(max-width:768px)');
  const [mode, setMode] = useState<'platform' | 'external'>('platform');
  const [scenario, setScenario] = useState<ScenarioId>('plan');
  const [includeBudget, setIncludeBudget] = useState(true);
  const [includeMembers, setIncludeMembers] = useState(false);
  const [channels, setChannels] = useState<AiChannels>(DEFAULT_CHANNELS);
  const [externalChannel, setExternalChannel] = useState<'mcp' | 'package'>('package');
  const [channelPicked, setChannelPicked] = useState(false);
  const [promptCopied, setPromptCopied] = useState(false);
  const services = useOnlineServices();
  const mcp = useMcpAccess(open);
  const [options, setOptions] = useState<AiGenerationOptionsView | null>(null);
  const [source, setSource] = useState<AiGenerationSource | ''>('');
  const [scenarioRequirement, setScenarioRequirement] = useState('');
  const [requirement, setRequirement] = useState('');
  const [platformBusy, setPlatformBusy] = useState(false);
  const [platformError, setPlatformError] = useState<string | null>(null);
  const [platformStatus, setPlatformStatus] = useState('');
  const [jobId, setJobId] = useState<string | null>(null);
  const [result, setResult] = useState<TaskPackage | null>(null);
  const [readonlyUrl, setReadonlyUrl] = useState<string | null>(null);
  const [readonlyBusy, setReadonlyBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState('');

  const canRead = permissions.can('itinerary:read');
  const canWrite = permissions.can('itinerary:write');
  const canShare = permissions.can('share:manage');

  const planTitle = (trip.title ?? '').trim() || '我的行程';

  useEffect(() => {
    if (!open) return undefined;
    let alive = true;
    void services.ai.getChannels(planId)
      .then((value) => {
        if (alive) setChannels(value);
      })
      .catch(() => {
        if (alive) setChannels(DEFAULT_CHANNELS);
      });
    void services.ai.getGenerationOptions(planId)
      .then((value) => {
        if (alive) setOptions(value);
      })
      .catch((cause: unknown) => {
        if (alive) {
          setOptions(null);
          setPlatformError(cause instanceof Error ? cause.message : '读取 AI 配置失败');
        }
      });
    return () => {
      alive = false;
    };
  }, [open, planId, services]);

  useEffect(() => {
    if (!options) return;
    const available = (value: AiGenerationSource | ''): value is AiGenerationSource =>
      value === 'personal'
        ? options.personal_configured
        : value === 'platform'
          ? options.platform_available
          : false;
    if (source && available(source)) return;
    setSource(
      options.default_source && available(options.default_source)
        ? options.default_source
        : options.personal_configured
          ? 'personal'
          : options.platform_available
            ? 'platform'
            : '',
    );
  }, [options, source]);

  /** 轮询生成任务，成功后跳到草稿评审。 */
  useEffect(() => {
    if (!jobId) return undefined;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async (): Promise<void> => {
      try {
        const job = await services.ai.getGeneration(jobId);
        if (stopped) return;
        if (job.status === 'succeeded' && job.draft_id) {
          setJobId(null);
          setPlatformBusy(false);
          setPlatformStatus('生成完成，正在打开待审草稿…');
          onClose();
          navigate(`/plans/${planId}/drafts/${job.draft_id}`, { state: buildOriginState(location) });
          return;
        }
        if (job.status === 'failed' || job.status === 'cancelled') {
          setJobId(null);
          setPlatformBusy(false);
          setPlatformError(job.error_message ?? (job.status === 'cancelled' ? '已取消本次改写' : '改写失败，请稍后重试'));
          setPlatformStatus('');
          return;
        }
        setPlatformStatus(job.status === 'queued' ? '已提交，排队中…' : '正在改写整份行程，请稍候…');
      } catch (cause) {
        if (stopped) return;
        setJobId(null);
        setPlatformBusy(false);
        setPlatformError(cause instanceof Error ? cause.message : '读取生成进度失败');
        setPlatformStatus('');
        return;
      }
      timer = setTimeout(() => void poll(), 1000);
    };
    timer = setTimeout(() => void poll(), 800);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [jobId, navigate, onClose, planId, services]);

  const handleCopy = useCallback(async (text: string, message: string): Promise<void> => {
    const ok = await copyText(text);
    setToast(ok ? message : '复制失败，请手动复制');
  }, []);

  const handlePlatformSubmit = useCallback(async (): Promise<void> => {
    if (!source || platformBusy) return;
    setPlatformBusy(true);
    setPlatformError(null);
    setPlatformStatus('正在提交…');
    const parts = [scenarioRequirement.trim(), requirement.trim()].filter(Boolean);
    try {
      const job = await services.ai.startGeneration(planId, {
        source,
        mode: 'edit',
        ...(baseVersionId !== undefined ? { base_version_id: baseVersionId } : {}),
        extra_requirements: parts.join('\n') || SCENARIO_GUIDE[scenario],
        client_mutation_id: newId('mut'),
      });
      setJobId(job.id);
      setPlatformStatus(job.status === 'queued' ? '已提交，排队中…' : '正在改写整份行程，请稍候…');
    } catch (cause) {
      setPlatformBusy(false);
      setPlatformStatus('');
      setPlatformError(cause instanceof Error ? cause.message : '提交改写任务失败');
    }
  }, [baseVersionId, planId, platformBusy, requirement, scenario, scenarioRequirement, source]);

  const handleGenerate = useCallback(async (): Promise<void> => {
    setBusy(true);
    try {
      const pkg = buildTaskPackage({
        trip,
        scope: 'all',
        scenario,
        requirement: requirement.trim(),
        includeBudget,
        includeMembers,
      });
      await downloadText(pkg.fileName, pkg.html, 'text/html;charset=utf-8');
      const copied = await copyText(pkg.opening);
      setResult(pkg);
      setToast(copied ? '开场白已复制，任务包已下载' : '任务包已下载，开场白请手动复制');
    } catch (cause) {
      setToast(cause instanceof Error ? cause.message : '生成材料失败');
    } finally {
      setBusy(false);
    }
  }, [includeBudget, includeMembers, requirement, scenario, trip]);

  const handleReadonly = useCallback(async (): Promise<void> => {
    setBusy(true);
    try {
      const text = await services.ai.getTxt(planId);
      const base = (trip.title ?? '').trim() || '我的行程';
      await downloadText(`${base}-只读.txt`, text, 'text/plain;charset=utf-8');
      setToast('只读文件已下载');
    } catch {
      setToast('暂时拿不到只读材料，请先用「下载任务包」');
    } finally {
      setBusy(false);
    }
  }, [planId, trip.title]);

  const handleCreateReadonlyLink = useCallback(async (): Promise<void> => {
    setReadonlyBusy(true);
    try {
      const created = await services.share.createShareLink(planId, {
        include_budget: true,
        show_members: false,
        include_notes: false,
        mode: 'latest',
        show_map: false,
      });
      const origin = resolveShareUrl('/').replace(/\/$/, '');
      const url = buildReadonlyLink(planId, created.token, origin);
      setReadonlyUrl(url);
      setToast('只读链接已生成');
    } catch (cause) {
      setToast(cause instanceof Error ? cause.message : '生成只读链接失败');
    } finally {
      setReadonlyBusy(false);
    }
  }, [planId]);

  const mcpAccess = mcp.access;
  const mcpEndpoint = mcpAccess?.endpoint ?? channels.mcp.endpoint;
  const mcpEnabled = Boolean(channels.mcp.enabled || mcpAccess?.enabled);
  const mcpReady = Boolean(mcpEnabled && mcpAccess?.has_token && mcpAccess?.token);
  const mcpRequirement = useMemo(
    () => [SCENARIO_GUIDE[scenario], requirement.trim()].filter(Boolean).join('\n'),
    [scenario, requirement],
  );
  const mcpPrompt = useMemo(
    () =>
      buildMcpPrompt({
        mode: 'edit',
        planId,
        planTitle,
        endpoint: mcpEndpoint,
        requirement: mcpRequirement,
      }),
    [mcpEndpoint, mcpRequirement, planId, planTitle],
  );

  useEffect(() => {
    if (mode !== 'external') return;
    if (channelPicked) return;
    setExternalChannel(mcpEnabled ? 'mcp' : 'package');
  }, [mode, channelPicked, mcpEnabled]);

  useEffect(() => {
    setPromptCopied(false);
  }, [mcpPrompt]);

  const platformAvailable = Boolean(
    options?.can_generate && canWrite && source && (source === 'personal' ? options.personal_configured : options.platform_available),
  );

  const sourceHint = useMemo(() => {
    if (!options) return '';
    if (!options.personal_configured && !options.platform_available) {
      return '尚未配置个人 AI，平台 AI 也暂不可用。';
    }
    return '';
  }, [options]);

  return (
    <Drawer
      anchor="right"
      open={open}
      onClose={onClose}
      data-testid="ai-drawer"
      PaperProps={isMobile ? { sx: { width: '100vw' } } : undefined}
    >
      <Box
        sx={{
          width: { xs: '100%', sm: 400 },
          maxWidth: { xs: '100vw', sm: '94vw' },
          height: '100%',
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
        }}
      >
        {isMobile ? (
          <Box className="ta-ai-drawer__bar">
            <Typography component="h2" sx={{ fontSize: 16, fontWeight: 700, m: 0 }}>
              和 AI 改
            </Typography>
            <IconButton size="small" aria-label="关闭" onClick={onClose} data-testid="ai-drawer-close">
              <Icon name="close" size={20} />
            </IconButton>
          </Box>
        ) : null}
        <Box
          sx={{
            flex: 1,
            minHeight: 0,
            overflowY: 'auto',
            overscrollBehavior: 'contain',
            p: 2,
            display: 'flex',
            flexDirection: 'column',
            gap: 1.5,
          }}
        >
        {!isMobile ? (
          <Box>
            <Typography variant="h6" sx={{ fontSize: 17, fontWeight: 700 }}>
              和 AI 改
            </Typography>
            <Typography sx={{ mt: 0.5, fontSize: 12.5, color: 'text.secondary' }}>
              可以直接让平台 AI 整份改写，也可以把材料交给外部 AI 处理。
            </Typography>
          </Box>
        ) : (
          <Typography sx={{ fontSize: 12, color: 'text.secondary', lineHeight: 1.6 }}>
            可以直接让平台 AI 整份改写，也可以把材料交给外部 AI 处理。
          </Typography>
        )}

        <Box role="tablist" aria-label="AI 修改方式" sx={{ display: 'flex', gap: 1 }}>
          <Button
            role="tab"
            aria-selected={mode === 'platform'}
            variant={mode === 'platform' ? 'contained' : 'outlined'}
            size="small"
            data-testid="ai-mode-platform"
            onClick={() => setMode('platform')}
            sx={{ flex: 1 }}
          >
            平台 AI 改写
          </Button>
          <Button
            role="tab"
            aria-selected={mode === 'external'}
            variant={mode === 'external' ? 'contained' : 'outlined'}
            size="small"
            data-testid="ai-mode-external"
            onClick={() => setMode('external')}
            sx={{ flex: 1 }}
          >
            外部 AI 接入
          </Button>
        </Box>

        <Divider />

        {/* 改哪儿：目前只支持整份改写，其余置灰。 */}
        <Box>
          <Typography sx={{ fontSize: 13, fontWeight: 600, mb: 0.75 }}>改哪儿</Typography>
          <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1 }}>
            <Box role="button" data-testid="ai-scope-all" aria-pressed="true" sx={selectedBoxSx(true)}>
              整份
            </Box>
            {DISABLED_SCOPES.map((option) => (
              <Box
                key={option.value}
                role="button"
                aria-disabled="true"
                data-testid={`ai-scope-${option.value}`}
                title="暂不支持局部改写，先按整份行程修改"
                sx={selectedBoxSx(false, true)}
              >
                {option.label}
              </Box>
            ))}
          </Box>
          <Typography sx={{ mt: 0.5, fontSize: 11.5, color: 'text.secondary' }}>
            局部改写与按天合并暂未开放，当前按整份行程修改并生成新版本。
          </Typography>
        </Box>

        {/* 想干什么（场景卡） */}
        <Box>
          <Typography sx={{ fontSize: 13, fontWeight: 600, mb: 0.75 }}>想干什么</Typography>
          <Box className="ta-chipgrid ta-ai-scenarios">
            {SCENARIO_ORDER.map((id) => (
              <Box
                key={id}
                role="button"
                data-testid={`ai-scenario-${id}`}
                aria-pressed={scenario === id}
                onClick={() => {
                  setScenario(id);
                  setScenarioRequirement(SCENARIO_GUIDE[id]);
                }}
                sx={selectedBoxSx(scenario === id)}
              >
                {SCENARIO_LABELS[id]}
              </Box>
            ))}
          </Box>
        </Box>

        <TextField
          label="修改要求（可选）"
          value={requirement}
          onChange={(event) => setRequirement(event.target.value)}
          multiline
          minRows={2}
          size="small"
          fullWidth
          inputProps={{ 'data-testid': 'ai-edit-requirement', maxLength: 2000 } as InputHTMLAttributes<HTMLInputElement>}
          placeholder="例如：第二天下午改去喜洱骑行，整体节奏放慢一点"
        />

        {mode === 'platform' ? (
          <>
            <Box>
              <Typography sx={{ fontSize: 13, fontWeight: 600, mb: 0.75 }}>AI 来源</Typography>
              <Box sx={{ display: 'flex', gap: 1 }}>
                <Box
                  role="button"
                  data-testid="ai-source-personal"
                  aria-pressed={source === 'personal'}
                  aria-disabled={!options?.personal_configured}
                  onClick={() => {
                    if (options?.personal_configured) setSource('personal');
                  }}
                  sx={{ ...selectedBoxSx(source === 'personal', !options?.personal_configured), flex: 1 }}
                >
                  我的 AI 配置
                  {options?.personal_model ? (
                    <span style={{ display: 'block', fontSize: 11, fontWeight: 400 }}>
                      {options.personal_model}
                    </span>
                  ) : null}
                </Box>
                <Box
                  role="button"
                  data-testid="ai-source-platform"
                  aria-pressed={source === 'platform'}
                  aria-disabled={!options?.platform_available}
                  onClick={() => {
                    if (options?.platform_available) setSource('platform');
                  }}
                  sx={{ ...selectedBoxSx(source === 'platform', !options?.platform_available), flex: 1 }}
                >
                  平台 AI
                  {options?.platform_model ? (
                    <span style={{ display: 'block', fontSize: 11, fontWeight: 400 }}>
                      {options.platform_model}
                      {options.platform_remaining !== null ? ` · 今日剩余 ${options.platform_remaining} 次` : ''}
                    </span>
                  ) : null}
                </Box>
              </Box>
            </Box>

            <Typography sx={{ fontSize: 12, color: 'text.secondary', lineHeight: 1.7 }}>
              会基于当前行程（v{baseVersionNo ?? '—'}）整份改写并生成待审草稿；计划名称、日期、人数与账单不受影响，采纳前可在评审页查看改动，旧版本保留可恢复。
            </Typography>

            {!canWrite ? (
              <Alert severity="info" data-testid="ai-write-disabled">
                当前角色只能查看素材；修改行程需要编辑权限。
              </Alert>
            ) : null}
            {sourceHint ? (
              <Alert severity="info" data-testid="ai-no-source">
                {sourceHint} 可前往 <Link to={accountTarget}>{accountLabel}</Link> 配置个人 AI。
              </Alert>
            ) : null}
            {platformError ? (
              <Alert severity="error" data-testid="ai-platform-error">
                {platformError}
              </Alert>
            ) : null}
            {platformStatus ? (
              <Typography role="status" data-testid="ai-platform-status" sx={{ fontSize: 12.5, color: 'text.secondary' }}>
                {platformStatus}
              </Typography>
            ) : null}

            <Button
              variant="contained"
              fullWidth
              data-testid="ai-platform-submit"
              disabled={!platformAvailable || platformBusy || jobId !== null}
              onClick={() => void handlePlatformSubmit()}
            >
              {platformBusy ? '改写中…' : '让平台 AI 改写整份行程'}
            </Button>
          </>
        ) : (
          <>
            {mcpEnabled ? (
              <Box>
                <Typography sx={{ fontSize: 13, fontWeight: 600, mb: 0.75 }}>用哪种方式交给外部 AI</Typography>
                <Box sx={{ display: 'flex', gap: 1 }}>
                  <Box
                    role="button"
                    data-testid="ai-channel-mcp"
                    aria-pressed={externalChannel === 'mcp'}
                    onClick={() => {
                      setChannelPicked(true);
                      setExternalChannel('mcp');
                    }}
                    sx={{ ...selectedBoxSx(externalChannel === 'mcp'), flex: 1 }}
                  >
                    MCP 直连
                    <span style={{ display: 'block', fontSize: 11, fontWeight: 400 }}>推荐 · 直接提交待审草稿</span>
                  </Box>
                  <Box
                    role="button"
                    data-testid="ai-channel-package"
                    aria-pressed={externalChannel === 'package'}
                    onClick={() => {
                      setChannelPicked(true);
                      setExternalChannel('package');
                    }}
                    sx={{ ...selectedBoxSx(externalChannel === 'package'), flex: 1 }}
                  >
                    材料包
                    <span style={{ display: 'block', fontSize: 11, fontWeight: 400 }}>无需配置 · 手动导回</span>
                  </Box>
                </Box>
              </Box>
            ) : null}

            {mcpEnabled && externalChannel === 'mcp' ? (
              <>
                <Box data-testid="ai-mcp-card" sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 1.5, p: 1.5 }}>
                  <Typography sx={{ fontSize: 13, fontWeight: 700, mb: 0.75 }}>① 连接 MCP</Typography>
                  <McpConnectionPanel
                    access={mcpAccess}
                    loading={mcp.loading}
                    error={mcp.error}
                    busy={mcp.busy}
                    isSuperAdmin={permissions.isSuperAdmin}
                    onGenerateToken={async () => {
                      const next = await mcp.generateToken();
                      if (next?.enabled) {
                        setChannels((prev) => ({
                          ...prev,
                          mcp: { ...prev.mcp, token_ready: true, endpoint: next.endpoint },
                        }));
                      }
                      return next;
                    }}
                    onCopy={(text, okMessage) => void handleCopy(text, okMessage)}
                  />
                </Box>
                <McpPromptBlock
                  prefix="ai-mcp"
                  prompt={mcpPrompt}
                  copied={promptCopied}
                  onCopy={() => {
                    void handleCopy(mcpPrompt, '使用提示词已复制').then(() => setPromptCopied(true));
                  }}
                  disabledHint={!mcpReady ? '先完成上面的连接配置，再复制使用提示词。' : null}
                />
              </>
            ) : (
              <>
                {!mcpEnabled ? (
                  <Box data-testid="ai-mcp-card">
                    <McpConnectionPanel
                      access={mcpAccess}
                      loading={mcp.loading}
                      error={mcp.error}
                      busy={mcp.busy}
                      isSuperAdmin={permissions.isSuperAdmin}
                      onGenerateToken={async () => null}
                      onCopy={(text, okMessage) => void handleCopy(text, okMessage)}
                    />
                  </Box>
                ) : null}

                {/* 单文件 HTML 任务包 */}
                <Box data-testid="ai-html-card" sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 1.5, p: 1.5 }}>
                  <Typography sx={{ fontSize: 13, fontWeight: 700 }}>单文件 HTML 任务包</Typography>
                  <Typography sx={{ mt: 0.5, fontSize: 12, color: 'text.secondary', lineHeight: 1.6 }}>
                    下载后交给外部 AI 修改，改完回到平台导入并评审。
                  </Typography>
                  <Button
                    variant="contained"
                    fullWidth
                    data-testid="ai-generate"
                    disabled={!canRead || busy}
                    onClick={() => void handleGenerate()}
                    sx={{ mt: 1 }}
                  >
                    下载任务包
                  </Button>
                </Box>

                {/* 带走清单 */}
                <Box>
                  <Typography sx={{ fontSize: 13, fontWeight: 600, mb: 0.25 }}>带走清单</Typography>
                  <FormControlLabel
                    control={<Checkbox size="small" checked disabled data-testid="ai-check-itinerary" />}
                    label={<span style={{ fontSize: 13 }}>行程内容（固定带走）</span>}
                  />
                  <FormControlLabel
                    control={
                      <Checkbox
                        size="small"
                        checked={includeBudget}
                        inputProps={{ 'data-testid': 'ai-check-budget' } as InputHTMLAttributes<HTMLInputElement>}
                        onChange={(event) => setIncludeBudget(event.target.checked)}
                      />
                    }
                    label={<span style={{ fontSize: 13 }}>预算估算</span>}
                  />
                  <FormControlLabel
                    control={<Checkbox size="small" checked disabled data-testid="ai-check-coords" />}
                    label={<span style={{ fontSize: 13 }}>地点坐标</span>}
                  />
                  <FormControlLabel
                    control={<Checkbox size="small" checked disabled data-testid="ai-check-style" />}
                    label={<span style={{ fontSize: 13 }}>样式</span>}
                  />
                  <FormControlLabel
                    control={
                      <Checkbox
                        size="small"
                        checked={includeMembers}
                        inputProps={{ 'data-testid': 'ai-check-members' } as InputHTMLAttributes<HTMLInputElement>}
                        onChange={(event) => setIncludeMembers(event.target.checked)}
                      />
                    }
                    label={<span style={{ fontSize: 13 }}>成员姓名（默认不带）</span>}
                  />
                </Box>

                {/* 只读材料与链接 */}
                <Box data-testid="ai-readonly-card" sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 1.5, p: 1.5 }}>
                  <Typography sx={{ fontSize: 13, fontWeight: 700 }}>只读文本 / 只读链接</Typography>
                  <Typography sx={{ mt: 0.5, fontSize: 12, color: 'text.secondary', lineHeight: 1.6 }}>
                    纯文本视图，适合给外部 AI 参考阅读，不是可导回的完整数据。
                  </Typography>
                  <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', mt: 1 }}>
                    <Button
                      size="small"
                      variant="outlined"
                      data-testid="ai-readonly"
                      disabled={!canRead || busy}
                      onClick={() => void handleReadonly()}
                    >
                      下载只读文本
                    </Button>
                    <Button
                      size="small"
                      variant="outlined"
                      data-testid="ai-readonly-link"
                      disabled={!canShare || readonlyBusy}
                      onClick={() => void handleCreateReadonlyLink()}
                    >
                      {readonlyBusy ? '生成中…' : '生成只读链接'}
                    </Button>
                  </Box>
                  {!canShare ? (
                    <Typography sx={{ mt: 0.75, fontSize: 11.5, color: 'text.secondary' }}>
                      生成只读链接需要分享管理权限。
                    </Typography>
                  ) : null}
                  {readonlyUrl ? (
                    <Box sx={{ mt: 1 }}>
                      <TextField
                        size="small"
                        fullWidth
                        value={readonlyUrl}
                        InputProps={{ readOnly: true }}
                        inputProps={{ 'data-testid': 'ai-readonly-url' } as InputHTMLAttributes<HTMLInputElement>}
                      />
                      <Button
                        size="small"
                        sx={{ mt: 0.75 }}
                        data-testid="ai-copy-readonly-link"
                        onClick={() => void handleCopy(readonlyUrl, '只读链接已复制')}
                      >
                        复制链接
                      </Button>
                    </Box>
                  ) : null}
                </Box>

                {/* 最终清单 */}
                {result ? (
                  <Box data-testid="ai-final-checklist">
                    <Typography sx={{ fontSize: 12.5, fontWeight: 600, mb: 0.5 }}>
                      这次会带走什么
                    </Typography>
                    <Box component="ul" sx={{ m: 0, pl: 2.5 }}>
                      {result.checklist.map((item) => (
                        <li
                          key={item.key}
                          data-testid={`ai-check-item-${item.key}`}
                          data-included={item.included ? 'true' : 'false'}
                          style={{
                            fontSize: 12.5,
                            color: item.included ? 'inherit' : 'var(--muted)',
                          }}
                        >
                          {item.included ? '✓ ' : '— '}
                          {item.label}
                        </li>
                      ))}
                    </Box>
                  </Box>
                ) : null}
              </>
            )}

            <Box
              data-testid="ai-import-entry-card"
              sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 1.5, p: 1.5, mt: 1.5 }}
            >
              <Typography sx={{ fontSize: 13, fontWeight: 700, mb: 0.5 }}>已经拿到改好的行程？</Typography>
              <Typography sx={{ fontSize: 12, color: 'text.secondary', mb: 1 }}>
                把外部 AI 改好的内容导入进来，先看改动再决定采纳。
              </Typography>
              <Button
                size="small"
                variant="outlined"
                fullWidth
                startIcon={<Icon name="upload" size={16} />}
                data-testid="ai-import-entry"
                disabled={!canWrite}
                onClick={() => {
                  onClose();
                  navigate(`/plans/${planId}/import`, { state: buildOriginState(location) });
                }}
              >
                导入 AI 改好的内容
              </Button>
              {!canWrite ? (
                <Typography sx={{ mt: 0.75, fontSize: 11.5, color: 'text.secondary' }}>
                  需要行程编辑权限才能导入。
                </Typography>
              ) : null}
            </Box>
          </>
        )}

        {toast !== '' ? (
          <Typography role="status" data-testid="ai-toast" sx={{ fontSize: 12.5, color: 'text.secondary' }}>
            {toast}
          </Typography>
        ) : null}
        </Box>
      </Box>
    </Drawer>
  );
}

export default AiDrawer;
