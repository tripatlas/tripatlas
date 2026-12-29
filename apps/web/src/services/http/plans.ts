/**
 * 计划接口。
 * ---------------------------------------------------------------
 * 路径 / 方法 / 入参 / 出参严格对齐服务端接口清单。
 *
 * 【传输层映射】页面用 UI DTO（`title` / `date_from` / `travelers`），
 * 服务端用契约 DTO（`name` / `start_date` / `headcount`，预算为「分」）。
 * 两套字段不能直接互相 POST —— 服务端 schema 是 `.strict`，多一个字段就 400。
 * 因此这里集中做一次改名 + 单位换算；页面与仓储不各写一份。
 */

import { request } from './client';
import { yuanToCents as sharedYuanToCents } from '@tripatlas/core/money';
import type { Trip } from '@tripatlas/core/trip';
import type { OnlineDeletedPlanSummary, Plan, PlanForm, PlanSummary } from '@tripatlas/ui/online';

/** 是否为普通对象（非数组、非 null）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 安全取普通对象。 */
function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/** 安全取字符串。 */
function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

/** 安全取有限数字。 */
function num(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/** 安全取字符串数组。 */
function strArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

/** 元 → 分（undefined 原样返回；委托共享包 `yuanToCents`，内部含 assertIntegerAmount 护栏）。 */
function yuanToCents(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  return sharedYuanToCents(value);
}

/**
 * 分 → 元。共享包无对应反向函数，这里直接除以 100：
 * 除以 100 不会产生浮点误差（仅用于展示与表单回填，不参与任何金额运算）。
 */
function centsToYuan(value: unknown): number | undefined {
  const cents = num(value);
  return cents === undefined ? undefined : cents / 100;
}

/** 本地表单 → 服务端创建/更新载荷（只包含服务端 schema 认识的字段）。 */
export function toPlanWireBody(form: Partial<PlanForm>): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (form.title !== undefined) body['name'] = form.title;
  if (form.origin !== undefined) body['origin'] = form.origin;
  if (form.destinations !== undefined) body['destinations'] = form.destinations;
  if (form.date_from !== undefined) body['start_date'] = form.date_from === '' ? null : form.date_from;
  if (form.date_to !== undefined) body['end_date'] = form.date_to === '' ? null : form.date_to;
  if (form.travelers !== undefined) body['headcount'] = form.travelers;
  if (form.notes !== undefined) body['notes'] = form.notes;

  const preferences: Record<string, unknown> = {};
  if (form.preferences !== undefined) preferences['tags'] = form.preferences;
  if (form.accommodation_standard !== undefined) {
    preferences['accommodation_standard'] = form.accommodation_standard;
  }
  if (form.member_roles !== undefined) preferences['member_roles'] = form.member_roles;
  if (Object.keys(preferences).length > 0) body['preferences'] = preferences;

  if ('budget_min' in form) body['budget_low_cents'] = yuanToCents(form.budget_min) ?? null;
  if ('budget_max' in form) body['budget_high_cents'] = yuanToCents(form.budget_max) ?? null;
  return body;
}

/** 服务端计划视图 → 本地计划 DTO。 */
export function fromPlanWire(raw: unknown, ownerUserId = ''): Plan {
  const r = asRecord(raw);
  const preferences = asRecord(r['preferences']);
  const budgetMin = centsToYuan(r['budget_low_cents']);
  const budgetMax = centsToYuan(r['budget_high_cents']);
  return {
    id: str(r['id']),
    title: str(r['name']),
    origin: str(r['origin']),
    destinations: strArray(r['destinations']),
    ...(typeof r['start_date'] === 'string' ? { date_from: r['start_date'] } : {}),
    ...(typeof r['end_date'] === 'string' ? { date_to: r['end_date'] } : {}),
    travelers: num(r['headcount']) ?? 1,
    ...(budgetMin !== undefined ? { budget_min: budgetMin } : {}),
    ...(budgetMax !== undefined ? { budget_max: budgetMax } : {}),
    preferences: strArray(preferences['tags']),
    accommodation_standard:
      typeof r['accommodation_standard'] === 'string'
        ? r['accommodation_standard']
        : str(preferences['accommodation_standard']),
    member_roles: Array.isArray(r['roles'])
      ? strArray(r['roles'])
      : strArray(preferences['member_roles']),
    notes: str(r['notes']),
    owner_user_id: str(r['owner_user_id'], ownerUserId),
    created_at: str(r['created_at']),
    updated_at: str(r['updated_at']),
    sync_bound: r['sync_bound'] === true,
    ...(num(r['revision']) !== undefined ? { revision: num(r['revision']) } : {}),
    ...(typeof r['deleted_at'] === 'string' ? { deleted_at: r['deleted_at'] } : {}),
  };
}

