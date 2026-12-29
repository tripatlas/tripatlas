/**
 * 旅行计划域服务（ +）。
 *
 * 【乐观锁】`plans.revision` 不匹配 → 409 CONFLICT 并返回服务端最新值，供前端做字段级合并。
 * 【能力判定】全部走 `lib/capabilities.ts` 的 15 条能力矩阵，服务端强制。
 */
import { summarizePlanMetrics, validateBudgetRange, validatePlanDateRange } from '@tripatlas/core';
import { buildReusableRoute, prepareStoredTrip, routeEndDate, tripPlanContextFromTrip } from '@tripatlas/core/trip';
import { derivePublicRosterJson } from '@tripatlas/sync';

import type { Database, Tx } from '../../db/driver/types.js';
import { writeAudit } from '../../lib/audit.js';
import { runCore } from '../../lib/coreErrors.js';
import { sha256 } from '../../lib/crypto.js';
import { compileStoredTripText } from '../../lib/storedTrip.js';
import { AppError } from '../../lib/errors.js';
import { newId, nowIso } from '../../lib/ids.js';
import { hasCapability, type PlanRole } from '../../lib/capabilities.js';
import { runIdempotentWrite, WRITE_RECEIPT_OPERATIONS } from '../../lib/writeReceipts.js';
import type { Logger } from '../../logger.js';
import type { UserRepository } from '../auth/repository.js';
import type { ExpenseRepository } from '../expenses/repository.js';
import type { ItineraryRepository } from '../itinerary/repository.js';
import { createVersion } from '../itinerary/service.js';
import type { MemberRepository } from '../members/repository.js';
import {
  transferBoundPlanOwnership,
  type BoundPlanOwnershipTransferResult,
} from '../syncLibrary/ownershipTransfer.js';
import { enrollNewPlanIfAccountLibrary } from '../syncLibrary/autoEnroll.js';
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
   * 同时用于同事务创建首版行程；行程域不依赖计划域服务。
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
  accommodation_standard: string | null;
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
  /** 是否已绑定同步空间（已绑定计划只能通过同步命令层写入）。 */
  sync_bound: boolean;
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

/** 已删除计划摘要（回收站）。 */
export interface DeletedPlanSummaryView {
  id: string;
  title: string;
  deleted_at: string;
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

/** 行 → 详情视图。 */
export async function toPlanView(deps: PlanServiceDeps, row: PlanRow, role: PlanRole | null): Promise<PlanView> {
  const memberCount = await deps.members.countActive(row.id);
  const bindingResult = await deps.db.query<{ bound: number }>(
    'SELECT 1 AS bound FROM plan_library_bindings WHERE plan_id = ? LIMIT 1',
    [row.id],
  );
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
    accommodation_standard: (row.accommodation_standard as string | null | undefined) ?? null,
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
    sync_bound: bindingResult.rows.length > 0,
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
  if (rows.length === 0) return [];

  const planIds = rows.map((row) => row.id);
  // 计划行之后固定批量读取成员、行程与费用摘要；超出单批上限由仓储分批，不再逐计划查询。
  const memberCounts = await deps.members.countActiveByPlans(planIds);
  const itinerarySummaries = await deps.itinerary.summariesByPlans(planIds);
  // participant 只看「自己付款或自己参与」的合计（不得泄漏团队总额）；
  // owner / admin 收团队总额；找不到成员记录时按 0 处理（不把未授权数据当成可见）。
  const expenseTotals = await deps.expenses.totalCentsByPlanScopes(
    rows.map((row) => ({
      planId: row.id,
      restrictToMemberId: row.my_role === 'participant' ? row.my_member_id : null,
    })),
  );

  const summaries: PlanSummaryView[] = [];
  for (const row of rows) {
    const itinerary = itinerarySummaries.get(row.id);
    const activeVersionDataJson = itinerary?.activeVersionDataJson ?? null;
    const metrics = summarizePlanMetrics({
      memberCount: memberCounts.get(row.id) ?? 0,
      itineraryVersionCount: itinerary?.versionCount ?? 0,
      latestVersionNo: itinerary?.latestVersionNo ?? 0,
      activeVersionData:
        activeVersionDataJson !== null
          ? compileStoredTripText(activeVersionDataJson, row).data
          : undefined,
      travelers: row.headcount ?? 1,
      expenseTotalCents: expenseTotals.get(row.id) ?? 0,
    });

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
      member_count: metrics.member_count,
      active_version_id: row.active_version_id,
      status: row.status,
      revision: row.revision,
      created_at: row.created_at,
      updated_at: row.updated_at,
      my_role: row.my_role,
      budget_low_cents: row.budget_low_cents,
      budget_high_cents: row.budget_high_cents,
      latest_version_no: metrics.latest_version_no,
      itinerary_version_count: metrics.itinerary_version_count,
      expense_total_cents: metrics.expense_total_cents,
      budget_estimate_yuan: metrics.budget_estimate_yuan,
    });
  }
  return summaries;
}

