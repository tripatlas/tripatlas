import { AppError } from '../errors.js';
import type { MemberView, Plan, PlanForm, PlanSummary, WorkspaceDeps } from '../domain/types.js';
import type { Clock, IdGenerator } from '../ports/clock.js';
import type { WorkspaceStore } from '../ports/workspace.js';
import { normalizeTripCoords } from '../trip/validate.js';
import { summarizePlanMetrics } from './planSummary.js';
import {
  planOperatorCan,
  planOperatorCanSeeExpense,
  resolvePlanOperator,
  type OperatorBindingProvider,
  type PlanOperatorAccess,
  type PlanOperatorAction,
} from './operatorContext.js';
import {
  optionalTrimmed,
  requireNonEmpty,
  requireSafeInteger,
  validateBudgetRange,
  validatePlanDateRange,
} from './validation.js';

export interface PlanService {
  list(includeDeleted?: boolean): Promise<PlanSummary[]>;
  get(planId: string): Promise<Plan | undefined>;
  getSummary(planId: string): Promise<PlanSummary>;
  create(form: PlanForm, existing?: WorkspaceStore): Promise<Plan>;
  update(planId: string, patch: Partial<PlanForm>): Promise<Plan>;
  delete(planId: string): Promise<void>;
  restore(planId: string): Promise<void>;
}

export interface PlanServiceDeps {
  readonly store: WorkspaceStore;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly ownerDisplayName: string;
  /** 空间操作者绑定（未注入 = 未绑定本地空间，操作者为本地 owner 成员）。 */
  readonly operatorBinding?: OperatorBindingProvider;
}

export function normalizePlanForm(form: PlanForm): PlanForm {
  const title = requireNonEmpty(form.title, '计划名称不能为空');
  if (title.length > 120) throw new AppError('VALIDATION', '计划名称不能超过 120 字');
  const travelers = requireSafeInteger(form.travelers ?? 1, '出行人数必须为正整数', { min: 1 });
  if (travelers > 999) throw new AppError('VALIDATION', '出行人数不能超过 999');
  const destinations = Array.isArray(form.destinations)
    ? form.destinations.map((item) => String(item).trim()).filter((item) => item.length > 0)
    : [];
  const dateFrom = optionalTrimmed(form.date_from);
  const dateTo = optionalTrimmed(form.date_to);
  validatePlanDateRange(dateFrom, dateTo);

  const budgetMin = form.budget_min;
  const budgetMax = form.budget_max;
  validateBudgetRange(budgetMin, budgetMax);
  const preferences =
    form.preferences && typeof form.preferences === 'object' && !Array.isArray(form.preferences)
      ? { ...form.preferences }
      : {};
  const memberRoles = Array.isArray(form.member_roles)
    ? form.member_roles.map((item) => String(item).trim()).filter(Boolean)
    : [];
  const originCoords =
    form.origin_coords !== undefined && form.origin_coords !== null
      ? normalizeTripCoords(form.origin_coords)
      : null;
  if (form.origin_coords !== undefined && form.origin_coords !== null && !originCoords) {
    throw new AppError('VALIDATION', '出发地坐标格式不正确');
  }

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
    ...(originCoords ? { origin_coords: originCoords } : {}),
  };
}

