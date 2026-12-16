/**
 * 记账域服务。
 *
 * 【角色裁剪在服务端做，不是前端隐藏】（服务端接口清单）：
 * - participant 请求账单列表时，SQL 层就加上「付款人是我 **或** 我是参与者」；
 * - participant 请求汇总时，只能 `group=day` 且仅自己的；
 * - participant 请求结算时，只能拿到自己的余额，且响应里**不存在** `team_total`。
 *
 * 【分摊口径】一律复用 `@tripatlas/shared` 的分摊引擎（余数确定性、Σ 份额 === 总额），
 * 服务端**不重新实现**一套分摊算法。
 */
import {
  normalizeCostCategory,
  splitByAmount,
  splitByRatio,
  splitEqual,
  splitExcludeAll,
  settle,
  SplitSumMismatchError,
  type Share,
} from '@tripatlas/shared';

import type { Database } from '../../db/driver/types.js';
import { AppError } from '../../lib/errors.js';
import { findIdempotentEntry, recordIdempotentResult } from '../../lib/idempotency.js';
import { newId, nowIso } from '../../lib/ids.js';
import { hasCapability, type PlanRole } from '../../lib/capabilities.js';
import type { Logger } from '../../logger.js';
import type { MemberRepository, MemberRow } from '../members/repository.js';
import { ExpenseRepository, type ExpenseFilters, type ExpenseRow } from './repository.js';

/** 记账域服务依赖。 */
export interface ExpenseServiceDeps {
  /** 数据库句柄。 */
  db: Database;
  /** 账单仓储。 */
  expenses: ExpenseRepository;
  /** 成员仓储（分摊参与者与结算需要成员名单）。 */
  members: MemberRepository;
  /** 日志器。 */
  logger: Logger;
}