/**
 * 列出当前用户可恢复的已删除计划（仅包含拥有 plan:delete 能力的 owner）。
 */
export async function listDeletedPlans(
  deps: PlanServiceDeps,
  userId: string,
): Promise<DeletedPlanSummaryView[]> {
  const rows = await deps.plans.listDeletedForUser(userId);
  return rows
    .filter((row) => hasCapability(row.my_role, 'plan:delete'))
    .map((row) => ({ id: row.id, title: row.name, deleted_at: row.deleted_at ?? '' }));
}

type CreatePlanInput = {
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
  budget_low_cents?: number | null;
  budget_high_cents?: number | null;
  origin_coords?: { lat: number; lng: number; crs: 'gcj02'; precision?: 'exact' | 'approximate' } | null;
};

/** 在调用方事务内建立计划与 owner，首版写入完成后再纳入个人库基线。 */
async function writeNewPlan(
  deps: PlanServiceDeps,
  tx: Tx,
  userId: string,
  input: CreatePlanInput,
  writeInitialVersion?: (planId: string) => Promise<unknown>,
): Promise<string> {
  runCore(() => validatePlanDateRange(input.start_date, input.end_date));
  runCore(() => validateBudgetRange(input.budget_low_cents, input.budget_high_cents));
  const planId = newId('plan');
  const memberId = newId('mem');
  const createdAt = nowIso();
  const owner = await deps.users.findById(userId);
  const ownerDisplayName = owner?.display_name ?? input.name;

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
    budgetLowCents: input.budget_low_cents ?? null,
    budgetHighCents: input.budget_high_cents ?? null,
    originCoords: input.origin_coords ?? null,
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
  // 公开花名册冗余列（分享域隔离用）：由共享投影规则派生，owner 也在名单里。
  await deps.plans.updatePublicRosterJson(
    planId,
    derivePublicRosterJson([
      { memberId, displayName: ownerDisplayName, seq: 1, role: 'owner', status: 'active' },
    ]),
  );
  await writeInitialVersion?.(planId);
  // 已启用个人同步库的账号：新建计划默认直接进入个人库。
  const autoEnrollConfig = (deps as PlanServiceDeps & { config?: import('../../config.js').Config }).config;
  await enrollNewPlanIfAccountLibrary(tx, userId, planId, createdAt, autoEnrollConfig);
  return planId;
}

/** 创建计划——创建者自动成为 owner。 */
export async function createPlan(deps: PlanServiceDeps, userId: string, input: CreatePlanInput): Promise<PlanView> {
  const planId = await deps.db.transaction((tx) => writeNewPlan(deps, tx, userId, input));
  const row = await deps.plans.findById(planId);
  if (!row) throw AppError.notFound('计划创建失败');
  return toPlanView(deps, row, 'owner');
}

