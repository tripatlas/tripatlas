import { z } from 'zod';
import { validateExpenseBaseFields } from '@tripatlas/core';
import { computeExpenseAmountCny, computeExpenseShares } from '@tripatlas/core/expenses';
import {
  EXPENSE_CATEGORIES,
  PAYMENT_METHODS,
  SPLIT_MODES,
  UNIT_BASES,
  expenseRegisterPath,
  getProjectedRegister,
  memberRegisterPath,
  type ExpenseRevisionValue,
  type PlanProjection,
} from '@tripatlas/sync';

import { runCore } from '../../lib/coreErrors.js';
import { AppError } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import type { BoundCommandContext, BoundCommandOutput } from './commandRunner.js';

const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日期格式应为 YYYY-MM-DD');
const safeIntSchema = z
  .number()
  .int()
  .refine((value) => Number.isSafeInteger(value), '必须是安全整数');

export const expenseCreatePayloadSchema = z
  .object({
    occurred_on: dateSchema,
    phase_id: z.string().min(1).max(120).nullable().optional(),
    phase_auto: z.boolean().optional(),
    category: z.enum(EXPENSE_CATEGORIES),
    payment_method: z.enum(PAYMENT_METHODS),
    payer_id: z.string().min(1).max(120),
    amount: safeIntSchema,
    amount_cny: safeIntSchema.optional(),
    currency: z.string().trim().min(1).max(8).optional(),
    fx_rate: z.number().positive().nullable().optional(),
    unit_basis: z.enum(UNIT_BASES),
    unit_price: safeIntSchema.nullable().optional(),
    quantity: z.number().nonnegative().nullable().optional(),
    split_mode: z.enum(SPLIT_MODES),
    participants: z.array(z.string().min(1).max(120)).max(300).optional(),
    shares: z.record(z.string(), safeIntSchema).optional(),
    ratios: z.record(z.string(), z.number().positive()).optional(),
    note: z.string().max(2000).nullable().optional(),
    attachment_ids: z.array(z.string().min(1).max(120)).max(100).optional(),
    related_expense_id: z.string().min(1).max(120).nullable().optional(),
    budget_item_id: z.string().trim().min(1).max(120).nullable().optional(),
    node_key: z.string().trim().min(1).max(200).nullable().optional(),
  })
  .strict();

export const expenseUpdatePayloadSchema = z
  .object({
    expense_id: z.string().min(1).max(120),
    occurred_on: dateSchema.optional(),
    phase_id: z.string().min(1).max(120).nullable().optional(),
    phase_auto: z.boolean().optional(),
    category: z.enum(EXPENSE_CATEGORIES).optional(),
    payment_method: z.enum(PAYMENT_METHODS).optional(),
    payer_id: z.string().min(1).max(120).optional(),
    amount: safeIntSchema.optional(),
    amount_cny: safeIntSchema.optional(),
    currency: z.string().trim().min(1).max(8).optional(),
    fx_rate: z.number().positive().nullable().optional(),
    unit_basis: z.enum(UNIT_BASES).optional(),
    unit_price: safeIntSchema.nullable().optional(),
    quantity: z.number().nonnegative().nullable().optional(),
    split_mode: z.enum(SPLIT_MODES).optional(),
    participants: z.array(z.string().min(1).max(120)).max(300).optional(),
    shares: z.record(z.string(), safeIntSchema).optional(),
    ratios: z.record(z.string(), z.number().positive()).optional(),
    note: z.string().max(2000).nullable().optional(),
    attachment_ids: z.array(z.string().min(1).max(120)).max(100).optional(),
    related_expense_id: z.string().min(1).max(120).nullable().optional(),
    budget_item_id: z.string().trim().min(1).max(120).nullable().optional(),
    node_key: z.string().trim().min(1).max(200).nullable().optional(),
  })
  .strict();

export const expenseRefPayloadSchema = z.object({ expense_id: z.string().min(1).max(120) }).strict();

function resolvedValue(projection: PlanProjection, registerPath: string): unknown {
  const projected = getProjectedRegister(projection, registerPath);
  return projected.status === 'resolved' ? projected.value : undefined;
}

function numberToDecimalString(value: number): string {
  if (Number.isInteger(value)) return String(value);
  const plain = String(value);
  if (!/[eE]/.test(plain)) return plain;
  const fixed = value.toFixed(12).replace(/0+$/, '').replace(/\.$/, '');
  return fixed;
}

