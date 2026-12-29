import {
  COST_CATEGORIES,
  PAYMENT_METHODS,
  SPLIT_MODES,
  UNIT_BASES,
} from '@tripatlas/core/constants';
import {
  computeExpenseAmountCny,
  computeExpenseShares,
  ExpenseRuleError,
} from '@tripatlas/core/expenses';
import { hasCapability } from '@tripatlas/core/permissions';
import {
  attributeExpensePhase,
  buildDateToDayResolver,
  projectExpensePhase,
  type PhaseAttribution,
} from '@tripatlas/core/phase';
import { settleExpenses, personalStats } from '@tripatlas/core/split';
import type {
  Expense,
  Member,
  PersonalStats,
  Settlement,
  SplitMode,
} from '@tripatlas/core/types';

import { sha256Hex } from '../contract/sha256.js';
import { AppError } from '../errors.js';
import type {
  ExpenseInput,
  ExpensePatch,
  ExpenseRecord,
  ExpenseWithPhase,
  MemberView,
  Phase,
  Plan,
  TripData,
} from '../domain/types.js';
import type { Clock, IdGenerator } from '../ports/clock.js';
import type { WorkspaceStore } from '../ports/workspace.js';
import type { ExpenseSettlementSnapshot } from '../contracts/services.js';
import {
  planOperatorCan,
  planOperatorCanActOnExpense,
  planOperatorCanSeeExpense,
  resolvePlanOperator,
  type OperatorBindingProvider,
  type PlanOperatorAccess,
  type PlanOperatorAction,
} from './operatorContext.js';
import { isValidDateString } from './validation.js';

const CATEGORIES: ReadonlySet<string> = new Set<string>(COST_CATEGORIES);
const PAYMENT_METHOD_SET: ReadonlySet<string> = new Set<string>(PAYMENT_METHODS);
const SPLIT_MODE_SET: ReadonlySet<string> = new Set<string>(SPLIT_MODES);
const UNIT_BASIS_SET: ReadonlySet<string> = new Set<string>(UNIT_BASES);

export interface ExpenseQuery {
  includeDeleted?: boolean;
}

export interface ExpenseSettlementView {
  settlement: Settlement;
  complete: boolean;
  /** 所有生效账单的金额总和，包含不参与团队结算的个人支出。 */
  total_cents: number;
  /** 生效共同支出的人民币分总和，不含 `exclude_all` 个人支出。 */
  settlement_total_cents: number;
  expense_count: number;
  personal: PersonalStats;
  members: MemberView[];
}

export interface ExpenseSummaryGroup {
  key: string;
  label: string;
  amount_cents: number;
  count: number;
}

export interface ExpenseSummaryView {
  total_cents: number;
  count: number;
  by_category: ExpenseSummaryGroup[];
  by_phase: ExpenseSummaryGroup[];
  by_method: ExpenseSummaryGroup[];
}

export interface ExpenseService {
  list(planId: string, query?: ExpenseQuery): Promise<ExpenseWithPhase[]>;
  get(planId: string, expenseId: string): Promise<ExpenseWithPhase>;
  create(planId: string, input: ExpenseInput, mutationId?: string): Promise<ExpenseWithPhase>;
  update(planId: string, expenseId: string, patch: ExpensePatch): Promise<ExpenseWithPhase>;
  delete(planId: string, expenseId: string): Promise<void>;
  restore(planId: string, expenseId: string): Promise<ExpenseWithPhase>;
  settlement(planId: string): Promise<ExpenseSettlementView>;
  settlementSnapshot(planId: string): Promise<ExpenseSettlementSnapshot>;
  summary(planId: string): Promise<ExpenseSummaryView>;
}

function mapSharedExpenseError(error: unknown): never {
  if (error instanceof ExpenseRuleError) {
    throw new AppError('VALIDATION', error.message, error.details);
  }
  throw error;
}

