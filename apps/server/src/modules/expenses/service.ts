/**
 * 记账域服务。
 *
 * 【角色裁剪在服务端做，不是前端隐藏】（服务端接口清单）：
 * - participant 请求账单列表时，只返回「本人付款或本人参与」的记录；他人付款只返回本人核账摘要；
 * - participant 请求汇总时，只能 `group=day` 且仅自己的；
 * - participant 请求结算时，只能拿到自己的余额，且响应里**不存在** `team_total`。
 *
 * 【分摊口径】一律复用 `@tripatlas/core` 的分摊引擎（余数确定性、Σ 份额 === 总额），
 * 服务端**不重新实现**一套分摊算法。
 */
import { validateExpenseBaseFields } from '@tripatlas/core';
import {
  computeExpenseAmountCny,
  computeExpenseShares,
  ExpenseRuleError,
  isValidExpenseDate,
  sanitizeExpensePatch as sanitizeExpensePatchRule,
} from '@tripatlas/core/expenses';
import { settleExpenses, type Expense } from '@tripatlas/core';

import type { Database } from '../../db/driver/types.js';
import { runCore } from '../../lib/coreErrors.js';
import { AppError } from '../../lib/errors.js';
import {
  runIdempotentWrite,
  writeReceiptResultMissingError,
  WRITE_RECEIPT_OPERATIONS,
} from '../../lib/writeReceipts.js';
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
  /** 账单分摊逐笔及整本均有效、守恒时才为 true。 */
  balanced: boolean;
  /** 正常读模型是否涵盖所有未删除账单。 */
  complete: boolean;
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

/** 本人付款或有「查看他人分摊明细」权限时，才可读完整账单及其票据。 */
export function canReadExpenseDetails(role: PlanRole, memberId: string, payerId: string | null): boolean {
  return payerId === memberId || hasCapability(role, 'expense:others_detail');
}

