/**
 * 已绑定计划的同步命令层 HTTP 路由（Web 写入路径）。
 *
 * 统一入口：`POST /api/plans/:planId/sync-commands`，请求体指定 `command` 与 `payload`；
 * 所有写入在同一数据库事务内生成同步操作、合并、物化投影、写冲突/配额/审计与幂等回执。
 * 冲突读取与解决：`GET /api/plans/:planId/sync-commands/conflicts`、
 * `POST /api/plans/:planId/sync-commands/conflicts/:conflictId/resolve`。
 */
import { raw as rawBody, Router, type Request, type Response } from 'express';
import { z, type ZodTypeAny } from 'zod';
import {
  CONTRACT_VERSION,
  RENDERER_VERSION,
  applyTripOps,
  fingerprintTripData,
  isDraftExpired,
  isTripV1,
  mergeTripIssues,
  prepareStoredTrip,
  TripOpError,
  validateBudgetRange,
  validateExpenseBaseFields,
  validatePlanDateRange,
  type TripIssue,
  type Phase,
  type TripData,
  type TripOp,
} from '@tripatlas/core';
import { computeExpenseAmountCny, computeExpenseShares } from '@tripatlas/core/expenses';
import { mergeTripDraft, tripValuesEqual, unresolvedMergeConflicts } from '@tripatlas/core/edit';
import type { Trip } from '@tripatlas/core';
import {
  EXPENSE_CATEGORIES,
  ITINERARY_IMPORT_LEVELS,
  ITINERARY_VERSION_SOURCES,
  PAYMENT_METHODS,
  SPLIT_MODES,
  SYNC_MERGE_RULES_VERSION,
  SYNC_PROTOCOL_VERSION,
  UNIT_BASES,
  attachmentRegisterPath,
  bumpPrivateDraftTimestamp,
  escapePathSegment,
  expenseRegisterPath,
  getProjectedRegister,
  itineraryVersionRegisterPath,
  listConflicts,
  memberRegisterPath,
  planRegisterPath,
  projectPlan,
  type ExpenseRevisionValue,
  type ItineraryArchiveTrigger,
  type ItineraryVersionContentValue,
  type MemberProfileValue,
  type MergeState,
  type PlanProjection,
} from '@tripatlas/sync';

import type { Config } from '../../config.js';
import type { Database } from '../../db/driver/types.js';
import { purgeBoundPlan } from './purgeService.js';
import { assertEntityCapacity } from './entityLimits.js';
import { runCore } from '../../lib/coreErrors.js';
import { sha256 } from '../../lib/crypto.js';
import { writeAudit } from '../../lib/audit.js';
import { AppError } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { allocatePrivateDraftSeq } from '../drafts/privateSync.js';
import type { Logger } from '../../logger.js';
import { requireAuth } from '../../middleware/auth.js';
import type { RbacDeps } from '../../middleware/rbac.js';
import { validateBody } from '../../middleware/validate.js';
import type { MemberRepository } from '../members/repository.js';
import { derivePlanBaseline } from './boundBaseline.js';
import { executeBoundCommand, type BoundCommandActor, type BoundCommandContext, type BoundCommandOutput } from './commandRunner.js';
import { authorizeRegisterWrite } from './registerAuthorization.js';
import {
  canResolveRegisterAsRole,
  memberRoleRestrictionReason,
  unresolvableReasonText,
} from '@tripatlas/core/sync';
import { loadState } from './syncApi.js';
import { phaseSchema } from '../itinerary/phaseSchema.js';
import { hasCapability } from '../../lib/capabilities.js';
import type { MemberRole } from '@tripatlas/core';
import { assertBlobMimeMatches } from '../../blob/mimeSignature.js';
import { blobRootForDataDir, gcUnreferencedBlobs, normalizeSha256, readBlobBytes, writeBlobBytes } from '../../blob/store.js';
import { readQuotaLimits } from './checkpoint.js';
import { ALLOWED_BLOB_MIME_TYPES } from './syncApi.js';
import { blobUnavailableError, findRegisteredBlob, registerBlobUpload } from './blobOwnership.js';
import { SyncLibraryRepository } from './repository.js';

/** 路由依赖。 */
export interface SyncCommandRouteDeps {
  db: Database;
  config: Config;
  logger: Logger;
  members: MemberRepository;
  rbac: RbacDeps;
}

const purgePayloadSchema = z
  .object({
    confirm: z.literal(true),
    confirm_plan_id: z.string().min(1).max(120),
  })
  .strict();

const COMMANDS = [
  'plan.update',
  'plan.delete',
  'plan.restore',
  'member.add',
  'member.update',
  'member.remove',
  'member.leave',
  'member.unlink',
  'version.create',
  'version.set_phases',
  'version.activate',
  'version.delete',
  'expense.create',
  'expense.update',
  'expense.delete',
  'expense.restore',
  'attachment.add',
  'attachment.delete',
  'draft.adopt',
  'archive.create',
  'archive.restore',
  'archive.promote',
  'archive.delete',
  'conflict.resolve',
] as const;
type CommandName = (typeof COMMANDS)[number];

const commandEnvelopeSchema = z
  .object({
    command: z.enum(COMMANDS),
    payload: z.unknown().optional(),
    base_revision_id: z.string().min(1).max(256).nullish(),
    base_tokens: z.record(z.string(), z.string()).optional(),
    client_mutation_id: z.string().trim().min(1).max(128).optional(),
    idempotency_key: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

function fieldErrors(error: z.ZodError): Record<string, string[]> {
  const fields: Record<string, string[]> = {};
  for (const issue of error.issues) {
    const key = issue.path.length > 0 ? issue.path.map(String).join('.') : '_root';
    (fields[key] ??= []).push(issue.message);
  }
  return fields;
}

function parsePayload<T extends ZodTypeAny>(schema: T, raw: unknown): z.infer<T> {
  const result = schema.safeParse(raw ?? {});
  if (!result.success) {
    throw AppError.validation(fieldErrors(result.error), '命令参数校验失败');
  }
  return result.data as z.infer<T>;
}

const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日期格式应为 YYYY-MM-DD');
const safeIntSchema = z
  .number()
  .int()
  .refine((value) => Number.isSafeInteger(value), '必须是安全整数');
function safeInt(options?: { min?: number; max?: number }) {
  let schema = z.number().int();
  if (options?.min !== undefined) schema = schema.min(options.min);
  if (options?.max !== undefined) schema = schema.max(options.max);
  return schema.refine((value) => Number.isSafeInteger(value), '必须是安全整数');
}

const planUpdatePayloadSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    origin: z.string().trim().max(200).optional(),
    destinations: z.array(z.string().trim().max(120)).max(100).optional(),
    dates: z
      .object({ start_date: dateSchema.nullable(), end_date: dateSchema.nullable() })
      .strict()
      .optional(),
    travelers: safeInt({ min: 0, max: 1_000_000 }).optional(),
    budget_low_cents: safeInt({ min: 0 }).nullable().optional(),
    budget_high_cents: safeInt({ min: 0 }).nullable().optional(),
    preferences: z.record(z.string(), z.unknown()).optional(),
    accommodation_standard: z.string().max(200).nullable().optional(),
    origin_coords: z
      .object({
        lat: z.number().finite().min(-90).max(90),
        lng: z.number().finite().min(-180).max(180),
        crs: z.literal('gcj02'),
        precision: z.enum(['exact', 'approximate']).optional(),
      })
      .strict()
      .nullable()
      .optional(),
    member_roles: z.array(z.string().max(60)).max(50).optional(),
    notes: z.string().max(5000).nullable().optional(),
  })
  .strict();

const memberAddPayloadSchema = z
  .object({
    display_name: z.string().trim().min(1).max(60),
    role: z.enum(['admin', 'participant']).default('participant'),
    seq: safeInt({ min: 0 }).optional(),
  })
  .strict();

const memberUpdatePayloadSchema = z
  .object({
    member_id: z.string().min(1).max(120),
    display_name: z.string().trim().min(1).max(60).optional(),
    seq: safeInt({ min: 0 }).optional(),
    role: z.enum(['admin', 'participant']).optional(),
  })
  .strict();

const memberRemovePayloadSchema = z.object({ member_id: z.string().min(1).max(120) }).strict();
const memberLeavePayloadSchema = z.object({}).strict();
const memberUnlinkPayloadSchema = z.object({ member_id: z.string().min(1).max(120) }).strict();

const versionCreatePayloadSchema = z
  .object({
    /** 行程作者态整份（导入 / 回退 / AI 采纳）。 */
    payload: z.record(z.string(), z.unknown()).optional(),
    /** 相对基准版本的语义操作（就地编辑 / AI 补丁）；与 payload 二选一。 */
    ops: z.array(z.record(z.string(), z.unknown())).min(1).max(500).optional(),
    base_version_id: z.string().min(1).max(120).nullable().optional(),
    expected_active_version_id: z.string().min(1).max(120).nullable().optional(),
    source: z.enum(ITINERARY_VERSION_SOURCES).optional(),
    import_level: z.enum(ITINERARY_IMPORT_LEVELS).optional(),
    import_report: z.unknown().optional(),
    note: z.string().max(2000).nullable().optional(),
    /** version=编号版本（缺省）；snapshot=未封存快照（不占版本号）。 */
    kind: z.enum(['version', 'snapshot']).optional(),
  })
  .strict()
  .refine((value) => (value.payload !== undefined) !== (value.ops !== undefined), {
    message: '必须且只能提供 payload（行程）或 ops 之一',
  });

const versionSetPhasesPayloadSchema = z
  .object({
    phases: z.array(phaseSchema).max(200),
    base_version_id: z.string().min(1).max(120).nullable().optional(),
    expected_active_version_id: z.string().min(1).max(120).nullable().optional(),
  })
  .strict();

const versionRefPayloadSchema = z
  .object({
    version_id: z.string().min(1).max(120),
    expected_active_version_id: z.string().min(1).max(120).nullable().optional(),
  })
  .strict();

const draftAdoptPayloadSchema = z
  .object({
    draft_id: z.string().min(1).max(120),
    expected_active_version_id: z.string().min(1).max(120).nullable().optional(),
    /** adopt=采纳为编号版本（缺省）；apply=三方合并后应用为当前快照（与未绑定 /apply 同语义）。 */
    mode: z.enum(['adopt', 'apply']).optional(),
    overwrite: z.boolean().optional(),
    resolutions: z.record(z.string(), z.enum(['draft', 'current'])).optional(),
  })
  .strict();

const archiveCreatePayloadSchema = z
  .object({
    name: z.string().trim().min(1).max(60),
    note: z.string().max(200).nullable().optional(),
  })
  .strict();

const archiveRestorePayloadSchema = z
  .object({
    archive_id: z.string().min(1).max(120),
    expected_active_version_id: z.string().min(1).max(120).nullable().optional(),
  })
  .strict();

const archivePromotePayloadSchema = z
  .object({
    archive_id: z.string().min(1).max(120),
    name: z.string().trim().min(1).max(60),
  })
  .strict();

const archiveDeletePayloadSchema = z
  .object({
    archive_id: z.string().min(1).max(120),
  })
  .strict();

const expenseCreatePayloadSchema = z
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

const expenseUpdatePayloadSchema = z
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

const expenseRefPayloadSchema = z.object({ expense_id: z.string().min(1).max(120) }).strict();

const ATTACHMENT_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/heic',
  'image/heif',
  'application/pdf',
  'text/plain',
] as const;

const attachmentSha256Schema = z
  .string()
  .trim()
  .regex(/^(sha256:)?[0-9a-fA-F]{64}$/)
  .transform((value) => value.toLowerCase().replace(/^sha256:/, ''));

const attachmentAddPayloadSchema = z
  .object({
    expense_id: z.string().min(1).max(120),
    attachment_id: z.string().min(1).max(120).optional(),
    file_name: z.string().trim().min(1).max(255),
    mime_type: z.enum(ATTACHMENT_MIME_TYPES),
    byte_size: z.number().int().min(1).max(5 * 1024 * 1024),
    sha256: attachmentSha256Schema,
  })
  .strict();

const attachmentDeletePayloadSchema = z
  .object({
    expense_id: z.string().min(1).max(120),
    attachment_id: z.string().min(1).max(120),
  })
  .strict();

const conflictResolvePayloadSchema = z
  .object({
    conflict_id: z.string().min(1).max(200),
    chosen_candidate_id: z.string().min(1).max(200).optional(),
    chosen_value: z.unknown().optional(),
  })
  .strict();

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

