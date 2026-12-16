/**
 * 旅行计划域服务（ +）。
 *
 * 【乐观锁】`plans.revision` 不匹配 → 409 CONFLICT 并返回服务端最新值，供前端做字段级合并。
 * 【能力判定】全部走 `lib/capabilities.ts` 的 15 条能力矩阵，服务端强制。
 */
import { summarizeBudget } from '@tripatlas/shared/budget';
import type { BudgetItem } from '@tripatlas/shared';

import type { Database } from '../../db/driver/types.js';
import { AppError } from '../../lib/errors.js';
import { newId, nowIso } from '../../lib/ids.js';
import { hasCapability, type PlanRole } from '../../lib/capabilities.js';
import type { Logger } from '../../logger.js';
import type { UserRepository } from '../auth/repository.js';
import type { ExpenseRepository } from '../expenses/repository.js';
import type { ItineraryRepository } from '../itinerary/repository.js';
import type { MemberRepository } from '../members/repository.js';
import { PlanRepository, type PlanRow, type PlanSortField } from './repository.js';

/** 计划服务依赖。 */
export interface PlanServiceDeps {
  /** 数据库句柄。 */
  db: Database;
  /** 计划仓储。 */
  plans: PlanRepository;
  /** 成员仓储。 */
  members: MemberRepository;
  /** 用户仓储（创建计划时取 owner 的展示名）。 */
  users: UserRepository;
  /**
   * 行程仓储（列表摘要取版本号 / 版本条数 / 当前版本预算）。
   * 只依赖**仓储**，不 import 行程域 service，避免 plans ↔ itinerary 的 import 环。
   */
  itinerary: ItineraryRepository;
  /** 账单仓储（列表摘要取未删除账单合计，按角色裁剪）。 */
  expenses: ExpenseRepository;
  /** 日志器。 */
  logger: Logger;
}

/** 计划详情视图。 */
export interface PlanView {
  id: string;
  name: string;
  subtitle: string | null;
  origin: string | null;
  destinations: string[];
  headcount: number | null;
  headcount_pending: number;
  start_date: string | null;
  end_date: string | null;
  days: number | null;
  budget_low_cents: number | null;
  budget_high_cents: number | null;
  currency: string;
  roles: unknown[];
  preferences: Record<string, unknown>;
  must_visit: string[];
  avoid: string[];
  special_needs: string | null;
  notes: string | null;
  active_version_id: string | null;
  status: string;
  revision: number;
  member_count: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  /** 当前请求者在该计划内的角色。 */
  my_role: PlanRole | null;
}

/** 计划列表摘要。 */
export interface PlanSummaryView {
  id: string;
  name: string;
  subtitle: string | null;
  origin: string | null;
  destinations: string[];
  start_date: string | null;
  end_date: string | null;
  days: number | null;
  headcount: number | null;
  member_count: number;
  active_version_id: string | null;
  status: string;
  revision: number;
  created_at: string;
  updated_at: string;
  my_role: PlanRole;
  /** 计划预算下限（分，取 `plans.budget_low_cents`）。 */
  budget_low_cents: number | null;
  /** 计划预算上限（分，取 `plans.budget_high_cents`）。 */
  budget_high_cents: number | null;
  /** 最新行程版本号；无版本 = 0。 */
  latest_version_no: number;
  /** 行程版本条数。 */
  itinerary_version_count: number;
  /** 未删除账单金额合计（分）；participant 视角按「本人付款或本人参与」裁剪。 */
  expense_total_cents: number;
  /** 当前生效版本 `budget_items` 的预算估算合计均价（元）；无版本 = 0。 */
  budget_estimate_yuan: number;
}

/** 安全解析 JSON 文本。 */
function parseJson<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

/**
 * 人数规整：`headcount` 为 null / 0 / 负数 / 非整数时按 1 计算。
 *
 * 与 Web `repository.safeTravelers` 同口径（非法 / 0 / 非整数 → 1）；若再增第三处
 * 调用则收敛到 shared。这里必须与预算估算共用 —— `summarizeBudget` 的人数只影响
 * 人均分母，把 0 带下去会导致除零与列表页崩溃。
 *
 * @param headcount 计划表里的 `headcount`。
 * @returns 必定为正整数。
 */
