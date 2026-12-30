/**
 * 计划「资料」页（专注子页 · 普通滚动壳）。
 * ---------------------------------------------------------------
 * - owner/admin（itinerary:write）可编辑保存；participant 为真正只读呈现
 *   （无输入框/禁用表单/保存跳过按钮，文本可选、读屏可读）；
 * - 按来源（新建 / 模板平台 AI 缺资料 / 我的计划卡片 / 工作区更多）呈现不同主动作与返回落点；
 * - 所有离开动作（← / 跳过 / 浏览器 Back / Android Back）走 dirty 守卫：
 *   未保存时弹「保存并离开 / 不保存离开 / 继续编辑」；
 * - 页头只保留有冲突时的冲突徽标，不提供手动同步。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import { BackDialog as Dialog } from './components/BackOverlays.js';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogContentText from '@mui/material/DialogContentText';
import DialogTitle from '@mui/material/DialogTitle';
import IconButton from '@mui/material/IconButton';
import MenuItem from '@mui/material/MenuItem';
import TextField from '@mui/material/TextField';
import { Icon } from './components/Icon.js';
import { FloatingNotice } from './components/FloatingNotice.js';
import type { Member } from '@tripatlas/core/types';
import PlatformDatePicker from './components/PlatformDatePicker.js';
import { SyncConflictBadge } from './components/SyncConflictEntry.js';
import { RouteLeaveGuard } from './components/RouteLeaveGuard.js';
import { useAsyncData } from './hooks/useAsyncData.js';
import { usePermissions } from './hooks/usePermissions.js';
import { useManualPlanSync } from './hooks/useManualPlanSync.js';
import { useBackRoute } from './hooks/useBackRoute.js';
import { useBeforeUnloadGuard } from './hooks/useBeforeUnloadGuard.js';
import { useIsNarrowViewport } from './hooks/useIsNarrowViewport.js';
import {
  completeTo,
  navigateBackSafe,
  navigateBackToTarget,
  sanitizeReturnTo,
} from './lib/navigation.js';
import { classifyPlanAccessError } from './lib/planAccess.js';
import { isTextEntry, isViewportShrunkByKeyboard } from './lib/keyboard.js';
import {
  useOnlineServices,
  type OnlinePlanDetail,
  type OnlinePlanForm,
  type OnlinePlanSyncBaseline,
} from './services.js';

/** 偏好标签候选。 */
const PREFERENCE_TAGS = ['自然', '美食', '温泉', '摄影', '人文', '亲子', '徒步', '小众'] as const;

/** 住宿标准候选。 */
const ACCOMMODATION_STANDARDS = ['经济', '舒适', '高端', '民宿'] as const;

/**
 * 计划资料弹窗框架：PC 居中弹窗、手机全屏任务弹层。
 * 头部统一走 `.ta-sheet-head`：左上返回、标题（+副标题）、右侧冲突徽标；
 * 底部操作条由调用方提供（只放任务动作，不放通用关闭）。
 */
function ProfileFrame({
  narrow,
  onBack,
  backLabel,
  backDisabled = false,
  subtitle,
  conflictBadge,
  notice,
  children,
  footer,
}: {
  narrow: boolean;
  onBack: () => void;
  backLabel: string;
  backDisabled?: boolean;
  subtitle?: string;
  conflictBadge?: JSX.Element | null;
  notice?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
}): JSX.Element {
  const [paper, setPaper] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!narrow || !paper || !viewport) return;
    // WebView 的键盘可能只缩小可视区，100dvh 不变；让标题和操作栏一起留在可视区。
    const reset = (): void => {
      paper.style.position = '';
      paper.style.top = '';
      paper.style.height = '';
    };
    const fit = (): void => {
      if (viewport.scale !== 1) return reset();
      if (isViewportShrunkByKeyboard()) {
        paper.style.position = 'absolute';
        paper.style.top = `${viewport.offsetTop}px`;
        paper.style.height = `${viewport.height}px`;
      } else {
        reset();
      }
      // adjustResize 下布局视口也会缩小，此时无需再压缩弹窗，仍需把焦点滚回内容区。
      const active = document.activeElement;
      if (active instanceof HTMLElement && paper.contains(active) && isTextEntry(active)) {
        active.scrollIntoView?.({ block: 'nearest' });
      }
    };
    fit();
    viewport.addEventListener('resize', fit);
    viewport.addEventListener('scroll', fit);
    paper.addEventListener('focusin', fit);
    return () => {
      viewport.removeEventListener('resize', fit);
      viewport.removeEventListener('scroll', fit);
      paper.removeEventListener('focusin', fit);
      reset();
    };
  }, [narrow, paper]);
  return (
    <Dialog
      open
      onClose={onBack}
      fullScreen={narrow}
      PaperProps={{ ref: setPaper }}
      fullWidth
      maxWidth="md"
      className="ta-profile-dialog"
      data-testid="profile-dialog"
      aria-labelledby="profile-dialog-title"
    >
      <DialogTitle id="profile-dialog-title" className="ta-sheet-head ta-profile-head">
        <IconButton
          className="ta-sheet-head__close"
          aria-label={backLabel}
          title={backLabel}
          onClick={onBack}
          disabled={backDisabled}
          data-testid="profile-back"
        >
          <Icon name="arrow-left" size={20} />
        </IconButton>
        <div className="ta-profile-head__titles">
          <h2 className="ta-profile-head__title">计划资料</h2>
          {subtitle ? <p className="ta-profile-head__subtitle">{subtitle}</p> : null}
        </div>
        {conflictBadge ?? null}
      </DialogTitle>
      <DialogContent className="ta-profile-content">{children}</DialogContent>
      {notice ? <div className="ta-flow-toast">{notice}</div> : null}
      {footer ? <DialogActions disableSpacing className="ta-profile-actions">{footer}</DialogActions> : null}
    </Dialog>
  );
}

