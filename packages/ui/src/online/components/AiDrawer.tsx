/**
 * 「和 AI 改」抽屉。
 *
 * 两种方式：
 * 1. 平台 AI：基于当前行程生成修改草稿，生成后打开草稿工作台查看对比修改；
 * 2. 外部 AI：MCP 直连（平台开启时），或复制修改提示词后粘贴 {reply, ops} / 完整行程生成草稿。
 *
 * 修改范围：默认全选（整份行程）；点具体日期或按住日期滑动可多选，只改所选日期。
 * 点「全选」后可一键恢复刚才按天选择的日期；范围随请求传给平台 AI / 本地 AI，
 * 并写进外部 AI 提示词、在应用补丁/整份 JSON 时校验。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type InputHTMLAttributes,
  type PointerEvent as ReactPointerEvent,
} from 'react';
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
  addDaysToIsoDate,
  buildTripFullEditPrompt,
  buildTripPatchPrompt,
  buildTripPatchRepairPrompt,
  checkTripInEditScope,
  isTripV1,
  parseTripPatchOutput,
  prepareStoredTrip,
  sliceTripForEdit,
  summarizeTripPatch,
  tripPlanContextFromPlan,
  tripPlanContextFromTrip,
  type Trip,
  type TripEditScope,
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
import { useTabSlide } from '../hooks/useTabSlide.js';
import { SlidingTabList } from './SlidingTabs.js';
import { McpConnectionPanel } from './McpConnectionPanel.js';
import { McpPromptBlock } from './McpPromptBlock.js';
import { ExternalAiScopeChips, ExternalAiSteps } from './ExternalAiGuide.js';
import { copyText } from '../lib/clipboard.js';
import { pickHostFiles } from '../host.js';
import { buildMcpPrompt } from '../lib/aiAccess.js';
import { parseTripV1Json } from '../lib/tripJson.js';
import { buildOriginState } from '../lib/navigation.js';
import { newId } from '../lib/format.js';
import type { Permissions } from '../hooks/usePermissions.js';

/** 场景卡 ID。 */
type ScenarioId = 'plan' | 'tired' | 'rain' | 'budget' | 'addDay' | 'removeDay';

/** 场景卡主文案（选中即用，点卡片即选中）。 */
const SCENARIO_LABELS: Readonly<Record<ScenarioId, string>> = {
  plan: '重新安排',
  tired: '放慢节奏',
  rain: '雨天替换方案',
  budget: '降低花费',
  addDay: '多玩一天',
  removeDay: '少玩一天',
};

/** 场景卡说明（悬浮提示，帮用户区分相近选项）。 */
const SCENARIO_TITLES: Readonly<Record<ScenarioId, string>> = {
  plan: '调整路线和先后顺序，让每天的安排更顺路（不改变总天数）',
  tired: '删减或替换部分安排，留出休息时间（不改变总天数）',
  rain: '把容易受下雨影响的户外安排换成雨天备选',
  budget: '压缩交通、住宿、门票等花费，给出更省钱的安排',
  addDay: '在所选日期里多玩 1 天，具体怎么拆由 AI 根据行程安排；整份范围则整份多 1 天',
  removeDay: '在所选日期里少玩 1 天，具体并掉或去掉哪部分由 AI 根据行程安排；整份范围则整份少 1 天',
};