function trimmedOrNull(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function planActiveMemberIds(projection: PlanProjection): string[] {
  const ids = new Set<string>();
  for (const [path, register] of Object.entries(projection.registers)) {
    const match = /^member\/(.+)\/(role|profile)$/.exec(path);
    if (!match) continue;
    if (register.status !== 'resolved') continue;
    ids.add(match[1] ?? '');
  }
  const lifecycleLeft = (id: string): boolean => {
    const lifecycle = resolvedValue(projection, memberRegisterPath(id, 'lifecycle')) as
      | { status?: string }
      | undefined;
    return lifecycle?.status === 'left';
  };
  return [...ids].filter((id) => id.length > 0 && !lifecycleLeft(id)).sort();
}

function activeMembersSorted(projection: PlanProjection): string[] {
  const ids = planActiveMemberIds(projection);
  return ids.sort((a, b) => {
    const pa = resolvedValue(projection, memberRegisterPath(a, 'profile')) as
      | { seq?: number }
      | undefined;
    const pb = resolvedValue(projection, memberRegisterPath(b, 'profile')) as
      | { seq?: number }
      | undefined;
    const sa = typeof pa?.seq === 'number' ? pa.seq : Number.MAX_SAFE_INTEGER;
    const sb = typeof pb?.seq === 'number' ? pb.seq : Number.MAX_SAFE_INTEGER;
    return sa - sb || (a < b ? -1 : a > b ? 1 : 0);
  });
}

async function expenseActiveMemberIds(ctx: BoundCommandContext): Promise<string[]> {
  const projected = activeMembersSorted(ctx.projection);
  const seen = new Set(projected);
  const rows = await ctx.tx.query<{ member_id: string }>(
    "SELECT member_id FROM plan_members WHERE plan_id = ? AND status = 'active' ORDER BY seq ASC, member_id ASC",
    [ctx.planId],
  );
  const extras: string[] = [];
  for (const row of rows.rows) {
    const memberId = row.member_id;
    if (!memberId || seen.has(memberId)) continue;
    const lifecycle = resolvedValue(ctx.projection, memberRegisterPath(memberId, 'lifecycle')) as
      | { status?: string }
      | undefined;
    if (lifecycle?.status === 'left') continue;
    seen.add(memberId);
    extras.push(memberId);
  }
  return [...projected, ...extras];
}

function expenseRevision(projection: PlanProjection, expenseId: string) {
  const revision = resolvedValue(projection, expenseRegisterPath(expenseId, 'revision'));
  if (!revision || typeof revision !== 'object' || Array.isArray(revision)) return undefined;
  return revision as ExpenseRevisionValue;
}

function expenseDeleted(projection: PlanProjection, expenseId: string): boolean {
  const lifecycle = resolvedValue(projection, expenseRegisterPath(expenseId, 'lifecycle')) as
    | { deleted?: boolean }
    | undefined;
  return lifecycle?.deleted === true;
}

async function buildExpenseRevision(
  ctx: BoundCommandContext,
  existing: ExpenseRevisionValue | null,
  payload: z.infer<typeof expenseUpdatePayloadSchema> | z.infer<typeof expenseCreatePayloadSchema>,
): Promise<ExpenseRevisionValue> {
  const require = <T>(value: T | undefined | null, field: string): T => {
    if (value === undefined || value === null) {
      throw AppError.validation({ [field]: `${field} 必填` });
    }
    return value;
  };
  const occurredOn = require(payload.occurred_on ?? existing?.occurredOn, 'occurred_on');
  const category = require(payload.category ?? existing?.category, 'category');
  const paymentMethod = require(payload.payment_method ?? existing?.paymentMethod, 'payment_method');
  const payerId = require(payload.payer_id ?? existing?.payerId, 'payer_id');
  const amount = require(payload.amount ?? existing?.amountCents, 'amount');
  const unitBasis = require(payload.unit_basis ?? existing?.unitBasis, 'unit_basis');
  const splitMode = require(payload.split_mode ?? existing?.splitMode, 'split_mode');
  const currency = (payload.currency ?? existing?.currency ?? 'CNY').toUpperCase();
  runCore(() =>
    validateExpenseBaseFields({
      occurred_on: occurredOn,
      amount,
      category,
      payment_method: paymentMethod,
      unit_basis: unitBasis,
      split_mode: splitMode,
      currency,
    }),
  );

  const memberIds = await expenseActiveMemberIds(ctx);
  const activeMemberIds = new Set(memberIds);
  if (!activeMemberIds.has(payerId)) {
    throw AppError.validation({ fields: { payer_id: '付款人必须是该计划的有效成员' } }, '付款人无效');
  }
  const participantsRaw = payload.participants ?? existing?.participants ?? [payerId];
  for (const id of participantsRaw) {
    if (!activeMemberIds.has(id)) {
      throw AppError.validation({ fields: { participants: '参与者必须是该计划的有效成员' } }, '参与者无效');
    }
  }
  const participants = [...new Set(participantsRaw)];
  if (participants.length === 0) {
    throw AppError.validation({ participants: '至少需要一位参与者' });
  }
  const order = [...new Set([...memberIds, ...participants])];
  const fxRateNumber =
    currency === 'CNY'
      ? null
      : payload.fx_rate === undefined
        ? existing?.fxRate
          ? Number(existing.fxRate)
          : null
        : payload.fx_rate;
  if (fxRateNumber !== null && (!Number.isFinite(fxRateNumber) || fxRateNumber <= 0)) {
    throw AppError.validation({ fields: { fx_rate: '汇率必须为正数' } }, '汇率必须为正数');
  }
  const fxRate = fxRateNumber === null ? null : numberToDecimalString(fxRateNumber);
  let computedCny: number;
  try {
    computedCny = computeExpenseAmountCny(amount, fxRateNumber);
  } catch (error) {
    const message = error instanceof Error ? error.message : '金额换算失败';
    throw AppError.validation({ fields: { amount: message } }, message);
  }
  if (payload.amount_cny !== undefined && payload.amount_cny !== computedCny) {
    throw AppError.validation(
      { fields: { amount_cny: '人民币金额由金额与汇率计算得出，不能自行指定' } },
      '人民币金额与金额/汇率不一致',
    );
  }
  const amountCnyCents = computedCny;
  const sharesFromExisting = payload.shares === undefined;
  let shares: Record<string, number>;
  try {
    shares = computeExpenseShares(
      {
        amount,
        amount_cny: amountCnyCents,
        split_mode: splitMode,
        shares: payload.shares ?? existing?.shares,
        ratios: payload.ratios,
        ...(sharesFromExisting ? { shares_in_cny: true } : {}),
      },
      participants,
      order,
      order,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : '分摊计算失败';
    throw AppError.validation({ fields: { split_mode: message } }, message);
  }
  const quantity =
    payload.quantity === undefined
      ? existing?.quantity ?? null
      : payload.quantity === null
        ? null
        : numberToDecimalString(payload.quantity);

  const noteValue =
    payload.note === undefined ? existing?.note ?? null : trimmedOrNull(payload.note);

  return {
    occurredOn,
    phaseId: payload.phase_id === undefined ? existing?.phaseId ?? null : payload.phase_id,
    phaseAuto: payload.phase_auto === undefined ? existing?.phaseAuto ?? true : payload.phase_auto,
    category,
    paymentMethod,
    payerId,
    amountCents: amount,
    amountCnyCents,
    currency,
    fxRate,
    unitBasis,
    unitPriceCents:
      payload.unit_price === undefined ? existing?.unitPriceCents ?? null : payload.unit_price,
    quantity,
    splitMode,
    participants,
    shares,
    note: noteValue,
    attachmentIds:
      payload.attachment_ids === undefined ? existing?.attachmentIds ?? [] : [...payload.attachment_ids],
    relatedExpenseId:
      payload.related_expense_id === undefined
        ? existing?.relatedExpenseId ?? null
        : payload.related_expense_id,
    budgetItemId:
      payload.budget_item_id === undefined ? existing?.budgetItemId ?? null : payload.budget_item_id,
    nodeKey: payload.node_key === undefined ? existing?.nodeKey ?? null : payload.node_key,
    createdAt: existing?.createdAt ?? ctx.now,
  };
}

/** 参与成员只能修改/删除/恢复自己付款的账单及其附件；owner/admin 不受自付范围限制。 */
function assertExpenseSelfScope(
  ctx: BoundCommandContext,
  expenseId: string,
  existing: ExpenseRevisionValue,
): void {
  if (ctx.memberRole === 'participant' && existing.payerId !== ctx.actorMemberId) {
    throw AppError.forbidden(
      { reason: 'expense_not_own', expense_id: expenseId, payer_id: existing.payerId },
      '参与成员只能操作自己付款的账单',
    );
  }
}

export async function buildExpenseCreate(
  ctx: BoundCommandContext,
  payload: z.infer<typeof expenseCreatePayloadSchema>,
): Promise<BoundCommandOutput> {
  const expenseId = newId('exp');
  const revision = await buildExpenseRevision(ctx, null, payload);
  return {
    writes: [
      { register: expenseRegisterPath(expenseId, 'revision'), value: revision },
      {
        register: expenseRegisterPath(expenseId, 'lifecycle'),
        value: { deleted: false, deletedAt: null },
      },
    ],
    result: { expense_id: expenseId, expense: revision },
    auditAfter: { expense_id: expenseId },
  };
}

export async function buildExpenseUpdate(
  ctx: BoundCommandContext,
  payload: z.infer<typeof expenseUpdatePayloadSchema>,
): Promise<BoundCommandOutput> {
  const existing = expenseRevision(ctx.projection, payload.expense_id);
  if (!existing) {
    const anyRegister = getProjectedRegister(
      ctx.projection,
      expenseRegisterPath(payload.expense_id, 'revision'),
    );
    if (anyRegister.status === 'conflict') {
      throw new AppError(
        409,
        'CONFLICT',
        { reason: 'expense_revision_conflict', expense_id: payload.expense_id, register: expenseRegisterPath(payload.expense_id, 'revision') },
        '账单存在冲突，请先解决冲突',
      );
    }
    throw new AppError(404, 'NOT_FOUND', { reason: 'expense_not_found', expense_id: payload.expense_id }, '账单不存在');
  }
  if (expenseDeleted(ctx.projection, payload.expense_id)) {
    throw new AppError(409, 'CONFLICT', { reason: 'expense_deleted', expense_id: payload.expense_id }, '账单已删除，不能更新');
  }
  assertExpenseSelfScope(ctx, payload.expense_id, existing);
  if (ctx.memberRole === 'participant' && payload.payer_id !== undefined && payload.payer_id !== existing.payerId) {
    throw AppError.forbidden(
      { reason: 'payer_id_immutable', expense_id: payload.expense_id, field: 'payer_id' },
      '参与者不能修改账单付款人',
    );
  }
  const revision = await buildExpenseRevision(ctx, existing, payload);
  return {
    writes: [{ register: expenseRegisterPath(payload.expense_id, 'revision'), value: revision }],
    result: { expense_id: payload.expense_id, expense: revision },
    auditAfter: { expense_id: payload.expense_id },
  };
}

export function buildExpenseLifecycle(ctx: BoundCommandContext, expenseId: string, deleted: boolean): BoundCommandOutput {
  const existing = expenseRevision(ctx.projection, expenseId);
  if (!existing) {
    const anyRegister = getProjectedRegister(ctx.projection, expenseRegisterPath(expenseId, 'revision'));
    if (anyRegister.status === 'conflict') {
      throw new AppError(
        409,
        'CONFLICT',
        { reason: 'expense_revision_conflict', expense_id: expenseId },
        '账单存在冲突，请先解决冲突',
      );
    }
    throw new AppError(404, 'NOT_FOUND', { reason: 'expense_not_found', expense_id: expenseId }, '账单不存在');
  }
  assertExpenseSelfScope(ctx, expenseId, existing);
  return {
    writes: [
      {
        register: expenseRegisterPath(expenseId, 'lifecycle'),
        value: { deleted, deletedAt: deleted ? ctx.now : null },
      },
    ],
    result: { expense_id: expenseId, deleted, deleted_at: deleted ? ctx.now : null },
    auditAfter: { expense_id: expenseId },
  };
}

/** 附件命令只允许修改未删除、无冲突且当前成员有权写入的账单。 */
export function requireLiveExpenseRevision(ctx: BoundCommandContext, expenseId: string): ExpenseRevisionValue {
  const existing = expenseRevision(ctx.projection, expenseId);
  if (!existing) {
    const anyRegister = getProjectedRegister(ctx.projection, expenseRegisterPath(expenseId, 'revision'));
    if (anyRegister.status === 'conflict') {
      throw new AppError(
        409,
        'CONFLICT',
        {
          reason: 'expense_revision_conflict',
          expense_id: expenseId,
          register: expenseRegisterPath(expenseId, 'revision'),
        },
        '账单存在冲突，请先解决冲突',
      );
    }
    throw new AppError(404, 'NOT_FOUND', { reason: 'expense_not_found', expense_id: expenseId }, '账单不存在');
  }
  if (expenseDeleted(ctx.projection, expenseId)) {
    throw new AppError(409, 'CONFLICT', { reason: 'expense_deleted', expense_id: expenseId }, '账单已删除，不能修改附件');
  }
  assertExpenseSelfScope(ctx, expenseId, existing);
  return existing;
}