/** 表单状态。 */
interface FormState {
  title: string;
  origin: string;
  destinations: string;
  date_from: string;
  date_to: string;
  travelers: string;
  budget_min: string;
  budget_max: string;
  preferences: string[];
  accommodation_standard: string;
  notes: string;
}

/** 由计划构造表单状态。 */
function toForm(plan: OnlinePlanDetail): FormState {
  return {
    title: plan.title,
    origin: plan.origin ?? '',
    destinations: (plan.destinations ?? []).join('、'),
    date_from: plan.date_from ?? '',
    date_to: plan.date_to ?? '',
    travelers: String(plan.travelers ?? 1),
    budget_min: plan.budget_min === undefined ? '' : String(plan.budget_min),
    budget_max: plan.budget_max === undefined ? '' : String(plan.budget_max),
    preferences: plan.preferences ?? [],
    accommodation_standard: plan.accommodation_standard ?? '',
    notes: plan.notes ?? '',
  };
}

/** 拆分目的地（中英文逗号 / 顿号 / 斜杠 / 空格都算分隔）。 */
function splitDestinations(text: string): string[] {
  return text
    .split(/[,，、/|]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/** 解析可选数字。 */
function optionalNumber(text: string): number | undefined {
  const value = Number.parseInt(text, 10);
  return Number.isFinite(value) ? value : undefined;
}

/** 表单字段对应的同步寄存器（字段级并发校验用）。 */
const FIELD_REGISTERS = {
  title: 'plan/title',
  origin: 'plan/origin',
  destinations: 'plan/destinations',
  dates: 'plan/dates',
  travelers: 'plan/travelers',
  budget: 'plan/budget',
  preferences: 'plan/preferences',
  accommodation_standard: 'plan/accommodationStandard',
  notes: 'plan/notes',
} as const;

type ProfileRegister = (typeof FIELD_REGISTERS)[keyof typeof FIELD_REGISTERS];

/** 把表单归一为可保存/可比较的规范值。 */
function normalizeForm(form: FormState): FormState {
  const min = optionalNumber(form.budget_min);
  const max = optionalNumber(form.budget_max);
  return {
    ...form,
    title: form.title.trim(),
    origin: form.origin.trim(),
    destinations: splitDestinations(form.destinations).join('、'),
    travelers: String(Math.max(1, optionalNumber(form.travelers) ?? 1)),
    budget_min: min === undefined ? '' : String(min),
    budget_max: max === undefined ? '' : String(max),
    preferences: [...form.preferences],
    notes: form.notes.trim(),
  };
}

/** 求当前表单相对基线的改动：只提交改动字段，并返回涉及的寄存器。 */
function diffForm(
  current: FormState,
  base: FormState,
): { payload: Partial<OnlinePlanForm>; registers: ProfileRegister[]; normalized: FormState } {
  const cur = normalizeForm(current);
  const prev = normalizeForm(base);
  const payload: Partial<OnlinePlanForm> = {};
  const registers: ProfileRegister[] = [];
  if (cur.title !== prev.title) {
    payload.title = cur.title;
    registers.push(FIELD_REGISTERS.title);
  }
  if (cur.origin !== prev.origin) {
    payload.origin = cur.origin;
    registers.push(FIELD_REGISTERS.origin);
  }
  if (cur.destinations !== prev.destinations) {
    payload.destinations = splitDestinations(cur.destinations);
    registers.push(FIELD_REGISTERS.destinations);
  }
  if (cur.date_from !== prev.date_from || cur.date_to !== prev.date_to) {
    payload.date_from = cur.date_from;
    payload.date_to = cur.date_to;
    registers.push(FIELD_REGISTERS.dates);
  }
  if (cur.travelers !== prev.travelers) {
    payload.travelers = Math.max(1, optionalNumber(cur.travelers) ?? 1);
    registers.push(FIELD_REGISTERS.travelers);
  }
  if (cur.budget_min !== prev.budget_min || cur.budget_max !== prev.budget_max) {
    payload.budget_min = optionalNumber(cur.budget_min);
    payload.budget_max = optionalNumber(cur.budget_max);
    registers.push(FIELD_REGISTERS.budget);
  }
  if (JSON.stringify([...cur.preferences].sort()) !== JSON.stringify([...prev.preferences].sort())) {
    payload.preferences = cur.preferences;
    registers.push(FIELD_REGISTERS.preferences);
  }
  if (cur.accommodation_standard !== prev.accommodation_standard) {
    payload.accommodation_standard = cur.accommodation_standard;
    registers.push(FIELD_REGISTERS.accommodation_standard);
  }
  if (cur.notes !== prev.notes) {
    payload.notes = cur.notes;
    registers.push(FIELD_REGISTERS.notes);
  }
  return { payload, registers, normalized: cur };
}

/** 把本地已保存字段合并进基线/远端表单：只覆盖传入寄存器对应的字段。 */
function mergeSavedFields(base: FormState, saved: FormState, registers: readonly ProfileRegister[]): FormState {
  const next: FormState = { ...base, preferences: [...base.preferences] };
  for (const register of registers) {
    switch (register) {
      case FIELD_REGISTERS.title:
        next.title = saved.title;
        break;
      case FIELD_REGISTERS.origin:
        next.origin = saved.origin;
        break;
      case FIELD_REGISTERS.destinations:
        next.destinations = saved.destinations;
        break;
      case FIELD_REGISTERS.dates:
        next.date_from = saved.date_from;
        next.date_to = saved.date_to;
        break;
      case FIELD_REGISTERS.travelers:
        next.travelers = saved.travelers;
        break;
      case FIELD_REGISTERS.budget:
        next.budget_min = saved.budget_min;
        next.budget_max = saved.budget_max;
        break;
      case FIELD_REGISTERS.preferences:
        next.preferences = [...saved.preferences];
        break;
      case FIELD_REGISTERS.accommodation_standard:
        next.accommodation_standard = saved.accommodation_standard;
        break;
      case FIELD_REGISTERS.notes:
        next.notes = saved.notes;
        break;
    }
  }
  return next;
}

/** 取寄存器对应的基线令牌（缺失视为 absent）。 */
function pickBaseTokens(
  tokens: Record<string, string>,
  registers: readonly ProfileRegister[],
): Record<string, string> {
  return Object.fromEntries(registers.map((register) => [register, tokens[register] ?? 'absent']));
}

/** 显式资料冲突：远端最新资料 + 最新基线（无令牌实现时为 null）。 */
interface ProfileConflict {
  message: string;
  remotePlan: OnlinePlanDetail;
  remoteBaseline: OnlinePlanSyncBaseline | null;
}

/** 判断错误是否为可显式解决的并发冲突（其余错误只展示消息）。 */
function isPlanConflictError(cause: unknown): boolean {
  if (!cause || typeof cause !== 'object') return false;
  const err = cause as { code?: unknown; details?: { reason?: unknown } };
  if (err.code === 'CONFLICT') return true;
  const reason = err.details?.reason;
  return typeof reason === 'string' && reason.startsWith('baseline_');
}

function causeMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

type LeaveChoice = 'save' | 'discard' | 'cancel';

const TAB_LABELS: Readonly<Record<string, string>> = {
  itinerary: '行程',
  expenses: '记账',
  team: '团队',
  drafts: '草稿',
};

/** 计划资料页属性：默认走路由（/plans/:planId/profile）；embedded 用于列表页就地弹窗。 */
export interface PlanProfilePageProps {
  /** 覆盖路由取到的 planId（embedded 场景由宿主传入）。 */
  planId?: string;
  /** 嵌入宿主页面（我的计划列表）就地弹窗：关闭/保存后不跳路由，改为回调宿主。 */
  embedded?: boolean;
  /** embedded：关闭弹窗（已处理未保存确认）。 */
  onClose?: () => void;
  /** embedded：保存成功后通知宿主刷新列表。 */
  onSaved?: () => void;
  /** 宿主已加载的计划详情：首帧直接渲染表单，避免再闪骨架（随后仍会后台校验）。 */
  initialPlan?: OnlinePlanDetail;
  /** 宿主已加载的成员列表：首帧即具备权限判断。 */
  initialMembers?: Member[];
}

/** 计划资料页。 */
export function PlanProfilePage({
  planId: planIdProp,
  embedded = false,
  onClose,
  onSaved,
  initialPlan,
  initialMembers,
}: PlanProfilePageProps = {}): JSX.Element {
  const services = useOnlineServices();
  const { planId: routePlanId = '' } = useParams<{ planId: string }>();
  const planId = planIdProp ?? routePlanId;
  const navigate = useNavigate();
  const location = useLocation();
  const {
    data: plan,
    loading,
    error: planError,
    reload: reloadPlan,
  } = useAsyncData<OnlinePlanDetail | undefined>(
    () => (planId ? services.plans.getPlan(planId) : Promise.resolve(undefined)),
    [planId, services],
    true,
    initialPlan,
  );
  const permissions = usePermissions(planId || null, plan?.owner_user_id, undefined, initialMembers);
  const stateRecord =
    location.state && typeof location.state === 'object'
      ? (location.state as { returnTo?: unknown; returnKey?: unknown; profileReturnTo?: unknown })
      : null;
  const routeReturnTo = sanitizeReturnTo(stateRecord?.returnTo);
  const legacyProfileReturnTo = sanitizeReturnTo(stateRecord?.profileReturnTo);
  const effectiveReturnTo = routeReturnTo ?? legacyProfileReturnTo;
  const profileSync = useManualPlanSync(planId || null, plan?.sync_bound === true);

  const [form, setForm] = useState<FormState | null>(() => (initialPlan ? toForm(initialPlan) : null));
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [conflict, setConflict] = useState<ProfileConflict | null>(null);
  const [leaveDialogOpen, setLeaveDialogOpen] = useState(false);
  const pendingLeaveRef = useRef<((choice: LeaveChoice) => void) | null>(null);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const baselineFormRef = useRef<FormState | null>(null);
  const baselineRef = useRef<{ revision: number | undefined; tokens: Record<string, string> | null }>({
    revision: plan?.revision,
    tokens: null,
  });
  const hydratedPlanIdRef = useRef<string | null>(null);

  // 权限固定为 itinerary:write：participant 只读，仅 owner/admin 可编辑。
  const canEdit = permissions.ready && !permissions.error && !permissions.forbidden && permissions.role !== null && permissions.can('itinerary:write');
  const readOnly = permissions.ready && !permissions.error && !permissions.forbidden && permissions.role !== null && !canEdit;

  const planErrKind = planError ? classifyPlanAccessError(planError) : null;
  const planForbidden = planErrKind === 'forbidden';
  const planNotFound = planErrKind === 'notFound' || (Boolean(planId) && !loading && !plan && !planError);
  const noAccess =
    planForbidden ||
    permissions.forbidden ||
    (permissions.ready && !permissions.error && permissions.role === null && Boolean(plan));
  const transientPlanError = Boolean(planError) && planErrKind === 'transient';
  const permissionsError = Boolean(permissions.error) && !permissions.forbidden && !noAccess;
  const waitingForPermissions = !permissions.ready && !permissionsError && !noAccess;

  // 计划首次加载（或切换计划）时灌入表单与基线；后续重新获取计划不覆盖正在编辑的表单。
  useEffect(() => {
    if (!plan || hydratedPlanIdRef.current === planId) return;
    hydratedPlanIdRef.current = planId;
    const initial = toForm(plan);
    baselineFormRef.current = initial;
    baselineRef.current = { revision: plan.revision, tokens: null };
    setForm(initial);
    setDirty(false);
    setError(null);
    setSaved(false);
    setConflict(null);
  }, [plan, planId]);

  // 加载字段级基线令牌（服务端在线实现提供；移动端/未绑定没有此方法）。
  useEffect(() => {
    if (!plan || !planId || hydratedPlanIdRef.current !== planId) return undefined;
    if (typeof services.plans.getPlanSyncBaseline !== 'function') return undefined;
    let cancelled = false;
    void services.plans
      .getPlanSyncBaseline(planId)
      .then((baseline) => {
        if (cancelled || !baseline || hydratedPlanIdRef.current !== planId) return;
        if (baselineRef.current.tokens !== null) return;
        baselineRef.current = { revision: baseline.revision, tokens: baseline.tokens };
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [plan, planId, services]);

  // 先同步锁住写入口，避免弹层回调等在禁用状态渲染前仍然修改表单。
  const setOperationBusy = (next: boolean): void => {
    busyRef.current = next;
    setBusy(next);
  };

  const patch = (next: Partial<FormState>): void => {
    if (!canEdit || busyRef.current) return;
    setForm((prev) => (prev ? { ...prev, ...next } : prev));
    setDirty(true);
    setSaved(false);
  };

  const togglePreference = (tag: string): void => {
    if (!form || !canEdit) return;
    const has = form.preferences.includes(tag);
    patch({
      preferences: has
        ? form.preferences.filter((item) => item !== tag)
        : [...form.preferences, tag],
    });
  };

  /** 用字段令牌保存改动寄存器；成功后只刷新本次保存寄存器的令牌，未编辑字段保留加载时令牌。 */
  const saveWithTokens = async (
    payload: Partial<OnlinePlanForm>,
    registers: ProfileRegister[],
    normalized: FormState,
    baseForm: FormState,
    meta: { revision: number | undefined; tokens: Record<string, string> },
  ): Promise<void> => {
    await services.plans.updatePlan(planId, payload, {
      ...(meta.revision !== undefined ? { baseRevision: String(meta.revision) } : {}),
      baseTokens: pickBaseTokens(meta.tokens, registers),
    });
    let nextRevision = meta.revision;
    let nextTokens = meta.tokens;
    if (typeof services.plans.getPlanSyncBaseline === 'function') {
      try {
        const fresh = await services.plans.getPlanSyncBaseline(planId);
        if (fresh) {
          nextRevision = fresh.revision;
          nextTokens = { ...meta.tokens };
          for (const register of registers) {
            if (fresh.tokens[register] !== undefined) nextTokens[register] = fresh.tokens[register]!;
          }
        }
      } catch {
        nextTokens = { ...meta.tokens };
        for (const register of registers) delete nextTokens[register];
      }
    }
    baselineRef.current = { revision: nextRevision, tokens: nextTokens };
    baselineFormRef.current = mergeSavedFields(baseForm, normalized, registers);
    setConflict(null);
    setError(null);
    setSaved(true);
    setDirty(false);
  };

  /** 无字段令牌（移动端/未绑定）保存：只提交改动的字段，合并远端未改字段。 */
  const saveWithoutTokens = async (
    payload: Partial<OnlinePlanForm>,
    registers: ProfileRegister[],
    normalized: FormState,
    remoteForm: FormState,
    formAtCall: FormState,
  ): Promise<void> => {
    await services.plans.updatePlan(planId, payload);
    const merged = mergeSavedFields(remoteForm, normalized, registers);
    baselineFormRef.current = merged;
    setConflict(null);
    setError(null);
    setSaved(true);
    setDirty(false);
    setForm((prev) =>
      prev === null ? prev : JSON.stringify(prev) === JSON.stringify(formAtCall) ? merged : prev,
    );
  };

  /** 进入显式冲突：拉取远端最新资料与最新基线，保留用户表单等待选择。 */
  const enterConflict = async (cause: unknown): Promise<void> => {
    try {
      const remotePlan = await services.plans.getPlan(planId);
      if (!remotePlan) throw new Error('计划不存在或已被删除');
      const remoteBaseline =
        typeof services.plans.getPlanSyncBaseline === 'function'
          ? await services.plans.getPlanSyncBaseline(planId).catch(() => null)
          : null;
      setConflict({
        message: `这份资料已在其他设备更新。可以载入最新资料，或仅用我的修改覆盖我改过的字段。（${causeMessage(cause)}）`,
        remotePlan,
        remoteBaseline,
      });
    } catch {
      setError(causeMessage(cause));
    }
  };

  /** 执行保存（校验/冲突/网络失败均留在本页），返回是否成功。 */
  const saveCurrent = async (): Promise<boolean> => {
    if (!form || !canEdit || busyRef.current) return false;
    const title = form.title.trim();
    if (!title) {
      setError('计划名称不能为空');
      return false;
    }
    if (form.date_from && form.date_to && form.date_to < form.date_from) {
      setError('返回日期不能早于出发日期');
      return false;
    }
    const baseForm = baselineFormRef.current;
    if (!baseForm) return false;
    const diff = diffForm(form, baseForm);
    if (diff.registers.length === 0) {
      setSaved(true);
      setError(null);
      setConflict(null);
      setDirty(false);
      return true;
    }
    const currentForm = form;
    setOperationBusy(true);
    setError(null);
    try {
      const tokens = baselineRef.current.tokens;
      if (tokens !== null) {
        await saveWithTokens(diff.payload, diff.registers, diff.normalized, baseForm, {
          revision: baselineRef.current.revision,
          tokens,
        });
        return true;
      }
      const latest = await services.plans.getPlan(planId);
      if (!latest) throw new Error('计划不存在或已被删除');
      const latestForm = toForm(latest);
      const remoteChanged = diffForm(latestForm, baseForm);
      if (remoteChanged.registers.some((register) => diff.registers.includes(register))) {
        setConflict({
          message: '这份资料已在其他设备更新。可以载入最新资料，或仅用我的修改覆盖我改过的字段。',
          remotePlan: latest,
          remoteBaseline: null,
        });
        return false;
      }
      await saveWithoutTokens(diff.payload, diff.registers, diff.normalized, latestForm, currentForm);
      return true;
    } catch (cause) {
      if (isPlanConflictError(cause)) await enterConflict(cause);
      else setError(causeMessage(cause));
      return false;
    } finally {
      setOperationBusy(false);
    }
  };

  /** 冲突选择：载入远端最新资料，丢弃本地未保存修改。 */
  const resolveUseRemote = async (): Promise<void> => {
    if (!conflict || !canEdit || busyRef.current) return;
    setOperationBusy(true);
    try {
      let baseline = conflict.remoteBaseline;
      if (!baseline && typeof services.plans.getPlanSyncBaseline === 'function') {
        baseline = await services.plans.getPlanSyncBaseline(planId).catch(() => null);
      }
      const remoteForm = toForm(conflict.remotePlan);
      baselineFormRef.current = remoteForm;
      baselineRef.current = {
        revision: baseline?.revision ?? conflict.remotePlan.revision,
        tokens: baseline ? baseline.tokens : null,
      };
      setForm(remoteForm);
      setConflict(null);
      setError(null);
      setSaved(false);
      setDirty(false);
    } finally {
      setOperationBusy(false);
    }
  };

  /** 冲突选择：只把本地改过的字段覆盖到最新基线上（不碰远端改动的其他字段）。 */
  const resolveKeepLocal = async (): Promise<void> => {
    if (!conflict || !form || !canEdit || busyRef.current) return;
    const baseForm = baselineFormRef.current;
    if (!baseForm) return;
    const diff = diffForm(form, baseForm);
    if (diff.registers.length === 0) {
      setConflict(null);
      setDirty(false);
      return;
    }
    const currentForm = form;
    setOperationBusy(true);
    setError(null);
    try {
      if (conflict.remoteBaseline) {
        await saveWithTokens(diff.payload, diff.registers, diff.normalized, baseForm, {
          revision: conflict.remoteBaseline.revision,
          tokens: conflict.remoteBaseline.tokens,
        });
      } else {
        await saveWithoutTokens(
          diff.payload,
          diff.registers,
          diff.normalized,
          toForm(conflict.remotePlan),
          currentForm,
        );
      }
    } catch (cause) {
      if (isPlanConflictError(cause)) await enterConflict(cause);
      else setError(causeMessage(cause));
    } finally {
      setOperationBusy(false);
    }
  };

  /* ── 返回目标矩阵 ─────────────────────────────────────── */
  const isTemplateSource = Boolean(effectiveReturnTo && /^\/templates(?:[/?#]|$)/.test(effectiveReturnTo));
  const workspaceMatch = effectiveReturnTo
    ? /^\/plans\/[^/]+\/(itinerary|expenses|team|drafts)(?:[/?#]|$)/.exec(effectiveReturnTo)
    : null;
  const workspaceTabLabel = workspaceMatch ? TAB_LABELS[workspaceMatch[1] ?? ''] ?? '原分区' : null;
  const fallbackProfileReturn = `/plans/${encodeURIComponent(planId)}/itinerary`;

  const backLabel = embedded
    ? '关闭计划资料'
    : isTemplateSource
      ? '返回生成行程'
      : workspaceTabLabel
        ? `返回${workspaceTabLabel}`
        : effectiveReturnTo === '/plans'
          ? '返回我的计划'
          : '返回行程';

  const primaryLabel = embedded
    ? '保存'
    : isTemplateSource
      ? '保存并返回生成行程'
      : workspaceTabLabel
        ? `保存并返回${workspaceTabLabel}`
        : '保存并去行程';

  const skipLabel = embedded
    ? '取消'
    : isTemplateSource
      ? '跳过并返回生成行程'
      : workspaceTabLabel
        ? `跳过并返回${workspaceTabLabel}`
        : '稍后再说';

  const goBackTarget = (target: string): void => {
    if (target === fallbackProfileReturn) {
      if (routeReturnTo) navigateBackSafe(navigate, location, { fallback: fallbackProfileReturn });
      else navigateBackToTarget(navigate, location, fallbackProfileReturn);
      return;
    }
    if (routeReturnTo) {
      navigateBackSafe(navigate, location, { fallback: fallbackProfileReturn });
      return;
    }
    navigateBackToTarget(navigate, location, target);
  };

  const goAfterPrimarySave = (): void => {
    if (isTemplateSource || workspaceTabLabel) {
      goBackTarget(effectiveReturnTo ?? fallbackProfileReturn);
      return;
    }
    completeTo(navigate, location, fallbackProfileReturn);
  };

  const goAfterSkip = (): void => {
    if (isTemplateSource || workspaceTabLabel) {
      goBackTarget(effectiveReturnTo ?? fallbackProfileReturn);
      return;
    }
    if (effectiveReturnTo) {
      goBackTarget(effectiveReturnTo);
      return;
    }
    navigateBackToTarget(navigate, location, fallbackProfileReturn);
  };

  const promptLeaveChoice = (): Promise<LeaveChoice> => {
    if (pendingLeaveRef.current) return Promise.resolve('cancel');
    return new Promise<LeaveChoice>((resolve) => {
      pendingLeaveRef.current = resolve;
      setLeaveDialogOpen(true);
    });
  };

  const finishLeaveDialog = (choice: LeaveChoice): void => {
    const resolver = pendingLeaveRef.current;
    pendingLeaveRef.current = null;
    setLeaveDialogOpen(false);
    resolver?.(choice);
  };

  const withDirtyGuard = async (action: () => void): Promise<void> => {
    if (busyRef.current) return;
    if (!dirtyRef.current) {
      action();
      return;
    }
    const choice = await promptLeaveChoice();
    if (choice === 'cancel') return;
    if (choice === 'discard') {
      action();
      return;
    }
    const ok = await saveCurrent();
    if (ok) action();
  };

  const handlePrimary = async (): Promise<void> => {
    const ok = await saveCurrent();
    if (!ok) return;
    if (embedded) {
      onSaved?.();
      onClose?.();
      return;
    }
    goAfterPrimarySave();
  };

  const handleSaveStay = async (): Promise<void> => {
    const ok = await saveCurrent();
    if (ok && embedded) onSaved?.();
  };

  const narrow = useIsNarrowViewport();

  const handleBack = (): void => {
    if (noAccess) {
      if (embedded) onClose?.();
      else navigateBackToTarget(navigate, location, '/plans');
      return;
    }
    void withDirtyGuard(() => {
      if (embedded) {
        onClose?.();
        return;
      }
      if (effectiveReturnTo) goBackTarget(effectiveReturnTo);
      else goBackTarget(fallbackProfileReturn);
    });
  };

  const handleSkip = (): void => {
    if (readOnly) return;
    void withDirtyGuard(() => {
      if (embedded) onClose?.();
      else goAfterSkip();
    });
  };

  const handleBackRef = useRef<() => void | Promise<void>>(handleBack);
  handleBackRef.current = handleBack;
  useBackRoute(() => handleBackRef.current(), Boolean(planId) && !embedded);
  useBeforeUnloadGuard(() => dirtyRef.current && canEdit, !embedded && canEdit && !noAccess);

  const handleBlockedLeave = async (): Promise<boolean> => {
    if (busyRef.current) return false;
    if (!dirtyRef.current) return true;
    const choice = await promptLeaveChoice();
    if (choice === 'cancel') return false;
    if (choice === 'discard') return true;
    return saveCurrent();
  };

  /* ── 渲染 ─────────────────────────────────────────────── */
  if (noAccess) {
    return (
      <ProfileFrame narrow={narrow} onBack={handleBack} backLabel={backLabel}>
        <div data-testid="profile-no-access">
          <div className="ta-notice ta-notice--danger" data-testid="plan-no-access">
            当前账号不是该计划的有效成员，无法访问计划资料。
          </div>
          <Button
            component={Link}
            to="/plans"
            variant="contained"
            style={{ marginTop: 14 }}
            data-testid="plan-no-access-back"
          >
            回到我的计划
          </Button>
        </div>
      </ProfileFrame>
    );
  }

  if (planNotFound) {
    return (
      <ProfileFrame narrow={narrow} onBack={handleBack} backLabel={backLabel}>
        <div className="ta-notice ta-notice--info" style={{ marginBottom: 14 }}>
          计划不存在或已被删除。
        </div>
        <Button component={Link} to="/plans" variant="contained">
          回到我的计划
        </Button>
      </ProfileFrame>
    );
  }

  const conflictBadge =
    plan?.sync_bound === true && profileSync.conflictCount > 0 && permissions.can('itinerary:read') ? (
      <SyncConflictBadge planId={planId} count={profileSync.conflictCount} />
    ) : null;

  if (transientPlanError && planError) {
    return (
      <ProfileFrame narrow={narrow} onBack={handleBack} backLabel={backLabel} conflictBadge={conflictBadge}>
        <div className="ta-notice ta-notice--danger" data-testid="profile-load-error">
          加载失败：{planError.message}
        </div>
        <Button variant="contained" style={{ marginTop: 14 }} onClick={() => reloadPlan()} data-testid="profile-retry">
          重试
        </Button>
      </ProfileFrame>
    );
  }

  if (permissionsError && permissions.error) {
    return (
      <ProfileFrame narrow={narrow} onBack={handleBack} backLabel={backLabel}>
        <div className="ta-notice ta-notice--danger" data-testid="profile-permissions-error">
          加载权限失败：{permissions.error.message}
        </div>
        <Button
          variant="contained"
          style={{ marginTop: 14 }}
          onClick={() => void permissions.refresh()}
          data-testid="profile-permissions-retry"
        >
          重试
        </Button>
      </ProfileFrame>
    );
  }

  if ((loading && !plan) || waitingForPermissions || !form) {
    return (
      <ProfileFrame narrow={narrow} onBack={handleBack} backLabel={backLabel}>
        {/* 固定骨架高度：数据到达前后弹窗高度保持稳定，避免骨架→表单时弹窗跳一下。 */}
        <div aria-busy="true" style={{ minHeight: 420 }}>
          <div className="ta-skeleton" style={{ height: 26, width: 200, marginBottom: 12 }} />
          <div className="ta-skeleton" style={{ height: 180, marginBottom: 16 }} />
          <div className="ta-skeleton" style={{ height: 14, width: '60%', marginBottom: 10 }} />
          <div className="ta-skeleton" style={{ height: 14, width: '40%' }} />
        </div>
      </ProfileFrame>
    );
  }

  if (!plan) {
    return (
      <ProfileFrame narrow={narrow} onBack={handleBack} backLabel={backLabel}>
        <div className="ta-notice ta-notice--info" style={{ marginBottom: 14 }}>
          计划不存在或已被删除。
        </div>
        <Button component={Link} to="/plans" variant="contained">
          回到我的计划
        </Button>
      </ProfileFrame>
    );
  }

  const normalizedView = normalizeForm(form);
  // 旧计划和导入资料可能使用其它选项。保留原值，取消后也能重新选回。
  const preferences = [...(plan.preferences ?? []), ...form.preferences];
  const accommodation = [plan.accommodation_standard ?? '', form.accommodation_standard].filter(Boolean);
  const preferenceOptions = new Set([
    ...PREFERENCE_TAGS.map(tag => tag === '自然' && preferences.includes('自然风光') ? '自然风光' : tag),
    ...preferences,
  ]);
  const accommodationOptions = new Set([
    ...ACCOMMODATION_STANDARDS.map(item => accommodation.includes(`${item}型`) ? `${item}型` : item),
    ...accommodation,
  ]);

  return (
    <>
      <RouteLeaveGuard
        enabled={canEdit && !embedded}
        shouldBlock={() => busyRef.current || dirtyRef.current}
        onBlocked={handleBlockedLeave}
      />
      <ProfileFrame
        narrow={narrow}
        onBack={handleBack}
        backLabel={backLabel}
        backDisabled={busy}
        {...(readOnly
          ? {}
          : { subtitle: '这些信息决定 AI 提示词的内容，也会作为行程的基准信息 —— 导入不会覆盖它们。' })}
        conflictBadge={conflictBadge}
        notice={saved && !readOnly && (
          <FloatingNotice open tone="success" testId="profile-saved-notice" onClose={() => setSaved(false)}>
            已保存。
          </FloatingNotice>
        )}
        footer={
          readOnly ? (
            <Button variant="outlined" onClick={handleBack} data-testid="profile-close">
              关闭
            </Button>
          ) : embedded ? (
            <>
              <Button variant="outlined" disabled={busy} onClick={handleSkip} data-testid="profile-skip">
                取消
              </Button>
              <Button
                variant="contained"
                className="ta-profile-actions__primary"
                disabled={busy}
                onClick={() => void handlePrimary()}
                data-testid="profile-save"
              >
                保存
              </Button>
            </>
          ) : (
            <>
              <Button variant="text" disabled={busy} onClick={handleSkip} data-testid="profile-skip">
                {skipLabel}
              </Button>
              <Button
                variant="outlined"
                disabled={busy}
                onClick={() => void handleSaveStay()}
                data-testid="profile-save-stay"
              >
                仅保存
              </Button>
              <Button
                variant="contained"
                className="ta-profile-actions__primary"
                disabled={busy}
                onClick={() => void handlePrimary()}
                data-testid="profile-save"
              >
                {primaryLabel}
              </Button>
            </>
          )
        }
      >
      {readOnly ? (
        <div className="ta-card ta-profile-readonly" style={{ padding: 20 }} data-testid="profile-readonly">
          <dl className="ta-profile-readonly__list">
            <div>
              <dt>计划名称</dt>
              <dd data-testid="profile-readonly-title">{normalizedView.title}</dd>
            </div>
            <div>
              <dt>出发地</dt>
              <dd>{normalizedView.origin || '未填写'}</dd>
            </div>
            <div>
              <dt>目的地</dt>
              <dd>{normalizedView.destinations || '未填写'}</dd>
            </div>
            <div>
              <dt>日期</dt>
              <dd>
                {normalizedView.date_from || '待定'}
                {normalizedView.date_to ? ` — ${normalizedView.date_to}` : ''}
              </dd>
            </div>
            <div>
              <dt>人数</dt>
              <dd>{normalizedView.travelers}</dd>
            </div>
            <div>
              <dt>预算</dt>
              <dd>
                {normalizedView.budget_min || normalizedView.budget_max
                  ? `${normalizedView.budget_min || '不限'} — ${normalizedView.budget_max || '不限'} 元`
                  : '未填写'}
              </dd>
            </div>
            <div>
              <dt>出行偏好</dt>
              <dd>{normalizedView.preferences.length > 0 ? normalizedView.preferences.join('、') : '未选择'}</dd>
            </div>
            <div>
              <dt>住宿标准</dt>
              <dd>{normalizedView.accommodation_standard || '未指定'}</dd>
            </div>
            <div>
              <dt>备注 / 特别要求</dt>
              <dd>{normalizedView.notes || '未填写'}</dd>
            </div>
          </dl>
        </div>
      ) : (
        <div className="ta-profile-form-card">
          <div style={{ display: 'grid', gap: 16 }}>
            <TextField
              label="计划名称"
              disabled={busy}
              value={form.title}
              onChange={(event) => patch({ title: event.target.value })}
              fullWidth
              inputProps={{ 'data-testid': 'profile-title' }}
            />

            <div className="ta-pair">
              <TextField
                label="出发地"
                disabled={busy}
                placeholder="例：杭州"
                value={form.origin}
                onChange={(event) => patch({ origin: event.target.value })}
                inputProps={{ 'data-testid': 'profile-origin' }}
              />
              <TextField
                label="人数"
                disabled={busy}
                type="number"
                value={form.travelers}
                onChange={(event) => patch({ travelers: event.target.value })}
                inputProps={{ min: 1, 'data-testid': 'profile-travelers' }}
              />
            </div>

            <TextField
              label="目的地"
              disabled={busy}
              placeholder="多个用「、」分隔"
              value={form.destinations}
              onChange={(event) => patch({ destinations: event.target.value })}
              fullWidth
              inputProps={{ 'data-testid': 'profile-destinations' }}
            />

            <div className="ta-pair">
              <PlatformDatePicker
                label="出发日期"
                disabled={busy}
                value={form.date_from}
                onChange={(next) => patch({ date_from: next })}
                testId="profile-date-from"
              />
              <PlatformDatePicker
                label="返回日期"
                disabled={busy}
                value={form.date_to}
                onChange={(next) => patch({ date_to: next })}
                min={form.date_from || undefined}
                testId="profile-date-to"
              />
            </div>

            <div className="ta-pair">
              <TextField
                label="预算下限（元）"
                disabled={busy}
                type="number"
                value={form.budget_min}
                onChange={(event) => patch({ budget_min: event.target.value })}
                inputProps={{ 'data-testid': 'profile-budget-min' }}
              />
              <TextField
                label="预算上限（元）"
                disabled={busy}
                type="number"
                value={form.budget_max}
                onChange={(event) => patch({ budget_max: event.target.value })}
                inputProps={{ 'data-testid': 'profile-budget-max' }}
              />
            </div>

            <div>
              <div className="ta-eyebrow" style={{ marginBottom: 8 }}>
                出行偏好
              </div>
              <div className="ta-profile-preferences">
                {[...preferenceOptions].map((tag) => (
                  <Chip
                    key={tag}
                    label={tag}
                    aria-pressed={form.preferences.includes(tag)}
                    disabled={busy}
                    clickable
                    onClick={() => togglePreference(tag)}
                    color={form.preferences.includes(tag) ? 'primary' : 'default'}
                    variant={form.preferences.includes(tag) ? 'filled' : 'outlined'}
                  />
                ))}
              </div>
            </div>

            <TextField
              select
              label="住宿标准"
              disabled={busy}
              value={form.accommodation_standard}
              onChange={(event) => patch({ accommodation_standard: event.target.value })}
              sx={{ maxWidth: 220 }}
            >
              <MenuItem value="">未指定</MenuItem>
              {[...accommodationOptions].map((item) => (
                <MenuItem key={item} value={item}>
                  {item}
                </MenuItem>
              ))}
            </TextField>

            <TextField
              label="备注 / 特别要求"
              disabled={busy}
              value={form.notes}
              onChange={(event) => patch({ notes: event.target.value })}
              fullWidth
              multiline
              minRows={3}
              placeholder="例：带两位长辈，节奏放慢；不吃辣；夜里想住景区附近。"
            />
          </div>

          {conflict ? (
            <div className="ta-notice ta-notice--warning" style={{ marginTop: 14 }} data-testid="profile-conflict">
              <div>{conflict.message}</div>
              <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
                <Button
                  size="small"
                  variant="outlined"
                  disabled={busy}
                  onClick={() => void resolveUseRemote()}
                  data-testid="profile-use-remote"
                >
                  使用最新资料
                </Button>
                <Button
                  size="small"
                  variant="contained"
                  disabled={busy}
                  onClick={() => void resolveKeepLocal()}
                  data-testid="profile-keep-local"
                >
                  用我的修改覆盖
                </Button>
              </div>
            </div>
          ) : null}
          {error ? (
            <div className="ta-notice ta-notice--danger" style={{ marginTop: 14 }} data-testid="profile-error">
              {error}
            </div>
          ) : null}
        </div>
      )}
      </ProfileFrame>

      <Dialog
        open={leaveDialogOpen}
        onClose={() => finishLeaveDialog('cancel')}
        maxWidth="xs"
        data-testid="profile-leave-dialog"
      >
        <DialogTitle>资料尚未保存</DialogTitle>
        <DialogContent>
          <DialogContentText>离开前要先保存本次修改吗？</DialogContentText>
        </DialogContent>
        <DialogActions sx={{ flexWrap: 'wrap', gap: 1 }}>
          <Button
            variant="text"
            onClick={() => finishLeaveDialog('cancel')}
            data-testid="profile-leave-continue"
          >
            继续编辑
          </Button>
          <Button
            variant="outlined"
            color="inherit"
            onClick={() => finishLeaveDialog('discard')}
            data-testid="profile-leave-discard"
          >
            不保存离开
          </Button>
          <Button
            variant="contained"
            onClick={() => finishLeaveDialog('save')}
            data-testid="profile-leave-save"
          >
            保存并离开
          </Button>
        </DialogActions>
      </Dialog>
    </>
  );
}

export default PlanProfilePage;