function safeTravelers(headcount: number | null): number {
  if (typeof headcount !== 'number' || !Number.isInteger(headcount) || headcount <= 0) return 1;
  return headcount;
}

/** 判断一个原始值是否是结构合法、可用于汇总的预算估算项。 */
function isBudgetItemLike(value: unknown): value is BudgetItem {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item['low'] === 'number' &&
    Number.isFinite(item['low']) &&
    typeof item['high'] === 'number' &&
    Number.isFinite(item['high'])
  );
}

/**
 * 从版本 `data_json` 里算出预算估算合计均价（元）。
 *
 * 解析失败 / `budget_items` 不是数组 / 项结构不合法时一律返回 0 —— 列表摘要
 * 是**只读快照**，脏数据不得让整页 抛异常。
 *
 * @param dataJson 版本 `data_json`（可能为 null）。
 * @param travelers 已规整的出行人数（仅影响人均，`avg` 不受影响）。
 */
function summarizeEstimateYuan(dataJson: string | null | undefined, travelers: number): number {
  const data = parseJson<Record<string, unknown>>(dataJson, {});
  const items = data['budget_items'];
  if (!Array.isArray(items)) return 0;
  const valid = items.filter(isBudgetItemLike);
  if (valid.length === 0) return 0;
  try {
    return summarizeBudget(valid, travelers).avg;
  } catch {
    return 0;
  }
}

/** 行 → 详情视图。 */
export async function toPlanView(deps: PlanServiceDeps, row: PlanRow, role: PlanRole | null): Promise<PlanView> {
  const memberCount = await deps.members.countActive(row.id);
  return {
    id: row.id,
    name: row.name,
    subtitle: row.subtitle,
    origin: row.origin,
    destinations: parseJson<string[]>(row.destinations_json, []),
    headcount: row.headcount,
    headcount_pending: row.headcount_pending,
    start_date: row.start_date,
    end_date: row.end_date,
    days: row.days,
    budget_low_cents: row.budget_low_cents,
    budget_high_cents: row.budget_high_cents,
    currency: row.currency,
    roles: parseJson<unknown[]>(row.roles_json, []),
    preferences: parseJson<Record<string, unknown>>(row.preferences_json, {}),
    must_visit: parseJson<string[]>(row.must_visit_json, []),
    avoid: parseJson<string[]>(row.avoid_json, []),
    special_needs: row.special_needs,
    notes: row.notes,
    active_version_id: row.active_version_id,
    status: row.status,
    revision: row.revision,
    member_count: memberCount,
    created_at: row.created_at,
    updated_at: row.updated_at,
    deleted_at: row.deleted_at,
    my_role: role,
  };
}

/**
 * 列出「我参与的计划」。
 *
 * @param deps 依赖。
 * @param userId 当前用户。
 * @param sort 排序字段（白名单）。
 */
export async function listPlans(
  deps: PlanServiceDeps,
  userId: string,
  sort: PlanSortField = 'created_at',
): Promise<PlanSummaryView[]> {
  const rows = await deps.plans.listForUser(userId, sort);
  const summaries: PlanSummaryView[] = [];
  for (const row of rows) {
    const member = await deps.members.findByPlanAndUser(row.id, userId);
    const role: PlanRole = member?.role ?? 'participant';

    // 当前生效版本的预算估算：只在 active_version_id 存在时取一次该版本。
    const activeVersion = row.active_version_id
      ? await deps.itinerary.findByPlanAndId(row.id, row.active_version_id)
      : undefined;
    const budgetEstimate = summarizeEstimateYuan(activeVersion?.data_json, safeTravelers(row.headcount));

    // participant 只看「自己付款或自己参与」的合计（不得泄漏团队总额）；
    // owner / admin 收团队总额；找不到成员记录时按 0 处理（不把未授权数据当成可见）。
    let expenseTotal: number;
    if (role === 'participant') {
      expenseTotal = member ? await deps.expenses.totalCents(row.id, member.member_id) : 0;
    } else {
      expenseTotal = await deps.expenses.totalCents(row.id, null);
    }

    summaries.push({
      id: row.id,
      name: row.name,
      subtitle: row.subtitle,
      origin: row.origin,
      destinations: parseJson<string[]>(row.destinations_json, []),
      start_date: row.start_date,
      end_date: row.end_date,
      days: row.days,
      headcount: row.headcount,
      member_count: await deps.members.countActive(row.id),
      active_version_id: row.active_version_id,
      status: row.status,
      revision: row.revision,
      created_at: row.created_at,
      updated_at: row.updated_at,
      my_role: role,
      budget_low_cents: row.budget_low_cents,
      budget_high_cents: row.budget_high_cents,
      latest_version_no: await deps.itinerary.currentVersionNo(row.id),
      itinerary_version_count: await deps.itinerary.countByPlan(row.id),
      expense_total_cents: expenseTotal,
      budget_estimate_yuan: budgetEstimate,
    });
  }
  return summaries;
}