/** 服务端列表摘要 → 本地列表摘要。 */
function fromPlanSummaryWire(raw: unknown): PlanSummary {
  const r = asRecord(raw);
  const budgetMin = centsToYuan(r['budget_low_cents']);
  const budgetMax = centsToYuan(r['budget_high_cents']);
  return {
    id: str(r['id']),
    title: str(r['name']),
    origin: str(r['origin']),
    destinations: strArray(r['destinations']),
    ...(typeof r['start_date'] === 'string' ? { date_from: r['start_date'] } : {}),
    ...(typeof r['end_date'] === 'string' ? { date_to: r['end_date'] } : {}),
    travelers: num(r['headcount']) ?? 1,
    ...(budgetMin !== undefined ? { budget_min: budgetMin } : {}),
    ...(budgetMax !== undefined ? { budget_max: budgetMax } : {}),
    created_at: str(r['created_at']),
    updated_at: str(r['updated_at']),
    my_role:
      r['my_role'] === 'owner' || r['my_role'] === 'admin' || r['my_role'] === 'participant'
        ? r['my_role']
        : 'participant',
    member_count: num(r['member_count']) ?? 0,
    // 防御性映射：响应缺少这些字段时一律 `?? 0` 兜底。
    itinerary_version_count: num(r['itinerary_version_count']) ?? 0,
    latest_version_no: num(r['latest_version_no']) ?? 0,
    expense_total_cents: num(r['expense_total_cents']) ?? 0,
    budget_estimate_yuan: num(r['budget_estimate_yuan']) ?? 0,
  };
}

/** 服务端回收站计划 → UI 回收站摘要。 */
function fromDeletedPlanWire(raw: unknown): OnlineDeletedPlanSummary {
  const r = asRecord(raw);
  return {
    id: str(r['id']),
    title: str(r['title'], str(r['name'])),
    deleted_at: str(r['deleted_at']),
  };
}

/** 计划接口。 */
export const planApi = {
  /** 列出「我参与的」计划。 */
  list: (sort: 'created_at' | 'start_date' = 'created_at') =>
    request<unknown>('/api/plans', { query: { sort } }).then((raw) =>
      Array.isArray(raw) ? raw.map(fromPlanSummaryWire) : [],
    ),
  /** 列出我拥有的回收站计划。 */
  listDeleted: () =>
    request<unknown>('/api/plans/deleted').then((raw) =>
      Array.isArray(raw) ? raw.map(fromDeletedPlanWire) : [],
    ),
  /** 创建计划。 */
  create: (body: PlanForm) =>
    request<unknown>('/api/plans', { method: 'POST', body: toPlanWireBody(body) }).then((raw) =>
      fromPlanWire(raw),
    ),
  /** 从独立路线原子创建计划与首版。 */
  createFromRoute: (body: { title: string; date_from: string; trip: Trip; client_mutation_id: string }) =>
    request<unknown>('/api/plans/from-route', { method: 'POST', body }).then((raw) => fromPlanWire(raw)),
  /** 读取计划详情。 */
  detail: (planId: string) =>
    request<unknown>(`/api/plans/${encodeURIComponent(planId)}`).then((raw) => fromPlanWire(raw)),
  /** 更新计划（`revision` 乐观锁由服务端强制）。 */
  update: (planId: string, body: Partial<PlanForm>) =>
    request<unknown>(`/api/plans/${encodeURIComponent(planId)}`, {
      method: 'PATCH',
      body: toPlanWireBody(body),
    }).then((raw) => fromPlanWire(raw)),
  /** 软删除计划，关闭撤销提示后仍可从回收站恢复。 */
  remove: (planId: string) =>
    request<void>(`/api/plans/${encodeURIComponent(planId)}`, { method: 'DELETE' }),
  /** 恢复（还原）计划。 */
  restore: (planId: string) =>
    request<unknown>(`/api/plans/${encodeURIComponent(planId)}/restore`, { method: 'POST' }).then(
      (raw) => fromPlanWire(raw),
    ),
  /** 转移所有权（仅 owner，需要「转移所有权」能力）。 */
  transferOwnership: (planId: string, body: { to_member_id: string }) =>
    request<unknown>(`/api/plans/${encodeURIComponent(planId)}/transfer-ownership`, {
      method: 'POST',
      body,
    }).then((raw) => fromPlanWire(raw)),
};
