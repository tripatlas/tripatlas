import { useState } from 'react';
import type { FormEvent } from 'react';
import type { Plan, PlanForm } from '@tripatlas/core';

function preferencesToText(preferences: Record<string, unknown> | undefined): string {
  const tags = preferences?.['tags'];
  if (Array.isArray(tags)) return tags.map(String).join('，');
  return '';
}

export function planToForm(plan: Plan): PlanForm {
  return {
    title: plan.title,
    origin: plan.origin,
    destinations: plan.destinations,
    ...(plan.date_from ? { date_from: plan.date_from } : {}),
    ...(plan.date_to ? { date_to: plan.date_to } : {}),
    travelers: plan.travelers,
    ...(plan.budget_min !== undefined ? { budget_min: plan.budget_min } : {}),
    ...(plan.budget_max !== undefined ? { budget_max: plan.budget_max } : {}),
    preferences: plan.preferences ?? {},
    ...(plan.accommodation_standard ? { accommodation_standard: plan.accommodation_standard } : {}),
    ...(plan.member_roles ? { member_roles: plan.member_roles } : {}),
    ...(plan.notes ? { notes: plan.notes } : {}),
  };
}

export interface PlanFormProps {
  initial?: Plan;
  submitLabel?: string;
  onSubmit: (form: PlanForm) => Promise<void>;
  onCancel?: () => void;
}

export function PlanFormFields({
  initial,
  submitLabel = '保存计划',
  onSubmit,
  onCancel,
}: PlanFormProps) {
  const [title, setTitle] = useState(initial?.title ?? '');
  const [origin, setOrigin] = useState(initial?.origin ?? '');
  const [destinations, setDestinations] = useState((initial?.destinations ?? []).join('，'));
  const [dateFrom, setDateFrom] = useState(initial?.date_from ?? '');
  const [dateTo, setDateTo] = useState(initial?.date_to ?? '');
  const [travelers, setTravelers] = useState(String(initial?.travelers ?? 1));
  const [budgetMin, setBudgetMin] = useState(initial?.budget_min !== undefined ? String(initial.budget_min) : '');
  const [budgetMax, setBudgetMax] = useState(initial?.budget_max !== undefined ? String(initial.budget_max) : '');
  const [accommodation, setAccommodation] = useState(initial?.accommodation_standard ?? '');
  const [preferences, setPreferences] = useState(preferencesToText(initial?.preferences));
  const [notes, setNotes] = useState(initial?.notes ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const tags = preferences
        .split(/[，,、\n]/)
        .map((item) => item.trim())
        .filter(Boolean);
      const form: PlanForm = {
        title: title.trim(),
        origin: origin.trim(),
        destinations: destinations
          .split(/[，,、\n]/)
          .map((item) => item.trim())
          .filter(Boolean),
        travelers: Number(travelers) || 1,
        preferences: tags.length > 0 ? { tags } : {},
        ...(dateFrom ? { date_from: dateFrom } : {}),
        ...(dateTo ? { date_to: dateTo } : {}),
        ...(budgetMin.trim() !== '' ? { budget_min: Math.round(Number(budgetMin)) } : {}),
        ...(budgetMax.trim() !== '' ? { budget_max: Math.round(Number(budgetMax)) } : {}),
        ...(accommodation.trim() ? { accommodation_standard: accommodation.trim() } : {}),
        ...(notes.trim() ? { notes: notes.trim() } : {}),
      };
      await onSubmit(form);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={(event) => void handleSubmit(event)} className="ta-form">
      <label>
        计划名称 *
        <input value={title} onChange={(event) => setTitle(event.target.value)} required placeholder="例如：成都四日" />
      </label>
      <div className="ta-grid-2">
        <label>
          出发地
          <input value={origin} onChange={(event) => setOrigin(event.target.value)} placeholder="上海" />
        </label>
        <label>
          目的地（逗号分隔）
          <input value={destinations} onChange={(event) => setDestinations(event.target.value)} placeholder="成都，乐山" />
        </label>
        <label>
          出发日期
          <input type="date" value={dateFrom} onChange={(event) => setDateFrom(event.target.value)} />
        </label>
        <label>
          结束日期
          <input type="date" value={dateTo} onChange={(event) => setDateTo(event.target.value)} />
        </label>
        <label>
          出行人数
          <input type="number" min={1} value={travelers} onChange={(event) => setTravelers(event.target.value)} />
        </label>
        <label>
          住宿标准
          <input value={accommodation} onChange={(event) => setAccommodation(event.target.value)} placeholder="舒适型 / 青旅" />
        </label>
        <label>
          预算下限（元）
          <input type="number" min={0} value={budgetMin} onChange={(event) => setBudgetMin(event.target.value)} />
        </label>
        <label>
          预算上限（元）
          <input type="number" min={0} value={budgetMax} onChange={(event) => setBudgetMax(event.target.value)} />
        </label>
      </div>
      <label>
        偏好标签（逗号分隔）
        <input value={preferences} onChange={(event) => setPreferences(event.target.value)} placeholder="美食，慢节奏，亲子" />
      </label>
      <label>
        备注
        <textarea rows={2} value={notes} onChange={(event) => setNotes(event.target.value)} />
      </label>
      {error && <p role="alert" className="ta-error">{error}</p>}
      <div className="ta-actions">
        <button type="submit" disabled={busy} className="ta-primary">
          {busy ? '保存中…' : submitLabel}
        </button>
        {onCancel && (
          <button type="button" onClick={onCancel} disabled={busy}>
            取消
          </button>
        )}
      </div>
    </form>
  );
}