/**
 * 创建计划—— 创建者自动成为 owner。
 *
 * @param deps 依赖。
 * @param userId 当前用户。
 * @param input 计划表单。
 */
export async function createPlan(
  deps: PlanServiceDeps,
  userId: string,
  input: {
    name: string;
    subtitle?: string | null;
    origin?: string | null;
    destinations?: string[];
    headcount?: number | null;
    start_date?: string | null;
    end_date?: string | null;
    days?: number | null;
    notes?: string | null;
    special_needs?: string | null;
    preferences?: Record<string, unknown>;
    must_visit?: string[];
    avoid?: string[];
  },
): Promise<PlanView> {
  const planId = newId('plan');
  const memberId = newId('mem');
  const createdAt = nowIso();
  const owner = await deps.users.findById(userId);
  const ownerDisplayName = owner?.display_name ?? input.name;

  await deps.db.transaction(async (tx) => {
    await deps.plans.create({
      id: planId,
      ownerUserId: userId,
      name: input.name,
      subtitle: input.subtitle ?? null,
      origin: input.origin ?? null,
      destinations: input.destinations ?? [],
      headcount: input.headcount ?? null,
      startDate: input.start_date ?? null,
      endDate: input.end_date ?? null,
      days: input.days ?? null,
      notes: input.notes ?? null,
      specialNeeds: input.special_needs ?? null,
      preferences: input.preferences ?? {},
      mustVisit: input.must_visit ?? [],
      avoid: input.avoid ?? [],
      createdAt,
    });
    await deps.members.create({
      planId,
      memberId,
      userId,
      role: 'owner',
      displayName: ownerDisplayName,
      contactType: 'none',
      contactValue: null,
      joinedAt: createdAt,
      seq: 1,
    });
    // 公开花名册冗余列（分享域隔离用）：owner 也在名单里。
    await deps.plans.updatePublicRoster(planId, [ownerDisplayName]);
    void tx;
  });

  const row = await deps.plans.findById(planId);
  if (!row) throw AppError.notFound('计划创建失败');
  return toPlanView(deps, row, 'owner');
}

/**
 * 读取计划详情。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param userId 当前用户。
 */
export async function getPlan(deps: PlanServiceDeps, planId: string, userId: string): Promise<PlanView> {
  const row = await deps.plans.findById(planId);
  if (!row) throw AppError.notFound('计划不存在');
  const member = await deps.members.findByPlanAndUser(planId, userId);
  if (!member) throw AppError.forbidden({ capability: 'plan:membership', plan_id: planId }, '你不是该旅行的成员');
  return toPlanView(deps, row, member.role);
}

/**
 * 更新计划。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param role 当前角色。
 * @param patch 待更新字段。
 * @param revision 客户端持有的乐观锁版本（可空 = 不校验）。
 */
export async function updatePlan(
  deps: PlanServiceDeps,
  planId: string,
  role: PlanRole,
  patch: Record<string, unknown>,
  revision: number | null,
): Promise<PlanView> {
  if (!hasCapability(role, 'itinerary:write')) {
    throw AppError.forbidden({ capability: 'itinerary:write', actual_role: role }, '当前角色不可编辑行程');
  }
  const row = await deps.plans.findById(planId);
  if (!row) throw AppError.notFound('计划不存在');
  if (row.deleted_at) throw new AppError(410, 'PLAN_DELETED', { plan_id: planId }, '该旅行在回收站中');

  const ok = await deps.plans.update(planId, patch, revision);
  if (!ok) {
    const latest = await deps.plans.findById(planId);
    throw AppError.conflict(
      { reason: 'revision_mismatch', expected_revision: revision, server_revision: latest?.revision ?? null },
      '计划已被他人修改，请合并后再提交',
    );
  }
  const updated = await deps.plans.findById(planId);
  if (!updated) throw AppError.notFound('计划不存在');
  return toPlanView(deps, updated, role);
}

