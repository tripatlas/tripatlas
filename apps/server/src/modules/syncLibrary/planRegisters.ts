/**
 * 服务端计划表 → 同步规范寄存器导出器（自动入库基线生成用）。
 *
 * 与 `packages/local-data/src/localRegisterExport.ts` 的本地导出保持同一寄存器布局，
 * 每个值都经过 `@tripatlas/sync` 的 `validateRegisterValue` 校验。
 */
import { createHash } from 'node:crypto';

import { validateRegisterValue } from '@tripatlas/sync';

import type { Database, Row } from '../../db/driver/types.js';
import { AppError } from '../../lib/errors.js';

export interface ServerBlobRef {
  sha256: string;
  byteSize: number;
  mimeType: string;
}

export interface ServerPlanRegisters {
  planId: string;
  registers: Record<string, unknown>;
  blobRefs: ServerBlobRef[];
}

type SqlExecutor = Pick<Database, 'query' | 'exec'>;

const MEMBER_ROLES = ['owner', 'admin', 'participant'] as const;
const ITINERARY_VERSION_SOURCES = ['manual', 'import', 'ai', 'restore'] as const;
const ITINERARY_IMPORT_LEVELS = ['L0', 'L1', 'L2', 'L3'] as const;
const FINGERPRINT_PATTERN = /^sha256:[0-9a-f]{64}$/;

function parseJsonColumn<T>(raw: unknown, fallback: T, field: string, planId: string): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw !== 'string') {
    throw new AppError(409, 'CONFLICT', { reason: 'plan_register_invalid', plan_id: planId, field }, `计划字段 ${field} 不是 JSON 文本`);
  }
  if (raw.length === 0) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new AppError(409, 'CONFLICT', { reason: 'plan_register_invalid', plan_id: planId, field }, `计划字段 ${field} 不是合法 JSON`);
  }
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function intOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function centsToYuan(value: unknown): number | null {
  const cents = intOrNull(value);
  if (cents === null) return null;
  return Math.round(cents / 100);
}

function decimalOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) return trimmed;
  }
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return String(value);
  if (n === 0) return '0';
  const plain = String(n);
  if (!/[eE]/.test(plain)) return plain;
  const match = /^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(plain);
  if (!match) return plain;
  const sign = match[1] ?? '';
  const intPart = match[2] ?? '0';
  const fracPart = match[3] ?? '';
  const exponent = Number(match[4] ?? '0');
  const digits = `${intPart}${fracPart}`;
  const pointPos = intPart.length + exponent;
  if (pointPos <= 0) return `${sign}0.${'0'.repeat(-pointPos)}${digits}`;
  if (pointPos >= digits.length) return `${sign}${digits}${'0'.repeat(pointPos - digits.length)}`;
  return `${sign}${digits.slice(0, pointPos)}.${digits.slice(pointPos)}`;
}

function boolFlag(value: unknown): boolean {
  return Number(value ?? 0) === 1;
}

