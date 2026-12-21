/**
 * 「和 AI 改」抽屉。
 *
 * 两种方式：
 * 1. 平台 AI：基于当前行程生成修改草稿，进入评审页；
 * 2. 外部 AI：MCP 直连（平台开启时）、复制局部补丁提示词后粘贴 {reply, ops} 生成草稿，
 *    以及只读文本与只读链接。
 *
 * 局部范围（某一天 / 交通 / 住宿 / 预算 / 只要样式）暂不支持，统一置灰。
 */
import { useCallback, useEffect, useMemo, useState, type InputHTMLAttributes } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Divider from '@mui/material/Divider';
import Drawer from '@mui/material/Drawer';
import IconButton from '@mui/material/IconButton';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import useMediaQuery from '@mui/material/useMediaQuery';
import { Icon } from './Icon.js';

import {
  buildTripFullEditPrompt,
  buildTripPatchPrompt,
  buildTripPatchRepairPrompt,
  isTripV1,
  parseTripPatchOutput,
  prepareStoredTrip,
  sliceTripForEdit,
  summarizeTripPatch,
  tripPlanContextFromPlan,
  tripPlanContextFromTrip,
  type Trip,
} from '@tripatlas/core';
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
import { ExternalAiScopeChips, ExternalAiSteps } from './ExternalAiGuide.js';
import { copyText, downloadText } from '../lib/clipboard.js';
import { pickHostFiles, resolveShareUrl } from '../host.js';
import { buildMcpPrompt, buildReadonlyLink } from '../lib/aiAccess.js';
import { parseTripV1Json } from '../lib/tripJson.js';
import { buildOriginState } from '../lib/navigation.js';
import { newId } from '../lib/format.js';
import type { Permissions } from '../hooks/usePermissions.js';

/** 场景卡 ID。 */
type ScenarioId = 'plan' | 'tired' | 'rain' | 'budget' | 'restyle' | 'recolor';

/** 场景卡文案（选中即用，点卡片即选中）。 */
const SCENARIO_LABELS: Readonly<Record<ScenarioId, string>> = {
  plan: '帮我排一版',
  tired: '这天太赶了',
  rain: '下雨备选',
  budget: '预算超了',
  restyle: '换个风格',
  recolor: '只调颜色',
};

/** 场景卡对应的修改诉求句。 */
const SCENARIO_GUIDE: Readonly<Record<ScenarioId, string>> = {
  plan: '帮我重新排一版更省心的安排',
  tired: '这一天太赶了，帮我安排得宽松顺路一些',
  rain: '帮我准备一个下雨时的备选方案',
  budget: '预算超了，帮我把整体花费压下来',
  restyle: '帮我换一个更合我口味的内容风格',
  recolor: '只调整整体配色，内容不要改',
};