/**
 * 删除计划（软删除）。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param role 当前角色。
 */
export async function deletePlan(deps: PlanServiceDeps, planId: string, role: PlanRole): Promise<void> {
  if (!hasCapability(role, 'plan:delete')) {
    throw AppError.forbidden({ capability: 'plan:delete', actual_role: role }, '只有 owner 可以删除整个计划');
  }
  const row = await deps.plans.findById(planId);
  if (!row) throw AppError.notFound('计划不存在');
  const ok = await deps.plans.softDelete(planId);
  if (!ok) throw AppError.conflict({ reason: 'already_deleted' }, '计划已在回收站中');
}

/**
 * 恢复计划。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param role 当前角色。
 */
export async function restorePlan(deps: PlanServiceDeps, planId: string, role: PlanRole): Promise<PlanView> {
  if (!hasCapability(role, 'plan:delete')) {
    throw AppError.forbidden({ capability: 'plan:delete', actual_role: role }, '只有 owner 可以恢复计划');
  }
  const row = await deps.plans.findById(planId);
  if (!row) throw AppError.notFound('计划不存在');
  const ok = await deps.plans.restore(planId);
  if (!ok) throw AppError.conflict({ reason: 'not_deleted' }, '计划不在回收站中');
  const restored = await deps.plans.findById(planId);
  if (!restored) throw AppError.notFound('计划不存在');
  return toPlanView(deps, restored, role);
}

/**
 * 转移所有权。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param role 当前角色。
 * @param toMemberId 目标成员 id。
 * @param revision 乐观锁版本。
 */
export async function transferOwnership(
  deps: PlanServiceDeps,
  planId: string,
  role: PlanRole,
  toMemberId: string,
  revision: number | null,
): Promise<PlanView> {
  if (!hasCapability(role, 'plan:transfer')) {
    throw AppError.forbidden({ capability: 'plan:transfer', actual_role: role }, '只有 owner 可以转移所有权');
  }
  const row = await deps.plans.findById(planId);
  if (!row) throw AppError.notFound('计划不存在');

  const target = await deps.members.findByPlanAndMember(planId, toMemberId);
  if (!target) throw AppError.notFound('目标成员不存在');
  if (target.status !== 'active') throw AppError.conflict({ reason: 'member_left' }, '目标成员已离开计划');
  if (target.user_id === null) throw AppError.conflict({ reason: 'anonymous_member' }, '匿名成员无法成为 owner');

  const currentOwner = await deps.db.query<{ member_id: string; user_id: string | null }>(
    "SELECT member_id, user_id FROM plan_members WHERE plan_id = ? AND role = 'owner' AND status = 'active'",
    [planId],
  );
  const owner = currentOwner.rows[0];
  if (!owner) throw AppError.conflict({ reason: 'no_owner' }, '计划缺少 owner');

  await deps.db.transaction(async (tx) => {
    await deps.members.updateRole(planId, owner.member_id, 'admin');
    await deps.members.updateRole(planId, toMemberId, 'owner');
    if (revision !== null) {
      const changed = await tx.exec(
        'UPDATE plans SET owner_user_id = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?',
        [target.user_id, nowIso(), planId, revision],
      );
      if (changed === 0) {
        throw AppError.conflict({ reason: 'revision_mismatch', expected_revision: revision }, '计划已被他人修改');
      }
    } else {
      await tx.exec('UPDATE plans SET owner_user_id = ?, revision = revision + 1, updated_at = ? WHERE id = ?', [
        target.user_id,
        nowIso(),
        planId,
      ]);
    }
  });

  const updated = await deps.plans.findById(planId);
  if (!updated) throw AppError.notFound('计划不存在');
  return toPlanView(deps, updated, 'owner');
}