function escapeSegment(value: string): string {
  return value.replace(/~/g, '~0').replace(/\//g, '~1');
}

class RegisterCollector {
  readonly values: Record<string, unknown> = {};

  constructor(private readonly planId: string) {}

  add(path: string, value: unknown): void {
    const result = validateRegisterValue(path, value);
    if (!result.ok) {
      throw new AppError(
        409,
        'CONFLICT',
        { reason: 'plan_register_invalid', plan_id: this.planId, register: path, code: result.code },
        `计划寄存器 ${path} 校验失败：${result.message}`,
      );
    }
    this.values[result.path] = result.value;
  }
}

function fallbackFingerprint(data: unknown): string {
  const digest = createHash('sha256').update(JSON.stringify(data), 'utf8').digest('hex');
  return `sha256:${digest}`;
}

/**
 * 导出单个服务端计划为规范寄存器集合。
 *
 * @param executor 数据库或事务执行器。
 * @param planId 计划 ID。
 */
export async function exportPlanRegisters(
  executor: SqlExecutor,
  planId: string,
): Promise<ServerPlanRegisters> {
  const planRows = await executor.query<Row>('SELECT * FROM plans WHERE id = ?', [planId]);
  const plan = planRows.rows[0];
  if (!plan) {
    throw new AppError(404, 'NOT_FOUND', { plan_id: planId }, '计划不存在');
  }
  const collector = new RegisterCollector(planId);

  collector.add('plan/title', String(plan['name'] ?? ''));
  collector.add('plan/origin', String(plan['origin'] ?? ''));
  collector.add(
    'plan/destinations',
    parseJsonColumn<unknown>(plan['destinations_json'], [], 'plans.destinations_json', planId),
  );
  collector.add('plan/dates', { from: text(plan['start_date']), to: text(plan['end_date']) });
  collector.add('plan/travelers', intOrNull(plan['headcount']) ?? 0);
  collector.add('plan/budget', {
    minYuan: centsToYuan(plan['budget_low_cents']),
    maxYuan: centsToYuan(plan['budget_high_cents']),
  });
  collector.add(
    'plan/preferences',
    parseJsonColumn<unknown>(plan['preferences_json'], {}, 'plans.preferences_json', planId),
  );
  collector.add('plan/accommodationStandard', text(plan['accommodation_standard']));
  collector.add(
    'plan/memberRoles',
    parseJsonColumn<unknown>(plan['roles_json'], [], 'plans.roles_json', planId),
  );
  collector.add('plan/notes', text(plan['notes']));
  const originCoordsJson = text(plan['origin_coords_json']);
  collector.add(
    'plan/originCoords',
    originCoordsJson
      ? parseJsonColumn<unknown>(originCoordsJson, null, 'plans.origin_coords_json', planId)
      : null,
  );
  const deletedAt = text(plan['deleted_at']);
  collector.add('plan/lifecycle', { deleted: deletedAt !== null, deletedAt });
  collector.add('plan/activeVersionId', text(plan['active_version_id']));

  const members = await executor.query<Row>(
    'SELECT member_id, role, display_name, seq, status FROM plan_members WHERE plan_id = ? ORDER BY seq ASC, member_id ASC',
    [planId],
  );
  const activeOwners = members.rows.filter(
    (member) => member['role'] === 'owner' && String(member['status'] ?? 'active') === 'active',
  );
  if (activeOwners.length === 0) {
    throw new AppError(409, 'CONFLICT', { reason: 'plan_register_invalid', plan_id: planId, code: 'MISSING_OWNER' }, '计划缺少 active owner 成员，无法进入同步库');
  }
  if (activeOwners.length > 1) {
    throw new AppError(409, 'CONFLICT', { reason: 'plan_register_invalid', plan_id: planId, code: 'MULTIPLE_OWNERS' }, '计划存在多个 active owner 成员，无法进入同步库');
  }
  for (const member of members.rows) {
    const memberId = String(member['member_id']);
    const seg = escapeSegment(memberId);
    collector.add(`member/${seg}/profile`, {
      displayName: String(member['display_name'] ?? ''),
      seq: intOrNull(member['seq']) ?? 0,
    });
    const role = String(member['role'] ?? 'participant');
    collector.add(
      `member/${seg}/role`,
      (MEMBER_ROLES as readonly string[]).includes(role) ? role : 'participant',
    );
    collector.add(`member/${seg}/lifecycle`, {
      status: String(member['status'] ?? 'active') === 'left' ? 'left' : 'active',
    });
  }

  const versions = await executor.query<Row>(
    'SELECT * FROM itinerary_versions WHERE plan_id = ? ORDER BY version_no ASC, id ASC',
    [planId],
  );
  for (const version of versions.rows) {
    const versionId = String(version['id']);
    const seg = escapeSegment(versionId);
    const data = parseJsonColumn<Record<string, unknown>>(
      version['data_json'],
      {},
      'itinerary_versions.data_json',
      planId,
    );
    const title =
      typeof data['title'] === 'string' && data['title'].length > 0
        ? data['title']
        : String(plan['name'] ?? '');
    const dayCount = Array.isArray(data['days'])
      ? data['days'].length
      : (intOrNull(data['dayCount']) ?? intOrNull(plan['days']) ?? 0);
    const storedSource = String(version['source'] ?? '');
    const source = (ITINERARY_VERSION_SOURCES as readonly string[]).includes(storedSource)
      ? storedSource
      : 'manual';
    const storedImportLevel = String(version['import_level'] ?? '');
    const importLevel = (ITINERARY_IMPORT_LEVELS as readonly string[]).includes(storedImportLevel)
      ? storedImportLevel
      : 'L0';
    const storedFingerprint = String(version['fingerprint'] ?? '');
    const fingerprint = FINGERPRINT_PATTERN.test(storedFingerprint)
      ? storedFingerprint
      : fallbackFingerprint(data);
    const rawImportReport = version['import_report_json'];
    const importReport =
      rawImportReport === null || rawImportReport === undefined
        ? null
        : parseJsonColumn<unknown>(rawImportReport, null, 'itinerary_versions.import_report_json', planId);
    const archiveKind = text(version['archive_kind']);
    const archiveName = text(version['archive_name']);
    const archiveTrigger = text(version['archive_trigger']);
    collector.add(`itineraryVersion/${seg}/content`, {
      kind: version['kind'] === 'snapshot' ? 'snapshot' : 'version',
      ...(text(version['derived_from_version_id'])
        ? { derivedFromVersionId: text(version['derived_from_version_id']) }
        : {}),
      title,
      dayCount,
      data,
      phases: parseJsonColumn<unknown>(version['phases_json'], [], 'itinerary_versions.phases_json', planId),
      fingerprint,
      contractVersion: text(version['contract_version']) || '1',
      rendererVersion: text(version['renderer_version']) || '1',
      source,
      importLevel,
      ...(importReport !== null ? { importReport } : {}),
      ...(archiveKind ? { archiveKind } : {}),
      ...(archiveName ? { archiveName } : {}),
      ...(archiveTrigger ? { archiveTrigger } : {}),
      note: text(version['note']),
      createdByMemberId: text(version['created_by']),
    });
    const vDeletedAt = text(version['deleted_at']);
    collector.add(`itineraryVersion/${seg}/lifecycle`, { deleted: vDeletedAt !== null, deletedAt: vDeletedAt });
  }

  const expenses = await executor.query<Row>(
    'SELECT * FROM expenses WHERE plan_id = ? ORDER BY occurred_on ASC, id ASC',
    [planId],
  );
  for (const expense of expenses.rows) {
    const expenseId = String(expense['id']);
    const seg = escapeSegment(expenseId);
    collector.add(`expense/${seg}/revision`, {
      occurredOn: String(expense['occurred_on'] ?? ''),
      phaseId: text(expense['phase_id']),
      phaseAuto: boolFlag(expense['phase_auto']),
      category: String(expense['category'] ?? '其他'),
      paymentMethod: String(expense['payment_method'] ?? '未指定'),
      payerId: String(expense['payer_id'] ?? ''),
      amountCents: intOrNull(expense['amount']) ?? 0,
      amountCnyCents: intOrNull(expense['amount_cny']) ?? 0,
      currency: String(expense['currency'] ?? 'CNY'),
      fxRate: decimalOrNull(expense['fx_rate']),
      unitBasis: String(expense['unit_basis'] ?? 'per_item'),
      unitPriceCents: intOrNull(expense['unit_price']),
      quantity: decimalOrNull(expense['quantity']),
      splitMode: String(expense['split_mode'] ?? 'equal'),
      participants: parseJsonColumn<unknown>(expense['participants_json'], [], 'expenses.participants_json', planId),
      shares: parseJsonColumn<unknown>(expense['shares_json'], {}, 'expenses.shares_json', planId),
      note: text(expense['note']),
      attachmentIds: parseJsonColumn<unknown>(expense['receipts_json'], [], 'expenses.receipts_json', planId),
      relatedExpenseId: text(expense['related_expense_id']),
      budgetItemId: text(expense['budget_item_id']),
      nodeKey: text(expense['node_key']),
      createdAt: String(expense['created_at'] ?? ''),
    });
    const eDeletedAt = text(expense['deleted_at']);
    collector.add(`expense/${seg}/lifecycle`, { deleted: eDeletedAt !== null, deletedAt: eDeletedAt });
  }

  const receipts = await executor.query<Row>(
    'SELECT * FROM receipts WHERE plan_id = ? ORDER BY created_at ASC, id ASC',
    [planId],
  );
  const blobRefs: ServerBlobRef[] = [];
  const seenBlobs = new Set<string>();
  for (const receipt of receipts.rows) {
    const sha256 = text(receipt['sha256']);
    if (!sha256) continue;
    const attachmentId = String(receipt['id']);
    const seg = escapeSegment(attachmentId);
    collector.add(`attachment/${seg}/meta`, {
      fileName: String(receipt['file_name'] ?? attachmentId),
      mimeType: String(receipt['mime'] ?? 'application/octet-stream'),
      byteSize: intOrNull(receipt['size_bytes']) ?? 0,
      sha256,
      createdAt: String(receipt['created_at'] ?? ''),
    });
    const aDeletedAt = text(receipt['deleted_at']);
    collector.add(`attachment/${seg}/lifecycle`, { deleted: aDeletedAt !== null, deletedAt: aDeletedAt });
    if (!seenBlobs.has(sha256)) {
      seenBlobs.add(sha256);
      blobRefs.push({
        sha256,
        byteSize: intOrNull(receipt['size_bytes']) ?? 0,
        mimeType: String(receipt['mime'] ?? 'application/octet-stream'),
      });
    }
  }

  return { planId, registers: collector.values, blobRefs };
}