function toReadableExpenseView(row: ExpenseRow, role: PlanRole, memberId: string): ExpenseView {
  if (canReadExpenseDetails(role, memberId, row.payer_id)) return toExpenseView(row);
  const shares = safeParseObject<Record<string, number>>(row.shares_json);
  const share = Object.hasOwn(shares, memberId) ? (shares[memberId] ?? 0) : 0;
  // 保留现有客户端所需的字段形状；金额槽只承载已折算的本人份额，不是整笔金额。
  return {
    id: row.id,
    plan_id: row.plan_id,
    occurred_on: row.occurred_on,
    phase_id: row.phase_id,
    phase_auto: row.phase_auto === 1,
    category: row.category,
    payment_method: '未指定',
    payer_id: '',
    amount: share,
    amount_cny: share,
    currency: 'CNY',
    fx_rate: null,
    unit_basis: 'per_group',
    unit_price: null,
    quantity: null,
    split_mode: row.split_mode === 'exclude_all' ? 'exclude_all' : 'equal',
    participants: [memberId],
    shares: { [memberId]: share },
    note: null,
    receipts: [],
    related_expense_id: null,
    budget_item_id: null,
    node_key: null,
    revision: 0,
    deleted_at: null,
    created_at: '',
    updated_at: '',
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
  const restrictedMemberId = hasCapability(role, 'expense:others_detail') ? undefined : memberId;
  const rows = await deps.expenses.listByPlan(planId, filters, restrictedMemberId);
  return rows.map((row) => toReadableExpenseView(row, role, memberId));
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
 * @param role 当前角色。
 * @param memberId 当前成员 id。
 * @param input 入参。
 */
export async function createExpense(
  deps: ExpenseServiceDeps,
  planId: string,
  role: PlanRole,
  memberId: string,
  input: CreateExpenseInput,
): Promise<ExpenseView> {
  if (!Number.isSafeInteger(input.amount)) {
    throw AppError.validation({ fields: { amount: '金额必须是安全整数（单位：分）' } }, '金额必须是安全整数（单位：分）');
  }
  if (!isValidExpenseDate(input.occurred_on)) {
    throw AppError.validation({ fields: { occurred_on: '日期格式应为 YYYY-MM-DD' } }, '日期格式不正确');
  }
  const normalizedCurrency = (input.currency ?? 'CNY').toUpperCase();
  const fxRate = normalizedCurrency === 'CNY' ? null : (input.fx_rate ?? null);
  if (fxRate !== null && (typeof fxRate !== 'number' || !Number.isFinite(fxRate) || fxRate <= 0)) {
    throw AppError.validation({ fields: { fx_rate: '汇率必须为正数' } }, '汇率必须为正数');
  }
  runCore(() =>
    validateExpenseBaseFields({
      occurred_on: input.occurred_on,
      amount: input.amount,
      category: input.category,
      payment_method: input.payment_method,
      unit_basis: input.unit_basis,
      split_mode: input.split_mode,
      currency: normalizedCurrency,
    }),
  );
  const memberRows = await deps.members.listByPlan(planId);
  const activeIds = new Set(memberRows.map((row) => row.member_id));
  if (!activeIds.has(input.payer_id)) {
    throw AppError.validation({ fields: { payer_id: '付款人必须是该计划的有效成员' } }, '付款人无效');
  }
  assertKnownParticipants(input.participants, activeIds);
  const order = memberRows.map((row) => row.member_id);
  const actorUserId = memberRows.find((row) => row.member_id === memberId)?.user_id ?? null;
  const participants = (input.participants ?? []).filter((id) => activeIds.has(id));
  const amountCny = computeAmountCny(input.amount, fxRate);
  const shares = computeValidatedShares(input, participants, order, memberRows, amountCny);
  const id = newId('exp');
  const createdAt = nowIso();

  const writeExpense = async (): Promise<string> => {
    if (input.client_mutation_id && !actorUserId) {
      throw AppError.forbidden({ reason: 'not_a_member' }, '你不是该旅行的成员');
    }
    await deps.expenses.create({
      id,
      planId,
      occurredOn: input.occurred_on,
      phaseId: input.phase_id ?? null,
      phaseAuto: input.phase_auto ?? true,
      category: input.category,
      paymentMethod: input.payment_method,
      payerId: input.payer_id,
      amount: input.amount,
      amountCny,
      currency: normalizedCurrency,
      fxRate,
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
    return id;
  };

  let resultId = id;
  if (!input.client_mutation_id) {
    await writeExpense();
  } else {
    const outcome = await runIdempotentWrite(
      deps.db,
      {
        idempotencyKey: input.client_mutation_id,
        ownerId: actorUserId ?? '',
        planId,
        operation: WRITE_RECEIPT_OPERATIONS.expenseCreate,
      },
      writeExpense,
    );
    resultId = outcome.resultId;
  }

  const row = await deps.expenses.findByPlanAndId(planId, resultId);
  if (!row) {
    if (input.client_mutation_id) throw writeReceiptResultMissingError();
    throw AppError.notFound('账单创建失败');
  }
  // 幂等重放读的是当前账单；付款人可能已变更，不能沿用首次创建时的可见范围。
  return toReadableExpenseView(row, role, memberId);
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
  if (
    role === 'participant' &&
    clean['payer_id'] !== undefined &&
    String(clean['payer_id']) !== row.payer_id
  ) {
    throw AppError.forbidden(
      { capability: 'expense:update', reason: 'payer_id_immutable', field: 'payer_id' },
      '参与者不能修改账单付款人',
    );
  }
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
    const currency = String(clean['currency'] ?? row.currency ?? 'CNY').toUpperCase();
    const rawFxRate =
      clean['fx_rate'] !== undefined ? (clean['fx_rate'] as number | null) : (row.fx_rate ?? null);
    const fxRate = currency === 'CNY' ? null : rawFxRate;
    if (fxRate !== null && (typeof fxRate !== 'number' || !Number.isFinite(fxRate) || fxRate <= 0)) {
      throw AppError.validation({ fields: { fx_rate: '汇率必须为正数' } }, '汇率必须为正数');
    }
    const sharesFromExisting = clean['shares'] === undefined;
    const input: CreateExpenseInput = {
      occurred_on: String(clean['occurred_on'] ?? row.occurred_on),
      category: String(clean['category'] ?? row.category),
      payment_method: String(clean['payment_method'] ?? row.payment_method),
      payer_id: String(clean['payer_id'] ?? row.payer_id),
      amount,
      currency,
      fx_rate: fxRate,
      unit_basis: String(clean['unit_basis'] ?? row.unit_basis),
      split_mode: splitMode,
      participants,
      shares: sharesFromExisting
        ? safeParseObject<Record<string, number>>(row.shares_json)
        : (clean['shares'] as Record<string, number>),
      ...(clean['ratios'] !== undefined ? { ratios: clean['ratios'] as Record<string, number> } : {}),
    };
    const amountCny = computeAmountCny(amount, fxRate);
    const shares = computeValidatedShares(
      input,
      participants,
      memberRows.map((item) => item.member_id),
      memberRows,
      amountCny,
      sharesFromExisting,
    );
    clean['participants'] = participants;
    clean['shares'] = shares;
    clean['split_mode'] = splitMode;
    clean['amount'] = amount;
    clean['currency'] = currency;
    clean['fx_rate'] = fxRate;
    clean['amount_cny'] = amountCny;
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
  return toReadableExpenseView(updated, role, memberId);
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
  return toReadableExpenseView(updated, role, memberId);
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
    if (row.split_mode === 'exclude_all') continue;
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
  const { records: all, complete } = await deps.expenses.listSettlementByPlan(planId);
  const teamTotal = aggregateTeamTotal(all);
  const result = settleExpenses(all.map(toSettlementExpense));
  const memberIds = Object.keys(result.net);
  const balances = memberIds
    .map((id) => ({ member_id: id, due: result.due[id] ?? 0, paid: result.paid[id] ?? 0, net: result.net[id] ?? 0 }))
    .sort((a, b) => a.member_id.localeCompare(b.member_id));

  const view: SettlementView = {
    balances: role === 'participant' ? balances.filter((item) => item.member_id === memberId) : balances,
    transfers: role === 'participant' || !complete ? [] : result.transfers,
    balanced: result.balanced,
    complete,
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
  /** 无效时余额仅为诊断，不可视为已结清。 */
  balanced: boolean;
  complete: boolean;
  to_pay: number;
  to_receive: number;
}> {
  const { records: all, complete } = await deps.expenses.listSettlementByPlan(planId);
  const result = settleExpenses(all.map(toSettlementExpense));

  const myExpenses = all
    .filter((row) => row.payer_id === memberId)
    .map(toExpenseView);

  const due = result.due[memberId] ?? 0;
  const paid = result.paid[memberId] ?? 0;
  const net = result.net[memberId] ?? 0;

  return {
    balances: { member_id: memberId, due, paid, net },
    my_expenses: myExpenses,
    balanced: result.balanced,
    complete,
    to_pay: result.balanced && complete && net < 0 ? -net : 0,
    to_receive: result.balanced && complete && net > 0 ? net : 0,
  };
}

/** 单成员结算余额诊断；只有完整且对平时才提供应付、应收金额。 */
export type MemberBalance = {
  /** 成员 id。 */
  member_id: string;
  /** 应承担份额合计（分）。 */
  due: number;
  /** 已付款合计（分）。 */
  paid: number;
  /** 净额（分）：应收为正 / 应付为负。 */
  net: number;
} & (
  | { balanced: true; complete: true; to_pay: number; to_receive: number }
  | { balanced: false; complete: boolean }
  | { balanced: boolean; complete: false }
);

/**
 * 从同一份账本读取结果复算成员余额并判断完整性。
 *
 * @param deps 依赖（仅需账单仓储）。
 * @param planId 计划 id。
 * @param memberId 目标成员 id。
 * @returns 余额摘要（`net` 应收为正 / 应付为负）。
 */
export async function getMemberBalance(
  deps: Pick<ExpenseServiceDeps, 'expenses'>,
  planId: string,
  memberId: string,
): Promise<MemberBalance> {
  const { records: all, complete } = await deps.expenses.listSettlementByPlan(planId);
  const result = settleExpenses(all.map(toSettlementExpense));
  const net = result.net[memberId] ?? 0;
  const balance = {
    member_id: memberId,
    due: result.due[memberId] ?? 0,
    paid: result.paid[memberId] ?? 0,
    net,
  };
  if (!result.balanced) return { ...balance, balanced: false, complete };
  if (!complete) return { ...balance, balanced: true, complete: false };
  return {
    ...balance,
    balanced: true,
    complete: true,
    to_pay: net < 0 ? -net : 0,
    to_receive: net > 0 ? net : 0,
  };
}

/* ── 内部工具 ───────────────────────────────────────────────────────────── */

/** 把共享规则的领域错误映射为服务端 AppError（保持既有 HTTP 状态与错误码）。 */
function mapExpenseRuleError(error: unknown): never {
  if (error instanceof ExpenseRuleError) {
    if (error.code === 'SPLIT_NO_PARTICIPANTS' || error.code === 'SPLIT_SUM_MISMATCH') {
      throw new AppError(400, error.code, error.details, error.message);
    }
    throw AppError.validation(error.details, error.message);
  }
  throw error;
}

/** 校验新建账单提交的参与者都属于当前有效成员。 */
function assertKnownParticipants(participants: string[] | undefined, activeIds: ReadonlySet<string>): void {
  for (const id of participants ?? []) {
    if (!activeIds.has(id)) {
      throw AppError.validation({ fields: { participants: '参与者必须是该计划的有效成员' } }, '参与者无效');
    }
  }
}

/** 计算并校验金额分摊（规则实现位于 `@tripatlas/core/expenses`）。 */
function computeValidatedShares(
  input: CreateExpenseInput,
  participants: string[],
  order: string[],
  memberRows: MemberRow[],
  amountCny: number,
  sharesInCny = false,
): Record<string, number> {
  try {
    return computeExpenseShares(
      {
        ...input,
        amount_cny: amountCny,
        ...(sharesInCny && input.shares !== undefined ? { shares_in_cny: true } : {}),
      },
      participants,
      order,
      memberRows.map((row) => row.member_id),
    );
  } catch (error) {
    mapExpenseRuleError(error);
  }
}

/** 按快照汇率计算人民币金额（规则实现位于 `@tripatlas/core/expenses`）。 */
function computeAmountCny(amount: number, fxRate: number | null): number {
  try {
    return computeExpenseAmountCny(amount, fxRate);
  } catch (error) {
    mapExpenseRuleError(error);
  }
}

/** 净化账单更新补丁（规则实现位于 `@tripatlas/core/expenses`）。 */
function sanitizeExpensePatch(patch: Record<string, unknown>): Record<string, unknown> {
  try {
    return sanitizeExpensePatchRule(patch);
  } catch (error) {
    mapExpenseRuleError(error);
  }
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

/** 团队共同支出总额（个人支出不计入）。 */
function aggregateTeamTotal(rows: ExpenseRow[]): number {
  return rows
    .filter((row) => row.split_mode !== 'exclude_all')
    .reduce((total, row) => total + row.amount_cny, 0);
}

/** 将数据库行转换为核心逐笔结算所需的账单视图。 */
function toSettlementExpense(row: ExpenseRow): Expense {
  return {
    id: row.id,
    occurred_on: row.occurred_on,
    phase_auto: row.phase_auto === 1,
    category: row.category as Expense['category'],
    payment_method: row.payment_method as Expense['payment_method'],
    payer_id: row.payer_id,
    amount: row.amount,
    amount_cny: row.amount_cny,
    currency: row.currency,
    fx_rate: row.fx_rate ?? undefined,
    unit_basis: row.unit_basis as Expense['unit_basis'],
    unit_price: row.unit_price ?? undefined,
    quantity: row.quantity ?? undefined,
    split_mode: row.split_mode as Expense['split_mode'],
    participants: safeParseArray<string>(row.participants_json),
    shares: safeParseObject<Record<string, number>>(row.shares_json),
  };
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
