import { estimateBudgetYuan } from '@tripatlas/shared/budget';
import { AppError } from '../errors.js';
import type { MemberView, Plan, PlanForm, PlanSummary, WorkspaceDeps } from '../domain/types.js';
import type { Clock, IdGenerator } from '../ports/clock.js';
import type { WorkspaceStore } from '../ports/workspace.js';
import { isValidDateString, optionalTrimmed, requireNonEmpty, requireSafeInteger } from './validation.js';

export interface PlanService {
  list(includeDeleted?: boolean): Promise<PlanSummary[]>;
  get(planId: string): Promise<Plan | undefined>;
  getSummary(planId: string): Promise<PlanSummary>;
  create(form: PlanForm): Promise<Plan>;
  update(planId: string, patch: Partial<PlanForm>): Promise<Plan>;
  delete(planId: string): Promise<void>;
  restore(planId: string): Promise<void>;
}

export interface PlanServiceDeps {
  readonly store: WorkspaceStore;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly ownerDisplayName: string;
}

function normalizeForm(form: PlanForm): PlanForm {
  const title = requireNonEmpty(form.title, '计划名称不能为空');
  if (title.length > 120) throw new AppError('VALIDATION', '计划名称不能超过 120 字');
  const travelers = requireSafeInteger(form.travelers ?? 1, '出行人数必须为正整数', { min: 1 });
  if (travelers > 999) throw new AppError('VALIDATION', '出行人数不能超过 999');
  const destinations = Array.isArray(form.destinations)
    ? form.destinations.map((item) => String(item).trim()).filter((item) => item.length > 0)
    : [];
  const dateFrom = optionalTrimmed(form.date_from);
  const dateTo = optionalTrimmed(form.date_to);
  if (dateFrom && !isValidDateString(dateFrom)) throw new AppError('VALIDATION', '出发日期格式应为 YYYY-MM-DD');
  if (dateTo && !isValidDateString(dateTo)) throw new AppError('VALIDATION', '结束日期格式应为 YYYY-MM-DD');
  if (dateFrom && dateTo && dateTo < dateFrom) throw new AppError('VALIDATION', '结束日期不能早于出发日期');

  const budgetMin = form.budget_min;
  const budgetMax = form.budget_max;
  if (budgetMin !== undefined && (!Number.isSafeInteger(budgetMin) || budgetMin < 0)) {
    throw new AppError('VALIDATION', '预算下限必须为非负整数（元）');
  }
  if (budgetMax !== undefined && (!Number.isSafeInteger(budgetMax) || budgetMax < 0)) {
    throw new AppError('VALIDATION', '预算上限必须为非负整数（元）');
  }
  if (budgetMin !== undefined && budgetMax !== undefined && budgetMax < budgetMin) {
    throw new AppError('VALIDATION', '预算上限不能低于预算下限');
  }
  const preferences =
    form.preferences && typeof form.preferences === 'object' && !Array.isArray(form.preferences)
      ? { ...form.preferences }
      : {};
  const memberRoles = Array.isArray(form.member_roles)
    ? form.member_roles.map((item) => String(item).trim()).filter(Boolean)
    : [];

  return {
    title,
    origin: typeof form.origin === 'string' ? form.origin.trim() : '',
    destinations,
    ...(dateFrom ? { date_from: dateFrom } : {}),
    ...(dateTo ? { date_to: dateTo } : {}),
    travelers,
    ...(budgetMin !== undefined ? { budget_min: budgetMin } : {}),
    ...(budgetMax !== undefined ? { budget_max: budgetMax } : {}),
    preferences,
    ...(optionalTrimmed(form.accommodation_standard)
      ? { accommodation_standard: optionalTrimmed(form.accommodation_standard) }
      : {}),
    ...(memberRoles.length > 0 ? { member_roles: memberRoles } : {}),
    ...(optionalTrimmed(form.notes) ? { notes: optionalTrimmed(form.notes) } : {}),
  };
}