/** 场景卡对应的修改诉求句（随所选日期范围变化）。 */
function buildScenarioGuide(id: ScenarioId, scopeDays: number[] | null, dayCount: number): string {
  const selected = scopeDays ? `第 ${scopeDays.join('、')} 天` : '';
  switch (id) {
    case 'plan':
      return scopeDays
        ? `重新安排${selected}的路线和先后顺序，让行程更顺路，其余天保持不变`
        : '重新安排整份行程的路线和先后顺序，让每天的安排更顺路、少走回头路';
    case 'tired':
      return scopeDays
        ? `${selected}安排得太赶了，帮我放慢节奏，删减或替换部分安排，其余天保持不变`
        : dayCount > 1
          ? '行程安排得太赶了，帮我放慢节奏，适当删减或替换部分安排'
          : '这一天安排得太赶了，帮我放慢节奏，适当删减或替换部分安排';
    case 'rain':
      return scopeDays
        ? `把${selected}受下雨影响的户外安排替换成雨天备选方案，其余天保持不变`
        : '把行程中受下雨影响的户外安排替换成雨天备选方案';
    case 'budget':
      return scopeDays
        ? `${selected}花费超了，帮我把这几天的花费降下来，其余天保持不变`
        : '预算超了，帮我把整体花费降下来，优先压缩交通、住宿、门票等大项';
    case 'addDay':
      if (scopeDays) {
        return `在所选日期（${selected}）里多安排 1 天，具体把哪段行程拆成更多天由你根据节奏决定，并重新安排住宿和返程，其余天保持不变`;
      }
      return '把整份行程增加 1 天，重新安排每天的节奏、住宿和返程，让新增的一天顺路且不赶';
    case 'removeDay':
      if (scopeDays) {
        const lastDayHint = scopeDays.includes(dayCount)
          ? '；如果删掉的是最后一天，请把新的最后一天补上返程交通'
          : '';
        return `从所选日期（${selected}）里少安排 1 天，具体把哪两天并成一天、去掉哪段行程由你根据节奏决定，并重新安排住宿和返程，其余天保持不变${lastDayHint}`;
      }
      return '把整份行程压缩 1 天，重新安排每天的节奏、住宿和返程，保留核心体验、不要太赶';
  }
}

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
const SCENARIO_ORDER: readonly ScenarioId[] = [
  'plan',
  'tired',
  'rain',
  'budget',
  'addDay',
  'removeDay',
];

/** 默认通道状态。 */
const DEFAULT_CHANNELS: AiChannels = {
  mcp: { enabled: false, endpoint: '/api/mcp', token_ready: false },
};

/** 日期范围滑动多选的会话状态（按住某天后滑过相邻日期，连续追加选区）。 */
interface ScopeDragSession {
  pointerId: number;
  anchorDay: number;
  hoverDay: number;
  startX: number;
  startY: number;
  moved: boolean;
  dayCount: number;
  /** 拖动前已选的日期；全选状态从空集开始，滑到哪几天就只选哪几天。 */
  base: number[];
  /** 拖动开始前的范围，取消时回滚。 */
  previous: number[] | null;
  preview: number[] | null;
  cleanup: () => void;
}

/** 单日点选：全选态下点某天 = 只选该天；按天态下切换该天；空集或选满全部天折叠回全选。 */
function toggleScopeDay(current: number[] | null, dayNo: number, dayCount: number): number[] | null {
  if (dayCount <= 1) return null;
  if (current === null) return [dayNo];
  const set = new Set(current);
  if (set.has(dayNo)) set.delete(dayNo);
  else set.add(dayNo);
  const next = [...set].sort((a, b) => a - b);
  return next.length === 0 || next.length >= dayCount ? null : next;
}

/** 滑动经过的区间追加到拖动前选区，得到预览范围。 */
function dragPreviewScope(session: ScopeDragSession): number[] | null {
  const low = Math.min(session.anchorDay, session.hoverDay);
  const high = Math.max(session.anchorDay, session.hoverDay);
  const set = new Set(session.base);
  for (let dayNo = low; dayNo <= high; dayNo += 1) set.add(dayNo);
  const next = [...set].sort((a, b) => a - b);
  return next.length === 0 || next.length >= session.dayCount ? null : next;
}

