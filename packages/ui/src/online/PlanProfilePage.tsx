/**
 * 计划「资料补充」页。
 * ---------------------------------------------------------------
 * 新建计划只填名称，剩下的基础信息在这里补 —— 这一步**完全可跳过**：
 * 行程能先导入，日期/人数以后再填。
 *
 * 【红线 · 基础信息只在这里改】
 * 导入行程 JSON **不会**覆盖这里填的内容：
 * 导入只替换「行程内容」（天 / 地点 / 交通 / 预算），
 * 计划名称、出发地、目的地、日期、人数始终以本页为准。
 */

import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import MenuItem from '@mui/material/MenuItem';
import TextField from '@mui/material/TextField';
import { PageHeader } from './components/PageHeader.js';
import PlatformDatePicker from './components/PlatformDatePicker.js';
import { SyncConflictEntry } from './components/SyncConflictEntry.js';
import { useAsyncData } from './hooks/useAsyncData.js';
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

/** 资料补充页。 */
export function PlanProfilePage(): JSX.Element {
  const services = useOnlineServices();
  const { planId = '' } = useParams<{ planId: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const { data: plan, loading, error: planError, reload: reloadPlan } = useAsyncData<OnlinePlanDetail | undefined>(
    () => (planId ? services.plans.getPlan(planId) : Promise.resolve(undefined)),
    [planId, services],
  );

  const [form, setForm] = useState<FormState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [conflict, setConflict] = useState<ProfileConflict | null>(null);
  /** 当前表单对应的服务端基线表单（只在首次加载 / 成功保存 / 采用远端时更新）。 */
  const baselineFormRef = useRef<FormState | null>(null);
  /** 字段级令牌基线与修订号（无令牌实现时为 null，走保存前远端比对）。 */
  const baselineRef = useRef<{ revision: number | undefined; tokens: Record<string, string> | null }>({
    revision: plan?.revision,
    tokens: null,
  });
  const hydratedPlanIdRef = useRef<string | null>(null);

  // 计划首次加载（或切换计划）时灌入表单与基线；后续重新获取计划不覆盖正在编辑的表单。
  useEffect(() => {
    if (!plan || hydratedPlanIdRef.current === planId) return;
    hydratedPlanIdRef.current = planId;
    const initial = toForm(plan);
    baselineFormRef.current = initial;
    baselineRef.current = { revision: plan.revision, tokens: null };
    setForm(initial);
    setError(null);
    setSaved(false);
    setConflict(null);
  }, [plan, planId]);

  // 加载字段级基线令牌（服务端在线实现提供；移动端/未绑定没有此方法）。
  useEffect(() => {
    // 必须等表单已按当前计划灌入基线后再取令牌，避免把令牌配到空基线上。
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

  const patch = (next: Partial<FormState>): void => {
    setForm((prev) => (prev ? { ...prev, ...next } : prev));
    setSaved(false);
  };

  const togglePreference = (tag: string): void => {
    if (!form) return;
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
    thenGo: boolean,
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
        // 刷新令牌失败：清掉已保存寄存器的令牌，后续保存该字段会用 absent 触发一次显式冲突，而不是静默覆盖。
        nextTokens = { ...meta.tokens };
        for (const register of registers) delete nextTokens[register];
      }
    }
    baselineRef.current = { revision: nextRevision, tokens: nextTokens };
    baselineFormRef.current = mergeSavedFields(baseForm, normalized, registers);
    setConflict(null);
    setError(null);
    setSaved(true);
    if (thenGo) navigate(`/plans/${planId}/itinerary`);
  };

  /** 无字段令牌（移动端/未绑定）保存：远端最新资料只合并非冲突字段，本地只提交改动的字段。 */
  const saveWithoutTokens = async (
    payload: Partial<OnlinePlanForm>,
    registers: ProfileRegister[],
    normalized: FormState,
    remoteForm: FormState,
    formAtCall: FormState,
    thenGo: boolean,
  ): Promise<void> => {
    await services.plans.updatePlan(planId, payload);
    const merged = mergeSavedFields(remoteForm, normalized, registers);
    baselineFormRef.current = merged;
    setConflict(null);
    setError(null);
    setSaved(true);
    // 保存期间用户未继续改动时，把未编辑字段同步为远端最新值，避免下一次保存把旧值当成新改动写回。
    setForm((prev) =>
      prev === null ? prev : JSON.stringify(prev) === JSON.stringify(formAtCall) ? merged : prev,
    );
    if (thenGo) navigate(`/plans/${planId}/itinerary`);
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

  const handleSave = async (thenGo: boolean): Promise<void> => {
    if (!form || busy) return;
    const title = form.title.trim();
    if (!title) {
      setError('计划名称不能为空');
      return;
    }
    if (form.date_from && form.date_to && form.date_to < form.date_from) {
      setError('返回日期不能早于出发日期');
      return;
    }
    const baseForm = baselineFormRef.current;
    if (!baseForm) return;
    const diff = diffForm(form, baseForm);
    if (diff.registers.length === 0) {
      setSaved(true);
      setError(null);
      setConflict(null);
      if (thenGo) navigate(`/plans/${planId}/itinerary`);
      return;
    }
    const currentForm = form;
    setBusy(true);
    setError(null);
    try {
      const tokens = baselineRef.current.tokens;
      if (tokens !== null) {
        await saveWithTokens(
          diff.payload,
          diff.registers,
          diff.normalized,
          baseForm,
          { revision: baselineRef.current.revision, tokens },
          thenGo,
        );
        return;
      }
      // 无字段令牌：保存前取远端最新资料，只有「本地也改了同一寄存器」才进入显式冲突。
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
        return;
      }
      await saveWithoutTokens(diff.payload, diff.registers, diff.normalized, latestForm, currentForm, thenGo);
    } catch (cause) {
      if (isPlanConflictError(cause)) await enterConflict(cause);
      else setError(causeMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  /** 冲突选择：载入远端最新资料，丢弃本地未保存修改。 */
  const resolveUseRemote = async (): Promise<void> => {
    if (!conflict || busy) return;
    setBusy(true);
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
    } finally {
      setBusy(false);
    }
  };

  /** 冲突选择：只把本地改过的字段覆盖到最新基线上（不碰远端改动的其他字段）。 */
  const resolveKeepLocal = async (): Promise<void> => {
    if (!conflict || !form || busy) return;
    const baseForm = baselineFormRef.current;
    if (!baseForm) return;
    const diff = diffForm(form, baseForm);
    if (diff.registers.length === 0) {
      setConflict(null);
      return;
    }
    const currentForm = form;
    setBusy(true);
    setError(null);
    try {
      if (conflict.remoteBaseline) {
        await saveWithTokens(
          diff.payload,
          diff.registers,
          diff.normalized,
          baseForm,
          {
            revision: conflict.remoteBaseline.revision,
            tokens: conflict.remoteBaseline.tokens,
          },
          false,
        );
      } else {
        await saveWithoutTokens(
          diff.payload,
          diff.registers,
          diff.normalized,
          toForm(conflict.remotePlan),
          currentForm,
          false,
        );
      }
    } catch (cause) {
      if (isPlanConflictError(cause)) await enterConflict(cause);
      else setError(causeMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  if (loading && !plan) {
    return (
      <div className="ta-page ta-page--pad">
        <div className="ta-skeleton" style={{ height: 26, width: 200, marginBottom: 12 }} />
        <div className="ta-skeleton" style={{ height: 180 }} />
      </div>
    );
  }

  if (planError) {
    return (
      <div className="ta-page ta-page--pad" style={{ maxWidth: 520 }}>
        <div className="ta-notice ta-notice--danger" data-testid="profile-load-error">
          加载失败：{planError.message}
        </div>
        <Button variant="contained" style={{ marginTop: 14 }} onClick={() => reloadPlan()}>
          重试
        </Button>
      </div>
    );
  }

  if (!plan || !form) {
    return (
      <div className="ta-page ta-page--pad">
        <p style={{ marginBottom: 12 }}>计划不存在或已被删除。</p>
        <Button variant="contained" onClick={() => navigate('/plans')}>
          回到我的计划
        </Button>
      </div>
    );
  }

  return (
    <div className="ta-page" style={{ maxWidth: 720 }}>
      <PageHeader
        title="补充计划资料"
        subtitle="这些信息决定 AI 提示词的内容，也会作为行程的基准信息 —— 导入不会覆盖它们。"
        onBack={() => {
          if (location.key && location.key !== 'default') navigate(-1);
          else navigate(`/plans/${planId}/itinerary`);
        }}
        backTestId="profile-back"
        actions={plan.sync_bound === true ? <SyncConflictEntry planId={planId} syncBound /> : null}
      />


      <div className="ta-card" style={{ padding: 20 }}>
        <div style={{ display: 'grid', gap: 16 }}>
          <TextField
            label="计划名称"
            value={form.title}
            onChange={(event) => patch({ title: event.target.value })}
            fullWidth
            inputProps={{ 'data-testid': 'profile-title' }}
          />

          <div className="ta-pair">
            <TextField
              label="出发地"
              placeholder="例：杭州"
              value={form.origin}
              onChange={(event) => patch({ origin: event.target.value })}
              inputProps={{ 'data-testid': 'profile-origin' }}
            />
            <TextField
              label="人数"
              type="number"
              value={form.travelers}
              onChange={(event) => patch({ travelers: event.target.value })}
              inputProps={{ min: 1, 'data-testid': 'profile-travelers' }}
            />
          </div>

          <TextField
            label="目的地"
            placeholder="多个用「、」分隔"
            value={form.destinations}
            onChange={(event) => patch({ destinations: event.target.value })}
            fullWidth
            inputProps={{ 'data-testid': 'profile-destinations' }}
          />

          <div className="ta-pair">
            <PlatformDatePicker
              label="出发日期"
              value={form.date_from}
              onChange={(next) => patch({ date_from: next })}
              testId="profile-date-from"
            />
            <PlatformDatePicker
              label="返回日期"
              value={form.date_to}
              onChange={(next) => patch({ date_to: next })}
              min={form.date_from || undefined}
              testId="profile-date-to"
            />
          </div>

          <div className="ta-pair">
            <TextField
              label="预算下限（元）"
              type="number"
              value={form.budget_min}
              onChange={(event) => patch({ budget_min: event.target.value })}
            />
            <TextField
              label="预算上限（元）"
              type="number"
              value={form.budget_max}
              onChange={(event) => patch({ budget_max: event.target.value })}
            />
          </div>

          <div>
            <div className="ta-eyebrow" style={{ marginBottom: 8 }}>
              出行偏好
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {PREFERENCE_TAGS.map((tag) => (
                <Chip
                  key={tag}
                  label={tag}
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
            value={form.accommodation_standard}
            onChange={(event) => patch({ accommodation_standard: event.target.value })}
            sx={{ maxWidth: 220 }}
          >
            <MenuItem value="">未指定</MenuItem>
            {ACCOMMODATION_STANDARDS.map((item) => (
              <MenuItem key={item} value={item}>
                {item}
              </MenuItem>
            ))}
          </TextField>

          <TextField
            label="备注 / 特别要求"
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
        {saved ? (
          <div className="ta-notice ta-notice--info" style={{ marginTop: 14 }}>
            已保存。
          </div>
        ) : null}

        <div style={{ display: 'flex', gap: 10, marginTop: 18, flexWrap: 'wrap' }}>
          <Button
            variant="contained"
            disabled={busy}
            onClick={() => void handleSave(true)}
            data-testid="profile-save"
            sx={{ minHeight: 42 }}
          >
            保存并去行程
          </Button>
          <Button variant="outlined" disabled={busy} onClick={() => void handleSave(false)}>
            仅保存
          </Button>
          <Button
            variant="text"
            onClick={() => navigate(`/plans/${planId}/itinerary`)}
            data-testid="profile-skip"
          >
            稍后再说
          </Button>
        </div>
      </div>
    </div>
  );
}

export default PlanProfilePage;