/** 使用独立路线原子创建计划与首个生效版本，不读取任何源计划。 */
export async function createPlanFromRoute(
  deps: PlanServiceDeps,
  userId: string,
  input: { title: string; date_from: string; trip: Record<string, unknown>; client_mutation_id: string },
): Promise<PlanView> {
  const { client_mutation_id, ...payload } = input;
  let payloadHash: string;
  try {
    // 忽略 JSON 对象键顺序，保留字符与数组内容的差异。
    const serialized = JSON.stringify(payload, (_key, value: unknown) => {
      if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('无效数字');
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
      const fields = value as Record<string, unknown>;
      return Object.fromEntries(Object.keys(fields).sort().map((key) => [key, fields[key]]));
    });
    payloadHash = sha256(serialized);
  } catch {
    throw AppError.validation({ reason: 'trip_v1_invalid' }, '行程包含无效的 JSON 数据');
  }
  const { resultId } = await runIdempotentWrite(
    deps.db,
    {
      idempotencyKey: client_mutation_id,
      ownerId: userId,
      planId: null,
      // 创建回执没有源计划或独立的请求哈希列；操作名绑定规范请求指纹。
      operation: `${WRITE_RECEIPT_OPERATIONS.planCreateFromRoute}:${payloadHash}`,
    },
    async (tx) => {
      const days = Array.isArray(payload.trip['days']) ? payload.trip['days'].length : 0;
      let endDate: string;
      try {
        endDate = routeEndDate(payload.date_from, days);
      } catch (error) {
        throw AppError.validation({ reason: 'route_dates_invalid' }, error instanceof Error ? error.message : '路线日期无效');
      }
      const form = { name: payload.title, start_date: payload.date_from, end_date: endDate, days, headcount: 1 };
      let route: ReturnType<typeof buildReusableRoute>;
      try {
        const { trip } = prepareStoredTrip(payload.trip, form);
        route = buildReusableRoute(trip, { title: payload.title, includeBudget: true, includeDescriptions: true });
      } catch (error) {
        throw AppError.validation({ reason: 'trip_v1_invalid' }, error instanceof Error ? error.message : '行程校验未通过');
      }
      const { origin } = tripPlanContextFromTrip(route);
      return writeNewPlan(deps, tx, userId, { ...form, origin: origin || null }, (planId) => createVersion(deps, planId, userId, {
        payload: { ...route },
        source: 'import',
        expected_active_version_id: null,
      }));
    },
  );
  return getPlan(deps, resultId, userId);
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

  runCore(() => {
    validatePlanDateRange(
      patch['start_date'] !== undefined ? (patch['start_date'] as string | null) : row.start_date,
      patch['end_date'] !== undefined ? (patch['end_date'] as string | null) : row.end_date,
    );
    validateBudgetRange(
      patch['budget_low_cents'] !== undefined
        ? (patch['budget_low_cents'] as number | null)
        : row.budget_low_cents,
      patch['budget_high_cents'] !== undefined
        ? (patch['budget_high_cents'] as number | null)
        : row.budget_high_cents,
    );
  });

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
export async function deletePlan(
  deps: PlanServiceDeps,
  planId: string,
  role: PlanRole,
  actor?: PlanTransferActor,
): Promise<void> {
  if (!hasCapability(role, 'plan:delete')) {
    throw AppError.forbidden({ capability: 'plan:delete', actual_role: role }, '只有 owner 可以删除整个计划');
  }
  const row = await deps.plans.findById(planId);
  if (!row) throw AppError.notFound('计划不存在');
  const at = nowIso();
  let revokedShareLinks = 0;
  await deps.db.transaction(async (tx) => {
    const changed = await tx.exec(
      'UPDATE plans SET deleted_at = ?, status = ?, updated_at = ?, revision = revision + 1 WHERE id = ? AND deleted_at IS NULL',
      [at, 'archived', at, planId],
    );
    if (changed === 0) throw AppError.conflict({ reason: 'already_deleted' }, '计划已在回收站中');
    revokedShareLinks = await tx.exec(
      'UPDATE share_links SET revoked = 1, revoked_at = ? WHERE plan_id = ? AND revoked = 0',
      [at, planId],
    );
    await writeAudit(tx, {
      actorUserId: actor?.userId ?? 'system',
      actorRole: actor?.platformRole ?? 'system',
      action: 'plan.lifecycle.delete',
      targetType: 'plan',
      targetId: planId,
      result: 'success',
      afterSnapshot: {
        deleted_at: at,
        revoked_share_links: revokedShareLinks,
        shared_plan: row.owner_user_id !== null,
      },
      reason: 'shared_plan_soft_delete',
      ip: actor?.ip ?? 'system',
      userAgent: actor?.userAgent ?? null,
      requestId: actor?.requestId ?? null,
    });
  });
}

/**
 * 恢复计划。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param role 当前角色。
 */
export async function restorePlan(
  deps: PlanServiceDeps,
  planId: string,
  role: PlanRole,
  actor?: PlanTransferActor,
): Promise<PlanView> {
  if (!hasCapability(role, 'plan:delete')) {
    throw AppError.forbidden({ capability: 'plan:delete', actual_role: role }, '只有 owner 可以恢复计划');
  }
  const row = await deps.plans.findById(planId);
  if (!row) throw AppError.notFound('计划不存在');
  const at = nowIso();
  await deps.db.transaction(async (tx) => {
    const changed = await tx.exec(
      "UPDATE plans SET deleted_at = NULL, status = 'active', updated_at = ?, revision = revision + 1 WHERE id = ? AND deleted_at IS NOT NULL",
      [at, planId],
    );
    if (changed === 0) throw AppError.conflict({ reason: 'not_deleted' }, '计划不在回收站中');
    await writeAudit(tx, {
      actorUserId: actor?.userId ?? 'system',
      actorRole: actor?.platformRole ?? 'system',
      action: 'plan.lifecycle.restore',
      targetType: 'plan',
      targetId: planId,
      result: 'success',
      afterSnapshot: { restored_at: at, share_links_reactivated: false, shared_plan: true },
      reason: null,
      ip: actor?.ip ?? 'system',
      userAgent: actor?.userAgent ?? null,
      requestId: actor?.requestId ?? null,
    });
  });
  const restored = await deps.plans.findById(planId);
  if (!restored) throw AppError.notFound('计划不存在');
  return toPlanView(deps, restored, role);
}

/** 所有权转移审计所需的操作者上下文。 */
export interface PlanTransferActor {
  userId: string;
  platformRole: string;
  ip: string;
  userAgent: string | null;
  requestId: string | null;
}

/**
 * 转移所有权。
 *
 * 未绑定计划只交换成员角色与 owner；已绑定计划在同一事务内迁移同步计划库
 * （基线日志、快照、投影、blob 引用、配额与双方库代次），失败整体回滚。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param role 当前角色。
 * @param toMemberId 目标成员 id。
 * @param revision 乐观锁版本。
 * @param actor 审计操作者上下文。
 */
export async function transferOwnership(
  deps: PlanServiceDeps,
  planId: string,
  role: PlanRole,
  toMemberId: string,
  revision: number | null,
  actor?: PlanTransferActor,
): Promise<PlanView> {
  if (!hasCapability(role, 'plan:transfer')) {
    throw AppError.forbidden({ capability: 'plan:transfer', actual_role: role }, '只有 owner 可以转移所有权');
  }
  const row = await deps.plans.findById(planId);
  if (!row) throw AppError.notFound('计划不存在');

  const target = await deps.members.findByPlanAndMember(planId, toMemberId);
  if (!target) throw AppError.notFound('目标成员不存在');
  if (target.status !== 'active') throw AppError.conflict({ reason: 'member_left' }, '目标成员已离开计划');
  const toUserId = target.user_id;
  if (toUserId === null) throw AppError.conflict({ reason: 'anonymous_member' }, '匿名成员无法成为 owner');

  const currentOwner = await deps.db.query<{ member_id: string; user_id: string | null }>(
    `SELECT m.member_id, a.user_id
       FROM plan_members m
       LEFT JOIN plan_member_accounts a
         ON a.plan_id = m.plan_id AND a.member_id = m.member_id
      WHERE m.plan_id = ? AND m.role = 'owner' AND m.status = 'active'`,
    [planId],
  );
  const owner = currentOwner.rows[0];
  if (!owner) throw AppError.conflict({ reason: 'no_owner' }, '计划缺少 owner');
  const fromUserId = owner.user_id;
  if (!fromUserId) throw AppError.conflict({ reason: 'no_owner' }, '计划缺少 owner 账号');
  if (toUserId === fromUserId) {
    throw AppError.conflict({ reason: 'same_account' }, '目标成员已属于当前所有者账号');
  }

  const now = nowIso();
  let migration: BoundPlanOwnershipTransferResult | null = null;
  await deps.db.transaction(async (tx) => {
    await tx.exec('UPDATE plans SET updated_at = updated_at WHERE id = ?', [planId]);
    migration = await transferBoundPlanOwnership(tx, {
      planId,
      fromUserId,
      fromMemberId: owner.member_id,
      toUserId,
      toMemberId,
      now,
    });
    await deps.members.updateRole(planId, owner.member_id, 'admin');
    await deps.members.updateRole(planId, toMemberId, 'owner');
    if (revision !== null) {
      const changed = await tx.exec(
        'UPDATE plans SET owner_user_id = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?',
        [toUserId, now, planId, revision],
      );
      if (changed === 0) {
        throw AppError.conflict({ reason: 'revision_mismatch', expected_revision: revision }, '计划已被他人修改');
      }
    } else {
      await tx.exec('UPDATE plans SET owner_user_id = ?, revision = revision + 1, updated_at = ? WHERE id = ?', [
        toUserId,
        now,
        planId,
      ]);
    }
    const migrated = migration;
    await writeAudit(tx, {
      actorUserId: actor?.userId ?? fromUserId,
      actorRole: actor?.platformRole ?? 'user',
      action: 'plan.ownership.transfer',
      targetType: 'plan',
      targetId: planId,
      result: 'success',
      beforeSnapshot: {
        owner_user_id: fromUserId,
        owner_member_id: owner.member_id,
        ...(migrated
          ? { library_id: migrated.source_library_id, epoch: migrated.source_epoch }
          : {}),
      },
      afterSnapshot: {
        owner_user_id: toUserId,
        owner_member_id: toMemberId,
        ...(migrated
          ? {
              source_library_id: migrated.source_library_id,
              target_library_id: migrated.target_library_id,
              source_epoch: migrated.source_epoch,
              target_epoch: migrated.target_epoch,
              baseline_ops: migrated.baseline_ops,
              migrated_blobs: migrated.migrated_blobs,
            }
          : {}),
      },
      reason: null,
      ip: actor?.ip ?? 'system',
      userAgent: actor?.userAgent ?? null,
      requestId: actor?.requestId ?? null,
    });
  });

  const updated = await deps.plans.findById(planId);
  if (!updated) throw AppError.notFound('计划不存在');
  return toPlanView(deps, updated, 'owner');
}