/** 账单视图。 */
export interface ExpenseView {
  id: string;
  plan_id: string;
  occurred_on: string;
  phase_id: string | null;
  phase_auto: boolean;
  category: string;
  payment_method: string;
  payer_id: string;
  amount: number;
  amount_cny: number;
  currency: string;
  fx_rate: number | null;
  unit_basis: string;
  unit_price: number | null;
  quantity: number | null;
  split_mode: string;
  participants: string[];
  shares: Record<string, number>;
  note: string | null;
  receipts: string[];
  related_expense_id: string | null;
  budget_item_id: string | null;
  node_key: string | null;
  revision: number;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

/** 汇总分组。 */
export type SummaryGroup = 'day' | 'phase' | 'category' | 'method';

/** 汇总分组结果。 */
export interface SummaryGroupResult {
  key: string;
  label: string;
  total: number;
  count: number;
  per_capita: number;
  share_of_team: number;
}

/** 结算结果（participant 视角不含 `team_total`）。 */
export interface SettlementView {
  balances: { member_id: string; due: number; paid: number; net: number }[];
  transfers: { from: string; to: string; amount: number }[];
  team_total?: number;
  team_per_capita?: number;
  share_per_capita?: number;
  member_count: number;
}

/** 行 → 视图。 */
export function toExpenseView(row: ExpenseRow): ExpenseView {
  return {
    id: row.id,
    plan_id: row.plan_id,
    occurred_on: row.occurred_on,
    phase_id: row.phase_id,
    phase_auto: row.phase_auto === 1,
    category: row.category,
    payment_method: row.payment_method,
    payer_id: row.payer_id,
    amount: row.amount,
    amount_cny: row.amount_cny,
    currency: row.currency,
    fx_rate: row.fx_rate,
    unit_basis: row.unit_basis,
    unit_price: row.unit_price,
    quantity: row.quantity,
    split_mode: row.split_mode,
    participants: safeParseArray<string>(row.participants_json).filter((item) => typeof item === 'string'),
    shares: safeParseObject<Record<string, number>>(row.shares_json),
    note: row.note,
    receipts: safeParseArray<string>(row.receipts_json).filter((item) => typeof item === 'string'),
    related_expense_id: row.related_expense_id,
    budget_item_id: row.budget_item_id ?? null,
    node_key: row.node_key ?? null,
    revision: row.revision,
    deleted_at: row.deleted_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/**
 * 列出账单（服务端按角色裁剪）。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param role 当前角色。
 * @param memberId 当前成员 id。
 * @param filters 筛选条件。
 */
export async function listExpenses(
  deps: ExpenseServiceDeps,
  planId: string,
  role: PlanRole,
  memberId: string,
  filters: ExpenseFilters,
): Promise<ExpenseView[]> {
  const restrictTo =
    role === 'participant'
      ? { payerId: memberId }
      : undefined;
  const rows = await deps.expenses.listByPlan(planId, filters, restrictTo);
  return rows.map(toExpenseView);
}

/** 新建账单的入参。 */
export interface CreateExpenseInput {
  occurred_on: string;
  phase_id?: string | null;
  phase_auto?: boolean;
  category: string;
  payment_method: string;
  payer_id: string;
  amount: number;
  currency?: string;
  fx_rate?: number | null;
  unit_basis: string;
  unit_price?: number | null;
  quantity?: number | null;
  split_mode: string;
  participants?: string[];
  shares?: Record<string, number>;
  ratios?: Record<string, number>;
  note?: string | null;
  related_expense_id?: string | null;
  budget_item_id?: string | null;
  node_key?: string | null;
  client_mutation_id?: string;
}

/**
 * 新增账单。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param memberId 当前成员 id。
 * @param input 入参。
 */
export async function createExpense(
  deps: ExpenseServiceDeps,
  planId: string,
  memberId: string,
  input: CreateExpenseInput,
): Promise<ExpenseView> {
  if (!Number.isSafeInteger(input.amount)) {
    throw AppError.validation({ fields: { amount: '金额必须是安全整数（单位：分）' } }, '金额必须是安全整数（单位：分）');
  }
  if (!isValidDate(input.occurred_on)) {
    throw AppError.validation({ fields: { occurred_on: '日期格式应为 YYYY-MM-DD' } }, '日期格式不正确');
  }
  const memberRows = await deps.members.listByPlan(planId);
  const activeIds = new Set(memberRows.map((row) => row.member_id));
  if (!activeIds.has(input.payer_id)) {
    throw AppError.validation({ fields: { payer_id: '付款人必须是该计划的有效成员' } }, '付款人无效');
  }
  assertKnownParticipants(input.participants, activeIds);
  const order = memberRows.map((row) => row.member_id);
  const actorUserId = memberRows.find((row) => row.member_id === memberId)?.user_id ?? null;
  const participants = (input.participants ?? []).filter((id) => activeIds.has(id));
  const shares = computeValidatedShares(input, participants, order, memberRows);
  const amountCny = computeAmountCny(input.amount, input.fx_rate ?? null);
  const id = newId('exp');
  const createdAt = nowIso();

  const insert = async (db: Database): Promise<void> => {
    const repository = new ExpenseRepository(db);
    await repository.create({
      id,
      planId,
      occurredOn: input.occurred_on,
      phaseId: input.phase_id ?? null,
      phaseAuto: input.phase_auto ?? true,
      category: normalizeCostCategory(input.category),
      paymentMethod: input.payment_method,
      payerId: input.payer_id,
      amount: input.amount,
      amountCny,
      currency: input.currency ?? 'CNY',
      fxRate: input.fx_rate ?? null,
      unitBasis: input.unit_basis,
      unitPrice: input.unit_price ?? null,
      quantity: input.quantity ?? null,
      splitMode: input.split_mode,
      participants,
      shares,
      note: input.note ?? null,
      receipts: [],
      relatedExpenseId: input.related_expense_id ?? null,
      budgetItemId: input.budget_item_id ?? null,
      nodeKey: input.node_key ?? null,
      createdAt,
    });
    if (input.client_mutation_id) {
      if (!actorUserId) throw AppError.forbidden({ reason: 'not_a_member' }, '你不是该旅行的成员');
      await recordIdempotentResult(db, input.client_mutation_id, actorUserId, planId, id);
    }
  };

  if (!input.client_mutation_id) {
    await insert(deps.db);
  } else {
    const existing = await findIdempotentEntry(deps.db, input.client_mutation_id);
    if (existing) return resolveIdempotentExpense(deps, planId, existing, actorUserId);
    try {
      await deps.db.transaction(async (tx) => {
        await insert(tx as unknown as Database);
      });
    } catch (error) {
      const raced = await findIdempotentEntry(deps.db, input.client_mutation_id);
      if (raced) return resolveIdempotentExpense(deps, planId, raced, actorUserId);
      throw error;
    }
  }

  const row = await deps.expenses.findByPlanAndId(planId, id);
  if (!row) throw AppError.notFound('账单创建失败');
  return toExpenseView(row);
}

async function resolveIdempotentExpense(
  deps: ExpenseServiceDeps,
  planId: string,
  entry: { userId: string; resultId: string | null },
  actorUserId: string | null,
): Promise<ExpenseView> {
  // 幂等键由客户端生成，必须拒绝冒用其他账号的键，否则会读出别人的账单。
  if (!actorUserId || actorUserId !== entry.userId) {
    throw AppError.conflict({ reason: 'idempotency_key_owned_by_another_user' }, '幂等键已被其他账号占用');
  }
  if (!entry.resultId) throw AppError.conflict({ reason: 'idempotency_in_progress' }, '相同请求正在处理中');
  const row = await deps.expenses.findByPlanAndId(planId, entry.resultId);
  if (!row) throw AppError.conflict({ reason: 'idempotency_key_reused' }, '幂等键已用于其他操作');
  return toExpenseView(row);
}

/**
 * 编辑账单—— participant 只能改**自己付款**的账单。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param role 当前角色。
 * @param memberId 当前成员 id。
 * @param expenseId 账单 id。
 * @param patch 待更新字段。
 * @param revision 乐观锁版本。
 */
export async function updateExpense(
  deps: ExpenseServiceDeps,
  planId: string,
  role: PlanRole,
  memberId: string,
  expenseId: string,
  patch: Record<string, unknown>,
  revision: number | null,
): Promise<ExpenseView> {
  if (!hasCapability(role, 'expense:update')) {
    throw AppError.forbidden({ capability: 'expense:update', actual_role: role }, '当前角色不可编辑账单');
  }
  const row = await deps.expenses.findByPlanAndId(planId, expenseId);
  if (!row || row.deleted_at) throw AppError.notFound('账单不存在');
  if (role === 'participant' && row.payer_id !== memberId) {
    throw AppError.forbidden(
      { capability: 'expense:update', reason: 'not_own_expense' },
      '只能编辑自己付款的账单',
    );
  }

  const clean = sanitizeExpensePatch(patch);
  const touchesSplit =
    clean['amount'] !== undefined ||
    clean['split_mode'] !== undefined ||
    clean['participants'] !== undefined ||
    clean['shares'] !== undefined ||
    clean['ratios'] !== undefined ||
    clean['fx_rate'] !== undefined ||
    clean['currency'] !== undefined;

  const memberRows = await deps.members.listByPlan(planId);
  const activeIds = new Set(memberRows.map((item) => item.member_id));
  if (clean['payer_id'] !== undefined && !activeIds.has(String(clean['payer_id']))) {
    throw AppError.validation({ fields: { payer_id: '付款人必须是该计划的有效成员' } }, '付款人无效');
  }

  if (touchesSplit) {
    const splitMode = String(clean['split_mode'] ?? row.split_mode);
    const amount = clean['amount'] !== undefined ? Number(clean['amount']) : row.amount;
    if (!Number.isSafeInteger(amount)) {
      throw AppError.validation({ fields: { amount: '金额必须是安全整数（单位：分）' } }, '金额必须是安全整数（单位：分）');
    }
    const rawParticipants =
      clean['participants'] !== undefined
        ? (clean['participants'] as string[])
        : safeParseArray<string>(row.participants_json);
    if (clean['participants'] !== undefined) assertKnownParticipants(rawParticipants, activeIds);
    const participants = rawParticipants.filter((id) => activeIds.has(id));
    const input: CreateExpenseInput = {
      occurred_on: String(clean['occurred_on'] ?? row.occurred_on),
      category: String(clean['category'] ?? row.category),
      payment_method: String(clean['payment_method'] ?? row.payment_method),
      payer_id: String(clean['payer_id'] ?? row.payer_id),
      amount,
      currency: String(clean['currency'] ?? row.currency),
      fx_rate: clean['fx_rate'] !== undefined ? (clean['fx_rate'] as number | null) : row.fx_rate,
      unit_basis: String(clean['unit_basis'] ?? row.unit_basis),
      split_mode: splitMode,
      participants,
      shares:
        clean['shares'] !== undefined
          ? (clean['shares'] as Record<string, number>)
          : safeParseObject<Record<string, number>>(row.shares_json),
      ...(clean['ratios'] !== undefined ? { ratios: clean['ratios'] as Record<string, number> } : {}),
    };
    const shares = computeValidatedShares(input, participants, memberRows.map((item) => item.member_id), memberRows);
    clean['participants'] = participants;
    clean['shares'] = shares;
    clean['split_mode'] = splitMode;
    clean['amount'] = amount;
    clean['fx_rate'] = input.fx_rate ?? null;
    clean['amount_cny'] = computeAmountCny(amount, input.fx_rate ?? null);
    delete clean['ratios'];
  }

  const changed = await deps.expenses.update(planId, expenseId, clean, revision);
  if (!changed) {
    const latest = await deps.expenses.findByPlanAndId(planId, expenseId);
    throw AppError.conflict(
      { reason: 'revision_mismatch', expected_revision: revision, server_revision: latest?.revision ?? null },
      '账单已被他人修改，请合并后再提交',
    );
  }
  const updated = await deps.expenses.findByPlanAndId(planId, expenseId);
  if (!updated) throw AppError.notFound('账单不存在');
  return toExpenseView(updated);
}

/**
 * 删除账单（软删除）。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param role 当前角色。
 * @param memberId 当前成员 id。
 * @param expenseId 账单 id。
 */
export async function deleteExpense(
  deps: ExpenseServiceDeps,
  planId: string,
  role: PlanRole,
  memberId: string,
  expenseId: string,
): Promise<void> {
  if (!hasCapability(role, 'expense:delete')) {
    throw AppError.forbidden({ capability: 'expense:delete', actual_role: role }, '当前角色不可删除账单');
  }
  const row = await deps.expenses.findByPlanAndId(planId, expenseId);
  if (!row) return; // 幂等
  if (role === 'participant' && row.payer_id !== memberId) {
    throw AppError.forbidden({ capability: 'expense:delete', reason: 'not_own_expense' }, '只能删除自己付款的账单');
  }
  await deps.expenses.softDelete(planId, expenseId);
}

/**
 * 恢复账单。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param role 当前角色。
 * @param memberId 当前成员 id。
 * @param expenseId 账单 id。
 */
export async function restoreExpense(
  deps: ExpenseServiceDeps,
  planId: string,
  role: PlanRole,
  memberId: string,
  expenseId: string,
): Promise<ExpenseView> {
  if (!hasCapability(role, 'expense:delete')) {
    throw AppError.forbidden({ capability: 'expense:delete', actual_role: role }, '当前角色不可恢复账单');
  }
  const row = await deps.expenses.findByPlanAndId(planId, expenseId);
  if (!row) throw AppError.notFound('账单不存在');
  if (role === 'participant' && row.payer_id !== memberId) {
    throw AppError.forbidden({ capability: 'expense:delete', reason: 'not_own_expense' }, '只能恢复自己付款的账单');
  }
  await deps.expenses.restore(planId, expenseId);
  const updated = await deps.expenses.findByPlanAndId(planId, expenseId);
  if (!updated) throw AppError.notFound('账单不存在');
  return toExpenseView(updated);
}

/**
 * 汇总—— participant 只能 `group=day` 且仅自己的。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param role 当前角色。
 * @param memberId 当前成员 id。
 * @param group 汇总维度。
 */
export async function summarize(
  deps: ExpenseServiceDeps,
  planId: string,
  role: PlanRole,
  memberId: string,
  group: SummaryGroup,
): Promise<{ groups: SummaryGroupResult[]; team_total: number; member_count: number }> {
  if (role === 'participant' && group !== 'day') {
    throw AppError.forbidden(
      { capability: 'expense:team_summary', actual_role: role, reason: 'participant_day_only' },
      '参与者只能查看按天的个人汇总',
    );
  }

  const memberRows = await deps.members.listByPlan(planId);
  const memberCount = memberRows.length;
  const all = await deps.expenses.listAllByPlan(planId);
  const visible =
    role === 'participant'
      ? all.filter((row) => row.payer_id === memberId || safeParseArray<string>(row.participants_json).includes(memberId))
      : all;

  const teamTotal = visible
    .filter((row) => row.split_mode !== 'exclude_all')
    .reduce((acc, row) => acc + row.amount_cny, 0);

  const buckets = new Map<string, { total: number; count: number; label: string }>();
  for (const row of visible) {
    const { key, label } = groupKey(row, group);
    const bucket = buckets.get(key) ?? { total: 0, count: 0, label };
    bucket.total += row.amount_cny;
    bucket.count += 1;
    buckets.set(key, bucket);
  }

  const groups: SummaryGroupResult[] = [...buckets.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, bucket]) => ({
      key,
      label: bucket.label,
      total: bucket.total,
      count: bucket.count,
      per_capita: memberCount > 0 ? Math.round(bucket.total / memberCount) : 0,
      share_of_team: teamTotal > 0 ? Math.round((bucket.total / teamTotal) * 10000) / 100 : 0,
    }));

  return { groups, team_total: teamTotal, member_count: memberCount };
}

/**
 * 结算—— participant 只拿自己的余额，且响应里**不存在** `team_total`。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param role 当前角色。
 * @param memberId 当前成员 id。
 */
export async function getSettlement(
  deps: ExpenseServiceDeps,
  planId: string,
  role: PlanRole,
  memberId: string,
): Promise<SettlementView> {
  if (!hasCapability(role, 'settlement:view') && !hasCapability(role, 'settlement:self')) {
    throw AppError.forbidden({ capability: 'settlement:view', actual_role: role }, '当前角色不可查看结算');
  }
  const memberRows = await deps.members.listByPlan(planId);
  const all = await deps.expenses.listAllByPlan(planId);
  const { shares, payers, teamTotal } = aggregate(all, memberRows);

  const result = settle(shares, payers);
  const memberIds = Object.keys(result.net);
  const balances = memberIds
    .map((id) => ({ member_id: id, due: result.due[id] ?? 0, paid: result.paid[id] ?? 0, net: result.net[id] ?? 0 }))
    .sort((a, b) => a.member_id.localeCompare(b.member_id));

  const view: SettlementView = {
    balances: role === 'participant' ? balances.filter((item) => item.member_id === memberId) : balances,
    transfers: role === 'participant' ? [] : result.transfers,
    member_count: memberRows.length,
  };

  if (role !== 'participant') {
    view.team_total = teamTotal;
    view.team_per_capita = memberRows.length > 0 ? Math.round(teamTotal / memberRows.length) : 0;
    view.share_per_capita =
      memberRows.length > 0
        ? Math.round(Object.values(result.due).reduce((a, b) => a + b, 0) / memberRows.length)
        : 0;
  }
  return view;
}

/**
 * 我的账目。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param memberId 当前成员 id。
 */
export async function getMine(
  deps: ExpenseServiceDeps,
  planId: string,
  memberId: string,
): Promise<{
  balances: { member_id: string; due: number; paid: number; net: number };
  my_expenses: ExpenseView[];
  to_pay: number;
  to_receive: number;
}> {
  const memberRows = await deps.members.listByPlan(planId);
  const all = await deps.expenses.listAllByPlan(planId);
  const { shares, payers } = aggregate(all, memberRows);
  const result = settle(shares, payers);

  const myExpenses = all
    .filter((row) => row.payer_id === memberId)
    .map(toExpenseView);

  const due = result.due[memberId] ?? 0;
  const paid = result.paid[memberId] ?? 0;
  const net = result.net[memberId] ?? 0;

  return {
    balances: { member_id: memberId, due, paid, net },
    my_expenses: myExpenses,
    to_pay: net < 0 ? -net : 0,
    to_receive: net > 0 ? net : 0,
  };
}

/** 单成员结算余额摘要（移除成员前的未结清校验用）。 */
export interface MemberBalance {
  /** 成员 id。 */
  member_id: string;
  /** 应承担份额合计（分）。 */
  due: number;
  /** 已付款合计（分）。 */
  paid: number;
  /** 净额（分）：应收为正 / 应付为负。 */
  net: number;
  /** 应付金额（分）。 */
  to_pay: number;
  /** 应收金额（分）。 */
  to_receive: number;
}

/**
 * 复算单个成员的当前余额（复用本文件 `aggregate` 与共享包 `settle`，不另写算法）。
 *
 * @param deps 依赖（只需要账单与成员仓储）。
 * @param planId 计划 id。
 * @param memberId 目标成员 id。
 * @returns 余额摘要（`net` 应收为正 / 应付为负）。
 */
export async function getMemberBalance(
  deps: Pick<ExpenseServiceDeps, 'expenses' | 'members'>,
  planId: string,
  memberId: string,
): Promise<MemberBalance> {
  const memberRows = await deps.members.listByPlan(planId);
  const all = await deps.expenses.listAllByPlan(planId);
  const { shares, payers } = aggregate(all, memberRows);
  const result = settle(shares, payers);
  const due = result.due[memberId] ?? 0;
  const paid = result.paid[memberId] ?? 0;
  const net = result.net[memberId] ?? 0;
  return {
    member_id: memberId,
    due,
    paid,
    net,
    to_pay: net < 0 ? -net : 0,
    to_receive: net > 0 ? net : 0,
  };
}

/* ── 内部工具 ───────────────────────────────────────────────────────────── */

/** 校验日期为真实存在的 YYYY-MM-DD。 */
function isValidDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** 校验新建账单提交的参与者都属于当前有效成员。 */
function assertKnownParticipants(participants: string[] | undefined, activeIds: ReadonlySet<string>): void {
  for (const id of participants ?? []) {
    if (!activeIds.has(id)) {
      throw AppError.validation({ fields: { participants: '参与者必须是该计划的有效成员' } }, '参与者无效');
    }
  }
}

/** 计算并校验金额分摊，保证份额快照之和与账单金额一致。 */
function computeValidatedShares(
  input: CreateExpenseInput,
  participants: string[],
  order: string[],
  memberRows: MemberRow[],
): Record<string, number> {
  if (input.split_mode !== 'exclude_all' && participants.length === 0) {
    throw new AppError(400, 'SPLIT_NO_PARTICIPANTS', { fields: { participants: '至少需要一位参与者' } }, '至少需要一位参与者');
  }
  const shares = computeShares(input, participants, order, memberRows);
  const sum = Object.values(shares).reduce((acc, value) => acc + value, 0);
  if (input.split_mode !== 'exclude_all' && sum !== input.amount) {
    throw new AppError(
      400,
      'SPLIT_SUM_MISMATCH',
      { expected: input.amount, actual: sum },
      '份额总额与账单金额不符',
    );
  }
  return shares;
}

/** 按快照汇率计算人民币金额，并保证不超出安全整数范围。 */
function computeAmountCny(amount: number, fxRate: number | null): number {
  const value = fxRate ? Math.round(amount * fxRate) : amount;
  if (!Number.isSafeInteger(value)) {
    throw AppError.validation({ fields: { amount: '金额换算后超出可表示范围' } }, '金额过大');
  }
  return value;
}

/** 只允许更新账单的业务字段，并对类型做服务层校验（REST 与同步共用）。 */
function sanitizeExpensePatch(patch: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  const fail = (field: string, message: string): never => {
    throw AppError.validation({ fields: { [field]: message } }, message);
  };

  const occurredOn = patch['occurred_on'];
  if (occurredOn !== undefined) {
    if (typeof occurredOn !== 'string' || !isValidDate(occurredOn)) fail('occurred_on', '日期格式应为 YYYY-MM-DD');
    clean['occurred_on'] = occurredOn;
  }
  for (const key of ['category', 'payment_method', 'unit_basis', 'currency'] as const) {
    const value = patch[key];
    if (value !== undefined) {
      if (typeof value !== 'string' || value.length === 0) fail(key, '必须是字符串');
      // 旧客户端的「交通」等历史类别归一为统一费用类别。
      clean[key] = key === 'category' ? normalizeCostCategory(value) : value;
    }
  }
  const splitMode = patch['split_mode'];
  if (splitMode !== undefined) {
    if (!['equal', 'by_amount', 'by_ratio', 'exclude_all'].includes(String(splitMode))) {
      fail('split_mode', '不支持的分摊方式');
    }
    clean['split_mode'] = splitMode;
  }
  const payerId = patch['payer_id'];
  if (payerId !== undefined) {
    if (typeof payerId !== 'string' || payerId.length === 0) fail('payer_id', '必须指定付款人');
    clean['payer_id'] = payerId;
  }
  const amount = patch['amount'];
  if (amount !== undefined) {
    if (typeof amount !== 'number' || !Number.isSafeInteger(amount)) fail('amount', '金额必须是安全整数（单位：分）');
    clean['amount'] = amount;
  }
  const fxRate = patch['fx_rate'];
  if (fxRate !== undefined) {
    if (fxRate !== null && (typeof fxRate !== 'number' || !Number.isFinite(fxRate) || fxRate <= 0)) {
      fail('fx_rate', '汇率必须为正数');
    }
    clean['fx_rate'] = fxRate;
  }
  const unitPrice = patch['unit_price'];
  if (unitPrice !== undefined) {
    if (unitPrice !== null && (typeof unitPrice !== 'number' || !Number.isSafeInteger(unitPrice))) {
      fail('unit_price', '单价必须是整数分');
    }
    clean['unit_price'] = unitPrice;
  }
  const quantity = patch['quantity'];
  if (quantity !== undefined) {
    if (quantity !== null && (typeof quantity !== 'number' || !Number.isFinite(quantity))) {
      fail('quantity', '数量必须是数字');
    }
    clean['quantity'] = quantity;
  }
  if (patch['phase_auto'] !== undefined) {
    if (typeof patch['phase_auto'] !== 'boolean') fail('phase_auto', '必须是布尔值');
    clean['phase_auto'] = patch['phase_auto'];
  }
  for (const key of [
    'phase_id',
    'note',
    'related_expense_id',
    'budget_item_id',
    'node_key',
  ] as const) {
    const value = patch[key];
    if (value !== undefined) {
      if (value !== null && typeof value !== 'string') fail(key, '必须是字符串或 null');
      if (typeof value === 'string' && value.length > 200) fail(key, '内容过长');
      clean[key] = value;
    }
  }
  const participants = patch['participants'];
  if (participants !== undefined) {
    if (!Array.isArray(participants) || participants.some((id) => typeof id !== 'string')) {
      fail('participants', '参与者必须是成员 id 列表');
    }
    clean['participants'] = participants;
  }
  const shares = patch['shares'];
  if (shares !== undefined) {
    if (!isNumberRecord(shares)) fail('shares', '份额必须是成员 id 到金额的映射');
    clean['shares'] = shares;
  }
  const ratios = patch['ratios'];
  if (ratios !== undefined) {
    if (!isNumberRecord(ratios) || Object.values(ratios as Record<string, number>).some((value) => value <= 0)) {
      fail('ratios', '比例必须是正数');
    }
    clean['ratios'] = ratios;
  }
  return clean;
}

function isNumberRecord(value: unknown): value is Record<string, number> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.values(value as Record<string, unknown>).every((item) => typeof item === 'number' && Number.isFinite(item));
}

