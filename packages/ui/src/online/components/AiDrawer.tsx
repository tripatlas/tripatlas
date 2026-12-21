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
import Button from '@mui/material/Button';
import Drawer from '@mui/material/Drawer';
import IconButton from '@mui/material/IconButton';
import Paper from '@mui/material/Paper';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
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
  /** 当前生效版本的行程真源；用于生成外部 AI 可用的局部补丁提示词。 */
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
  const [mode, setMode] = useState<'platform' | 'external'>('platform');
  const [externalChannel, setExternalChannel] = useState<'mcp' | 'prompt'>('mcp');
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

  useEffect(() => {
    if (!toast) return undefined;
    const timer = setTimeout(() => setToast(''), 4000);
    return () => clearTimeout(timer);
  }, [toast]);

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

  /** 整份行程修改提示词：AI 不按补丁格式回复或需要大改时使用。 */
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

  /** 整份行程 JSON 粘贴预检（校验并编译）。 */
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
        message: cause instanceof Error ? cause.message : '行程校验未通过，请检查内容后重试',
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

  /** 整份行程 JSON 兜底：校验通过后基于当前版本生成待审草稿。 */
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

  const activeChannel: 'mcp' | 'prompt' = mcpEnabled ? externalChannel : 'prompt';
  const externalStepActive =
    parsedExternalPatch?.ok || parsedFullTrip?.ok
      ? 2
      : patchPromptCopied || fullPromptCopied || promptCopied
        ? 1
        : 0;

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
      PaperProps={{ className: 'ta-ai-drawer__paper' }}
    >
      <div className="ta-flow-layout ta-drawer-sheet">
        <header className="ta-flow-head">
          <div className="ta-flow-head__titles">
            <h2 className="ta-flow-head__title">和 AI 改</h2>
            <p className="ta-flow-head__subtitle">基于当前行程生成修改草稿，采纳后才生效。</p>
          </div>
          <IconButton size="small" aria-label="关闭" onClick={onClose} data-testid="ai-drawer-close">
            <Icon name="close" size={20} />
          </IconButton>
        </header>

        <div className="ta-flow-body">
          <div className="ta-segmented" role="tablist" aria-label="AI 修改方式">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'platform'}
              className={`ta-segmented__btn${mode === 'platform' ? ' ta-segmented__btn--active' : ''}`}
              data-testid="ai-mode-platform"
              onClick={() => setMode('platform')}
            >
              平台 AI
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'external'}
              className={`ta-segmented__btn${mode === 'external' ? ' ta-segmented__btn--active' : ''}`}
              data-testid="ai-mode-external"
              onClick={() => setMode('external')}
            >
              外部 AI
            </button>
          </div>

          <Paper variant="outlined" className="ta-generate-block">
            <div className="ta-flow-field">
              <div className="ta-flow-field__label">改哪儿</div>
              <div className="ta-choice-row">
                <button
                  type="button"
                  className="ta-choice-chip ta-choice-chip--selected"
                  data-testid="ai-scope-all"
                  aria-pressed="true"
                >
                  整份
                </button>
                {DISABLED_SCOPES.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    className="ta-choice-chip"
                    aria-disabled="true"
                    disabled
                    data-testid={`ai-scope-${option.value}`}
                    title="暂不支持局部修改，当前基于整份行程生成修改草稿"
                  >
                    {option.label}
                  </button>
                ))}
              </div>
              <p className="ta-generate-block__hint" style={{ marginTop: 0 }}>
                当前会基于当前行程生成修改草稿并生成新版本。
              </p>
            </div>

            <div className="ta-flow-field">
              <div className="ta-flow-field__label">想干什么</div>
              <div className="ta-scenario-grid ta-ai-scenarios">
                {SCENARIO_ORDER.map((id) => (
                  <button
                    key={id}
                    type="button"
                    className={`ta-choice-chip ta-scenario-chip${scenario === id ? ' ta-choice-chip--selected' : ''}`}
                    data-testid={`ai-scenario-${id}`}
                    aria-pressed={scenario === id}
                    onClick={() => {
                      setScenario(id);
                      setScenarioRequirement(SCENARIO_GUIDE[id]);
                    }}
                  >
                    {SCENARIO_LABELS[id]}
                  </button>
                ))}
              </div>
            </div>

            <div className="ta-flow-field">
              <TextField
                label="修改要求（可选）"
                value={requirement}
                onChange={(event) => setRequirement(event.target.value)}
                multiline
                minRows={2}
                size="small"
                fullWidth
                inputProps={{ 'data-testid': 'ai-edit-requirement', maxLength: 2000 } as InputHTMLAttributes<HTMLInputElement>}
                placeholder="例如：第二天下午想换成轻松一点的安排"
              />
            </div>
          </Paper>

        {mode === 'platform' ? (
          <div className="ta-flow-stack">
            <Paper variant="outlined" className="ta-generate-block">
              <div className="ta-generate-block__title">AI 来源</div>
              <p className="ta-generate-block__hint">选择用你的个人 AI 配置，或使用平台提供的 AI 生成修改草稿。</p>
              <div className="ta-generate-channel__tabs" style={{ marginTop: 12 }}>
                <button
                  type="button"
                  className={`ta-generate-channel__tab${source === 'personal' ? ' ta-generate-channel__tab--active' : ''}`}
                  data-testid="ai-source-personal"
                  aria-pressed={source === 'personal'}
                  aria-disabled={!options?.personal_configured}
                  disabled={!options?.personal_configured}
                  onClick={() => setSource('personal')}
                >
                  <span className="ta-generate-channel__title">我的 AI 配置</span>
                  <span className="ta-generate-channel__desc">
                    {options?.personal_model ?? '使用你在个人管理中保存的 AI 服务'}
                  </span>
                </button>
                <button
                  type="button"
                  className={`ta-generate-channel__tab${source === 'platform' ? ' ta-generate-channel__tab--active' : ''}`}
                  data-testid="ai-source-platform"
                  aria-pressed={source === 'platform'}
                  aria-disabled={!options?.platform_available}
                  disabled={!options?.platform_available}
                  onClick={() => setSource('platform')}
                >
                  <span className="ta-generate-channel__title">平台 AI</span>
                  <span className="ta-generate-channel__desc">
                    {options?.platform_model
                      ? `${options.platform_model}${options.platform_remaining !== null ? ` · 今日剩余 ${options.platform_remaining} 次` : ''}`
                      : '由平台统一提供'}
                  </span>
                </button>
              </div>
              <p className="ta-generate-block__hint" style={{ marginTop: 12 }}>
                会基于当前行程（v{baseVersionNo ?? '—'}）生成修改草稿；计划名称、日期、人数与账单不受影响，采纳前可在评审页查看改动，旧版本保留可恢复。
              </p>
            </Paper>
          </div>
        ) : (
          <>
            {mcpEnabled ? (
              <div className="ta-generate-channel" data-testid="ai-channel-picker">
                <div className="ta-generate-block__title">选择外部 AI 接入方式</div>
                <div className="ta-generate-channel__tabs" role="tablist" aria-label="选择外部 AI 接入方式">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeChannel === 'mcp'}
                    className={`ta-generate-channel__tab${activeChannel === 'mcp' ? ' ta-generate-channel__tab--active' : ''}`}
                    data-testid="ai-channel-mcp"
                    onClick={() => setExternalChannel('mcp')}
                  >
                    <span className="ta-generate-channel__title">
                      MCP 直连
                      <span className="ta-generate-chip-recommend">推荐</span>
                    </span>
                    <span className="ta-generate-channel__desc">连接后由 AI 直接读取计划并提交待审草稿</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeChannel === 'prompt'}
                    className={`ta-generate-channel__tab${activeChannel === 'prompt' ? ' ta-generate-channel__tab--active' : ''}`}
                    data-testid="ai-channel-prompt"
                    onClick={() => setExternalChannel('prompt')}
                  >
                    <span className="ta-generate-channel__title">复制提示词</span>
                    <span className="ta-generate-channel__desc">把提示词发给任意外部 AI，再粘贴返回的 JSON 导入</span>
                  </button>
                </div>
              </div>
            ) : null}

            <ExternalAiSteps
              steps={
                activeChannel === 'mcp' && mcpEnabled
                  ? ['连接 MCP 并复制提示词', 'AI 调用工具提交待审草稿', '到草稿页确认采纳']
                  : ['复制提示词给外部 AI', 'AI 返回补丁或完整 JSON', '粘贴回复并生成草稿']
              }
              active={activeChannel === 'mcp' && mcpEnabled ? (promptCopied ? 1 : 0) : externalStepActive}
              testId="ai-external-steps"
            />

            {mcpEnabled ? (
              activeChannel === 'mcp' ? (
                <div className="ta-flow-stack">
                  <Paper variant="outlined" className="ta-generate-block" data-testid="ai-mcp-card">
                    <div className="ta-generate-block__title">① 连接 MCP</div>
                    <p className="ta-generate-block__hint">
                      生成连接令牌并粘贴到支持 MCP 的 AI 客户端（Claude / ChatGPT / Cursor 等）。
                    </p>
                    <div style={{ marginTop: 10 }}>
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
                    </div>
                  </Paper>
                  <Paper variant="outlined" className="ta-generate-block">
                    <McpPromptBlock
                      prefix="ai-mcp"
                      title="② 复制使用提示词"
                      prompt={mcpPrompt}
                      copied={promptCopied}
                      onCopy={() => {
                        void handleCopy(mcpPrompt, '使用提示词已复制').then((ok) => {
                          if (ok) setPromptCopied(true);
                        });
                      }}
                      disabledHint={!mcpReady ? '先完成上面的连接配置，再复制使用提示词。' : null}
                    />
                    <p className="ta-ai-muted-note" data-testid="ai-mcp-existing-note">
                      该计划已有行程（v{baseVersionNo ?? 1}）：AI 会按计划资料生成一份新的整份草稿，采纳后替换当前版本；不会自动修改正式行程。
                    </p>
                    <p className="ta-ai-muted-note">
                      AI 提交后会返回评审链接，也可以回到计划页的「草稿」Tab 里确认采纳。
                    </p>
                  </Paper>
                </div>
              ) : null
            ) : (
              <Paper variant="outlined" className="ta-generate-block" data-testid="ai-mcp-card">
                <div className="ta-notice ta-notice--info">
                  <div className="ta-notice__body">
                    平台暂未开启外部 AI 接入（MCP），可复制提示词给任意外部 AI，或使用下方的只读材料。
                  </div>
                </div>
              </Paper>
            )}

            {activeChannel === 'prompt' ? (
              <div className="ta-flow-stack" data-testid="ai-external-patch-card">
                <Paper variant="outlined" className="ta-generate-block">
                  <div className="ta-generate-block__title">① 复制提示词给外部 AI</div>
                  <p className="ta-generate-block__hint">
                    把提示词发给任意外部 AI，再把它的回复原样粘贴到下一步。校验通过后会先生成待审草稿，在评审页可以完整预览改动并确认采纳。
                  </p>
                  {editableBaseTrip && externalPatchPrompt ? (
                    <>
                      <div className="ta-segmented" role="tablist" aria-label="外部 AI 回复格式" style={{ marginTop: 10 }}>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={patchMode === 'patch'}
                          className={`ta-segmented__btn${patchMode === 'patch' ? ' ta-segmented__btn--active' : ''}`}
                          data-testid="ai-external-mode-patch"
                          onClick={() => setPatchMode('patch')}
                        >
                          局部补丁（推荐）
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={patchMode === 'full'}
                          className={`ta-segmented__btn${patchMode === 'full' ? ' ta-segmented__btn--active' : ''}`}
                          data-testid="ai-external-mode-full"
                          onClick={() => setPatchMode('full')}
                        >
                          整份行程 JSON
                        </button>
                      </div>
                      {patchMode === 'patch' ? (
                        <>
                          <details className="ta-ai-prompt-details" data-testid="ai-external-prompt-details">
                            <summary>查看提示词（约 {externalPatchPrompt.length} 字）</summary>
                            <TextField
                              multiline
                              fullWidth
                              minRows={4}
                              value={externalPatchPrompt}
                              InputProps={{ readOnly: true }}
                              inputProps={{ 'data-testid': 'ai-external-prompt-text' }}
                            />
                          </details>
                          <ExternalAiScopeChips items={patchPromptScope} testId="ai-external-prompt-scope" />
                          <div className="ta-generate-actions">
                            <Button
                              size="small"
                              variant="contained"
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
                          </div>
                          {patchFileName ? (
                            <p className="ta-ai-file-row__name" style={{ marginTop: 6 }}>{patchFileName}</p>
                          ) : null}
                          {patchPromptDirty ? (
                            <p className="ta-generate-dirty ta-small ta-muted" data-testid="ai-external-prompt-dirty">
                              修改要求或行程已变化，提示词已更新，请重新复制。
                            </p>
                          ) : null}
                        </>
                      ) : (
                        <>
                          <p className="ta-generate-block__hint" style={{ marginTop: 10 }}>
                            适合大改或 AI 不按补丁格式回复时使用：复制整份修改提示词，让外部 AI 返回完整行程 JSON，粘贴回来后先校验再生成待审草稿。
                          </p>
                          <details className="ta-ai-prompt-details" data-testid="ai-external-full-prompt-details">
                            <summary>查看整份修改提示词（约 {externalFullPrompt.length} 字）</summary>
                            <TextField
                              multiline
                              fullWidth
                              minRows={3}
                              value={externalFullPrompt}
                              InputProps={{ readOnly: true }}
                              inputProps={{ 'data-testid': 'ai-external-full-prompt-text' }}
                            />
                          </details>
                          <div className="ta-generate-actions">
                            <Button
                              size="small"
                              variant="contained"
                              data-testid="ai-external-full-prompt-copy"
                              onClick={() => {
                                void handleCopy(externalFullPrompt, '整份修改提示词已复制').then((ok) => {
                                  if (ok) setCopiedFullPrompt(externalFullPrompt);
                                });
                              }}
                            >
                              {fullPromptCopied ? '已复制' : '复制整份修改提示词'}
                            </Button>
                            <Button
                              size="small"
                              variant="outlined"
                              data-testid="ai-external-full-file"
                              onClick={() => void handlePickJsonFile('full')}
                            >
                              选择 JSON 文件
                            </Button>
                          </div>
                          {fullJsonPickedName ? (
                            <p className="ta-ai-file-row__name" style={{ marginTop: 6 }}>{fullJsonPickedName}</p>
                          ) : null}
                          {fullPromptDirty ? (
                            <p className="ta-generate-dirty ta-small ta-muted" data-testid="ai-external-full-prompt-dirty">
                              修改要求或行程已变化，提示词已更新，请重新复制。
                            </p>
                          ) : null}
                        </>
                      )}
                    </>
                  ) : (
                    <p className="ta-ai-muted-note" style={{ marginTop: 10 }} data-testid="ai-external-prompt-missing">
                      当前版本缺少可编辑的行程数据，暂时无法生成修改提示词；请刷新到最新版本。
                    </p>
                  )}
                </Paper>

                {editableBaseTrip && externalPatchPrompt ? (
                  <Paper variant="outlined" className="ta-generate-block">
                    <div className="ta-generate-block__title">② 粘贴 AI 回复</div>
                    <p className="ta-generate-block__hint">
                      {patchMode === 'patch'
                        ? '粘贴外部 AI 返回的补丁 JSON，校验通过后生成待审草稿。'
                        : '粘贴外部 AI 返回的完整行程 JSON，校验通过后生成待审草稿。'}
                    </p>
                    {patchMode === 'patch' ? (
                      <>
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
                        <div className="ta-sticky-action">
                          <Button
                            size="small"
                            variant="contained"
                            fullWidth
                            className="ta-ai-external-actions"
                            data-testid="ai-external-patch-apply"
                            disabled={!canWrite || externalPatchBusy || !externalPatchText.trim()}
                            onClick={() => void handleApplyExternalPatch()}
                          >
                            {externalPatchBusy ? '正在应用…' : '应用补丁并预览草稿'}
                          </Button>
                        </div>
                        {!canWrite ? (
                          <p className="ta-ai-muted-note">需要行程编辑权限才能应用补丁并生成草稿。</p>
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
                        <TextField
                          sx={{ mt: 1.5 }}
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
                        <div className="ta-sticky-action">
                          <Button
                            size="small"
                            variant="contained"
                            fullWidth
                            className="ta-ai-external-actions"
                            data-testid="ai-external-full-apply"
                            disabled={!canWrite || fullJsonBusy || !fullJsonText.trim()}
                            onClick={() => void handleApplyFullTrip()}
                          >
                            {fullJsonBusy ? '正在保存…' : '应用并预览草稿'}
                          </Button>
                        </div>
                        {!canWrite ? (
                          <p className="ta-ai-muted-note">需要行程编辑权限才能应用并生成草稿。</p>
                        ) : null}
                        {fullJsonError ? (
                          <Alert severity="error" sx={{ mt: 1, fontSize: 12 }} data-testid="ai-external-full-error">
                            {fullJsonError}
                          </Alert>
                        ) : null}
                      </>
                    )}
                  </Paper>
                ) : null}
              </div>
            ) : null}

            <details className="ta-other-methods" data-testid="ai-other-methods">
              <summary>其他方式：只读材料与导入已有行程</summary>
              <div className="ta-generate-block" data-testid="ai-readonly-card">
                <div className="ta-layer-card__title">只读文本 / 只读链接</div>
                <p className="ta-generate-block__hint">
                  纯文本视图，适合给外部 AI 参考阅读，不是可导回的完整数据。
                </p>
                <div className="ta-generate-actions">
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
                </div>
                {!canShare ? (
                  <p className="ta-ai-muted-note">生成只读链接需要分享管理权限。</p>
                ) : null}
                {readonlyUrl ? (
                  <div style={{ marginTop: 10 }}>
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
                  </div>
                ) : null}
              </div>

              <div className="ta-generate-block" data-testid="ai-import-entry-card">
                <div className="ta-layer-card__title">已经拿到改好的行程？</div>
                <p className="ta-generate-block__hint">把外部 AI 改好的内容导入进来，先看改动再决定采纳。</p>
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
                  sx={{ mt: 1 }}
                >
                  导入 AI 改好的内容
                </Button>
                {!canWrite ? (
                  <p className="ta-ai-muted-note">需要行程编辑权限才能导入。</p>
                ) : null}
              </div>
            </details>
          </>
        )}
        </div>

        {mode === 'platform' ? (
          <div className="ta-flow-dock">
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
            <div className="ta-flow-dock__row">
              <Button
                variant="contained"
                fullWidth
                data-testid="ai-platform-submit"
                disabled={!platformAvailable || platformBusy || jobId !== null}
                onClick={() => void handlePlatformSubmit()}
              >
                {platformBusy ? '生成中…' : '让平台 AI 生成修改草稿'}
              </Button>
            </div>
          </div>
        ) : null}

        {toast !== '' ? (
          <div role="status" className="ta-flow-toast" data-testid="ai-toast">
            {toast}
          </div>
        ) : null}
      </div>
    </Drawer>
  );
}

export default AiDrawer;