function normalizeShares(
  mode: SplitMode,
  amount: number,
  amountCny: number,
  participantsInput: readonly string[],
  sharesInput: Record<string, number> | undefined,
  ratiosInput: Record<string, number> | undefined,
  activeIds: ReadonlySet<string>,
  order: readonly string[],
  sharesInCny = false,
): { participants: string[]; shares: Record<string, number> } {
  const participants = [...new Set(participantsInput)].filter((id) => activeIds.has(id));
  for (const memberId of [...Object.keys(sharesInput ?? {}), ...Object.keys(ratiosInput ?? {})]) {
    if (!activeIds.has(memberId)) throw new AppError('VALIDATION', '分摊成员不是有效成员');
  }
  if (mode !== 'exclude_all' && participants.length === 0) {
    throw new AppError('VALIDATION', '报销需要至少一位参与人');
  }
  if (mode === 'by_amount' && !sharesInput) {
    throw new AppError('VALIDATION', '自定义分摊需要提供分摊金额');
  }
  if (mode === 'by_ratio' && !ratiosInput && !sharesInput) {
    throw new AppError('VALIDATION', '按比例分摊需要提供比例或分摊金额');
  }
  try {
    const shares = computeExpenseShares(
      {
        amount,
        amount_cny: amountCny,
        split_mode: mode,
        ...(sharesInput ? { shares: sharesInput } : {}),
        ...(sharesInput && sharesInCny ? { shares_in_cny: true } : {}),
        ...(ratiosInput ? { ratios: ratiosInput } : {}),
      },
      participants,
      order,
      order,
    );
    return { participants: mode === 'exclude_all' ? [] : participants, shares };
  } catch (error) {
    mapSharedExpenseError(error);
  }
}

function computeAmountCny(amount: number, fxRate: number | null): number {
  try {
    return computeExpenseAmountCny(amount, fxRate);
  } catch (error) {
    mapSharedExpenseError(error);
  }
}

function calculatePhase(
  active: { data: TripData; phases: Phase[] } | null,
  occurredOn: string,
  phaseId: string | null | undefined,
  phaseAuto: boolean,
  baseExpense: Expense,
): PhaseAttribution {
  if (!phaseAuto) {
    return phaseId
      ? { phase_id: phaseId, phase_auto: false, is_cross_phase_day: false }
      : { phase_auto: false, is_cross_phase_day: false };
  }
  if (!active) {
    return { phase_auto: true, is_cross_phase_day: false, out_of_trip: true };
  }
  const dateToDayNo = buildDateToDayResolver(active.data.days);
  return attributeExpensePhase(
    { ...baseExpense, occurred_on: occurredOn, phase_id: undefined, phase_auto: true },
    active.phases,
    { dateToDayNo },
  );
}

export function validateExpenseBaseFields(fields: { occurred_on: string; amount: number; category: string; payment_method: string; unit_basis: string; split_mode: string; currency: string }): void {
  if (!isValidDateString(fields.occurred_on)) throw new AppError('VALIDATION', '消费日期格式应为 YYYY-MM-DD');
  if (!Number.isSafeInteger(fields.amount) || fields.amount < 0) {
    throw new AppError('VALIDATION', '金额必须为非负整数（分）');
  }
  if (!CATEGORIES.has(fields.category)) throw new AppError('VALIDATION', '消费分类不合法');
  if (!PAYMENT_METHOD_SET.has(fields.payment_method)) throw new AppError('VALIDATION', '支付方式不合法');
  if (!UNIT_BASIS_SET.has(fields.unit_basis)) throw new AppError('VALIDATION', '计价口径不合法');
  if (!SPLIT_MODE_SET.has(fields.split_mode)) throw new AppError('VALIDATION', '分摊方式不合法');
  if (!/^[A-Z]{3}$/.test(fields.currency)) throw new AppError('VALIDATION', '货币代码应为三位大写字母');
}

function toRecordView(record: ExpenseRecord, attribution?: PhaseAttribution): ExpenseWithPhase {
  if (!attribution) return { ...record };
  const projection = projectExpensePhase(record, attribution);
  const view: ExpenseWithPhase = { ...record, ...projection };
  if (!projection.phase_id) delete view.phase_id;
  return view;
}