function versionContent(projection: PlanProjection, versionId: string) {
  const content = resolvedValue(projection, itineraryVersionRegisterPath(versionId, 'content'));
  if (!content || typeof content !== 'object' || Array.isArray(content)) return undefined;
  return content as ItineraryVersionContentValue;
}

function versionDeleted(projection: PlanProjection, versionId: string): boolean {
  const lifecycle = resolvedValue(projection, itineraryVersionRegisterPath(versionId, 'lifecycle')) as
    | { deleted?: boolean }
    | undefined;
  return lifecycle?.deleted === true;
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

function assertExpectedActiveVersion(
  projection: PlanProjection,
  expected: string | null | undefined,
  command: string,
): void {
  if (expected === undefined) return;
  const current = projection.activeVersionId ?? null;
  if ((expected ?? null) !== current) {
    throw new AppError(
      409,
      'CONFLICT',
      {
        reason: 'active_version_mismatch',
        command,
        expected_active_version_id: expected ?? null,
        current_active_version_id: current,
      },
      '当前生效行程版本已变化，请刷新后重试',
    );
  }
}

function actorFromRequest(req: Request, memberId: string, memberRole: MemberRole): BoundCommandActor {
  return {
    userId: req.user!.id,
    actorMemberId: memberId,
    memberRole,
    platformRole: String(req.user!.platform_role ?? 'user'),
    ip: req.ip ?? req.socket.remoteAddress ?? 'unknown',
    userAgent: req.header('user-agent') ?? null,
    requestId: req.requestId ?? null,
  };
}

async function resolveActor(
  deps: SyncCommandRouteDeps,
  req: Request,
  planId: string,
): Promise<BoundCommandActor> {
  const member = await deps.members.findByPlanAndUser(planId, req.user!.id);
  if (!member || member.status !== 'active') {
    throw AppError.forbidden({ reason: 'bound_plan_owner_member_missing', plan_id: planId }, '你不是该计划的有效成员');
  }
  return actorFromRequest(req, member.member_id, member.role);
}

function idempotencyKeyFromRequest(req: Request, body: { idempotency_key?: string; client_mutation_id?: string }): string | null {
  const header = req.header('idempotency-key');
  return header?.trim() || body.idempotency_key?.trim() || body.client_mutation_id?.trim() || null;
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

function executeCommand(
  deps: SyncCommandRouteDeps,
  req: Request,
  planId: string,
  command: CommandName,
  build: Parameters<typeof executeBoundCommand>[2],
  baseline: { baseRevisionId?: string | null; baseTokens?: Record<string, string> | null; skip?: boolean },
  idempotencyKey: string | null,
): Promise<Record<string, unknown>> {
  return (async () => {
    const actor = await resolveActor(deps, req, planId);
    return executeBoundCommand(
      { db: deps.db, logger: deps.logger },
      {
        planId,
        opType: command,
        actor,
        idempotencyKey,
        baseline: {
          baseRevisionId: baseline.baseRevisionId ?? null,
          baseTokens: baseline.baseTokens ?? null,
          skip: baseline.skip === true,
        },
      },
      build,
    );
  })();
}

/**
 * 创建已绑定计划的命令层路由（挂载于 `/api/plans`）。
 */
export function createSyncCommandRouter(deps: SyncCommandRouteDeps): Router {
  const router = Router();
  const auth = requireAuth(deps.rbac);

  // 基线读取：返回与命令层校验同源的 revision / projection etag / 字段组令牌。
  router.get('/:planId/sync-commands/baseline', auth, async (req: Request, res: Response) => {
    const planId = String(req.params['planId']);
    const member = await deps.members.findByPlanAndUser(planId, req.user!.id);
    if (!member || member.status !== 'active') {
      throw AppError.forbidden({ reason: 'not_plan_member' }, '你不是该计划的成员');
    }
    const repo = new SyncLibraryRepository(deps.db);
    const binding = await repo.findBindingByPlan(planId);
    if (!binding) {
      throw new AppError(409, 'CONFLICT', { reason: 'plan_not_bound', plan_id: planId }, '计划尚未绑定同步空间，不能读取同步基线');
    }
    const library = await repo.findLibraryById(binding.library_id);
    if (!library) {
      throw new AppError(409, 'CONFLICT', { reason: 'library_missing' }, '账号计划库不存在');
    }
    const stateRow = await repo.findState(library.id);
    const state: MergeState = stateRow
      ? (JSON.parse(String(stateRow.state_json)) as MergeState)
      : {
          libraryId: library.id,
          protocolVersion: Number(library.protocol_version ?? SYNC_PROTOCOL_VERSION),
          mergeRulesVersion: Number(library.merge_rules_version ?? SYNC_MERGE_RULES_VERSION),
          knowledge: { frontier: {}, sparse: [] },
          maxLamport: 0,
          plans: {},
          appliedOps: {},
          origins: {},
          purgedPlanIds: [],
        };
    const baseline = derivePlanBaseline(projectPlan(state, planId));
    res.status(200).json({
      plan_id: planId,
      library_id: library.id,
      epoch: Number(library.epoch),
      library_seq: Number(library.library_seq),
      revision: baseline.revision,
      projection_etag: baseline.projectionEtag,
      tokens: baseline.tokens,
      registers: baseline.registers,
    });
  });

  const requireAttachmentUploader = async (req: Request, res: Response, next: () => void): Promise<void> => {
    const planId = String(req.params['planId']);
    const member = await deps.members.findByPlanAndUser(planId, req.user!.id);
    if (!member || member.status !== 'active') {
      throw AppError.forbidden({ reason: 'not_plan_member' }, '你不是该计划的成员');
    }
    if (!hasCapability(member.role, 'expense:create')) {
      throw AppError.forbidden({ reason: 'missing_capability', capability: 'expense:create' }, '没有上传附件的权限');
    }
    const repo = new SyncLibraryRepository(deps.db);
    const binding = await repo.findBindingByPlan(planId);
    if (!binding) {
      throw new AppError(409, 'CONFLICT', { reason: 'plan_not_bound', plan_id: planId }, '计划尚未绑定同步空间，不能上传附件');
    }
    const library = await repo.findLibraryById(binding.library_id);
    if (!library) {
      throw new AppError(409, 'CONFLICT', { reason: 'library_missing' }, '账号计划库不存在');
    }
    res.locals['attachmentLibraryId'] = library.id;
    next();
  };

  // Web 会话附件上传：先完成成员能力与绑定校验，再解析原始字节；刷新/新设备无需设备凭证。
  router.post(
    '/:planId/sync-commands/attachments/blobs',
    auth,
    requireAttachmentUploader,
    rawBody({ type: 'application/octet-stream', limit: deps.config.maxUploadBytes }),
    async (req: Request, res: Response) => {
      const libraryId = String(res.locals['attachmentLibraryId']);
      const body: unknown = req.body;
      if (!Buffer.isBuffer(body) || body.byteLength === 0) {
        throw AppError.validation({ body: ['需要 application/octet-stream 非空请求体'] });
      }
      if (body.byteLength > deps.config.maxUploadBytes) {
        throw new AppError(413, 'SYNC_QUOTA_EXCEEDED', { reason: 'blob_too_large', max_bytes: deps.config.maxUploadBytes }, '附件超过大小上限');
      }
      const rawSha = req.header('x-blob-sha256') ?? '';
      let sha: string;
      try {
        sha = normalizeSha256(rawSha);
      } catch {
        throw AppError.validation({ 'x-blob-sha256': ['需要 64 位十六进制 SHA-256'] });
      }
      const mimeType = (req.header('x-blob-mime') ?? '').trim().toLowerCase();
      if (!ALLOWED_BLOB_MIME_TYPES.has(mimeType)) {
        throw new AppError(400, 'VALIDATION_FAILED', { mime_type: mimeType }, '不支持的附件类型');
      }
      assertBlobMimeMatches(mimeType, body);
      const quota = await deps.db.query<Record<string, unknown>>(
        'SELECT blob_count, storage_bytes FROM sync_quota_usage WHERE library_id = ?',
        [libraryId],
      );
      const usedBlobs = Number(quota.rows[0]?.['blob_count'] ?? 0);
      const usedBytes = Number(quota.rows[0]?.['storage_bytes'] ?? 0);
      const limits = await readQuotaLimits(deps.db, libraryId);
      if (usedBlobs >= limits.max_blobs || usedBytes + body.byteLength > limits.max_storage_bytes) {
        throw new AppError(409, 'SYNC_QUOTA_EXCEEDED', { reason: 'quota_exceeded' }, '同步库配额不足');
      }
      let written: { sha256: string; byteSize: number };
      try {
        written = writeBlobBytes(blobRootForDataDir(deps.config.dataDir), new Uint8Array(body), {
          expectedSha256: sha,
          expectedSize: body.byteLength,
          maxBytes: deps.config.maxUploadBytes,
        });
      } catch (error) {
        const code = error instanceof Error ? error.name : 'blob_write_failed';
        throw new AppError(
          code === 'BlobStoreError' ? 400 : 500,
          code === 'BlobStoreError' ? 'VALIDATION_FAILED' : 'INTERNAL_ERROR',
          { reason: 'blob_write_failed' },
          '附件写入失败',
        );
      }
      const now = new Date().toISOString();
      const blobRoot = blobRootForDataDir(deps.config.dataDir);
      try {
        await deps.db.transaction(async (tx) => {
          await registerBlobUpload(tx, {
            libraryId,
            sha256: written.sha256,
            byteSize: written.byteSize,
            mimeType,
            userId: req.user!.id,
            now,
          });
        });
      } catch (error) {
        await gcUnreferencedBlobs(deps.db, blobRoot, {
          candidateShas: [written.sha256],
          quotaLibraryId: libraryId,
        }).catch(() => undefined);
        throw error;
      }
      res.status(201).json({ sha256: written.sha256, byte_size: written.byteSize, mime_type: mimeType });
    },
  );

  // Web 会话附件内容下载：经成员、绑定与附件生命周期校验后返回，响应不暴露路径与文件名。
  router.get('/:planId/sync-commands/attachments/:attachmentId/content', auth, async (req: Request, res: Response) => {
    const planId = String(req.params['planId']);
    const attachmentId = String(req.params['attachmentId']);
    const member = await deps.members.findByPlanAndUser(planId, req.user!.id);
    if (!member || member.status !== 'active') {
      throw AppError.forbidden({ reason: 'not_plan_member' }, '你不是该计划的成员');
    }
    const repo = new SyncLibraryRepository(deps.db);
    const binding = await repo.findBindingByPlan(planId);
    if (!binding) throw AppError.notFound('附件不存在');
    const library = await repo.findLibraryById(binding.library_id);
    if (!library) throw AppError.notFound('附件不存在');
    const stateRow = await repo.findState(library.id);
    const state: MergeState = stateRow
      ? (JSON.parse(stateRow.state_json) as MergeState)
      : {
          libraryId: library.id,
          protocolVersion: Number(library.protocol_version ?? SYNC_PROTOCOL_VERSION),
          mergeRulesVersion: Number(library.merge_rules_version ?? SYNC_MERGE_RULES_VERSION),
          knowledge: { frontier: {}, sparse: [] },
          maxLamport: 0,
          plans: {},
          appliedOps: {},
          origins: {},
          purgedPlanIds: [],
        };
    const projection = projectPlan(state, planId);
    const lifecycle = getProjectedRegister(projection, attachmentRegisterPath(attachmentId, 'lifecycle'));
    if (lifecycle.status === 'resolved' && (lifecycle.value as { deleted?: unknown }).deleted === true) {
      throw AppError.notFound('附件不存在');
    }
    const meta = getProjectedRegister(projection, attachmentRegisterPath(attachmentId, 'meta'));
    if (meta.status !== 'resolved') throw AppError.notFound('附件不存在');
    const metaValue = meta.value as Record<string, unknown>;
    let sha: string;
    try {
      sha = normalizeSha256(String(metaValue['sha256'] ?? ''));
    } catch {
      throw AppError.notFound('附件不存在');
    }
    const mimeType = String(metaValue['mimeType'] ?? 'application/octet-stream').toLowerCase();
    // 只有本库已登记上传且存在当前计划/附件引用的 blob 才可读取，避免借用其他账号/库的全局内容。
    const registered = await deps.db.query<{ found: number }>(
      `SELECT 1 AS found
         FROM sync_blob_uploads u
         JOIN sync_blobs b ON b.sha256 = u.sha256
         JOIN sync_blob_refs r ON r.sha256 = b.sha256 AND r.library_id = u.library_id
        WHERE u.library_id = ? AND u.sha256 = ?
          AND r.library_id = ? AND r.plan_id = ? AND r.attachment_id = ?
        LIMIT 1`,
      [library.id, sha, library.id, planId, attachmentId],
    );
    if (registered.rows.length === 0) throw AppError.notFound('附件不存在');
    let bytes: Uint8Array;
    try {
      bytes = readBlobBytes(blobRootForDataDir(deps.config.dataDir), sha);
    } catch {
      throw AppError.notFound('附件不存在');
    }
    res.setHeader('Content-Type', ALLOWED_BLOB_MIME_TYPES.has(mimeType) ? mimeType : 'application/octet-stream');
    res.setHeader('Content-Length', String(bytes.byteLength));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    if (!mimeType.startsWith('image/') || mimeType === 'image/svg+xml') {
      res.setHeader('Content-Disposition', 'attachment');
    }
    res.status(200).send(Buffer.from(bytes));
  });

  // 冲突列表（读取投影后可看到完整候选）。
  router.get('/:planId/sync-commands/conflicts', auth, async (req: Request, res: Response) => {
    const planId = String(req.params['planId']);
    const member = await deps.members.findByPlanAndUser(planId, req.user!.id);
    if (!member || member.status !== 'active') {
      throw AppError.forbidden({ reason: 'not_plan_member' }, '你不是该计划的成员');
    }
    const repo = new SyncLibraryRepository(deps.db);
    const binding = await repo.findBindingByPlan(planId);
    if (!binding) {
      res.status(200).json({ plan_id: planId, conflicts: [] });
      return;
    }
    const library = await repo.findLibraryById(binding.library_id);
    const state = library ? await loadState(repo, library) : null;
    const projection = state ? projectPlan(state, planId) : null;
    const rows = await repo.listOpenConflicts(binding.library_id, planId);
    res.status(200).json({
      plan_id: planId,
      library_id: binding.library_id,
      conflicts: rows.map((row) => {
        const auth = canResolveRegisterAsRole({
          role: member.role,
          actorMemberId: String(member.id ?? ''),
          register: row.register,
          ...(projection ? { projection } : {}),
        });
        return {
          conflict_id: row.conflict_id,
          register: row.register,
          candidates: JSON.parse(row.candidates_json) as unknown,
          created_at: row.created_at,
          updated_at: row.updated_at,
          resolvable: auth.allowed,
          ...(auth.allowed
            ? {}
            : {
                unresolvable_reason: auth.reason ?? 'capability_denied',
                unresolvable_reason_text: unresolvableReasonText(auth.reason),
              }),
          resolution_endpoint: `/api/plans/${encodeURIComponent(planId)}/sync-commands/conflicts/${row.conflict_id}/resolve`,
        };
      }),
    });
  });

  // 冲突解决快捷入口：等价于 conflict.resolve 命令，无需 base_revision_id。
  router.post(
    '/:planId/sync-commands/conflicts/:conflictId/resolve',
    auth,
    async (req: Request, res: Response) => {
      const planId = String(req.params['planId']);
      const conflictId = String(req.params['conflictId']);
      const raw = (req.body ?? {}) as Record<string, unknown>;
      const payloadSchema = z
        .object({
          chosen_candidate_id: z.string().min(1).max(200).optional(),
          chosen_value: z.unknown().optional(),
          idempotency_key: z.string().trim().min(1).max(128).optional(),
          client_mutation_id: z.string().trim().min(1).max(128).optional(),
        })
        .strict();
      const parsed = parsePayload(payloadSchema, raw);
      const idempotencyKey =
        req.header('idempotency-key')?.trim() ||
        parsed.idempotency_key?.trim() ||
        parsed.client_mutation_id?.trim() ||
        null;
      const result = await executeCommand(
        deps,
        req,
        planId,
        'conflict.resolve',
        (ctx) => buildConflictResolve(ctx, { conflict_id: conflictId, ...parsed }),
        { skip: true },
        idempotencyKey,
      );
      res.status(200).json(result);
    },
  );

  router.post(
    '/:planId/sync-commands/purge',
    auth,
    async (req: Request, res: Response) => {
      const planId = String(req.params['planId']);
      const body = parsePayload(purgePayloadSchema, req.body);
      if (body.confirm_plan_id !== planId) {
        throw AppError.validation({ confirm_plan_id: ['必须与计划 ID 一致'] });
      }
      const result = await purgeBoundPlan(
        { db: deps.db, config: deps.config, logger: deps.logger },
        {
          planId,
          actor: {
            userId: req.user!.id,
            platformRole: req.user!.platform_role ?? 'user',
            ip: req.ip ?? 'unknown',
            userAgent: req.header('user-agent'),
            requestId: req.requestId,
          },
        },
      );
      res.status(200).json(result);
    },
  );

  router.post(
    '/:planId/sync-commands',
    auth,
    validateBody(commandEnvelopeSchema),
    async (req: Request, res: Response) => {
      const planId = String(req.params['planId']);
      const body = req.body as z.infer<typeof commandEnvelopeSchema>;
      const command = body.command;
      const idempotencyKey = idempotencyKeyFromRequest(req, body);
      const baseline = {
        baseRevisionId: body.base_revision_id ?? null,
        baseTokens: body.base_tokens ?? null,
      };
      const payload = body.payload;

      let result: Record<string, unknown>;
      switch (command) {
        case 'plan.update': {
          const parsed = parsePayload(planUpdatePayloadSchema, payload);
          result = await executeCommand(
            deps,
            req,
            planId,
            command,
            (ctx) => buildPlanUpdate(ctx, parsed),
            baseline,
            idempotencyKey,
          );
          break;
        }
        case 'plan.delete':
        case 'plan.restore': {
          result = await executeCommand(
            deps,
            req,
            planId,
            command,
            (ctx) =>
              buildPlanLifecycle(ctx, command === 'plan.delete', {
                deleted: command === 'plan.delete',
                deletedAt: command === 'plan.delete' ? ctx.now : null,
              }),
            baseline,
            idempotencyKey,
          );
          break;
        }
        case 'member.add': {
          const parsed = parsePayload(memberAddPayloadSchema, payload);
          result = await executeCommand(
            deps,
            req,
            planId,
            command,
            (ctx) => {
                assertEntityCapacity(ctx.projection, deps.config, 'member');
                return buildMemberAdd(ctx, parsed);
              },
            baseline,
            idempotencyKey,
          );
          break;
        }
        case 'member.update': {
          const parsed = parsePayload(memberUpdatePayloadSchema, payload);
          result = await executeCommand(
            deps,
            req,
            planId,
            command,
            (ctx) => buildMemberUpdate(ctx, parsed),
            baseline,
            idempotencyKey,
          );
          break;
        }
        case 'member.remove': {
          const parsed = parsePayload(memberRemovePayloadSchema, payload);
          result = await executeCommand(
            deps,
            req,
            planId,
            command,
            (ctx) => buildMemberRemove(ctx, parsed),
            baseline,
            idempotencyKey,
          );
          break;
        }
        case 'member.leave': {
          parsePayload(memberLeavePayloadSchema, payload);
          result = await executeCommand(
            deps,
            req,
            planId,
            command,
            (ctx) => buildMemberLeave(ctx),
            baseline,
            idempotencyKey,
          );
          break;
        }
        case 'member.unlink': {
          const parsed = parsePayload(memberUnlinkPayloadSchema, payload);
          result = await executeCommand(
            deps,
            req,
            planId,
            command,
            (ctx) => buildMemberUnlink(ctx, parsed),
            baseline,
            idempotencyKey,
          );
          break;
        }
        case 'version.create': {
          const parsed = parsePayload(versionCreatePayloadSchema, payload);
          result = await executeCommand(
            deps,
            req,
            planId,
            command,
            (ctx) => {
                assertEntityCapacity(ctx.projection, deps.config, 'version');
                return buildVersionCreate(ctx, parsed);
              },
            baseline,
            idempotencyKey,
          );
          break;
        }
        case 'version.set_phases': {
          const parsed = parsePayload(versionSetPhasesPayloadSchema, payload);
          result = await executeCommand(
            deps,
            req,
            planId,
            command,
            (ctx) => {
                assertEntityCapacity(ctx.projection, deps.config, 'version');
                return buildVersionSetPhases(ctx, parsed);
              },
            baseline,
            idempotencyKey,
          );
          break;
        }
        case 'version.activate':
        case 'version.delete': {
          const parsed = parsePayload(versionRefPayloadSchema, payload);
          result = await executeCommand(
            deps,
            req,
            planId,
            command,
            (ctx) =>
              command === 'version.activate'
                ? buildVersionActivate(ctx, parsed)
                : buildVersionDelete(ctx, parsed),
            baseline,
            idempotencyKey,
          );
          break;
        }
        case 'expense.create': {
          const parsed = parsePayload(expenseCreatePayloadSchema, payload);
          result = await executeCommand(
            deps,
            req,
            planId,
            command,
            async (ctx) => {
              assertEntityCapacity(ctx.projection, deps.config, 'expense');
              const expenseId = newId('exp');
              const revision = await buildExpenseRevision(ctx, null, parsed);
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
            },
            baseline,
            idempotencyKey,
          );
          break;
        }
        case 'expense.update': {
          const parsed = parsePayload(expenseUpdatePayloadSchema, payload);
          result = await executeCommand(
            deps,
            req,
            planId,
            command,
            (ctx) => buildExpenseUpdate(ctx, parsed),
            baseline,
            idempotencyKey,
          );
          break;
        }
        case 'expense.delete':
        case 'expense.restore': {
          const parsed = parsePayload(expenseRefPayloadSchema, payload);
          result = await executeCommand(
            deps,
            req,
            planId,
            command,
            (ctx) =>
              buildExpenseLifecycle(ctx, parsed.expense_id, command === 'expense.delete'),
            baseline,
            idempotencyKey,
          );
          break;
        }
        case 'attachment.add': {
          const parsed = parsePayload(attachmentAddPayloadSchema, payload);
          result = await executeCommand(
            deps,
            req,
            planId,
            command,
            (ctx) => buildAttachmentAdd(ctx, parsed),
            baseline,
            idempotencyKey,
          );
          break;
        }
        case 'attachment.delete': {
          const parsed = parsePayload(attachmentDeletePayloadSchema, payload);
          result = await executeCommand(
            deps,
            req,
            planId,
            command,
            (ctx) => buildAttachmentDelete(ctx, parsed),
            baseline,
            idempotencyKey,
          );
          try {
            const bindingRows = await deps.db.query<{ library_id: string }>(
              'SELECT library_id FROM plan_library_bindings WHERE plan_id = ?',
              [planId],
            );
            const libraryId = bindingRows.rows[0]?.library_id ?? null;
            await gcUnreferencedBlobs(deps.db, blobRootForDataDir(deps.config.dataDir), {
              quotaLibraryId: libraryId,
            });
          } catch {
            // 命令已提交；blob 物理清理失败留待后续 GC/体检。
          }
          break;
        }
        case 'draft.adopt': {
          const parsed = parsePayload(draftAdoptPayloadSchema, payload);
          result = await executeCommand(
            deps,
            req,
            planId,
            command,
            (ctx) => buildDraftAdopt(ctx, parsed),
            baseline,
            idempotencyKey,
          );
          break;
        }
        case 'archive.create': {
          const parsed = parsePayload(archiveCreatePayloadSchema, payload);
          result = await executeCommand(
            deps,
            req,
            planId,
            command,
            (ctx) => buildArchiveCreate(ctx, parsed),
            baseline,
            idempotencyKey,
          );
          break;
        }
        case 'archive.restore': {
          const parsed = parsePayload(archiveRestorePayloadSchema, payload);
          result = await executeCommand(
            deps,
            req,
            planId,
            command,
            (ctx) => buildArchiveRestore(ctx, parsed),
            baseline,
            idempotencyKey,
          );
          break;
        }
        case 'archive.promote': {
          const parsed = parsePayload(archivePromotePayloadSchema, payload);
          result = await executeCommand(
            deps,
            req,
            planId,
            command,
            (ctx) => buildArchivePromote(ctx, parsed),
            baseline,
            idempotencyKey,
          );
          break;
        }
        case 'archive.delete': {
          const parsed = parsePayload(archiveDeletePayloadSchema, payload);
          result = await executeCommand(
            deps,
            req,
            planId,
            command,
            (ctx) => buildArchiveDelete(ctx, parsed),
            baseline,
            idempotencyKey,
          );
          break;
        }
        case 'conflict.resolve': {
          const parsed = parsePayload(conflictResolvePayloadSchema, payload);
          result = await executeCommand(
            deps,
            req,
            planId,
            command,
            (ctx) => buildConflictResolve(ctx, parsed),
            { skip: true },
            idempotencyKey,
          );
          break;
        }
        default:
          throw AppError.validation({ command: '不支持的同步命令' });
      }

      res.status(200).json(result);
    },
  );

  return router;
}

/* ── 命令构造器 ──────────────────────────────────────────── */

function buildPlanUpdate(ctx: BoundCommandContext, payload: z.infer<typeof planUpdatePayloadSchema>) {
  const writes: { register: string; value: unknown }[] = [];
  if (payload.title !== undefined) {
    writes.push({ register: planRegisterPath('title'), value: payload.title });
  }
  if (payload.origin !== undefined) {
    writes.push({ register: planRegisterPath('origin'), value: payload.origin });
  }
  if (payload.destinations !== undefined) {
    writes.push({ register: planRegisterPath('destinations'), value: payload.destinations });
  }
  if (payload.dates !== undefined) {
    const dates = payload.dates;
    runCore(() => validatePlanDateRange(dates.start_date, dates.end_date));
    writes.push({
      register: planRegisterPath('dates'),
      value: { from: dates.start_date, to: dates.end_date },
    });
  }
  if (payload.travelers !== undefined) {
    writes.push({ register: planRegisterPath('travelers'), value: payload.travelers });
  }
  if (payload.budget_low_cents !== undefined || payload.budget_high_cents !== undefined) {
    const low = payload.budget_low_cents ?? null;
    const high = payload.budget_high_cents ?? null;
    for (const [name, cents] of [
      ['budget_low_cents', low],
      ['budget_high_cents', high],
    ] as const) {
      if (cents !== null && cents % 100 !== 0) {
        throw AppError.validation({ [name]: '预算必须为整元（分的值需被 100 整除）' });
      }
    }
    runCore(() => validateBudgetRange(low, high));
    writes.push({
      register: planRegisterPath('budget'),
      value: {
        minYuan: low === null ? null : low / 100,
        maxYuan: high === null ? null : high / 100,
      },
    });
  }
  if (payload.preferences !== undefined) {
    writes.push({ register: planRegisterPath('preferences'), value: payload.preferences });
  }
  if (payload.accommodation_standard !== undefined) {
    writes.push({
      register: planRegisterPath('accommodationStandard'),
      value: payload.accommodation_standard,
    });
  }
  if (payload.origin_coords !== undefined) {
    writes.push({ register: planRegisterPath('originCoords'), value: payload.origin_coords });
  }
  if (payload.member_roles !== undefined) {
    writes.push({ register: planRegisterPath('memberRoles'), value: payload.member_roles });
  }
  if (payload.notes !== undefined) {
    writes.push({ register: planRegisterPath('notes'), value: payload.notes });
  }
  if (writes.length === 0) {
    throw AppError.validation({ fields: { _root: '至少提供一个要更新的字段' } }, '命令参数校验失败');
  }
  return {
    writes,
    result: { updated_registers: writes.map((write) => write.register) },
  };
}

async function buildPlanLifecycle(
  ctx: BoundCommandContext,
  deleted: boolean,
  lifecycle: { deleted: boolean; deletedAt: string | null },
) {
  let revokedShareLinks = 0;
  if (deleted) {
    // 共享计划进入回收站：立即撤销所有公开分享链接（冻结分享一并撤销，后续彻底删除无需再解除引用）；
    // 同步绑定、账号成员与本地副本保持不变，恢复后链接不会自动重新生效。
    revokedShareLinks = await ctx.tx.exec(
      'UPDATE share_links SET revoked = 1, revoked_at = ? WHERE plan_id = ? AND revoked = 0',
      [ctx.now, ctx.planId],
    );
  }
  await writeAudit(ctx.tx, {
    actorUserId: ctx.actorUserId,
    actorRole: ctx.actorPlatformRole,
    action: deleted ? 'plan.lifecycle.delete' : 'plan.lifecycle.restore',
    targetType: 'plan',
    targetId: ctx.planId,
    result: 'success',
    afterSnapshot: {
      deleted,
      deleted_at: lifecycle.deletedAt,
      revoked_share_links: revokedShareLinks,
      shared_plan: true,
    },
    reason: deleted ? 'shared_plan_soft_delete' : null,
    ip: ctx.actorIp,
    userAgent: ctx.actorUserAgent,
    requestId: ctx.actorRequestId,
  });
  return {
    writes: [{ register: planRegisterPath('lifecycle'), value: lifecycle }],
    result: { deleted, deleted_at: lifecycle.deletedAt, revoked_share_links: revokedShareLinks },
    auditAfter: { revoked_share_links: revokedShareLinks },
  };
}

function buildMemberAdd(ctx: BoundCommandContext, payload: z.infer<typeof memberAddPayloadSchema>) {
  let maxSeq = -1;
  for (const [path, register] of Object.entries(ctx.projection.registers)) {
    if (!/^member\/.+\/profile$/.test(path) || register.status !== 'resolved') continue;
    const profile = register.value as MemberProfileValue | undefined;
    if (profile && typeof profile.seq === 'number' && profile.seq > maxSeq) maxSeq = profile.seq;
  }
  const seq = payload.seq ?? maxSeq + 1;
  const memberId = newId('mem');
  return {
    writes: [
      {
        register: memberRegisterPath(memberId, 'profile'),
        value: { displayName: payload.display_name, seq },
      },
      { register: memberRegisterPath(memberId, 'role'), value: payload.role },
      { register: memberRegisterPath(memberId, 'lifecycle'), value: { status: 'active' } },
    ],
    result: { member_id: memberId, member: { member_id: memberId, display_name: payload.display_name, role: payload.role, seq } },
    auditAfter: { member_id: memberId },
  };
}

function requireMutableMember(
  projection: PlanProjection,
  memberId: string,
  actorRole?: MemberRole,
): void {
  const profile = getProjectedRegister(projection, memberRegisterPath(memberId, 'profile'));
  const role = getProjectedRegister(projection, memberRegisterPath(memberId, 'role'));
  if (profile.status === 'absent' && role.status === 'absent') {
    throw new AppError(404, 'NOT_FOUND', { reason: 'member_not_found', member_id: memberId }, '成员不存在');
  }
  const restriction =
    actorRole === undefined ? null : memberRoleRestrictionReason(projection, memberId, actorRole);
  if (
    restriction === 'owner_member_immutable' ||
    (actorRole === undefined && role.status === 'resolved' && role.value === 'owner')
  ) {
    throw new AppError(
      409,
      'CONFLICT',
      { reason: 'owner_member_protected', member_id: memberId },
      '绑定账号的 owner 成员不能通过匿名成员命令修改',
    );
  }
  if (restriction === 'role_not_higher') {
    throw AppError.forbidden(
      { reason: 'role_not_higher', member_id: memberId },
      '不能操作同级或更高角色的成员',
    );
  }
}

function buildMemberUpdate(ctx: BoundCommandContext, payload: z.infer<typeof memberUpdatePayloadSchema>) {
  requireMutableMember(ctx.projection, payload.member_id, ctx.memberRole);
  if (payload.display_name === undefined && payload.seq === undefined && payload.role === undefined) {
    throw AppError.validation({ fields: { _root: '至少提供一个要更新的字段' } }, '命令参数校验失败');
  }
  const writes: { register: string; value: unknown }[] = [];
  if (payload.display_name !== undefined || payload.seq !== undefined) {
    const current = getProjectedRegister(
      ctx.projection,
      memberRegisterPath(payload.member_id, 'profile'),
    );
    if (current.status !== 'resolved') {
      throw new AppError(
        409,
        'CONFLICT',
        { reason: 'member_profile_unresolved', member_id: payload.member_id, status: current.status },
        '成员资料存在冲突，请先解决冲突',
      );
    }
    const currentProfile = current.value as MemberProfileValue;
    writes.push({
      register: memberRegisterPath(payload.member_id, 'profile'),
      value: {
        displayName: payload.display_name ?? currentProfile.displayName,
        seq: payload.seq ?? currentProfile.seq,
      },
    });
  }
  if (payload.role !== undefined) {
    writes.push({ register: memberRegisterPath(payload.member_id, 'role'), value: payload.role });
  }
  return {
    writes,
    result: { member_id: payload.member_id, updated_registers: writes.map((write) => write.register) },
    auditAfter: { member_id: payload.member_id },
  };
}

function buildMemberRemove(ctx: BoundCommandContext, payload: z.infer<typeof memberRemovePayloadSchema>) {
  requireMutableMember(ctx.projection, payload.member_id, ctx.memberRole);
  return {
    writes: [
      {
        register: memberRegisterPath(payload.member_id, 'lifecycle'),
        value: { status: 'left' },
      },
    ],
    result: { member_id: payload.member_id, status: 'left' },
    auditAfter: { member_id: payload.member_id },
    accountLinks: { [payload.member_id]: null },
  };
}

function buildMemberLeave(ctx: BoundCommandContext) {
  const memberId = ctx.actorMemberId;
  requireMutableMember(ctx.projection, memberId);
  return {
    writes: [
      {
        register: memberRegisterPath(memberId, 'lifecycle'),
        value: { status: 'left' },
      },
    ],
    result: { member_id: memberId, status: 'left' },
    auditAfter: { member_id: memberId },
    accountLinks: { [memberId]: null },
  };
}

function buildMemberUnlink(ctx: BoundCommandContext, payload: z.infer<typeof memberUnlinkPayloadSchema>) {
  requireMutableMember(ctx.projection, payload.member_id, ctx.memberRole);
  const prefix = `member/${escapePathSegment(payload.member_id)}`;
  const projected = getProjectedRegister(ctx.projection, memberRegisterPath(payload.member_id, 'profile'));
  if (projected.status !== 'resolved') {
    throw new AppError(
      409,
      'CONFLICT',
      { reason: 'member_profile_unresolved', member_id: payload.member_id, status: projected.status },
      '成员资料存在冲突，无法解绑账号',
    );
  }
  return {
    writes: [{ register: `${prefix}/profile`, value: projected.value }],
    result: { member_id: payload.member_id, linked: false },
    auditAfter: { member_id: payload.member_id, account_linked: false },
    accountLinks: { [payload.member_id]: null },
  };
}

/** 从同步投影的计划寄存器重建行程编译所需的计划上下文。 */
function projectedPlanContext(projection: PlanProjection): Record<string, unknown> {
  const valueOf = (field: Parameters<typeof planRegisterPath>[0]): unknown => {
    const register = getProjectedRegister(projection, planRegisterPath(field));
    return register.status === 'resolved' ? register.value : undefined;
  };
  const dates = valueOf('dates') as { from?: string | null; to?: string | null } | undefined;
  const budget = valueOf('budget') as { minYuan?: number | null; maxYuan?: number | null } | undefined;
  return {
    title: valueOf('title'),
    origin: valueOf('origin'),
    destinations: valueOf('destinations'),
    date_from: dates?.from ?? undefined,
    date_to: dates?.to ?? undefined,
    travelers: valueOf('travelers'),
    budget_min: budget?.minYuan ?? undefined,
    budget_max: budget?.maxYuan ?? undefined,
  };
}

/**
 * 快照回收的投影写入：保留当前生效行、被引用（草稿/冻结分享/派生）的行、
 * 以及最新 1 条未被引用的快照，其余追加墓碑 lifecycle 写入。
 */
async function snapshotGcWrites(
  ctx: BoundCommandContext,
  activeId: string,
  extraNewest: string[] = [],
): Promise<{ register: string; value: unknown }[]> {
  const dbRows = await ctx.tx.query<{ id: string }>(
    `SELECT id FROM itinerary_versions
      WHERE plan_id = ? AND kind = 'snapshot' AND deleted_at IS NULL
      ORDER BY created_at DESC, id DESC`,
    [ctx.planId],
  );
  const candidates: string[] = [];
  for (const id of [...extraNewest, ...dbRows.rows.map((row) => String(row.id))]) {
    if (!candidates.includes(id)) candidates.push(id);
  }
  const refRows = await ctx.tx.query<{ id: string | null }>(
    `SELECT base_version_id AS id FROM drafts WHERE plan_id = ? AND base_version_id IS NOT NULL
     UNION SELECT adopted_version_id AS id FROM drafts WHERE plan_id = ? AND adopted_version_id IS NOT NULL
     UNION SELECT frozen_version_id AS id FROM share_links WHERE plan_id = ? AND frozen_version_id IS NOT NULL
     UNION SELECT derived_from_version_id AS id FROM itinerary_versions
       WHERE plan_id = ? AND derived_from_version_id IS NOT NULL`,
    [ctx.planId, ctx.planId, ctx.planId, ctx.planId],
  );
  const referenced = new Set<string>();
  for (const row of refRows.rows) if (row.id) referenced.add(String(row.id));

  const writes: { register: string; value: unknown }[] = [];
  let keptUnreferenced = false;
  for (const id of candidates) {
    if (id === activeId) continue;
    if (referenced.has(id)) continue;
    if (!keptUnreferenced) {
      keptUnreferenced = true;
      continue;
    }
    const content = versionContent(ctx.projection, id);
    // 存档（命名 / 自动）按自身保留规则管理，不参与未引用快照回收。
    if (!content || content.kind !== 'snapshot' || content.archiveKind || versionDeleted(ctx.projection, id)) continue;
    writes.push({
      register: itineraryVersionRegisterPath(id, 'lifecycle'),
      value: { deleted: true, deletedAt: ctx.now },
    });
  }
  return writes;
}

async function buildVersionCreate(ctx: BoundCommandContext, payload: z.infer<typeof versionCreatePayloadSchema>) {
  assertExpectedActiveVersion(ctx.projection, payload.expected_active_version_id, 'version.create');
  let kind: 'version' | 'snapshot' = payload.kind === 'snapshot' ? 'snapshot' : 'version';
  const planContext = projectedPlanContext(ctx.projection);
  let rawTrip: unknown;
  let derivedFrom: string | null = payload.base_version_id ?? null;
  if (payload.ops) {
    const baseId =
      payload.base_version_id ??
      (ctx.projection.activeVersionId && ctx.projection.activeVersionStatus === 'active'
        ? ctx.projection.activeVersionId
        : null);
    const base = baseId ? versionContent(ctx.projection, baseId) : undefined;
    if (!baseId || !base || versionDeleted(ctx.projection, baseId)) {
      throw new AppError(
        409,
        'CONFLICT',
        { reason: 'base_version_missing', base_version_id: baseId },
        '基准行程版本不存在',
      );
    }
    // 派生关系只指向编号版本：基于快照的编辑归一到该快照的基线版本。
    derivedFrom = base.kind === 'snapshot' ? (base.derivedFromVersionId ?? null) : baseId;
    const baseTrip = base.data as unknown;
    if (!isTripV1(baseTrip)) {
      throw AppError.validation({ reason: 'base_not_trip_v1' }, '基准版本不是行程作者态');
    }
    try {
      rawTrip = applyTripOps(baseTrip, payload.ops as unknown as TripOp[]);
    } catch (error) {
      if (error instanceof TripOpError) {
        throw AppError.validation({ reason: 'trip_op_invalid' }, error.message);
      }
      throw error;
    }
  } else {
    if (payload.base_version_id) {
      const base = versionContent(ctx.projection, payload.base_version_id);
      if (!base || versionDeleted(ctx.projection, payload.base_version_id)) {
        throw new AppError(
          409,
          'CONFLICT',
          { reason: 'base_version_missing', base_version_id: payload.base_version_id },
          '基准行程版本不存在',
        );
      }
      derivedFrom = base.kind === 'snapshot' ? (base.derivedFromVersionId ?? null) : payload.base_version_id;
    }
    rawTrip = payload.payload;
  }
  let prepared: ReturnType<typeof prepareStoredTrip>;
  try {
    prepared = prepareStoredTrip(rawTrip, planContext);
  } catch (error) {
    throw AppError.validation(
      { reason: 'trip_v1_invalid' },
      error instanceof Error ? error.message : '行程校验未通过',
    );
  }
  const trip = prepared.trip;
  const view = prepared.view;
  const fingerprint = fingerprintTripData(view);
  const reportInput =
    typeof payload.import_report === 'object' && payload.import_report !== null && !Array.isArray(payload.import_report)
      ? (payload.import_report as Record<string, unknown>)
      : {};
  const existingIssues = Array.isArray(reportInput['issues']) ? (reportInput['issues'] as TripIssue[]) : [];
  const issues = mergeTripIssues(existingIssues, prepared.diagnostics.issues);
  const importReport: Record<string, unknown> = {
    ...reportInput,
    issues,
    geometry: prepared.diagnostics.geometry,
    origin_state: prepared.diagnostics.origin_state,
  };
  const versionId = newId('itin');
  const title = trip.title.trim().length > 0 ? trip.title.trim() : '未命名行程';

  const activeId =
    ctx.projection.activeVersionId && ctx.projection.activeVersionStatus === 'active'
      ? ctx.projection.activeVersionId
      : null;
  const activeContent = activeId ? versionContent(ctx.projection, activeId) : undefined;
  const activeAlive = Boolean(activeId && activeContent && !versionDeleted(ctx.projection, activeId));
  const keepActive = (targetId: string, targetKind: 'version' | 'snapshot') => ({
    writes: [{ register: planRegisterPath('activeVersionId'), value: targetId }],
    result: { version_id: targetId, active_version_id: targetId, kind: targetKind },
    auditAfter: { version_id: targetId },
  });

  const content: ItineraryVersionContentValue = {
    kind,
    derivedFromVersionId: derivedFrom,
    title,
    dayCount: trip.days.length,
    // 只存行程作者态（唯一真源）；只读视图由读取方编译。
    data: trip as unknown as ItineraryVersionContentValue['data'],
    phases: prepared.phases as unknown as ItineraryVersionContentValue['phases'],
    fingerprint,
    contractVersion: view.contract_version ?? CONTRACT_VERSION,
    rendererVersion: view.renderer_version ?? RENDERER_VERSION,
    source: payload.source ?? (kind === 'snapshot' ? 'manual' : 'import'),
    importLevel: payload.import_level ?? 'L0',
    importReport: importReport as unknown as ItineraryVersionContentValue['importReport'],
    note: kind === 'snapshot' ? null : payload.note?.trim() ? payload.note.trim() : null,
    createdByMemberId: ctx.actorMemberId,
  };

  if (kind === 'snapshot' && !derivedFrom) {
    // 历史快照可能缺少派生基线：优先回退到计划内任一有效编号版本，仍无编号版本时落成编号版本，
    // 不因派生基线缺失把正常手动修改误报为「保存失败」。
    derivedFrom = findAnyNumberedVersionId(ctx.projection);
    if (!derivedFrom) kind = 'version';
  }

  if (kind === 'snapshot' && derivedFrom) {
    const baseline = versionContent(ctx.projection, derivedFrom);
    if (!baseline || baseline.kind === 'snapshot' || versionDeleted(ctx.projection, derivedFrom)) {
      throw new AppError(
        409,
        'CONFLICT',
        { reason: 'base_version_missing', base_version_id: derivedFrom },
        '基线行程版本不存在，无法保存未封存的修改',
      );
    }
    // 改回基线内容：不新增快照，直接回到基线版本。
    if (fingerprint === baseline.fingerprint) {
      return {
        writes: [
          { register: planRegisterPath('activeVersionId'), value: derivedFrom },
          ...(await snapshotGcWrites(ctx, derivedFrom)),
        ],
        result: { version_id: derivedFrom, active_version_id: derivedFrom, kind: 'version' },
        auditAfter: { version_id: derivedFrom },
      };
    }
    if (
      activeAlive &&
      activeContent?.kind === 'snapshot' &&
      activeContent.fingerprint === fingerprint &&
      activeId
    ) {
      return keepActive(activeId, 'snapshot');
    }
    return {
      writes: [
        { register: itineraryVersionRegisterPath(versionId, 'content'), value: content },
        {
          register: itineraryVersionRegisterPath(versionId, 'lifecycle'),
          value: { deleted: false, deletedAt: null },
        },
        { register: planRegisterPath('activeVersionId'), value: versionId },
        ...(await snapshotGcWrites(ctx, versionId, [versionId])),
      ],
      result: { version_id: versionId, active_version_id: versionId, kind: 'snapshot' },
      auditAfter: { version_id: versionId },
    };
  }

  // 编号版本：当前生效的已是同内容的编号版本时视为无变化；同内容快照则封存成编号版本。
  if (
    activeAlive &&
    activeContent &&
    activeContent.kind !== 'snapshot' &&
    activeContent.fingerprint === fingerprint &&
    activeId
  ) {
    return keepActive(activeId, 'version');
  }
  return {
    writes: [
      { register: itineraryVersionRegisterPath(versionId, 'content'), value: content },
      {
        register: itineraryVersionRegisterPath(versionId, 'lifecycle'),
        value: { deleted: false, deletedAt: null },
      },
      { register: planRegisterPath('activeVersionId'), value: versionId },
      ...(await snapshotGcWrites(ctx, versionId)),
    ],
    result: { version_id: versionId, active_version_id: versionId, kind: 'version' },
    auditAfter: { version_id: versionId },
  };
}

async function buildVersionSetPhases(
  ctx: BoundCommandContext,
  payload: z.infer<typeof versionSetPhasesPayloadSchema>,
) {
  assertExpectedActiveVersion(ctx.projection, payload.expected_active_version_id, 'version.set_phases');
  const activeId = ctx.projection.activeVersionId;
  if (!activeId) {
    throw new AppError(404, 'NOT_FOUND', { reason: 'no_active_version' }, '当前计划没有生效的行程版本，无法设置阶段');
  }
  if (payload.base_version_id && payload.base_version_id !== activeId) {
    throw new AppError(
      409,
      'CONFLICT',
      { reason: 'base_version_mismatch', base_version_id: payload.base_version_id, current_active_version_id: activeId },
      '基准行程版本已变化，请刷新后重试',
    );
  }
  const active = versionContent(ctx.projection, activeId);
  if (!active || versionDeleted(ctx.projection, activeId)) {
    throw new AppError(
      409,
      'CONFLICT',
      { reason: 'active_version_content_missing', active_version_id: activeId },
      '当前生效行程版本内容缺失',
    );
  }
  // 生效的是快照时，派生版本归一到快照的基线编号版本（派生关系只指向编号版本）。
  const baselineId =
    active.kind === 'snapshot' ? (active.derivedFromVersionId ?? null) : activeId;
  const baseline = baselineId ? versionContent(ctx.projection, baselineId) : undefined;
  if (!baselineId || !baseline || baseline.kind === 'snapshot' || versionDeleted(ctx.projection, baselineId)) {
    throw new AppError(
      409,
      'CONFLICT',
      { reason: 'base_version_missing', base_version_id: baselineId },
      '基线行程版本不存在，无法更新阶段',
    );
  }
  const versionId = newId('itin');
  const phases = payload.phases as unknown as ItineraryVersionContentValue['phases'];
  const content: ItineraryVersionContentValue = {
    ...active,
    kind: 'version',
    derivedFromVersionId: baselineId,
    phases,
    note: `阶段更新（派生自 ${baselineId}）`,
    createdByMemberId: ctx.actorMemberId,
  };
  return {
    writes: [
      { register: itineraryVersionRegisterPath(versionId, 'content'), value: content },
      {
        register: itineraryVersionRegisterPath(versionId, 'lifecycle'),
        value: { deleted: false, deletedAt: null },
      },
      { register: planRegisterPath('activeVersionId'), value: versionId },
      ...(await snapshotGcWrites(ctx, versionId)),
    ],
    result: { version_id: versionId, active_version_id: versionId, phases: payload.phases },
    auditAfter: { version_id: versionId, derived_from: baselineId },
  };
}

function buildVersionActivate(ctx: BoundCommandContext, payload: z.infer<typeof versionRefPayloadSchema>) {
  assertExpectedActiveVersion(ctx.projection, payload.expected_active_version_id, 'version.activate');
  const content = versionContent(ctx.projection, payload.version_id);
  if (!content) {
    throw new AppError(404, 'NOT_FOUND', { reason: 'version_not_found', version_id: payload.version_id }, '行程版本不存在');
  }
  if (versionDeleted(ctx.projection, payload.version_id)) {
    throw new AppError(409, 'CONFLICT', { reason: 'version_deleted', version_id: payload.version_id }, '已删除的行程版本不能设为生效');
  }
  if (content.kind === 'snapshot') {
    throw AppError.validation(
      { reason: 'snapshot_not_activatable', version_id: payload.version_id },
      '未封存的当前内容不能设为历史版本',
    );
  }
  return {
    writes: [{ register: planRegisterPath('activeVersionId'), value: payload.version_id }],
    result: { version_id: payload.version_id, active_version_id: payload.version_id },
    auditAfter: { version_id: payload.version_id },
  };
}

async function buildVersionDelete(ctx: BoundCommandContext, payload: z.infer<typeof versionRefPayloadSchema>) {
  assertExpectedActiveVersion(ctx.projection, payload.expected_active_version_id, 'version.delete');
  const content = versionContent(ctx.projection, payload.version_id);
  if (!content) {
    throw new AppError(404, 'NOT_FOUND', { reason: 'version_not_found', version_id: payload.version_id }, '行程版本不存在');
  }
  if (content.kind === 'snapshot') {
    throw AppError.validation(
      { reason: 'snapshot_not_deletable', version_id: payload.version_id },
      '未封存的当前内容不是历史版本，不能删除',
    );
  }
  const activeIdNow = ctx.projection.activeVersionId ?? null;
  const activeContentNow = activeIdNow ? versionContent(ctx.projection, activeIdNow) : undefined;
  if (
    activeIdNow &&
    activeContentNow?.kind === 'snapshot' &&
    activeContentNow.derivedFromVersionId === payload.version_id
  ) {
    throw new AppError(
      409,
      'CONFLICT',
      { reason: 'snapshot_baseline_in_use', version_id: payload.version_id },
      '当前未封存内容基于该版本，不能删除',
    );
  }
  const writes: { register: string; value: unknown }[] = [
    {
      register: itineraryVersionRegisterPath(payload.version_id, 'lifecycle'),
      value: { deleted: true, deletedAt: ctx.now },
    },
  ];
  let nextActive: string | null = activeIdNow;
  if (nextActive === payload.version_id) {
    const remaining = await ctx.tx.query<{ id: string }>(
      `SELECT id FROM itinerary_versions
        WHERE plan_id = ? AND id <> ? AND deleted_at IS NULL AND kind = 'version'
        ORDER BY version_no DESC, id ASC LIMIT 1`,
      [ctx.planId, payload.version_id],
    );
    nextActive = remaining.rows[0]?.id ?? null;
    writes.push({ register: planRegisterPath('activeVersionId'), value: nextActive });
  }
  return {
    writes,
    result: { version_id: payload.version_id, active_version_id: nextActive },
    auditAfter: { version_id: payload.version_id, active_version_id: nextActive },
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

async function buildExpenseUpdate(ctx: BoundCommandContext, payload: z.infer<typeof expenseUpdatePayloadSchema>) {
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

function buildExpenseLifecycle(ctx: BoundCommandContext, expenseId: string, deleted: boolean) {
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

function requireLiveExpenseRevision(ctx: BoundCommandContext, expenseId: string): ExpenseRevisionValue {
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

async function buildAttachmentAdd(
  ctx: BoundCommandContext,
  payload: z.infer<typeof attachmentAddPayloadSchema>,
) {
  const existing = requireLiveExpenseRevision(ctx, payload.expense_id);
  const attachmentId = payload.attachment_id ?? newId('att');
  const metaRegister = attachmentRegisterPath(attachmentId, 'meta');
  const existingMeta = getProjectedRegister(ctx.projection, metaRegister);
  if (existingMeta.status === 'conflict') {
    throw new AppError(
      409,
      'CONFLICT',
      { reason: 'attachment_meta_conflict', attachment_id: attachmentId, register: metaRegister },
      '附件存在冲突，请先解决冲突',
    );
  }
  if (existingMeta.status === 'resolved') {
    throw new AppError(409, 'CONFLICT', { reason: 'attachment_exists', attachment_id: attachmentId }, '附件已存在');
  }
  if (existing.attachmentIds.length >= 100) {
    throw new AppError(409, 'CONFLICT', { reason: 'attachment_limit_reached', expense_id: payload.expense_id }, '账单附件数量已达上限');
  }
  const blob = await findRegisteredBlob(ctx.tx, ctx.library.id, payload.sha256);
  if (
    !blob
    || Number(blob.byte_size) !== payload.byte_size
    || String(blob.mime_type) !== payload.mime_type
  ) {
    // 缺失、未在本库上传登记、跨库/跨账号引用与元数据不一致统一返回同一错误，消除存在性探测。
    throw blobUnavailableError();
  }
  const revision: ExpenseRevisionValue = {
    ...existing,
    attachmentIds: [...existing.attachmentIds.filter((id) => id !== attachmentId), attachmentId],
  };
  await ctx.tx.exec(
    `INSERT INTO sync_blob_refs (ref_id, sha256, library_id, plan_id, attachment_id, expense_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (ref_id) DO NOTHING`,
    [`${ctx.planId}:${attachmentId}:${payload.sha256}`, payload.sha256, ctx.library.id, ctx.planId, attachmentId, payload.expense_id, ctx.now],
  );
  return {
    writes: [
      {
        register: metaRegister,
        value: {
          fileName: payload.file_name,
          mimeType: payload.mime_type,
          createdAt: ctx.now,
          byteSize: payload.byte_size,
          sha256: `sha256:${payload.sha256}`,
        },
      },
      { register: attachmentRegisterPath(attachmentId, 'lifecycle'), value: { deleted: false, deletedAt: null } },
      { register: expenseRegisterPath(payload.expense_id, 'revision'), value: revision },
    ],
    result: {
      attachment_id: attachmentId,
      expense_id: payload.expense_id,
      attachment_ids: revision.attachmentIds,
      sha256: payload.sha256,
    },
    auditAfter: { attachment_id: attachmentId, expense_id: payload.expense_id },
  };
}

async function buildAttachmentDelete(
  ctx: BoundCommandContext,
  payload: z.infer<typeof attachmentDeletePayloadSchema>,
) {
  const existing = requireLiveExpenseRevision(ctx, payload.expense_id);
  if (!existing.attachmentIds.includes(payload.attachment_id)) {
    throw new AppError(
      404,
      'NOT_FOUND',
      { reason: 'attachment_not_found', attachment_id: payload.attachment_id, expense_id: payload.expense_id },
      '账单未引用该附件',
    );
  }
  const metaRegister = attachmentRegisterPath(payload.attachment_id, 'meta');
  if (getProjectedRegister(ctx.projection, metaRegister).status === 'conflict') {
    throw new AppError(
      409,
      'CONFLICT',
      { reason: 'attachment_meta_conflict', attachment_id: payload.attachment_id, register: metaRegister },
      '附件存在冲突，请先解决冲突',
    );
  }
  const revision: ExpenseRevisionValue = {
    ...existing,
    attachmentIds: existing.attachmentIds.filter((id) => id !== payload.attachment_id),
  };
  await ctx.tx.exec(
    'DELETE FROM sync_blob_refs WHERE library_id = ? AND plan_id = ? AND attachment_id = ?',
    [ctx.library.id, ctx.planId, payload.attachment_id],
  );
  return {
    writes: [
      {
        register: attachmentRegisterPath(payload.attachment_id, 'lifecycle'),
        value: { deleted: true, deletedAt: ctx.now },
      },
      { register: expenseRegisterPath(payload.expense_id, 'revision'), value: revision },
    ],
    result: {
      attachment_id: payload.attachment_id,
      expense_id: payload.expense_id,
      deleted: true,
      attachment_ids: revision.attachmentIds,
    },
    auditAfter: { attachment_id: payload.attachment_id, expense_id: payload.expense_id },
  };
}

const AUTO_ARCHIVE_KEEP_LATEST = 10;
const AUTO_ARCHIVE_MAX_AGE_DAYS = 30;

function aliveProjectedContent(projection: PlanProjection, versionId: string): ItineraryVersionContentValue | undefined {
  const content = versionContent(projection, versionId);
  if (!content || versionDeleted(projection, versionId)) return undefined;
  return content;
}

function findAnyNumberedVersionId(projection: PlanProjection): string | null {
  for (const path of Object.keys(projection.registers).sort()) {
    if (!path.startsWith('itineraryVersion/') || !path.endsWith('/content')) continue;
    const versionId = path.slice('itineraryVersion/'.length, -'/content'.length);
    const content = aliveProjectedContent(projection, versionId);
    if (content && (content.kind ?? 'version') !== 'snapshot') return versionId;
  }
  return null;
}

/** 快照的派生基线只指向编号版本；若历史快照指向了另一个快照则沿链路上溯归一。 */
function resolveNumberedBaseId(projection: PlanProjection, startId: string | null): string | null {
  let cursor = startId;
  const seen = new Set<string>();
  for (let depth = 0; cursor && depth < 20 && !seen.has(cursor); depth += 1) {
    seen.add(cursor);
    const content = aliveProjectedContent(projection, cursor);
    if (!content) break;
    if ((content.kind ?? 'version') !== 'snapshot') return cursor;
    cursor = content.derivedFromVersionId ?? null;
  }
  return findAnyNumberedVersionId(projection);
}

type RegisterWrite = { register: string; value: unknown };

/** 在命令寄存器中写入「当前内容自动存档」，并按最近 10 份 / 30 天规则打墓碑清理旧自动存档。 */
async function buildAutoArchiveWrites(
  ctx: BoundCommandContext,
  trigger: ItineraryArchiveTrigger,
  label: string,
): Promise<{ writes: RegisterWrite[]; autoArchiveId: string | null }> {
  const activeId = ctx.projection.activeVersionStatus === 'active' ? ctx.projection.activeVersionId : null;
  const activeContent = activeId ? aliveProjectedContent(ctx.projection, activeId) : undefined;
  if (!activeId || !activeContent) return { writes: [], autoArchiveId: null };
  const days = (activeContent.data as { days?: unknown } | undefined)?.days;
  if (Array.isArray(days) && days.length === 0) return { writes: [], autoArchiveId: null };

  const autoArchiveId = newId('itin');
  const derivedFrom = resolveNumberedBaseId(ctx.projection, activeId);
  const content: ItineraryVersionContentValue = {
    ...activeContent,
    kind: 'snapshot',
    ...(derivedFrom ? { derivedFromVersionId: derivedFrom } : {}),
    archiveKind: 'auto',
    archiveName: label,
    archiveTrigger: trigger,
    note: activeContent.note ?? null,
    createdByMemberId: ctx.actorMemberId,
  };
  const writes: RegisterWrite[] = [
    { register: itineraryVersionRegisterPath(autoArchiveId, 'content'), value: content },
    {
      register: itineraryVersionRegisterPath(autoArchiveId, 'lifecycle'),
      value: { deleted: false, deletedAt: null },
    },
  ];

  const existingAutoIds = Object.keys(ctx.projection.registers)
    .filter((path) => path.startsWith('itineraryVersion/') && path.endsWith('/content'))
    .map((path) => path.slice('itineraryVersion/'.length, -'/content'.length))
    .filter((id) => id !== autoArchiveId)
    .filter((id) => aliveProjectedContent(ctx.projection, id)?.archiveKind === 'auto');

  const sqlTimes = await ctx.tx.query<{ id: string; created_at: string }>(
    `SELECT id, created_at FROM itinerary_versions WHERE plan_id = ? AND archive_kind = 'auto' AND deleted_at IS NULL`,
    [ctx.planId],
  );
  const timeById = new Map<string, string>(sqlTimes.rows.map((row) => [row.id, row.created_at]));
  timeById.set(autoArchiveId, ctx.now);

  const ordered = [autoArchiveId, ...existingAutoIds].sort((a, b) => {
    const ta = timeById.get(a) ?? '';
    const tb = timeById.get(b) ?? '';
    return tb.localeCompare(ta) || b.localeCompare(a);
  });
  const cutoff = Date.parse(ctx.now) - AUTO_ARCHIVE_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
  for (let index = 1; index < ordered.length; index += 1) {
    const id = ordered[index]!;
    const createdMs = Date.parse(timeById.get(id) ?? '');
    if (index >= AUTO_ARCHIVE_KEEP_LATEST || (Number.isFinite(createdMs) && createdMs < cutoff)) {
      writes.push({
        register: itineraryVersionRegisterPath(id, 'lifecycle'),
        value: { deleted: true, deletedAt: ctx.now },
      });
    }
  }
  return { writes, autoArchiveId };
}

async function buildDraftApplyInCommand(
  ctx: BoundCommandContext,
  draftId: string,
  row: Record<string, unknown>,
  draftPayload: Record<string, unknown>,
  options: { overwrite?: boolean; resolutions?: Record<string, 'draft' | 'current'> },
  issues: TripIssue[],
): Promise<BoundCommandOutput> {
  const activeId = ctx.projection.activeVersionStatus === 'active' ? ctx.projection.activeVersionId : null;
  const currentContent = activeId ? aliveProjectedContent(ctx.projection, activeId) : undefined;
  const currentTrip = (currentContent?.data as unknown as Trip | undefined) ?? null;
  const draftTrip = draftPayload as unknown as Trip;
  const resolutions = options.resolutions ?? {};
  const overwrite = options.overwrite === true;

  const baseVersionId = typeof row['base_version_id'] === 'string' ? row['base_version_id'] : null;
  let baseContent: ItineraryVersionContentValue | undefined;
  if (baseVersionId) {
    baseContent = aliveProjectedContent(ctx.projection, baseVersionId);
    if (!baseContent) {
      throw new AppError(
        409,
        'CONFLICT',
        { reason: 'base_version_missing', base_version_id: baseVersionId, draft_id: draftId },
        '草稿的基准内容已不可用，无法合并；可选择用草稿覆盖当前',
      );
    }
  }

  let mergedTrip: Trip;
  let conflicts: unknown[] = [];
  let unresolvedPaths: string[] = [];
  let identicalToCurrent = false;
  if (!currentTrip || overwrite || !baseContent) {
    mergedTrip = draftTrip;
    identicalToCurrent = currentTrip ? tripValuesEqual(currentTrip, draftTrip) : false;
  } else {
    const result = mergeTripDraft({
      base: baseContent.data as unknown as Trip,
      current: currentTrip,
      draft: draftTrip,
      resolutions,
    });
    mergedTrip = result.merged;
    conflicts = result.conflicts as unknown[];
    unresolvedPaths = unresolvedMergeConflicts(result.conflicts, resolutions).map((item) => item.path);
    identicalToCurrent = result.identicalToCurrent;
  }
  if (unresolvedPaths.length > 0) {
    throw new AppError(
      409,
      'CONFLICT',
      { conflicts, unresolvedPaths },
      '草稿与当前行程有冲突，请先选择保留草稿还是当前内容',
    );
  }
  if (identicalToCurrent) {
    throw AppError.validation({ reason: 'draft_no_changes', draft_id: draftId }, '草稿与当前行程没有差异');
  }

  let prepared: ReturnType<typeof prepareStoredTrip>;
  try {
    prepared = prepareStoredTrip(mergedTrip, projectedPlanContext(ctx.projection));
  } catch (error) {
    throw AppError.validation(
      { reason: 'trip_v1_invalid' },
      error instanceof Error ? error.message : '合并后的行程校验未通过',
    );
  }
  const trip = prepared.trip;
  const view = prepared.view;
  const derivedFromVersionId = resolveNumberedBaseId(
    ctx.projection,
    baseVersionId ?? (currentContent?.derivedFromVersionId ?? activeId),
  );
  const versionId = newId('itin');
  const kind: 'version' | 'snapshot' = derivedFromVersionId ? 'snapshot' : 'version';
  const content: ItineraryVersionContentValue = {
    kind,
    derivedFromVersionId,
    title: trip.title.trim().length > 0 ? trip.title.trim() : '未命名行程',
    dayCount: trip.days.length,
    data: trip as unknown as ItineraryVersionContentValue['data'],
    phases: prepared.phases as unknown as ItineraryVersionContentValue['phases'],
    fingerprint: fingerprintTripData(view),
    contractVersion: view.contract_version ?? CONTRACT_VERSION,
    rendererVersion: view.renderer_version ?? RENDERER_VERSION,
    source: row['source_channel'] === 'manual' ? 'manual' : 'ai',
    importLevel: 'L0',
    importReport: {
      issues: mergeTripIssues(issues, prepared.diagnostics.issues),
      geometry: prepared.diagnostics.geometry,
      origin_state: prepared.diagnostics.origin_state,
    } as unknown as ItineraryVersionContentValue['importReport'],
    note: '应用草稿',
    createdByMemberId: ctx.actorMemberId,
  };

  const createdBy = String(row['created_by']);
  const updatedAt = bumpPrivateDraftTimestamp(ctx.now, String(row['updated_at'] ?? ''));
  const syncSeq = await allocatePrivateDraftSeq(ctx.tx, createdBy);
  const updated = await ctx.tx.exec(
    `UPDATE drafts
        SET status = 'adopted', adopted_version_id = ?, updated_at = ?, writer_id = 'server', sync_seq = ?
      WHERE id = ? AND plan_id = ? AND status = 'pending'`,
    [versionId, updatedAt, syncSeq, draftId, ctx.planId],
  );
  if (updated !== 1) {
    throw AppError.conflict({ reason: 'draft_state_changed', draft_id: draftId }, '草稿状态已变化，本次应用已回滚，请刷新后重试');
  }

  const autoArchive = await buildAutoArchiveWrites(ctx, 'draft_apply', '应用草稿前');
  const gcWrites = await snapshotGcWrites(ctx, versionId, [versionId]);
  return {
    writes: [
      { register: itineraryVersionRegisterPath(versionId, 'content'), value: content },
      { register: itineraryVersionRegisterPath(versionId, 'lifecycle'), value: { deleted: false, deletedAt: null } },
      { register: planRegisterPath('activeVersionId'), value: versionId },
      ...autoArchive.writes,
      ...gcWrites,
    ],
    result: {
      draft_id: draftId,
      version_id: versionId,
      active_version_id: versionId,
      auto_archive_id: autoArchive.autoArchiveId,
      status: 'adopted',
      idempotent: false,
    },
    auditBefore: { draft_id: draftId, status: 'pending', base_version_id: baseVersionId },
    auditAfter: { draft_id: draftId, version_id: versionId, status: 'adopted' },
  };
}

async function loadArchiveContent(ctx: BoundCommandContext, archiveId: string): Promise<ItineraryVersionContentValue> {
  const content = aliveProjectedContent(ctx.projection, archiveId);
  if (!content || !content.archiveKind) throw AppError.notFound('存档不存在');
  return content;
}

async function buildArchiveCreate(
  ctx: BoundCommandContext,
  payload: z.infer<typeof archiveCreatePayloadSchema>,
): Promise<{ writes: RegisterWrite[]; result: Record<string, unknown> }> {
  const activeId = ctx.projection.activeVersionStatus === 'active' ? ctx.projection.activeVersionId : null;
  const activeContent = activeId ? aliveProjectedContent(ctx.projection, activeId) : undefined;
  if (!activeContent) throw AppError.validation({ reason: 'no_active_version' }, '当前还没有行程内容，无法创建存档');
  const archiveId = newId('itin');
  const derivedFrom = resolveNumberedBaseId(ctx.projection, activeId);
  const content: ItineraryVersionContentValue = {
    ...activeContent,
    kind: 'snapshot',
    ...(derivedFrom ? { derivedFromVersionId: derivedFrom } : {}),
    archiveKind: 'named',
    archiveName: payload.name.trim(),
    source: 'manual',
    note: payload.note?.trim() ? payload.note.trim() : activeContent.note,
    createdByMemberId: ctx.actorMemberId,
  };
  delete content.archiveTrigger;
  return {
    writes: [
      { register: itineraryVersionRegisterPath(archiveId, 'content'), value: content },
      { register: itineraryVersionRegisterPath(archiveId, 'lifecycle'), value: { deleted: false, deletedAt: null } },
    ],
    result: { version_id: archiveId },
  };
}

async function buildArchiveRestore(
  ctx: BoundCommandContext,
  payload: z.infer<typeof archiveRestorePayloadSchema>,
): Promise<{ writes: RegisterWrite[]; result: Record<string, unknown> }> {
  assertExpectedActiveVersion(ctx.projection, payload.expected_active_version_id, 'archive.restore');
  const archive = await loadArchiveContent(ctx, payload.archive_id);
  let prepared: ReturnType<typeof prepareStoredTrip>;
  try {
    prepared = prepareStoredTrip(archive.data, projectedPlanContext(ctx.projection));
  } catch (error) {
    throw AppError.validation(
      { reason: 'trip_v1_invalid' },
      error instanceof Error ? error.message : '存档内容校验未通过',
    );
  }
  const autoArchive = await buildAutoArchiveWrites(ctx, 'archive_restore', '恢复存档前');
  const versionId = newId('itin');
  const derivedFromVersionId = resolveNumberedBaseId(
    ctx.projection,
    archive.derivedFromVersionId ?? ctx.projection.activeVersionId,
  );
  const kind: 'version' | 'snapshot' = derivedFromVersionId ? 'snapshot' : 'version';
  const content: ItineraryVersionContentValue = {
    kind,
    derivedFromVersionId,
    title: prepared.trip.title.trim() || archive.title,
    dayCount: prepared.trip.days.length,
    data: prepared.trip as unknown as ItineraryVersionContentValue['data'],
    phases: prepared.phases as unknown as ItineraryVersionContentValue['phases'],
    fingerprint: fingerprintTripData(prepared.view),
    contractVersion: prepared.view.contract_version ?? CONTRACT_VERSION,
    rendererVersion: prepared.view.renderer_version ?? RENDERER_VERSION,
    source: 'restore',
    importLevel: archive.importLevel ?? 'L0',
    ...(archive.importReport !== undefined ? { importReport: archive.importReport } : {}),
    note: archive.note ?? null,
    createdByMemberId: ctx.actorMemberId,
  };
  const gcWrites = await snapshotGcWrites(ctx, versionId, [versionId]);
  return {
    writes: [
      { register: itineraryVersionRegisterPath(versionId, 'content'), value: content },
      { register: itineraryVersionRegisterPath(versionId, 'lifecycle'), value: { deleted: false, deletedAt: null } },
      { register: planRegisterPath('activeVersionId'), value: versionId },
      ...autoArchive.writes,
      ...gcWrites,
    ],
    result: { version_id: versionId, auto_archive_id: autoArchive.autoArchiveId },
  };
}

async function buildArchivePromote(
  ctx: BoundCommandContext,
  payload: z.infer<typeof archivePromotePayloadSchema>,
): Promise<{ writes: RegisterWrite[]; result: Record<string, unknown> }> {
  const archive = await loadArchiveContent(ctx, payload.archive_id);
  if (archive.archiveKind !== 'auto') {
    throw AppError.validation({ reason: 'not_auto_archive' }, '只有自动存档可以保留为命名存档');
  }
  const content: ItineraryVersionContentValue = {
    ...archive,
    archiveKind: 'named',
    archiveName: payload.name.trim(),
  };
  delete content.archiveTrigger;
  return {
    writes: [{ register: itineraryVersionRegisterPath(payload.archive_id, 'content'), value: content }],
    result: { version_id: payload.archive_id },
  };
}

async function buildArchiveDelete(
  ctx: BoundCommandContext,
  payload: z.infer<typeof archiveDeletePayloadSchema>,
): Promise<{ writes: RegisterWrite[]; result: Record<string, unknown> }> {
  const archive = await loadArchiveContent(ctx, payload.archive_id);
  const allowed =
    ctx.memberRole === 'owner' ||
    ctx.memberRole === 'admin' ||
    (archive.createdByMemberId !== null && archive.createdByMemberId === ctx.actorMemberId);
  if (!allowed) {
    throw AppError.forbidden(
      { reason: 'archive_delete_forbidden', archive_id: payload.archive_id },
      '只有存档创建者或计划所有者/管理员可以删除存档',
    );
  }
  return {
    writes: [
      {
        register: itineraryVersionRegisterPath(payload.archive_id, 'lifecycle'),
        value: { deleted: true, deletedAt: ctx.now },
      },
    ],
    result: { version_id: payload.archive_id },
  };
}

function buildDraftAdopt(ctx: BoundCommandContext, payload: z.infer<typeof draftAdoptPayloadSchema>) {
  const draftId = payload.draft_id;
  return (async () => {
    const result = await ctx.tx.query<Record<string, unknown>>(
      `SELECT id, plan_id, version_no, base_version_id, payload, issues, source_channel, status, expires_at, adopted_version_id,
              created_by, updated_at
       FROM drafts WHERE id = ? AND plan_id = ?`,
      [draftId, ctx.planId],
    );
    const row = result.rows[0];
    if (!row) {
      throw AppError.notFound('草稿不存在');
    }
    // 草稿仅作者本人可见：不是作者的采纳请求按不存在处理，不泄露草稿存在。
    if (row['created_by'] !== ctx.actorUserId) {
      throw AppError.notFound('草稿不存在');
    }
    const status = typeof row['status'] === 'string' ? row['status'] : '';
    const adoptedVersionId =
      typeof row['adopted_version_id'] === 'string' && row['adopted_version_id'].length > 0
        ? row['adopted_version_id']
        : null;
    if (status === 'adopted') {
      if (!adoptedVersionId) {
        throw AppError.conflict({ reason: 'draft_state_changed', draft_id: draftId }, '草稿状态异常，无法重放采纳');
      }
      return {
        writes: [],
        replay: true,
        result: {
          draft_id: draftId,
          version_id: adoptedVersionId,
          active_version_id: adoptedVersionId,
          status: 'adopted',
          idempotent: true,
        },
      };
    }
    if (status === 'revoked') {
      throw AppError.conflict({ reason: 'draft_revoked', draft_id: draftId }, '草稿已被撤回，无法采纳');
    }
    if (status === 'rejected') {
      throw AppError.conflict({ reason: 'draft_rejected', draft_id: draftId }, '草稿已被打回，不能采纳');
    }
    if (status === 'discarded') {
      throw AppError.conflict({ reason: 'draft_discarded', draft_id: draftId }, '草稿已放弃，不能采纳');
    }
    if (status !== 'pending') {
      throw AppError.conflict({ reason: 'draft_state_changed', draft_id: draftId }, '草稿状态已变化，请刷新后重试');
    }
    const expiresAt = typeof row['expires_at'] === 'string' ? row['expires_at'] : '';
    if (isDraftExpired(status, expiresAt, ctx.now)) {
      throw AppError.gone('DRAFT_EXPIRED', { reason: 'draft_expired', draft_id: draftId }, '草稿已过期');
    }
    let issues: TripIssue[] = [];
    if (typeof row['issues'] === 'string' && row['issues'].trim().length > 0) {
      try {
        const parsedIssues = JSON.parse(row['issues']) as unknown;
        if (Array.isArray(parsedIssues)) issues = parsedIssues as TripIssue[];
      } catch {
        issues = [];
      }
    }
    if (typeof row['payload'] !== 'string') {
      throw AppError.validation({ payload: '草稿载荷格式不正确' });
    }
    let draftPayload: Record<string, unknown>;
    try {
      const parsedPayload = JSON.parse(row['payload']) as unknown;
      if (!parsedPayload || typeof parsedPayload !== 'object' || Array.isArray(parsedPayload)) {
        throw new Error('not an object');
      }
      draftPayload = parsedPayload as Record<string, unknown>;
    } catch {
      throw AppError.validation({ payload: '草稿载荷格式不正确' });
    }
    assertExpectedActiveVersion(ctx.projection, payload.expected_active_version_id, 'draft.adopt');

    if (payload.mode === 'apply') {
      return buildDraftApplyInCommand(ctx, draftId, row, draftPayload, payload, issues);
    }

    let prepared: ReturnType<typeof prepareStoredTrip>;
    try {
      prepared = prepareStoredTrip(draftPayload, projectedPlanContext(ctx.projection));
    } catch (error) {
      throw AppError.validation(
        { reason: 'trip_v1_invalid' },
        error instanceof Error ? error.message : '草稿不是有效的行程',
      );
    }
    const trip = prepared.trip;
    const view = prepared.view;
    const fingerprint = fingerprintTripData(view);
    const title = trip.title.trim().length > 0 ? trip.title.trim() : '未命名行程';
    const baseVersionNo = Number(row['version_no'] ?? 0);
    const baseVersionId = typeof row['base_version_id'] === 'string' ? row['base_version_id'] : null;
    let derivedFromVersionId = baseVersionId;
    // 草稿基于快照时，采纳出的编号版本派生自该快照的基线编号版本。
    const baseContent = baseVersionId ? versionContent(ctx.projection, baseVersionId) : undefined;
    if (baseContent?.kind === 'snapshot') {
      derivedFromVersionId = baseContent.derivedFromVersionId ?? null;
    }
    const versionId = `itin_${sha256(`tripatlas.sync.draft-version.v1\n${ctx.planId}\n${draftId}`).slice(0, 32)}`;
    const content: ItineraryVersionContentValue = {
      kind: 'version',
      derivedFromVersionId,
      title,
      dayCount: trip.days.length,
      // 只存行程作者态（唯一真源）；只读视图由读取方编译。
      data: trip as unknown as ItineraryVersionContentValue['data'],
      phases: prepared.phases as unknown as ItineraryVersionContentValue['phases'],
      fingerprint,
      contractVersion: view.contract_version ?? CONTRACT_VERSION,
      rendererVersion: view.renderer_version ?? RENDERER_VERSION,
      source: 'ai',
      importLevel: 'L0',
      importReport: {
        issues: mergeTripIssues(issues, prepared.diagnostics.issues),
        geometry: prepared.diagnostics.geometry,
        origin_state: prepared.diagnostics.origin_state,
      } as unknown as ItineraryVersionContentValue['importReport'],
      note: baseVersionId === null ? '采纳自草稿（首版）' : `采纳自草稿（基于 v${baseVersionNo}）`,
      createdByMemberId: ctx.actorMemberId,
    };
    const createdBy = String(row['created_by']);
    const updatedAt = bumpPrivateDraftTimestamp(ctx.now, String(row['updated_at'] ?? ''));
    const syncSeq = await allocatePrivateDraftSeq(ctx.tx, createdBy);
    const updated = await ctx.tx.exec(
      `UPDATE drafts
          SET status = 'adopted', adopted_version_id = ?, updated_at = ?, writer_id = 'server', sync_seq = ?
        WHERE id = ? AND plan_id = ? AND status = 'pending'`,
      [versionId, updatedAt, syncSeq, draftId, ctx.planId],
    );
    if (updated !== 1) {
      throw AppError.conflict({ reason: 'draft_state_changed', draft_id: draftId }, '草稿状态已变化，请刷新后重试');
    }
    return {
      writes: [
        { register: itineraryVersionRegisterPath(versionId, 'content'), value: content },
        {
          register: itineraryVersionRegisterPath(versionId, 'lifecycle'),
          value: { deleted: false, deletedAt: null },
        },
        { register: planRegisterPath('activeVersionId'), value: versionId },
        ...(await snapshotGcWrites(ctx, versionId)),
      ],
      result: {
        draft_id: draftId,
        version_id: versionId,
        active_version_id: versionId,
        status: 'adopted',
        idempotent: false,
      },
      auditBefore: {
        draft_id: draftId,
        status,
        base_version_id: baseVersionId,
        version_no: baseVersionNo,
        source_channel: typeof row['source_channel'] === 'string' ? row['source_channel'] : null,
      },
      auditAfter: { draft_id: draftId, version_id: versionId },
    };
  })();
}

function buildConflictResolve(
  ctx: BoundCommandContext,
  payload: z.infer<typeof conflictResolvePayloadSchema>,
) {
  if ((payload.chosen_candidate_id === undefined) === (payload.chosen_value === undefined)) {
    throw AppError.validation(
      { fields: { chosen: '必须且只能提供 chosen_candidate_id 或 chosen_value 之一' } },
      '命令参数校验失败',
    );
  }
  const conflict = listConflicts(ctx.state).find(
    (item) => item.planId === ctx.planId && item.conflictId === payload.conflict_id,
  );
  if (!conflict) {
    throw new AppError(
      409,
      'CONFLICT',
      { reason: 'conflict_not_found', conflict_id: payload.conflict_id },
      '冲突不存在或已解决，请刷新后重试',
    );
  }
  const resolvedCandidateIds = conflict.candidates.map((candidate) => candidate.opId);
  let chosen: { candidateId: string } | { value: unknown };
  let value: unknown;
  if (payload.chosen_candidate_id !== undefined) {
    const candidate = conflict.candidates.find((item) => item.opId === payload.chosen_candidate_id);
    if (!candidate) {
      throw AppError.validation(
        { fields: { chosen_candidate_id: '候选不在当前冲突候选中' } },
        '命令参数校验失败',
      );
    }
    chosen = { candidateId: candidate.opId };
    value = candidate.value;
  } else {
    chosen = { value: payload.chosen_value };
    value = payload.chosen_value;
  }
  const writes = [{ register: conflict.register, value }];
  authorizeRegisterWrite(
    ctx.planId,
    ctx.memberRole,
    ctx.actorMemberId,
    ctx.projection,
    writes,
    conflict.register,
    value,
  );
  return {
    writes,
    resolution: {
      register: conflict.register,
      resolvedCandidateIds,
      chosen,
    },
    result: { conflict_id: conflict.conflictId, register: conflict.register, resolved: true },
    auditAfter: { conflict_id: conflict.conflictId, register: conflict.register },
  };
}

/** 供测试/后续同步协议复用的附件寄存器写入辅助。 */
export function attachmentMetaRegister(attachmentId: string): string {
  return attachmentRegisterPath(attachmentId, 'meta');
}

export type { CommandName };
export type SyncCommandContext = BoundCommandContext;
export type SyncCommandPhase = Phase;
export type SyncCommandTripData = TripData;

/** 程序化（MCP / 平台 AI）命令依赖：复用命令层校验、配额、幂等、审计与冲突错误。 */
export interface ProgrammaticBoundCommandDeps {
  db: Database;
  config: Config;
  logger: Logger;
  members: MemberRepository;
}

/** 程序化调用者：按目标计划当前有效成员解析 actor。 */
export interface ProgrammaticMemberCommandActor {
  planId: string;
  userId: string;
  platformRole: string;
  ip: string;
  userAgent: string | null;
  requestId: string | null;
  idempotencyKey?: string | null;
}

async function resolveProgrammaticMemberActor(
  deps: ProgrammaticBoundCommandDeps,
  input: ProgrammaticMemberCommandActor,
): Promise<BoundCommandActor> {
  const member = await deps.members.findByPlanAndUser(input.planId, input.userId);
  if (!member || member.status !== 'active') {
    throw AppError.forbidden(
      { reason: 'bound_plan_member_required', plan_id: input.planId },
      '你不是该计划的有效成员',
    );
  }
  return {
    userId: input.userId,
    actorMemberId: member.member_id,
    memberRole: member.role as MemberRole,
    platformRole: input.platformRole,
    ip: input.ip,
    userAgent: input.userAgent,
    requestId: input.requestId,
  };
}

/** MCP / 平台 AI 对已绑定计划执行 version.create（正式写回行程版本，幂等键可选）。 */
export async function executeBoundVersionCreateForMember(
  deps: ProgrammaticBoundCommandDeps,
  input: ProgrammaticMemberCommandActor & { payload: unknown },
): Promise<Record<string, unknown>> {
  const parsed = parsePayload(versionCreatePayloadSchema, input.payload);
  const actor = await resolveProgrammaticMemberActor(deps, input);
  return executeBoundCommand(
    { db: deps.db, logger: deps.logger },
    {
      planId: input.planId,
      opType: 'version.create',
      actor,
      idempotencyKey: input.idempotencyKey ?? null,
      baseline: { skip: true },
    },
    (ctx) => {
      assertEntityCapacity(ctx.projection, deps.config, 'version');
      return buildVersionCreate(ctx, parsed);
    },
  );
}

/** MCP / 平台 AI 对已绑定计划执行 draft.adopt（草稿正式采纳，幂等键可选）。 */
export async function executeBoundDraftAdoptForMember(
  deps: ProgrammaticBoundCommandDeps,
  input: ProgrammaticMemberCommandActor & { payload: unknown },
): Promise<Record<string, unknown>> {
  const parsed = parsePayload(draftAdoptPayloadSchema, input.payload);
  const actor = await resolveProgrammaticMemberActor(deps, input);
  return executeBoundCommand(
    { db: deps.db, logger: deps.logger },
    {
      planId: input.planId,
      opType: 'draft.adopt',
      actor,
      idempotencyKey: input.idempotencyKey ?? null,
      baseline: { skip: true },
    },
    (ctx) => buildDraftAdopt(ctx, parsed),
  );
}