/** 根据坐标找当前指针下的日期 chip；不支持 elementFromPoint 的环境返回 null（由 pointerenter 兜底）。 */
function scopeDayAtPoint(x: number, y: number, dayCount: number): number | null {
  if (typeof document === 'undefined' || typeof document.elementFromPoint !== 'function') return null;
  try {
    const element = document.elementFromPoint(x, y);
    const chip = element?.closest<HTMLElement>('[data-scope-day]');
    const dayNo = Number(chip?.dataset['scopeDay']);
    return Number.isInteger(dayNo) && dayNo >= 1 && dayNo <= dayCount ? dayNo : null;
  } catch {
    return null;
  }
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
  const [mode, setMode] = useState<'platform' | 'external'>('platform');
  const [externalChannel, setExternalChannel] = useState<'mcp' | 'prompt'>('mcp');
  const [scenario, setScenario] = useState<ScenarioId>('plan');
  const [channels, setChannels] = useState<AiChannels>(DEFAULT_CHANNELS);
  const [promptCopied, setPromptCopied] = useState(false);
  const services = useOnlineServices();
  const mcp = useMcpAccess(open);
  const [options, setOptions] = useState<AiGenerationOptionsView | null>(null);
  const [source, setSource] = useState<AiGenerationSource | ''>('');
  /** 修改范围：null = 全选（整份行程）；数组 = 只改这些天（1 起、去重升序）。 */
  const [scopeDays, setScopeDays] = useState<number[] | null>(null);
  /** 最近一次按天选择；点「全选」后仍可一键恢复，避免误点丢失已选日期。 */
  const [lastCustomScope, setLastCustomScope] = useState<number[] | null>(null);
  const [scopeDragActive, setScopeDragActive] = useState(false);
  const scopeDragRef = useRef<ScopeDragSession | null>(null);
  const suppressScopeClickRef = useRef(false);
  const [requirement, setRequirement] = useState('');
  const [platformBusy, setPlatformBusy] = useState(false);
  const [platformError, setPlatformError] = useState<string | null>(null);
  const [platformStatus, setPlatformStatus] = useState('');
  const [jobId, setJobId] = useState<string | null>(null);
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

  const canWrite = permissions.can('itinerary:write');

  const planTitle = (trip.title ?? '').trim() || '我的行程';

  /** 只有结构合法的 Trip 真源才能编辑；接口降级/旧数据传入的空对象或视图一律视为不可编辑。 */
  const editableBaseTrip = useMemo(() => (baseTrip && isTripV1(baseTrip) ? baseTrip : null), [baseTrip]);
  const dayCount = editableBaseTrip?.days.length ?? trip.days.length;
  const editScope = useMemo<TripEditScope>(
    () => (scopeDays === null ? { kind: 'all' } : { kind: 'days', day_nos: scopeDays }),
    [scopeDays],
  );
  const scenarioGuide = useMemo(
    () => buildScenarioGuide(scenario, scopeDays, dayCount),
    [dayCount, scenario, scopeDays],
  );

  // 基准版本或行程天数变化时，裁掉已不存在的日期；选满全部天数则折叠回全选。
  useEffect(() => {
    setScopeDays((prev) => {
      if (prev === null) return null;
      const next = prev.filter((n) => Number.isInteger(n) && n >= 1 && n <= dayCount);
      if (next.length === 0 || next.length >= dayCount) return null;
      return next.length === prev.length ? prev : next;
    });
    setLastCustomScope((prev) => {
      if (!prev) return prev;
      const next = prev.filter((n) => Number.isInteger(n) && n >= 1 && n <= dayCount);
      if (next.length === 0 || next.length >= dayCount) return null;
      return next.length === prev.length ? prev : next;
    });
  }, [dayCount]);

  // 抽屉卸载时清理可能仍在监听的滑动选择事件。
  useEffect(
    () => () => {
      scopeDragRef.current?.cleanup();
      scopeDragRef.current = null;
    },
    [],
  );

  const applyScope = useCallback((next: number[] | null): void => {
    setScopeDays(next);
    if (next !== null) setLastCustomScope(next);
  }, []);

  const toggleDayScope = useCallback(
    (dayNo: number): void => {
      applyScope(toggleScopeDay(scopeDays, dayNo, dayCount));
    },
    [applyScope, dayCount, scopeDays],
  );

  const restoreLastScope = useCallback((): void => {
    if (lastCustomScope) setScopeDays(lastCustomScope);
  }, [lastCustomScope]);

  /** 滑动经过某天时实时扩展选区（只追加，不取消拖动前已选的日期）。 */
  const previewDragTo = useCallback((session: ScopeDragSession, dayNo: number): void => {
    session.hoverDay = dayNo;
    session.moved = true;
    const next = dragPreviewScope(session);
    session.preview = next;
    setScopeDays(next);
  }, []);

  const handleDayPointerEnter = useCallback(
    (dayNo: number): void => {
      const session = scopeDragRef.current;
      if (!session || dayNo < 1 || dayNo > session.dayCount) return;
      if (!session.moved && dayNo === session.anchorDay) return;
      if (session.hoverDay === dayNo && session.moved) return;
      previewDragTo(session, dayNo);
    },
    [previewDragTo],
  );

  const handleDayPointerDown = useCallback(
    (dayNo: number, event: ReactPointerEvent<HTMLButtonElement>): void => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      scopeDragRef.current?.cleanup();
      const pointerId = Number(event.pointerId ?? 0);
      const session: ScopeDragSession = {
        pointerId,
        anchorDay: dayNo,
        hoverDay: dayNo,
        startX: event.clientX,
        startY: event.clientY,
        moved: false,
        dayCount,
        base: scopeDays === null ? [] : [...scopeDays],
        previous: scopeDays,
        preview: scopeDays,
        cleanup: () => {},
      };
      const onMove = (moveEvent: PointerEvent): void => {
        if (scopeDragRef.current !== session) return;
        if (Number(moveEvent.pointerId ?? 0) !== pointerId) return;
        if (!session.moved) {
          const dx = Number(moveEvent.clientX) - session.startX;
          const dy = Number(moveEvent.clientY) - session.startY;
          if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
          if (Math.hypot(dx, dy) < 5) return;
          session.moved = true;
        }
        const hitDay = scopeDayAtPoint(moveEvent.clientX, moveEvent.clientY, session.dayCount);
        if (hitDay !== null && hitDay !== session.hoverDay) {
          previewDragTo(session, hitDay);
          return;
        }
        const next = dragPreviewScope(session);
        if (next !== session.preview) {
          session.preview = next;
          setScopeDays(next);
        }
      };
      const finish = (commit: boolean): void => {
        session.cleanup();
        if (scopeDragRef.current === session) scopeDragRef.current = null;
        setScopeDragActive(false);
        suppressScopeClickRef.current = true;
        window.setTimeout(() => {
          suppressScopeClickRef.current = false;
        }, 0);
        if (!commit) {
          setScopeDays(session.previous);
          return;
        }
        if (!session.moved) {
          applyScope(toggleScopeDay(session.previous, session.anchorDay, session.dayCount));
          return;
        }
        if (session.preview !== null) setLastCustomScope(session.preview);
      };
      const onUp = (upEvent: PointerEvent): void => {
        if (Number(upEvent.pointerId ?? 0) !== pointerId) return;
        finish(true);
      };
      const onCancel = (cancelEvent: PointerEvent): void => {
        if (Number(cancelEvent.pointerId ?? 0) !== pointerId) return;
        finish(false);
      };
      session.cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // 旧浏览器或测试环境不支持指针捕获时，仍由 window 上的 pointermove/pointerup 兜底。
      }
      scopeDragRef.current = session;
      setScopeDragActive(true);
    },
    [applyScope, dayCount, previewDragTo, scopeDays],
  );

  /** 生成 / 应用草稿后打开草稿工作台（默认对比修改视图）。 */
  const openDraft = useCallback(
    (id: string): void => {
      navigate(`/plans/${planId}/drafts/${id}`, { state: buildOriginState(location) });
    },
    [location, navigate, planId],
  );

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

  /** 轮询生成任务，成功后打开草稿工作台。 */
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
          setPlatformStatus('生成完成，正在打开草稿…');
          onClose();
          openDraft(job.draft_id);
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
  }, [jobId, onClose, openDraft, services]);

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
    const parts = [scenarioGuide.trim(), requirement.trim()].filter(Boolean);
    try {
      const job = await services.ai.startGeneration(planId, {
        source,
        mode: 'edit',
        ...(baseVersionId !== undefined ? { base_version_id: baseVersionId } : {}),
        extra_requirements: parts.join('\n'),
        scope: editScope,
        client_mutation_id: newId('mut'),
      });
      setJobId(job.id);
      setPlatformStatus(job.status === 'queued' ? '已提交，排队中…' : '正在基于当前行程生成修改草稿，请稍候…');
    } catch (cause) {
      setPlatformBusy(false);
      setPlatformStatus('');
      setPlatformError(cause instanceof Error ? cause.message : '提交生成任务失败');
    }
  }, [baseVersionId, editScope, planId, platformBusy, requirement, scenarioGuide, source]);

  const mcpAccess = mcp.access;
  const mcpEndpoint = mcpAccess?.endpoint ?? channels.mcp.endpoint;
  const mcpEnabled = Boolean(channels.mcp.enabled || mcpAccess?.enabled);
  const mcpReady = Boolean(mcpEnabled && mcpAccess?.has_token && mcpAccess?.token);
  const mcpRequirement = useMemo(() => {
    const scopeLine =
      scopeDays === null
        ? ''
        : `修改范围：只改第 ${scopeDays.join('、')} 天，可在所选日期范围内按需重排、合并或拆分天数（以你返回的方案为准，例如把所选日期扩成更多天或压缩成更少天），其余天和全局字段保持不变。`;
    return [scopeLine, scenarioGuide, requirement.trim()].filter(Boolean).join('\n');
  }, [requirement, scenarioGuide, scopeDays]);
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

  /** 补丁提示词使用的计划上下文：优先用计划资料，退而用当前行程真源推导。 */
  const editPlanContext = useMemo(() => {
    if (plan !== undefined && plan !== null) return tripPlanContextFromPlan(plan);
    return editableBaseTrip ? tripPlanContextFromTrip(editableBaseTrip) : null;
  }, [editableBaseTrip, plan]);
  const scopeStartDate = useMemo(() => editPlanContext?.date_from?.trim() ?? '', [editPlanContext]);

  /** 不依赖 MCP 的局部补丁提示词：外部 AI 只需回 {reply, ops}。 */
  const externalPatchPrompt = useMemo(() => {
    if (!editableBaseTrip || !editPlanContext) return '';
    return buildTripPatchPrompt({
      plan: editPlanContext,
      version_no: baseVersionNo ?? 1,
      current_trip: editableBaseTrip,
      extra_requirements: mcpRequirement,
      scope: editScope,
    });
  }, [editScope, editableBaseTrip, baseVersionNo, editPlanContext, mcpRequirement]);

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
      scope: editScope,
    });
  }, [editScope, editableBaseTrip, baseVersionNo, editPlanContext, mcpRequirement]);
  const fullPromptCopied = externalFullPrompt !== '' && copiedFullPrompt === externalFullPrompt;
  const fullPromptDirty = copiedFullPrompt !== null && copiedFullPrompt !== externalFullPrompt;

  /** 本次补丁提示词实际携带的切片范围（与 buildTripPatchPrompt 内部使用同一函数）。 */
  const editSlice = useMemo(() => {
    if (!editableBaseTrip || !editPlanContext) return null;
    return sliceTripForEdit(editableBaseTrip, editPlanContext, mcpRequirement, editScope);
  }, [editScope, editableBaseTrip, editPlanContext, mcpRequirement]);

  const patchPromptScope = useMemo(() => {
    if (!editSlice) return [];
    const daysInSlice = editSlice.related_days.length > 0 ? editSlice.related_days.length : dayCount;
    const scopeLabel =
      scopeDays === null
        ? `整份行程（${daysInSlice} 天）`
        : `只改第 ${scopeDays.join('、')} 天`;
    return [
      scopeLabel,
      `${Object.keys(editSlice.places).length} 个地点`,
      `${editSlice.nights.length} 晚住宿`,
      '预算摘要',
      ...(editSlice.extras && editSlice.extras.length > 0 ? [`${editSlice.extras.length} 项其他花费`] : []),
      ...(editSlice.reminders && editSlice.reminders.length > 0 ? [`${editSlice.reminders.length} 条提醒`] : []),
    ];
  }, [dayCount, editSlice, scopeDays]);

  /** 粘贴即预检：合法时给出改动摘要，非法时立即显示原因。 */
  const parsedExternalPatch = useMemo(() => {
    if (!editableBaseTrip || !editPlanContext || patchMode !== 'patch') return null;
    const raw = externalPatchText.trim();
    if (!raw) return null;
    return parseTripPatchOutput(raw, { plan: editPlanContext, base_trip: editableBaseTrip, scope: editScope });
  }, [editScope, editableBaseTrip, editPlanContext, externalPatchText, patchMode]);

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
    const base = parseTripV1Json(raw, { stripCoords: true });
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
      if (editableBaseTrip) {
        const scopeIssues = checkTripInEditScope(editableBaseTrip, compiled.trip, editScope);
        if (scopeIssues.length > 0) {
          return {
            ok: false,
            message: `整份行程超出修改范围：${scopeIssues[0]?.message ?? '只能修改所选日期'}`,
          };
        }
      }
      return {
        ok: true,
        trip: compiled.trip,
        days: compiled.trip.days.length,
        places: Object.keys(compiled.trip.places).length,
        warnings: compiled.diagnostics.issues.length,
      };
    } catch (cause) {
      return {
        ok: false,
        message: cause instanceof Error ? cause.message : '行程校验未通过，请检查内容后重试',
      };
    }
  }, [editPlanContext, editScope, editableBaseTrip, fullJsonText, patchMode]);

  /** 应用外部 AI 返回的补丁：校验后先落成待审草稿，再打开草稿工作台。 */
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
    const parsed = parseTripPatchOutput(raw, {
      plan: editPlanContext,
      base_trip: editableBaseTrip,
      scope: editScope,
    });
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
      openDraft(created.id);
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
    editScope,
    externalPatchText,
    onClose,
    openDraft,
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
      openDraft(created.id);
    } catch (cause) {
      setFullJsonError(cause instanceof Error ? cause.message : '保存草稿失败，请稍后重试');
    } finally {
      setFullJsonBusy(false);
    }
  }, [baseVersionId, canWrite, onClose, openDraft, parsedFullTrip, planId, services]);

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
  const modeSlideClass = useTabSlide(mode, ['platform', 'external']);
  const channelSlideClass = useTabSlide(activeChannel, ['mcp', 'prompt']);
  const patchSlideClass = useTabSlide(patchMode, ['patch', 'full']);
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
          <SlidingTabList
            activeKey={mode}
            className="ta-flow-segmented"
            role="tablist"
            aria-label="AI 修改方式"
            radius={9}
          >
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'platform'}
              className={`ta-flow-segmented__btn${mode === 'platform' ? ' ta-flow-segmented__btn--active' : ''}`}
              data-testid="ai-mode-platform"
              onClick={() => setMode('platform')}
            >
              平台 AI
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'external'}
              className={`ta-flow-segmented__btn${mode === 'external' ? ' ta-flow-segmented__btn--active' : ''}`}
              data-testid="ai-mode-external"
              onClick={() => setMode('external')}
            >
              外部 AI
            </button>
          </SlidingTabList>

          <Paper variant="outlined" className="ta-generate-block">
            <div className="ta-flow-field">
              <div className="ta-scope-head">
                <div className="ta-scope-head__title">
                  <span className="ta-flow-field__label">改哪儿</span>
                  <span className="ta-scope-tip">按住日期滑动多选</span>
                </div>
                <div className="ta-scope-head__meta">
                  <span className="ta-scope-summary" data-testid="ai-scope-hint">
                    {scopeDays === null ? `整份行程 · ${dayCount} 天` : `只改第 ${scopeDays.join('、')} 天`}
                  </span>
                  {scopeDays === null && lastCustomScope ? (
                    <button
                      type="button"
                      className="ta-scope-restore-link"
                      data-testid="ai-scope-restore"
                      title={`恢复刚才选择的：第 ${lastCustomScope.join('、')} 天`}
                      onClick={restoreLastScope}
                    >
                      恢复第 {lastCustomScope.join('、')} 天
                    </button>
                  ) : null}
                </div>
              </div>
              <div
                className={`ta-scope-grid${scopeDragActive ? ' ta-scope-grid--dragging' : ''}`}
                role="group"
                aria-label="修改范围（按住日期滑动可多选）"
                title="按住日期滑动可连续多选；点「全选」后可恢复刚才选的日期"
              >
                <button
                  type="button"
                  className={`ta-scope-tile ta-scope-tile--all${scopeDays === null ? ' ta-scope-tile--selected' : ''}`}
                  data-testid="ai-scope-all"
                  aria-pressed={scopeDays === null}
                  title={
                    scopeDays === null
                      ? '当前修改整份行程'
                      : '选择全部日期（之后可点“恢复第 … 天”回到刚才选的日期）'
                  }
                  onClick={() => setScopeDays(null)}
                >
                  {scopeDays === null ? (
                    <span className="ta-scope-tile__check" aria-hidden="true">
                      <Icon name="check" size={13} />
                    </span>
                  ) : null}
                  <span className="ta-scope-tile__main">全选</span>
                  <span className="ta-scope-tile__sub">共 {dayCount} 天</span>
                </button>
                {Array.from({ length: Math.max(0, dayCount) }, (_, index) => index + 1).map((dayNo) => {
                  const selected = scopeDays?.includes(dayNo) ?? false;
                  const dateIso = scopeStartDate ? addDaysToIsoDate(scopeStartDate, dayNo - 1) : null;
                  return (
                    <button
                      key={dayNo}
                      type="button"
                      className={`ta-scope-tile ta-scope-day${selected ? ' ta-scope-tile--selected' : ''}`}
                      data-testid={`ai-scope-day-${dayNo}`}
                      data-scope-day={dayNo}
                      aria-pressed={selected}
                      title={
                        selected
                          ? `第 ${dayNo} 天已选；点击取消，按住滑动可继续多选`
                          : `选择第 ${dayNo} 天；按住滑动可连续多选`
                      }
                      onPointerDown={(event) => handleDayPointerDown(dayNo, event)}
                      onPointerEnter={() => handleDayPointerEnter(dayNo)}
                      onClick={(event) => {
                        if (suppressScopeClickRef.current) {
                          suppressScopeClickRef.current = false;
                          return;
                        }
                        if (event.detail === 0) toggleDayScope(dayNo);
                      }}
                    >
                      {selected ? (
                        <span className="ta-scope-tile__check" aria-hidden="true">
                          <Icon name="check" size={13} />
                        </span>
                      ) : null}
                      <span className="ta-scope-tile__main">第 {dayNo} 天</span>
                      {dateIso ? <span className="ta-scope-tile__sub">{dateIso.slice(5)}</span> : null}
                    </button>
                  );
                })}
              </div>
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
                    title={SCENARIO_TITLES[id]}
                    onClick={() => setScenario(id)}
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
                maxRows={6}
                size="small"
                fullWidth
                inputProps={{ 'data-testid': 'ai-edit-requirement', maxLength: 2000 } as InputHTMLAttributes<HTMLInputElement>}
                placeholder="例如：第二天下午想换成轻松一点的安排"
              />
            </div>
          </Paper>

        {mode === 'platform' ? (
          <div className={`ta-flow-stack ${modeSlideClass}`}>
            <Paper variant="outlined" className="ta-generate-block">
              <div className="ta-generate-block__title">AI 来源</div>
              <p className="ta-generate-block__hint">选择用你的个人 AI 配置，或使用平台提供的 AI 生成修改草稿。</p>
              {options?.geocoding_enabled === false ? (
                <div
                  className="ta-notice ta-notice--warn"
                  style={{ marginTop: 10 }}
                  data-testid="ai-drawer-geocoding-off"
                >
                  服务端尚未配置坐标解析（GEOCODING_AMAP_KEY），生成后的地点不会有坐标；可在草稿工作台手动补全坐标，配置并重启服务端后可重新解析。
                </div>
              ) : null}
              <SlidingTabList
                activeKey={source}
                activeSelector=".ta-generate-channel__tab--active"
                className="ta-generate-channel__tabs"
                radius={12}
                style={{ marginTop: 12 }}
              >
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
                    {options?.platform_available
                      ? `${'由平台统一提供'}${options.platform_remaining !== null ? ` · 今日剩余 ${options.platform_remaining} 次` : ''}`
                      : '由平台统一提供'}
                  </span>
                </button>
              </SlidingTabList>
              <p className="ta-generate-block__hint" style={{ marginTop: 12 }}>
                会基于当前行程（v{baseVersionNo ?? '—'}）生成修改草稿；当前范围：
                {scopeDays === null ? '整份行程' : `只改第 ${scopeDays.join('、')} 天`}。生成过程不会修改计划资料；若草稿增减了天数，采纳后才会同步计划返回日期（出发日期不变，返回日期按实际天数重算），预算上限、人数与出发地不会自动调整。生成后打开草稿工作台对比修改，可确认采纳或打回，旧版本保留可恢复。
              </p>
            </Paper>
          </div>
        ) : (
          <div className={`ta-flow-panel ${modeSlideClass}`}>
            {mcpEnabled ? (
              <div className="ta-generate-channel" data-testid="ai-channel-picker">
                <div className="ta-generate-block__title">选择外部 AI 接入方式</div>
                <SlidingTabList
                  activeKey={activeChannel}
                  className="ta-generate-channel__tabs"
                  role="tablist"
                  aria-label="选择外部 AI 接入方式"
                  radius={12}
                >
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
                </SlidingTabList>
              </div>
            ) : null}

            <ExternalAiSteps
              steps={
                activeChannel === 'mcp' && mcpEnabled
                  ? ['连接 MCP 并复制提示词', 'AI 调用工具提交待审草稿', '到草稿页对比修改后确认采纳']
                  : ['复制提示词给外部 AI', 'AI 返回补丁或完整 JSON', '粘贴回复并生成草稿']
              }
              active={activeChannel === 'mcp' && mcpEnabled ? (promptCopied ? 1 : 0) : externalStepActive}
              testId="ai-external-steps"
            />

            {mcpEnabled ? (
              activeChannel === 'mcp' ? (
                <div className={`ta-flow-stack ${channelSlideClass}`}>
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
                      该计划已有行程（v{baseVersionNo ?? 1}）：AI 会按修改范围提交一份新的整份草稿，采纳后替换当前版本；不会自动修改正式行程。
                      {scopeDays === null
                        ? '当前为全选范围（整份行程）。'
                        : `当前只改第 ${scopeDays.join('、')} 天；提交整份草稿时请保持其余天与全局设置不变。`}
                    </p>
                    <p className="ta-ai-muted-note">
                      AI 提交后会返回草稿链接，打开后可查看对比修改并确认采纳；也可以回到计划页的「草稿」Tab 查看。
                    </p>
                  </Paper>
                </div>
              ) : null
            ) : (
              <Paper variant="outlined" className="ta-generate-block" data-testid="ai-mcp-card">
                <div className="ta-notice ta-notice--info">
                  <div className="ta-notice__body">
                    平台暂未开启外部 AI 接入（MCP），可复制提示词给任意外部 AI 再粘贴回复。
                  </div>
                </div>
              </Paper>
            )}

            {activeChannel === 'prompt' ? (
              <div className={`ta-flow-stack ${channelSlideClass}`} data-testid="ai-external-patch-card">
                <Paper variant="outlined" className="ta-generate-block">
                  <div className="ta-generate-block__title">① 复制提示词给外部 AI</div>
                  <p className="ta-generate-block__hint">
                    把提示词发给任意外部 AI，再把它的回复原样粘贴到下一步。校验通过后会先生成待审草稿，打开草稿工作台对比修改并确认采纳或打回。
                  </p>
                  {editableBaseTrip && externalPatchPrompt ? (
                    <>
                      <SlidingTabList
                        activeKey={patchMode}
                        className="ta-flow-segmented"
                        role="tablist"
                        aria-label="外部 AI 回复格式"
                        radius={9}
                        style={{ marginTop: 10 }}
                      >
                        <button
                          type="button"
                          role="tab"
                          aria-selected={patchMode === 'patch'}
                          className={`ta-flow-segmented__btn${patchMode === 'patch' ? ' ta-flow-segmented__btn--active' : ''}`}
                          data-testid="ai-external-mode-patch"
                          onClick={() => setPatchMode('patch')}
                        >
                          局部补丁（推荐）
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={patchMode === 'full'}
                          className={`ta-flow-segmented__btn${patchMode === 'full' ? ' ta-flow-segmented__btn--active' : ''}`}
                          data-testid="ai-external-mode-full"
                          onClick={() => setPatchMode('full')}
                        >
                          整份行程 JSON
                        </button>
                      </SlidingTabList>
                      {patchMode === 'patch' ? (
                        <>
                          <details className="ta-ai-prompt-details" data-testid="ai-external-prompt-details">
                            <summary>查看提示词（约 {externalPatchPrompt.length} 字）</summary>
                            <TextField
                              multiline
                              fullWidth
                              minRows={4}
                              maxRows={10}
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
                              maxRows={10}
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
                  <Paper variant="outlined" className={`ta-generate-block ${patchSlideClass}`}>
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
                          maxRows={10}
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
                            {externalPatchBusy ? '正在应用…' : '应用补丁并生成草稿'}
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
                          maxRows={10}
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
                            {fullJsonBusy ? '正在保存…' : '应用并生成草稿'}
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

          </div>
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