export function createExpenseService(deps: {
  store: WorkspaceStore;
  clock: Clock;
  ids: IdGenerator;
  operatorBinding?: OperatorBindingProvider;
}): ExpenseService {
  const { store, clock, ids } = deps;

  async function requireAccess(
    planId: string,
    action?: PlanOperatorAction,
    source: WorkspaceStore = store,
  ): Promise<{ plan: Plan; access: PlanOperatorAccess; members: MemberView[] }> {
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
    return { plan, access, members };
  }

  function requireExpenseOwnership(
    access: PlanOperatorAccess,
    action: 'expense:update' | 'expense:delete',
    record: ExpenseRecord,
    message: string,
  ): void {
    if (!planOperatorCanActOnExpense(access, action, record.payer_id)) {
      throw new AppError('FORBIDDEN', message, {
        reason: 'not_own_expense',
        action,
        capability: action,
        role: access.role,
        memberId: access.memberId,
        bindingState: access.bindingState,
        readOnly: access.readOnly,
      });
    }
  }

  async function loadContext(planId: string, planMembers: MemberView[], source: WorkspaceStore) {
    const members = planMembers
      .filter((member) => member.status === 'active')
      .sort((a, b) => a.seq - b.seq);
    const activeTrip = await loadActiveTrip(planId, source);
    return {
      activeIds: new Set(members.map((member) => member.id)),
      order: members.map((member) => member.id),
      activeTrip,
    };
  }

  async function loadActiveTrip(planId: string, source: WorkspaceStore): Promise<{ data: TripData; phases: Phase[] } | null> {
    const active = await source.itinerary.findActive(planId);
    return active ? { data: active.data, phases: active.phases } : null;
  }

  function decorate(record: ExpenseRecord, activeTrip: { data: TripData; phases: Phase[] } | null): ExpenseWithPhase {
    const attribution = calculatePhase(activeTrip, record.occurred_on, record.phase_id, record.phase_auto, record);
    return toRecordView(record, attribution);
  }

  async function requireRecord(planId: string, expenseId: string): Promise<ExpenseRecord> {
    const record = await store.expenses.findById(planId, expenseId);
    if (!record) throw new AppError('NOT_FOUND', '账单不存在');
    return record;
  }

  function buildExpenseBase(record: Pick<ExpenseRecord, 'id' | 'occurred_on' | 'phase_auto' | 'category' | 'payment_method' | 'payer_id' | 'amount' | 'amount_cny' | 'currency' | 'unit_basis' | 'split_mode' | 'participants' | 'shares' | 'receipts'> & {
    phase_id?: string | null;
    fx_rate?: number | null;
    unit_price?: number | null;
    quantity?: number | null;
    note?: string | null;
    related_expense_id?: string | null;
    budget_item_id?: string | null;
    node_key?: string | null;
  }): Expense {
    const expense: Expense = {
      id: record.id,
      occurred_on: record.occurred_on,
      phase_auto: record.phase_auto,
      ...(record.phase_id ? { phase_id: record.phase_id } : {}),
      category: record.category,
      payment_method: record.payment_method,
      payer_id: record.payer_id,
      amount: record.amount,
      amount_cny: record.amount_cny,
      currency: record.currency,
      unit_basis: record.unit_basis,
      split_mode: record.split_mode,
      participants: record.participants,
      shares: record.shares,
      receipts: record.receipts,
    };
    if (record.fx_rate !== null && record.fx_rate !== undefined) expense.fx_rate = record.fx_rate;
    if (record.unit_price !== null && record.unit_price !== undefined) expense.unit_price = record.unit_price;
    if (record.quantity !== null && record.quantity !== undefined) expense.quantity = record.quantity;
    if (record.note) expense.note = record.note;
    if (record.related_expense_id) expense.related_expense_id = record.related_expense_id;
    if (record.budget_item_id !== undefined && record.budget_item_id !== null) expense.budget_item_id = record.budget_item_id;
    if (record.node_key !== undefined && record.node_key !== null) expense.node_key = record.node_key;
    return expense;
  }

  async function loadSettlementContext(planId: string, teamOnly = false) {
    const { access, members: accessibleMembers } = await requireAccess(planId);
    const members = [...accessibleMembers].sort((a, b) => a.seq - b.seq);
    const role = access.role;
    const allowed = role !== null && (teamOnly
      ? hasCapability(role, 'settlement:view')
      : hasCapability(role, 'settlement:view') || hasCapability(role, 'settlement:self'));
    if (!allowed) {
      throw new AppError('FORBIDDEN', teamOnly ? '当前角色不可查看全局结算' : '当前角色不可查看结算', {
        capability: 'settlement:view',
        actual_role: role,
      });
    }
    const { records: settlementRecords, complete } = await store.expenses.listSettlementByPlan(planId);
    const records = settlementRecords.map(buildExpenseBase);
    const settlement = settleExpenses(records);
    return {
      access,
      members,
      records,
      complete,
      settlement: complete ? settlement : { ...settlement, transfers: [] },
    };
  }

  return {
    async list(planId: string, query?: ExpenseQuery): Promise<ExpenseWithPhase[]> {
      const { access } = await requireAccess(planId);
      const records = (await store.expenses.listByPlan(planId, query?.includeDeleted === true))
        .filter((record) => planOperatorCanSeeExpense(access, record));
      const activeTrip = (await store.itinerary.findActive(planId)) ?? null;
      const context = activeTrip ? { data: activeTrip.data, phases: activeTrip.phases } : null;
      return records
        .sort((a, b) => b.occurred_on.localeCompare(a.occurred_on) || b.createdAt.localeCompare(a.createdAt))
        .map((record) => decorate(record, context));
    },

    async get(planId: string, expenseId: string): Promise<ExpenseWithPhase> {
      await requireAccess(planId);
      const record = await requireRecord(planId, expenseId);
      const activeTrip = (await store.itinerary.findActive(planId)) ?? null;
      return decorate(record, activeTrip ? { data: activeTrip.data, phases: activeTrip.phases } : null);
    },

    async create(planId: string, input: ExpenseInput, mutationId?: string): Promise<ExpenseWithPhase> {
      const key = mutationId?.trim();
      // 账单主键随本地写入一同提交；重试不依赖进程内的缓存。
      const retryId = key ? `exp-mutation-${sha256Hex(JSON.stringify([planId, key]))}` : undefined;
      return store.transaction(async (tx) => {
        const { plan, access, members } = await requireAccess(planId, 'expense:create', tx);
        if (plan.deleted_at) throw new AppError('CONFLICT', '已删除的计划不能记账，请先恢复');
        const existing = retryId ? await tx.expenses.findById(planId, retryId) : undefined;
        if (existing) {
          if (!planOperatorCanSeeExpense(access, existing)) throw new AppError('FORBIDDEN', '不可读取该账单');
          if (existing.deletedAt) throw new AppError('CONFLICT', '已删除的账单不能重新记账，请先恢复');
          return decorate(existing, await loadActiveTrip(planId, tx));
        }
        const ctx = await loadContext(planId, members, tx);
        const currency = (input.currency ?? 'CNY').toUpperCase();
        const fxRate = currency === 'CNY' ? null : (input.fx_rate ?? null);
        if (fxRate !== null && (typeof fxRate !== 'number' || !Number.isFinite(fxRate) || fxRate <= 0)) {
          throw new AppError('VALIDATION', '汇率必须为正数');
        }
        const category = input.category;
        validateExpenseBaseFields({
          occurred_on: input.occurred_on,
          amount: input.amount,
          category,
          payment_method: input.payment_method,
          unit_basis: input.unit_basis,
          split_mode: input.split_mode,
          currency,
        });
        if (!ctx.activeIds.has(input.payer_id)) throw new AppError('VALIDATION', '付款人必须是该计划的有效成员');
        const amountCny = computeAmountCny(input.amount, fxRate);
        const { participants, shares } = normalizeShares(
          input.split_mode,
          input.amount,
          amountCny,
          input.participants ?? [],
          input.shares,
          input.ratios,
          ctx.activeIds,
          ctx.order,
        );
        const now = clock.nowIso();
        const base: Expense = {
          id: retryId ?? ids.newId(),
          occurred_on: input.occurred_on,
          phase_auto: input.phase_auto ?? true,
          category,
          payment_method: input.payment_method,
          payer_id: input.payer_id,
          amount: input.amount,
          amount_cny: amountCny,
          currency,
          ...(fxRate !== null ? { fx_rate: fxRate } : {}),
          unit_basis: input.unit_basis,
          ...(typeof input.unit_price === 'number' ? { unit_price: input.unit_price } : {}),
          ...(typeof input.quantity === 'number' ? { quantity: input.quantity } : {}),
          split_mode: input.split_mode,
          participants,
          shares,
          ...(input.note?.trim() ? { note: input.note.trim() } : {}),
          receipts: [],
          ...(input.related_expense_id ? { related_expense_id: input.related_expense_id } : {}),
          ...(input.budget_item_id ? { budget_item_id: input.budget_item_id } : {}),
          ...(input.node_key ? { node_key: input.node_key } : {}),
        };
        const phase = calculatePhase(
          ctx.activeTrip,
          input.occurred_on,
          input.phase_id,
          input.phase_auto ?? true,
          base,
        );
        const phaseProjection = projectExpensePhase(
          { phase_auto: input.phase_auto ?? true, phase_id: input.phase_id ?? undefined },
          phase,
        );
        const record: ExpenseRecord = {
          ...base,
          ...(phaseProjection.phase_id ? { phase_id: phaseProjection.phase_id } : {}),
          phase_auto: phaseProjection.phase_auto,
          planId,
          createdAt: now,
          updatedAt: now,
          revision: 0,
        };
        await tx.expenses.insert(record);
        await tx.plans.update({ ...plan, updated_at: now, revision: plan.revision + 1 });
        return toRecordView(record, phase);
      });
    },

    async update(planId: string, expenseId: string, patch: ExpensePatch): Promise<ExpenseWithPhase> {
      const { plan, access, members } = await requireAccess(planId, 'expense:update');
      if (plan.deleted_at) throw new AppError('CONFLICT', '已删除的计划不能编辑账单，请先恢复');
      const existing = await requireRecord(planId, expenseId);
      requireExpenseOwnership(access, 'expense:update', existing, '只能编辑自己付款的账单');
      if (existing.deletedAt) throw new AppError('CONFLICT', '已删除的账单不能编辑，请先恢复');
      const ctx = await loadContext(planId, members, store);
      const currency = (patch.currency ?? existing.currency ?? 'CNY').toUpperCase();
      const occurredOn = patch.occurred_on ?? existing.occurred_on;
      const amount = patch.amount ?? existing.amount;
      const category = patch.category ?? existing.category;
      const paymentMethod = patch.payment_method ?? existing.payment_method;
      const unitBasis = patch.unit_basis ?? existing.unit_basis;
      const splitMode = patch.split_mode ?? existing.split_mode;
      const payerId = patch.payer_id ?? existing.payer_id;
      validateExpenseBaseFields({
        occurred_on: occurredOn,
        amount,
        category,
        payment_method: paymentMethod,
        unit_basis: unitBasis,
        split_mode: splitMode,
        currency,
      });
      if (!ctx.activeIds.has(payerId)) throw new AppError('VALIDATION', '付款人必须是该计划的有效成员');
      const fxRate =
        currency === 'CNY'
          ? null
          : patch.fx_rate !== undefined
            ? patch.fx_rate
            : existing.currency === currency
              ? (existing.fx_rate ?? null)
              : null;
      if (fxRate !== null && (typeof fxRate !== 'number' || !Number.isFinite(fxRate) || fxRate <= 0)) {
        throw new AppError('VALIDATION', '汇率必须为正数');
      }
      const participantsInput = patch.participants ?? existing.participants;
      const sharesFromExisting =
        patch.shares === undefined &&
        patch.amount === undefined &&
        patch.participants === undefined &&
        patch.split_mode === undefined &&
        patch.ratios === undefined;
      const sharesInput = patch.shares ?? (sharesFromExisting ? existing.shares : undefined);
      const amountCny = computeAmountCny(amount, fxRate);
      const { participants, shares } = normalizeShares(
        splitMode,
        amount,
        amountCny,
        participantsInput,
        sharesInput,
        patch.ratios,
        ctx.activeIds,
        ctx.order,
        sharesFromExisting,
      );
      const base: Expense = {
        ...buildExpenseBase({
          ...existing,
          occurred_on: occurredOn,
          category,
          payment_method: paymentMethod,
          payer_id: payerId,
          amount,
          amount_cny: amountCny,
          currency,
          fx_rate: fxRate,
          unit_basis: unitBasis,
          unit_price: patch.unit_price !== undefined ? patch.unit_price : existing.unit_price,
          quantity: patch.quantity !== undefined ? patch.quantity : existing.quantity,
          split_mode: splitMode,
          participants,
          shares,
          note: patch.note !== undefined ? patch.note : existing.note,
          related_expense_id: patch.related_expense_id !== undefined ? patch.related_expense_id : existing.related_expense_id,
          budget_item_id: patch.budget_item_id !== undefined ? patch.budget_item_id : existing.budget_item_id,
          node_key: patch.node_key !== undefined ? patch.node_key : existing.node_key,
        }),
      };
      const phaseAuto = patch.phase_auto ?? existing.phase_auto;
      const phaseIdInput = patch.phase_id !== undefined ? patch.phase_id : existing.phase_id;
      const phase = calculatePhase(ctx.activeTrip, occurredOn, phaseIdInput, phaseAuto, base);
      const phaseProjection = projectExpensePhase(
        { phase_auto: phaseAuto, phase_id: phaseIdInput ?? undefined },
        phase,
      );
      const updated: ExpenseRecord = {
        ...existing,
        ...base,
        ...(phaseProjection.phase_id ? { phase_id: phaseProjection.phase_id } : {}),
        phase_auto: phaseProjection.phase_auto,
        updatedAt: clock.nowIso(),
        revision: existing.revision + 1,
      };
      if (!phaseProjection.phase_id) delete updated.phase_id;
      if (patch.note !== undefined && !patch.note) delete updated.note;
      if (fxRate === null) delete updated.fx_rate;
      if (patch.unit_price === null) delete updated.unit_price;
      if (patch.quantity === null) delete updated.quantity;
      if (patch.related_expense_id !== undefined && !patch.related_expense_id) delete updated.related_expense_id;
      if (patch.budget_item_id !== undefined && !patch.budget_item_id) delete updated.budget_item_id;
      if (patch.node_key !== undefined && !patch.node_key) delete updated.node_key;
      await store.transaction(async (tx) => {
        await tx.expenses.update(updated);
        const current = await tx.plans.findById(planId);
        if (current) await tx.plans.update({ ...current, updated_at: updated.updatedAt, revision: current.revision + 1 });
      });
      return toRecordView(updated, phase);
    },

    async delete(planId: string, expenseId: string): Promise<void> {
      const { plan, access } = await requireAccess(planId, 'expense:delete');
      if (plan.deleted_at) throw new AppError('CONFLICT', '已删除的计划不能删除账单，请先恢复');
      const existing = await requireRecord(planId, expenseId);
      requireExpenseOwnership(access, 'expense:delete', existing, '只能删除自己付款的账单');
      if (existing.deletedAt) return;
      const now = clock.nowIso();
      await store.transaction(async (tx) => {
        await tx.expenses.update({ ...existing, deletedAt: now, updatedAt: now, revision: existing.revision + 1 });
        const current = await tx.plans.findById(planId);
        if (current) await tx.plans.update({ ...current, updated_at: now, revision: current.revision + 1 });
      });
    },

    async restore(planId: string, expenseId: string): Promise<ExpenseWithPhase> {
      const { plan, access } = await requireAccess(planId, 'expense:delete');
      if (plan.deleted_at) throw new AppError('CONFLICT', '已删除的计划不能恢复账单，请先恢复');
      const existing = await requireRecord(planId, expenseId);
      requireExpenseOwnership(access, 'expense:delete', existing, '只能恢复自己付款的账单');
      if (!existing.deletedAt) {
        const activeTrip = (await store.itinerary.findActive(planId)) ?? null;
        return decorate(existing, activeTrip ? { data: activeTrip.data, phases: activeTrip.phases } : null);
      }
      const now = clock.nowIso();
      const restored: ExpenseRecord = { ...existing, updatedAt: now, revision: existing.revision + 1 };
      delete restored.deletedAt;
      await store.transaction(async (tx) => {
        await tx.expenses.update(restored);
        const current = await tx.plans.findById(planId);
        if (current) await tx.plans.update({ ...current, updated_at: now, revision: current.revision + 1 });
      });
      const activeTrip = (await store.itinerary.findActive(planId)) ?? null;
      return decorate(restored, activeTrip ? { data: activeTrip.data, phases: activeTrip.phases } : null);
    },

    async settlement(planId: string): Promise<ExpenseSettlementView> {
      const { members, records, settlement, complete } = await loadSettlementContext(planId, true);
      const sharedMembers: Member[] = members
        .filter((member) => member.status === 'active')
        .map((member) => ({
          id: member.id,
          user_id: member.userId ?? '',
          plan_id: planId,
          display_name: member.displayName,
          role: member.role,
          contact: member.contactType,
          joined_at: member.joinedAt,
          status: 'active',
        }));
      return {
        settlement,
        complete,
        // 全账本总额含个人支出；共同支出金额单独统计。
        total_cents: records.reduce((sum, expense) => sum + (expense.amount_cny ?? expense.amount), 0),
        settlement_total_cents: records
          .filter((expense) => expense.split_mode !== 'exclude_all')
          .reduce((sum, expense) => sum + (expense.amount_cny ?? expense.amount), 0),
        expense_count: records.length,
        personal: personalStats(records, sharedMembers),
        members,
      };
    },

    async settlementSnapshot(planId: string): Promise<ExpenseSettlementSnapshot> {
      const { access, members, settlement, complete } = await loadSettlementContext(planId);
      const activeMembers = members.filter((member) => member.status === 'active');
      const visibleMembers = access.role === 'participant'
        ? activeMembers.filter((member) => member.id === access.memberId)
        : [
            ...activeMembers,
            ...Object.keys(settlement.net)
              .filter((memberId) => !activeMembers.some((member) => member.id === memberId))
              .sort()
              .map((id) => ({ id })),
          ];
      return {
        balances: visibleMembers.map((member) => ({
          member_id: member.id,
          due: settlement.due[member.id] ?? 0,
          paid: settlement.paid[member.id] ?? 0,
          net: settlement.net[member.id] ?? 0,
        })),
        transfers: access.role === 'participant' ? [] : settlement.transfers,
        balanced: settlement.balanced,
        complete,
      };
    },

    async summary(planId: string): Promise<ExpenseSummaryView> {
      await requireAccess(planId);
      const records = await store.expenses.listByPlan(planId, false);
      const activeTrip = (await store.itinerary.findActive(planId)) ?? null;
      const phases = activeTrip?.phases ?? [];
      const group = (map: Map<string, ExpenseSummaryGroup>, key: string, label: string, cents: number) => {
        const current = map.get(key);
        if (current) {
          current.amount_cents += cents;
          current.count += 1;
        } else {
          map.set(key, { key, label, amount_cents: cents, count: 1 });
        }
      };
      const byCategory = new Map<string, ExpenseSummaryGroup>();
      const byPhase = new Map<string, ExpenseSummaryGroup>();
      const byMethod = new Map<string, ExpenseSummaryGroup>();
      for (const record of records) {
        const cents = record.amount_cny ?? record.amount;
        group(byCategory, record.category, record.category, cents);
        group(byMethod, record.payment_method, record.payment_method, cents);
        const phaseId = record.phase_id ?? 'none';
        const label = phases.find((phase) => phase.id === phaseId)?.name ?? '未归属阶段';
        group(byPhase, phaseId, label, cents);
      }
      return {
        total_cents: records.reduce((sum, record) => sum + (record.amount_cny ?? record.amount), 0),
        count: records.length,
        by_category: [...byCategory.values()].sort((a, b) => b.amount_cents - a.amount_cents),
        by_phase: [...byPhase.values()].sort((a, b) => b.amount_cents - a.amount_cents),
        by_method: [...byMethod.values()].sort((a, b) => b.amount_cents - a.amount_cents),
      };
    },
  };
}