export function createPlanService(deps: PlanServiceDeps): PlanService {
  const { store, clock, ids } = deps;

  async function buildSummary(
    plan: Plan,
    members: MemberView[],
    access: PlanOperatorAccess,
  ): Promise<PlanSummary> {
    const [versions, expenses] = await Promise.all([
      store.itinerary.listByPlan(plan.id),
      store.expenses.listByPlan(plan.id, false),
    ]);
    const activeMembers = members.filter((member) => member.status === 'active');
    const sortedVersions = [...versions].sort((a, b) => b.versionNo - a.versionNo);
    const active = sortedVersions.find((version) => version.isActive) ?? sortedVersions[0];
    const latest = sortedVersions[0];
    return {
      ...plan,
      // 操作者角色来自同步绑定与成员映射，不再写死 owner。
      my_role: access.role ?? 'participant',
      access,
      ...summarizePlanMetrics({
        memberCount: activeMembers.length,
        itineraryVersionCount: versions.length,
        latestVersionNo: latest?.versionNo ?? 0,
        ...(active ? { latestActiveVersionId: active.id, activeVersionData: active.data } : {}),
        ...(latest ? { latestVersionTitle: latest.title } : {}),
        travelers: plan.travelers,
        expenseTotalCents: expenses
          .filter((expense) => planOperatorCanSeeExpense(access, expense))
          .reduce((sum, expense) => sum + (expense.amount_cny ?? expense.amount), 0),
      }),
    };
  }

  async function requireOperator(
    planId: string,
    action?: PlanOperatorAction,
    source: WorkspaceStore = store,
  ): Promise<{ plan: Plan; members: MemberView[]; access: PlanOperatorAccess }> {
    const plan = await source.plans.findById(planId);
    if (!plan) throw new AppError('NOT_FOUND', '计划不存在');
    const members = await source.members.listByPlan(planId);
    const access = await resolvePlanOperator(planId, members, source.operatorBinding ?? deps.operatorBinding);
    if (!access.canRead) {
      throw new AppError('FORBIDDEN', '当前账号没有访问该计划的权限', {
        reason: 'plan_not_visible',
        bindingState: access.bindingState,
      });
    }
    if (action && !planOperatorCan(access, action)) {
      throw new AppError('FORBIDDEN', '当前角色或只读状态不能执行该操作', {
        reason: 'operator_action_denied',
        action,
        role: access.role,
        bindingState: access.bindingState,
        readOnly: access.readOnly,
      });
    }
    return { plan, members, access };
  }

  return {
    async list(includeDeleted = false): Promise<PlanSummary[]> {
      const plans = await store.plans.list(includeDeleted);
      const summaries: PlanSummary[] = [];
      for (const plan of plans) {
        const members = await store.members.listByPlan(plan.id);
        const access = await resolvePlanOperator(plan.id, members, store.operatorBinding ?? deps.operatorBinding);
        if (!access.canRead) continue;
        summaries.push(await buildSummary(plan, members, access));
      }
      return summaries.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    },

    async get(planId: string): Promise<Plan | undefined> {
      const plan = await store.plans.findById(planId);
      if (!plan) return undefined;
      const members = await store.members.listByPlan(planId);
      const access = await resolvePlanOperator(planId, members, store.operatorBinding ?? deps.operatorBinding);
      return access.canRead ? plan : undefined;
    },

    async getSummary(planId: string): Promise<PlanSummary> {
      const { plan, members, access } = await requireOperator(planId);
      return buildSummary(plan, members, access);
    },

    async create(form: PlanForm, existing?: WorkspaceStore): Promise<Plan> {
      const activeStore = existing ?? store;
      const normalized = normalizePlanForm(form);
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
      await activeStore.transaction(async (tx) => {
        await tx.plans.insert(plan);
        await tx.members.insert(owner);
      });
      return plan;
    },

    async update(planId: string, patch: Partial<PlanForm>): Promise<Plan> {
      const { plan: existing } = await requireOperator(planId, 'plan:update');
      if (existing.deleted_at) throw new AppError('CONFLICT', '已删除的计划不能编辑，请先恢复');
      const originChanged = patch.origin !== undefined && patch.origin.trim() !== existing.origin;
      const nextOriginCoords =
        patch.origin_coords !== undefined
          ? patch.origin_coords
          : originChanged
            ? null
            : existing.origin_coords;
      const merged: PlanForm = {
        title: patch.title ?? existing.title,
        origin: patch.origin ?? existing.origin,
        destinations: patch.destinations ?? existing.destinations,
        origin_coords: nextOriginCoords,
        ...(patch.date_from !== undefined ? { date_from: patch.date_from } : existing.date_from ? { date_from: existing.date_from } : {}),
        ...(patch.date_to !== undefined ? { date_to: patch.date_to } : existing.date_to ? { date_to: existing.date_to } : {}),
        travelers: patch.travelers ?? existing.travelers,
        ...('budget_min' in patch ? (patch.budget_min !== undefined ? { budget_min: patch.budget_min } : {}) : existing.budget_min !== undefined ? { budget_min: existing.budget_min } : {}),
        ...('budget_max' in patch ? (patch.budget_max !== undefined ? { budget_max: patch.budget_max } : {}) : existing.budget_max !== undefined ? { budget_max: existing.budget_max } : {}),
        preferences: patch.preferences ?? existing.preferences,
        ...(patch.accommodation_standard !== undefined ? { accommodation_standard: patch.accommodation_standard } : existing.accommodation_standard ? { accommodation_standard: existing.accommodation_standard } : {}),
        ...(patch.member_roles !== undefined ? { member_roles: patch.member_roles } : existing.member_roles ? { member_roles: existing.member_roles } : {}),
        ...(patch.notes !== undefined ? { notes: patch.notes } : existing.notes ? { notes: existing.notes } : {}),
      };
      const normalized = normalizePlanForm(merged);
      const updated: Plan = {
        ...existing,
        ...normalized,
        // 显式清空可选字段时，避免旧值残留
        ...(patch.date_from === '' ? { date_from: undefined } : {}),
        ...(patch.date_to === '' ? { date_to: undefined } : {}),
        ...('budget_min' in patch && patch.budget_min === undefined ? { budget_min: undefined } : {}),
        ...('budget_max' in patch && patch.budget_max === undefined ? { budget_max: undefined } : {}),
        ...(patch.accommodation_standard === '' ? { accommodation_standard: undefined } : {}),
        ...(patch.notes === '' ? { notes: undefined } : {}),
        updated_at: clock.nowIso(),
        revision: existing.revision + 1,
        ...(nextOriginCoords ? { origin_coords: nextOriginCoords } : { origin_coords: undefined }),
      };
      await store.plans.update(updated);
      return updated;
    },

    async delete(planId: string): Promise<void> {
      const { plan: existing } = await requireOperator(planId, 'plan:delete');
      if (existing.deleted_at) return;
      const now = clock.nowIso();
      await store.plans.update({ ...existing, deleted_at: now, updated_at: now, revision: existing.revision + 1 });
    },

    async restore(planId: string): Promise<void> {
      const { plan: existing } = await requireOperator(planId, 'plan:restore');
      if (!existing.deleted_at) return;
      const now = clock.nowIso();
      const restored: Plan = { ...existing, updated_at: now, revision: existing.revision + 1 };
      delete restored.deleted_at;
      await store.plans.update(restored);
    },
  };
}

export type { WorkspaceDeps };
