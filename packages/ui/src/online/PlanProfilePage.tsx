/**
 * 计划「资料补充」页。
 * ---------------------------------------------------------------
 * 新建计划只填名称，剩下的基础信息在这里补 —— 这一步**完全可跳过**：
 * 行程能先导入，日期/人数以后再填。
 *
 * 【红线 · 基础信息只在这里改】
 * 导入 Trip v1 JSON **不会**覆盖这里填的内容：
 * 导入只替换「行程内容」（天 / 地点 / 交通 / 预算），
 * 计划名称、出发地、目的地、日期、人数始终以本页为准。
 */

import { useEffect, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import MenuItem from '@mui/material/MenuItem';
import TextField from '@mui/material/TextField';
import { PageHeader } from './components/PageHeader.js';
import PlatformDatePicker from './components/PlatformDatePicker.js';
import { SyncConflictEntry } from './components/SyncConflictEntry.js';
import { useAsyncData } from './hooks/useAsyncData.js';
import { useOnlineServices, type OnlinePlanDetail, type OnlinePlanForm } from './services.js';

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

  // 计划加载完成后灌入表单（只在首次/换计划时）。
  useEffect(() => {
    if (plan) setForm(toForm(plan));
  }, [plan]);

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

  const handleSave = async (thenGo: boolean): Promise<void> => {
    if (!form) return;
    const title = form.title.trim();
    if (!title) {
      setError('计划名称不能为空');
      return;
    }
    if (form.date_from && form.date_to && form.date_to < form.date_from) {
      setError('返回日期不能早于出发日期');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const payload: Partial<OnlinePlanForm> = {
        title,
        origin: form.origin.trim(),
        destinations: splitDestinations(form.destinations),
        date_from: form.date_from,
        date_to: form.date_to,
        travelers: Math.max(1, optionalNumber(form.travelers) ?? 1),
        budget_min: optionalNumber(form.budget_min),
        budget_max: optionalNumber(form.budget_max),
        preferences: form.preferences,
        accommodation_standard: form.accommodation_standard,
        notes: form.notes.trim(),
      };

      await services.plans.updatePlan(planId, payload);
      setSaved(true);
      if (thenGo) navigate(`/plans/${planId}/itinerary`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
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

        {error ? (
          <div className="ta-notice ta-notice--danger" style={{ marginTop: 14 }}>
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