/**
 * 计算份额（复用共享包引擎）。
 *
 * 【错误码映射】共享包的分摊引擎在 `by_amount` 的「指定额之和 ≠ 总额」时
 * 抛 `SplitSumMismatchError`（领域错误，带 `expected` / `actual`）。
 * 那是**用户的输入矛盾**，不是服务端故障 —— 必须映射成 400 `SPLIT_SUM_MISMATCH`
 * （服务端错误码与 HTTP 映射），否则会变成 500，把「账单金额和分摊明细对不上」伪装成系统崩了。
 */
function computeShares(
  input: CreateExpenseInput,
  participants: string[],
  order: string[],
  memberRows: MemberRow[],
): Record<string, number> {
  const memberOrder = order.length > 0 ? order : memberRows.map((row) => row.member_id);
  try {
    switch (input.split_mode) {
      case 'equal': {
        const shares = splitEqual(input.amount, participants, memberOrder);
        return toShareRecord(shares);
      }
      case 'by_amount': {
        const amounts = input.shares ?? {};
        return toShareRecord(splitByAmount(input.amount, amounts, memberOrder));
      }
      case 'by_ratio': {
        const ratios = input.ratios ?? input.shares ?? {};
        return toShareRecord(splitByRatio(input.amount, ratios, memberOrder));
      }
      case 'exclude_all': {
        // 不分摊：全员 0 份额（该笔为个人私有支出）
        const allMembers = memberRows.map((row) => row.member_id);
        return toShareRecord(splitExcludeAll(input.amount, allMembers, allMembers, memberOrder));
      }
      default:
        throw AppError.validation({ fields: { split_mode: '不支持的分摊方式' } }, '不支持的分摊方式');
    }
  } catch (error) {
    if (error instanceof SplitSumMismatchError) {
      throw new AppError(
        400,
        'SPLIT_SUM_MISMATCH',
        { expected: error.expected, actual: error.actual },
        '份额总额与账单金额不符',
      );
    }
    throw error;
  }
}