/** 抽屉属性。 */
export interface AiDrawerProps {
  open: boolean;
  onClose: () => void;
  trip: TripData;
  /** 当前生效版本的 Trip v1 真源；用于生成外部 AI 可用的局部补丁提示词。 */
  baseTrip?: Trip;
  /** 计划资料（可选），用于给补丁提示词补充出发地/日期/预算约束。 */
  plan?: unknown;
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

type ParsedFullTrip =
  | { ok: true; trip: Trip; days: number; places: number; warnings: number }
  | { ok: false; message: string };

/** 「和 AI 改」抽屉。 */
export function AiDrawer({
  open,
  onClose,
  trip,
  baseTrip,
  plan,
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
  const [channels, setChannels] = useState<AiChannels>(DEFAULT_CHANNELS);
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
  const [readonlyUrl, setReadonlyUrl] = useState<string | null>(null);
  const [readonlyBusy, setReadonlyBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState('');
  const [copiedPatchPrompt, setCopiedPatchPrompt] = useState<string | null>(null);
  const [copiedFullPrompt, setCopiedFullPrompt] = useState<string | null>(null);
  const [externalPatchText, setExternalPatchText] = useState('');
  const [externalPatchBusy, setExternalPatchBusy] = useState(false);
  const [externalPatchError, setExternalPatchError] = useState<string | null>(null);
  const [externalPatchFailureKind, setExternalPatchFailureKind] = useState<string | null>(null);
  const [externalPatchReply, setExternalPatchReply] = useState<string | null>(null);
  const [patchMode, setPatchMode] = useState<'patch' | 'full'>('patch');
  const [patchFileName, setPatchFileName] = useState('');
  const [fullJsonText, setFullJsonText] = useState('');
  const [fullJsonError, setFullJsonError] = useState<string | null>(null);
  const [fullJsonBusy, setFullJsonBusy] = useState(false);
  const [fullJsonPickedName, setFullJsonPickedName] = useState('');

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
          setPlatformError(job.error_message ?? (job.status === 'cancelled' ? '已取消本次生成' : '生成失败，请稍后重试'));
          setPlatformStatus('');
          return;
        }
        setPlatformStatus(job.status === 'queued' ? '已提交，排队中…' : '正在基于当前行程生成修改草稿，请稍候…');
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

  const handleCopy = useCallback(async (text: string, message: string): Promise<boolean> => {
    const ok = await copyText(text);
    setToast(ok ? message : '复制失败，请手动复制');
    return ok;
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
      setPlatformStatus(job.status === 'queued' ? '已提交，排队中…' : '正在基于当前行程生成修改草稿，请稍候…');
    } catch (cause) {
      setPlatformBusy(false);
      setPlatformStatus('');
      setPlatformError(cause instanceof Error ? cause.message : '提交生成任务失败');
    }
  }, [baseVersionId, planId, platformBusy, requirement, scenario, scenarioRequirement, source]);

  const handleReadonly = useCallback(async (): Promise<void> => {
    setBusy(true);
    try {
      const text = await services.ai.getTxt(planId);
      const base = (trip.title ?? '').trim() || '我的行程';
      await downloadText(`${base}-只读.txt`, text, 'text/plain;charset=utf-8');
      setToast('只读文件已下载');
    } catch {
      setToast('暂时拿不到只读材料，请稍后再试');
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
    setPromptCopied(false);
  }, [mcpPrompt]);

  /** 只有结构合法的 Trip 真源才能编辑；接口降级/旧数据传入的空对象或视图一律视为不可编辑。 */
  const editableBaseTrip = useMemo(() => (baseTrip && isTripV1(baseTrip) ? baseTrip : null), [baseTrip]);

  /** 补丁提示词使用的计划上下文：优先用计划资料，退而用当前行程真源推导。 */
  const editPlanContext = useMemo(() => {
    if (plan !== undefined && plan !== null) return tripPlanContextFromPlan(plan);
    return editableBaseTrip ? tripPlanContextFromTrip(editableBaseTrip) : null;
  }, [editableBaseTrip, plan]);

  /** 不依赖 MCP 的局部补丁提示词：外部 AI 只需回 {reply, ops}。 */
  const externalPatchPrompt = useMemo(() => {
    if (!editableBaseTrip || !editPlanContext) return '';
    return buildTripPatchPrompt({
      plan: editPlanContext,
      version_no: baseVersionNo ?? 1,
      current_trip: editableBaseTrip,
      extra_requirements: mcpRequirement,
    });
  }, [editableBaseTrip, baseVersionNo, editPlanContext, mcpRequirement]);

  const patchPromptCopied = externalPatchPrompt !== '' && copiedPatchPrompt === externalPatchPrompt;
  const patchPromptDirty = copiedPatchPrompt !== null && copiedPatchPrompt !== externalPatchPrompt;

  /** 整份 Trip v1 修改提示词：AI 不按补丁格式回复或需要大改时使用。 */
  const externalFullPrompt = useMemo(() => {
    if (!editableBaseTrip || !editPlanContext) return '';
    return buildTripFullEditPrompt({
      plan: editPlanContext,
      version_no: baseVersionNo ?? 1,
      current_trip: editableBaseTrip,
      extra_requirements: mcpRequirement,
    });
  }, [editableBaseTrip, baseVersionNo, editPlanContext, mcpRequirement]);
  const fullPromptCopied = externalFullPrompt !== '' && copiedFullPrompt === externalFullPrompt;
  const fullPromptDirty = copiedFullPrompt !== null && copiedFullPrompt !== externalFullPrompt;

  /** 本次补丁提示词实际携带的切片范围（与 buildTripPatchPrompt 内部使用同一函数）。 */
  const editSlice = useMemo(() => {
    if (!editableBaseTrip || !editPlanContext) return null;
    return sliceTripForEdit(editableBaseTrip, editPlanContext, mcpRequirement);
  }, [editableBaseTrip, editPlanContext, mcpRequirement]);

  const patchPromptScope = useMemo(() => {
    if (!editSlice) return [];
    return [
      editSlice.related_days.length > 0 ? `第 ${editSlice.related_days.join('、')} 天` : '整份行程',
      `${Object.keys(editSlice.places).length} 个地点`,
      `${editSlice.nights.length} 晚住宿`,
      '预算摘要',
      ...(editSlice.reminders && editSlice.reminders.length > 0 ? [`${editSlice.reminders.length} 条提醒`] : []),
    ];
  }, [editSlice]);

  /** 粘贴即预检：合法时给出改动摘要，非法时立即显示原因。 */
  const parsedExternalPatch = useMemo(() => {
    if (!editableBaseTrip || !editPlanContext || patchMode !== 'patch') return null;
    const raw = externalPatchText.trim();
    if (!raw) return null;
    return parseTripPatchOutput(raw, { plan: editPlanContext, base_trip: editableBaseTrip });
  }, [editableBaseTrip, editPlanContext, externalPatchText, patchMode]);

  const externalPatchSummary = useMemo(
    () =>
      parsedExternalPatch?.ok && editableBaseTrip
        ? summarizeTripPatch(parsedExternalPatch.ops, editableBaseTrip)
        : null,
    [editableBaseTrip, parsedExternalPatch],
  );

  /** 整份 Trip v1 JSON 粘贴预检（校验并编译）。 */
  const parsedFullTrip = useMemo<ParsedFullTrip | null>(() => {
    if (patchMode !== 'full') return null;
    const raw = fullJsonText.trim();
    if (!raw) return null;
    const base = parseTripV1Json(raw);
    if (!base.ok) return base;
    try {
      const compiled = prepareStoredTrip(
        base.trip,
        editPlanContext ?? {
          title: base.trip.title,
          origin: '',
          destinations: [],
          days: base.trip.days.length,
          travelers: 1,
        },
      );
      return {
        ok: true,
        trip: compiled.trip,
        days: compiled.trip.days.length,
        places: Object.keys(compiled.trip.places).length,
        warnings: compiled.validation.filter((issue) => issue.severity === 'warn').length,
      };
    } catch (cause) {
      return {
        ok: false,
        message: cause instanceof Error ? cause.message.replace(/Trip v1\s*/g, '') : '行程校验未通过，请检查内容后重试',
      };
    }
  }, [editPlanContext, fullJsonText, patchMode]);

  /** 应用外部 AI 返回的补丁：校验后先落成待审草稿，再进评审页完整预览。 */
  const handleApplyExternalPatch = useCallback(async (): Promise<void> => {
    setExternalPatchError(null);
    setExternalPatchFailureKind(null);
    setExternalPatchReply(null);
    if (!editableBaseTrip || !editPlanContext) {
      setExternalPatchError('当前版本缺少可编辑的行程数据，无法应用补丁；请刷新页面后重试。');
      return;
    }
    if (!canWrite) {
      setExternalPatchError('需要行程编辑权限才能应用补丁并生成草稿。');
      return;
    }
    const raw = externalPatchText.trim();
    if (!raw) {
      setExternalPatchError('请先粘贴外部 AI 返回的 JSON 补丁');
      return;
    }
    const parsed = parseTripPatchOutput(raw, { plan: editPlanContext, base_trip: editableBaseTrip });
    if (!parsed.ok) {
      setExternalPatchError(parsed.message);
      setExternalPatchFailureKind(parsed.failure_kind ?? null);
      return;
    }
    if (parsed.ops.length === 0) {
      setExternalPatchReply(parsed.reply || '外部 AI 没有给出需要应用的改动。');
      return;
    }
    setExternalPatchBusy(true);
    try {
      const created = await services.drafts.createDraft(planId, {
        trip: parsed.trip,
        source_channel: 'manual',
        base_version_id: baseVersionId,
        client_mutation_id: newId('mut'),
        ...(parsed.reply ? { ai_reply: parsed.reply } : {}),
      });
      onClose();
      navigate(`/plans/${planId}/drafts/${created.id}`, { state: buildOriginState(location) });
    } catch (cause) {
      setExternalPatchError(cause instanceof Error ? cause.message : '保存补丁草稿失败，请稍后重试');
    } finally {
      setExternalPatchBusy(false);
    }
  }, [
    editableBaseTrip,
    baseVersionId,
    canWrite,
    editPlanContext,
    externalPatchText,
    location,
    navigate,
    onClose,
    planId,
    services,
  ]);

  /** 整份 Trip v1 JSON 兜底：校验通过后基于当前版本生成待审草稿。 */
  const handleApplyFullTrip = useCallback(async (): Promise<void> => {
    setFullJsonError(null);
    if (!parsedFullTrip) {
      setFullJsonError('请先粘贴外部 AI 返回的完整行程 JSON');
      return;
    }
    if (!parsedFullTrip.ok) {
      setFullJsonError(parsedFullTrip.message);
      return;
    }
    if (!canWrite) {
      setFullJsonError('需要行程编辑权限才能保存草稿。');
      return;
    }
    setFullJsonBusy(true);
    try {
      const created = await services.drafts.createDraft(planId, {
        trip: parsedFullTrip.trip,
        source_channel: 'manual',
        base_version_id: baseVersionId,
        client_mutation_id: newId('mut'),
      });
      onClose();
      navigate(`/plans/${planId}/drafts/${created.id}`, { state: buildOriginState(location) });
    } catch (cause) {
      setFullJsonError(cause instanceof Error ? cause.message : '保存草稿失败，请稍后重试');
    } finally {
      setFullJsonBusy(false);
    }
  }, [baseVersionId, canWrite, location, navigate, onClose, parsedFullTrip, planId, services]);

  /** 从本地选择文件填入补丁/整份 JSON 文本框。 */
  const handlePickJsonFile = useCallback(
    async (target: 'patch' | 'full'): Promise<void> => {
      if (target === 'patch') setExternalPatchError(null);
      else setFullJsonError(null);
      try {
        const files = await pickHostFiles({ accept: '.json,.txt,application/json,text/plain', multiple: false });
        const file = files[0];
        if (!file) return;
        const content = await file.text();
        if (target === 'patch') {
          setPatchFileName(file.name);
          setExternalPatchText(content);
          setExternalPatchReply(null);
        } else {
          setFullJsonPickedName(file.name);
          setFullJsonText(content);
        }
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : '读取文件失败';
        if (target === 'patch') setExternalPatchError(message);
        else setFullJsonError(message);
      }
    },
    [],
  );

  /** 把解析/校验错误包装成可直接发给外部 AI 的纠错提示词。 */
  const handleCopyPatchRepair = useCallback(async (): Promise<void> => {
    const parsed = parsedExternalPatch;
    const issues = parsed && !parsed.ok ? parsed.issues.map((issue) => ({ path: issue.path, message: issue.message })) : [];
    const message = parsed && !parsed.ok ? parsed.message : (externalPatchError ?? undefined);
    const text = buildTripPatchRepairPrompt({
      requirement: mcpRequirement,
      raw_output: externalPatchText,
      ...(message ? { message } : {}),
      ...(issues.length > 0 ? { issues } : {}),
    });
    await handleCopy(text, '纠错提示词已复制，请发给外部 AI 重新输出');
  }, [externalPatchError, externalPatchText, handleCopy, mcpRequirement, parsedExternalPatch]);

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
              可以直接让平台 AI 基于当前行程生成修改草稿，也可以把修改提示词复制给外部 AI 后粘贴补丁，或用 MCP 连接外部 AI、提供只读材料。
            </Typography>
          </Box>
        ) : (
          <Typography sx={{ fontSize: 12, color: 'text.secondary', lineHeight: 1.6 }}>
            可以直接让平台 AI 基于当前行程生成修改草稿，也可以把修改提示词复制给外部 AI 后粘贴补丁，或用 MCP 连接外部 AI、提供只读材料。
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

        {/* 改哪儿：目前只支持按当前行程整体生成修改草稿，其余置灰。 */}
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
                title="暂不支持局部修改，当前基于整份行程生成修改草稿"
                sx={selectedBoxSx(false, true)}
              >
                {option.label}
              </Box>
            ))}
          </Box>
          <Typography sx={{ mt: 0.5, fontSize: 11.5, color: 'text.secondary' }}>
            当前会基于当前行程生成修改草稿并生成新版本。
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
              会基于当前行程（v{baseVersionNo ?? '—'}）生成修改草稿；计划名称、日期、人数与账单不受影响，采纳前可在评审页查看改动，旧版本保留可恢复。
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
              {platformBusy ? '生成中…' : '让平台 AI 生成修改草稿'}
            </Button>
          </>
        ) : (
          <>
            <ExternalAiSteps
              steps={[
                '复制提示词给外部 AI',
                'AI 修改并回复或提交草稿',
                '把回复粘回或到平台查看',
                '在评审页确认采纳',
              ]}
              active={
                parsedExternalPatch?.ok || parsedFullTrip?.ok
                  ? 2
                  : patchPromptCopied || fullPromptCopied || promptCopied
                    ? 1
                    : 0
              }
              testId="ai-external-steps"
            />
            {mcpEnabled ? (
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
              <Box
                data-testid="ai-mcp-card"
                sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 1.5, p: 1.5 }}
              >
                <Typography sx={{ fontSize: 12.5, color: 'text.secondary', lineHeight: 1.6 }}>
                  平台暂未开启外部 AI 接入（MCP），可复制只读文本或生成只读链接给外部 AI 参考。
                </Typography>
              </Box>
            )}

                {/* 任意外部 AI 的补丁 / 整份 JSON 通道（不依赖 MCP） */}
                <Box
                  data-testid="ai-external-patch-card"
                  sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 1.5, p: 1.5 }}
                >
                  <Typography sx={{ fontSize: 13, fontWeight: 700 }}>不依赖 MCP：复制提示词给任意外部 AI</Typography>
                  <Typography sx={{ mt: 0.5, fontSize: 12, color: 'text.secondary', lineHeight: 1.6 }}>
                    把下面的提示词发给任意外部 AI，再把它的回复原样粘贴回来。校验通过后会先生成待审草稿，在评审页可以完整预览改动并确认采纳。
                  </Typography>
                  {editableBaseTrip && externalPatchPrompt ? (
                    <>
                      <Box sx={{ display: 'flex', gap: 1, mt: 1 }}>
                        <Button
                          size="small"
                          variant={patchMode === 'patch' ? 'contained' : 'outlined'}
                          data-testid="ai-external-mode-patch"
                          onClick={() => setPatchMode('patch')}
                        >
                          局部补丁（推荐）
                        </Button>
                        <Button
                          size="small"
                          variant={patchMode === 'full' ? 'contained' : 'outlined'}
                          data-testid="ai-external-mode-full"
                          onClick={() => setPatchMode('full')}
                        >
                          整份行程 JSON
                        </Button>
                      </Box>
                      {patchMode === 'patch' ? (
                        <>
                          <details className="ta-ai-prompt-details" data-testid="ai-external-prompt-details">
                            <summary>查看提示词（约 {externalPatchPrompt.length} 字）</summary>
                            <TextField
                              sx={{ mt: 1 }}
                              multiline
                              fullWidth
                              minRows={4}
                              value={externalPatchPrompt}
                              InputProps={{ readOnly: true }}
                              inputProps={{ 'data-testid': 'ai-external-prompt-text' }}
                            />
                          </details>
                          <ExternalAiScopeChips items={patchPromptScope} testId="ai-external-prompt-scope" />
                          <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center', mt: 1 }}>
                            <Button
                              size="small"
                              variant="outlined"
                              data-testid="ai-external-prompt-copy"
                              onClick={() => {
                                void handleCopy(externalPatchPrompt, '修改提示词已复制').then((ok) => {
                                  if (ok) setCopiedPatchPrompt(externalPatchPrompt);
                                });
                              }}
                            >
                              {patchPromptCopied ? '已复制' : '复制修改提示词'}
                            </Button>
                            <Button
                              size="small"
                              variant="outlined"
                              data-testid="ai-external-patch-file"
                              onClick={() => void handlePickJsonFile('patch')}
                            >
                              选择 JSON 文件
                            </Button>
                            {patchFileName ? (
                              <Typography component="span" sx={{ fontSize: 12, color: 'text.secondary' }}>
                                {patchFileName}
                              </Typography>
                            ) : null}
                          </Box>
                          {patchPromptDirty ? (
                            <Typography sx={{ mt: 0.75, fontSize: 11.5, color: 'text.secondary' }} data-testid="ai-external-prompt-dirty">
                              修改要求或行程已变化，提示词已更新，请重新复制。
                            </Typography>
                          ) : null}
                          <TextField
                            sx={{ mt: 1.5 }}
                            multiline
                            fullWidth
                            minRows={3}
                            label="粘贴外部 AI 返回的补丁 JSON"
                            placeholder='{"reply":"…","ops":[…]}'
                            value={externalPatchText}
                            onChange={(event) => {
                              setExternalPatchText(event.target.value);
                              setExternalPatchError(null);
                              setExternalPatchFailureKind(null);
                              setExternalPatchReply(null);
                            }}
                            inputProps={{ 'data-testid': 'ai-external-patch-input' }}
                          />
                          {parsedExternalPatch ? (
                            parsedExternalPatch.ok ? (
                              externalPatchSummary && externalPatchSummary.total > 0 ? (
                                <Alert severity="success" sx={{ mt: 1, fontSize: 12 }} data-testid="ai-external-patch-preview">
                                  {externalPatchSummary.text}
                                  {parsedExternalPatch.reply ? ` · AI 说明：${parsedExternalPatch.reply}` : ''}
                                </Alert>
                              ) : (
                                <Alert severity="info" sx={{ mt: 1, fontSize: 12 }} data-testid="ai-external-patch-answer">
                                  AI 这次没有给出需要应用的改动
                                  {parsedExternalPatch.reply ? `：${parsedExternalPatch.reply}` : ''}
                                </Alert>
                              )
                            ) : (
                              <Alert
                                severity="error"
                                sx={{ mt: 1, fontSize: 12 }}
                                data-testid="ai-external-patch-live-error"
                                {...(parsedExternalPatch.failure_kind ? { 'data-failure-kind': parsedExternalPatch.failure_kind } : {})}
                              >
                                {parsedExternalPatch.message}
                              </Alert>
                            )
                          ) : null}
                          <Button
                            size="small"
                            variant="contained"
                            fullWidth
                            className="ta-ai-external-actions"
                            sx={{ mt: 1 }}
                            data-testid="ai-external-patch-apply"
                            disabled={!canWrite || externalPatchBusy || !externalPatchText.trim()}
                            onClick={() => void handleApplyExternalPatch()}
                          >
                            {externalPatchBusy ? '正在应用…' : '应用补丁并预览草稿'}
                          </Button>
                          {!canWrite ? (
                            <Typography sx={{ mt: 0.75, fontSize: 11.5, color: 'text.secondary' }}>
                              需要行程编辑权限才能应用补丁并生成草稿。
                            </Typography>
                          ) : null}
                          {(parsedExternalPatch !== null && !parsedExternalPatch.ok) || externalPatchError ? (
                            <Button
                              size="small"
                              variant="outlined"
                              sx={{ mt: 1 }}
                              data-testid="ai-external-patch-fix-copy"
                              onClick={() => void handleCopyPatchRepair()}
                            >
                              复制纠错提示词让 AI 重试
                            </Button>
                          ) : null}
                          {externalPatchError ? (
                            <Alert
                              severity="error"
                              sx={{ mt: 1, fontSize: 12 }}
                              data-testid="ai-external-patch-error"
                              {...(externalPatchFailureKind ? { 'data-failure-kind': externalPatchFailureKind } : {})}
                            >
                              {externalPatchError}
                            </Alert>
                          ) : null}
                          {externalPatchReply ? (
                            <Alert severity="info" sx={{ mt: 1, fontSize: 12 }} data-testid="ai-external-patch-reply">
                              {externalPatchReply}
                            </Alert>
                          ) : null}
                        </>
                      ) : (
                        <>
                          <Typography sx={{ mt: 0.75, fontSize: 12, color: 'text.secondary', lineHeight: 1.6 }}>
                            适合大改或 AI 不按补丁格式回复时使用：复制整份修改提示词，让外部 AI 返回完整行程 JSON，粘贴回来后先校验再生成待审草稿。
                          </Typography>
                          <details className="ta-ai-prompt-details" data-testid="ai-external-full-prompt-details">
                            <summary>查看整份修改提示词（约 {externalFullPrompt.length} 字）</summary>
                            <TextField
                              sx={{ mt: 1 }}
                              multiline
                              fullWidth
                              minRows={3}
                              value={externalFullPrompt}
                              InputProps={{ readOnly: true }}
                              inputProps={{ 'data-testid': 'ai-external-full-prompt-text' }}
                            />
                          </details>
                          <Button
                            size="small"
                            variant="outlined"
                            sx={{ mt: 1 }}
                            data-testid="ai-external-full-prompt-copy"
                            onClick={() => {
                              void handleCopy(externalFullPrompt, '整份修改提示词已复制').then((ok) => {
                                if (ok) setCopiedFullPrompt(externalFullPrompt);
                              });
                            }}
                          >
                            {fullPromptCopied ? '已复制' : '复制整份修改提示词'}
                          </Button>
                          {fullPromptDirty ? (
                            <Typography sx={{ mt: 0.75, fontSize: 11.5, color: 'text.secondary' }} data-testid="ai-external-full-prompt-dirty">
                              修改要求或行程已变化，提示词已更新，请重新复制。
                            </Typography>
                          ) : null}
                          <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center', mt: 1 }}>
                            <Button
                              size="small"
                              variant="outlined"
                              data-testid="ai-external-full-file"
                              onClick={() => void handlePickJsonFile('full')}
                            >
                              选择 JSON 文件
                            </Button>
                            {fullJsonPickedName ? (
                              <Typography component="span" sx={{ fontSize: 12, color: 'text.secondary' }}>
                                {fullJsonPickedName}
                              </Typography>
                            ) : null}
                          </Box>
                          <TextField
                            sx={{ mt: 1 }}
                            multiline
                            fullWidth
                            minRows={3}
                            label="粘贴外部 AI 返回的完整行程 JSON"
                            placeholder='{"v":1,"title":"…","places":{…},"days":[…]}'
                            value={fullJsonText}
                            onChange={(event) => {
                              setFullJsonText(event.target.value);
                              setFullJsonError(null);
                            }}
                            inputProps={{ 'data-testid': 'ai-external-full-input' }}
                          />
                          {parsedFullTrip ? (
                            parsedFullTrip.ok ? (
                              <Alert severity="success" sx={{ mt: 1, fontSize: 12 }} data-testid="ai-external-full-preview">
                                行程校验通过：{parsedFullTrip.days} 天 · {parsedFullTrip.places} 个地点
                                {parsedFullTrip.warnings > 0 ? ` · ${parsedFullTrip.warnings} 条提示` : ''}
                              </Alert>
                            ) : (
                              <Alert severity="error" sx={{ mt: 1, fontSize: 12 }} data-testid="ai-external-full-live-error">
                                {parsedFullTrip.message}
                              </Alert>
                            )
                          ) : null}
                          <Button
                            size="small"
                            variant="contained"
                            fullWidth
                            className="ta-ai-external-actions"
                            sx={{ mt: 1 }}
                            data-testid="ai-external-full-apply"
                            disabled={!canWrite || fullJsonBusy || !fullJsonText.trim()}
                            onClick={() => void handleApplyFullTrip()}
                          >
                            {fullJsonBusy ? '正在保存…' : '应用并预览草稿'}
                          </Button>
                          {!canWrite ? (
                            <Typography sx={{ mt: 0.75, fontSize: 11.5, color: 'text.secondary' }}>
                              需要行程编辑权限才能应用并生成草稿。
                            </Typography>
                          ) : null}
                          {fullJsonError ? (
                            <Alert severity="error" sx={{ mt: 1, fontSize: 12 }} data-testid="ai-external-full-error">
                              {fullJsonError}
                            </Alert>
                          ) : null}
                        </>
                      )}
                    </>
                  ) : (
                    <Typography sx={{ mt: 1, fontSize: 12, color: 'text.secondary' }} data-testid="ai-external-prompt-missing">
                      当前版本缺少可编辑的行程数据，暂时无法生成修改提示词；请刷新到最新版本。
                    </Typography>
                  )}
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