export function createPlanService(deps: PlanServiceDeps): PlanService {
  const { store, clock, ids } = deps;

  async function buildSummary(plan: Plan): Promise<PlanSummary> {
    const [members, versions, expenses] = await Promise.all([
      store.members.listByPlan(plan.id),
      store.itinerary.listByPlan(plan.id),
      store.expenses.listByPlan(plan.id, false),
    ]);
    const activeMembers = members.filter((member) => member.status === 'active');
    const sortedVersions = [...versions].sort((a, b) => b.versionNo - a.versionNo);
    const active = sortedVersions.find((version) => version.isActive) ?? sortedVersions[0];
    const latest = sortedVersions[0];
    return {
      ...plan,
      my_role: 'owner',
      member_count: activeMembers.length,
      itinerary_version_count: versions.length,
      latest_version_no: latest?.versionNo ?? 0,
      ...(active ? { latest_active_version_id: active.id } : {}),
      ...(latest ? { latest_version_title: latest.title } : {}),
      expense_total_cents: expenses.reduce(
        (sum, expense) => sum + (expense.amount_cny ?? expense.amount),
        0,
      ),
      budget_estimate_yuan: active ? estimateBudgetYuan(active.data, plan.travelers) : 0,
    };
  }

  async function requirePlan(planId: string): Promise<Plan> {
    const plan = await store.plans.findById(planId);
    if (!plan) throw new AppError('NOT_FOUND', '计划不存在');
    return plan;
  }

  return {
    async list(includeDeleted = false): Promise<PlanSummary[]> {
      const plans = await store.plans.list(includeDeleted);
      const summaries: PlanSummary[] = [];
      for (const plan of plans) {
        summaries.push(await buildSummary(plan));
      }
      return summaries.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    },

    async get(planId: string): Promise<Plan | undefined> {
      return store.plans.findById(planId);
    },

    async getSummary(planId: string): Promise<PlanSummary> {
      return buildSummary(await requirePlan(planId));
    },

    async create(form: PlanForm): Promise<Plan> {
      const normalized = normalizeForm(form);
      const now = clock.nowIso();
      const planId = ids.newId();
      const ownerMemberId = ids.newId();
      const plan: Plan = {
        ...normalized,
        id: planId,
        owner_user_id: 'local-owner',
        created_at: now,
        updated_at: now,
        revision: 0,
      };
      const owner: MemberView = {
        id: ownerMemberId,
        planId,
        userId: 'local-owner',
        displayName: deps.ownerDisplayName,
        role: 'owner',
        contactType: 'none',
        joinedAt: now,
        seq: 1,
        status: 'active',
      };
      await store.transaction(async (tx) => {
        await tx.plans.insert(plan);
        await tx.members.insert(owner);
      });
      return plan;
    },

    async update(planId: string, patch: Partial<PlanForm>): Promise<Plan> {
      const existing = await requirePlan(planId);
      if (existing.deleted_at) throw new AppError('CONFLICT', '已删除的计划不能编辑，请先恢复');
      const merged: PlanForm = {
        title: patch.title ?? existing.title,
        origin: patch.origin ?? existing.origin,
        destinations: patch.destinations ?? existing.destinations,
        ...(patch.date_from !== undefined ? { date_from: patch.date_from } : existing.date_from ? { date_from: existing.date_from } : {}),
        ...(patch.date_to !== undefined ? { date_to: patch.date_to } : existing.date_to ? { date_to: existing.date_to } : {}),
        travelers: patch.travelers ?? existing.travelers,
        ...(patch.budget_min !== undefined ? { budget_min: patch.budget_min } : existing.budget_min !== undefined ? { budget_min: existing.budget_min } : {}),
        ...(patch.budget_max !== undefined ? { budget_max: patch.budget_max } : existing.budget_max !== undefined ? { budget_max: existing.budget_max } : {}),
        preferences: patch.preferences ?? existing.preferences,
        ...(patch.accommodation_standard !== undefined ? { accommodation_standard: patch.accommodation_standard } : existing.accommodation_standard ? { accommodation_standard: existing.accommodation_standard } : {}),
        ...(patch.member_roles !== undefined ? { member_roles: patch.member_roles } : existing.member_roles ? { member_roles: existing.member_roles } : {}),
        ...(patch.notes !== undefined ? { notes: patch.notes } : existing.notes ? { notes: existing.notes } : {}),
      };
      const normalized = normalizeForm(merged);
      const updated: Plan = {
        ...existing,
        ...normalized,
        // 显式清空可选字段时，避免旧值残留
        ...(patch.date_from === '' ? { date_from: undefined } : {}),
        ...(patch.date_to === '' ? { date_to: undefined } : {}),
        ...(patch.accommodation_standard === '' ? { accommodation_standard: undefined } : {}),
        ...(patch.notes === '' ? { notes: undefined } : {}),
        updated_at: clock.nowIso(),
        revision: existing.revision + 1,
      };
      await store.plans.update(updated);
      return updated;
    },

    async delete(planId: string): Promise<void> {
      const existing = await requirePlan(planId);
      if (existing.deleted_at) return;
      const now = clock.nowIso();
      await store.plans.update({ ...existing, deleted_at: now, updated_at: now, revision: existing.revision + 1 });
    },

    async restore(planId: string): Promise<void> {
      const existing = await requirePlan(planId);
      if (!existing.deleted_at) return;
      const now = clock.nowIso();
      const restored: Plan = { ...existing, updated_at: now, revision: existing.revision + 1 };
      delete restored.deleted_at;
      await store.plans.update(restored);
    },
  };
}

export type { WorkspaceDeps };