/** 份额数组 → 记录。 */
function toShareRecord(shares: readonly Share[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const share of shares) out[share.member_id] = share.amount;
  return out;
}

/** 汇总分组键。 */
function groupKey(row: ExpenseRow, group: SummaryGroup): { key: string; label: string } {
  switch (group) {
    case 'day':
      return { key: row.occurred_on, label: row.occurred_on };
    case 'phase':
      return { key: row.phase_id ?? 'out_of_trip', label: row.phase_id ?? '行程外' };
    case 'category':
      return { key: row.category, label: row.category };
    case 'method':
      return { key: row.payment_method, label: row.payment_method };
    default:
      return { key: 'all', label: '全部' };
  }
}

/** 聚合份额与付款。 */
function aggregate(
  rows: ExpenseRow[],
  memberRows: MemberRow[],
): { shares: Share[]; payers: Record<string, number>; teamTotal: number } {
  const shares: Share[] = [];
  const payers: Record<string, number> = {};
  let teamTotal = 0;

  for (const row of rows) {
    const snapshot = safeParseObject<Record<string, number>>(row.shares_json);
    if (row.split_mode !== 'exclude_all') {
      for (const [memberId, amount] of Object.entries(snapshot)) {
        shares.push({ member_id: memberId, amount });
      }
      teamTotal += row.amount_cny;
    } else {
      // 个人私有支出：全员 0 份额快照（共享包的 settle 会据此把该人的「已付」清零）
      for (const member of memberRows) {
        shares.push({ member_id: member.member_id, amount: 0 });
      }
    }
    payers[row.payer_id] = (payers[row.payer_id] ?? 0) + row.amount_cny;
  }

  return { shares, payers, teamTotal };
}

/** 安全解析 JSON 数组。 */
function safeParseArray<T>(text: string | null | undefined): T[] {
  if (!text) return [];
  try {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

/** 安全解析 JSON 对象。 */
function safeParseObject<T>(text: string | null | undefined): T {
  if (!text) return {} as T;
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as T) : ({} as T);
  } catch {
    return {} as T;
  }
}
