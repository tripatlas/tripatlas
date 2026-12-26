/**
 * 本地业务表 → 规范寄存器集合导出（绑定基线 / fork 预览用）。
 *
 * - 每个寄存器值都过 `@tripatlas/sync` 的 `validateRegisterValue`，失败即抛错（不静默修补）；
 * - owner 缺失 / 多 owner 返回明确错误码；
 * - 组件顺序稳定（两次导出字节一致），供 `manifest_hash` 使用；
 * - `manifest_hash = sha256('tripatlas.sync.binding-manifest.v1\n' + canonical(localPlans))`（本机一致性检测）。
 */
import {
  canonicalJson,
  compareUtf8,
  validateRegisterValue,
} from '@tripatlas/sync';
import { sha256Hex } from '@tripatlas/core/contract';

import type { SqliteExecutor } from './driver.js';

type Row = Record<string, unknown>;

export type LocalRegisterExportErrorCode = 'MISSING_LOCAL_OWNER' | 'MULTIPLE_LOCAL_OWNERS' | 'INVALID_REGISTER_VALUE';

export class LocalRegisterExportError extends Error {
  constructor(
    readonly code: LocalRegisterExportErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'LocalRegisterExportError';
  }
}

export interface ExportedRegister {
  path: string;
  value: unknown;
  valueHash: string;
}

export interface LocalBlobRef {
  sha256: string;
  byteSize: number;
  mimeType: string;
  /** 本地附件文件 ID（暂存时用 `AttachmentFileStore.get(id)` 读取真实字节）。 */
  attachmentId: string;
  planId: string;
}

export interface LocalRegisterExportResult {
  planIds: string[];
  /** planId → (registerPath → value)，供 `bind/preview` 的 `local_plans` 与 fork 预览使用。 */
  localPlans: Record<string, Record<string, unknown>>;
  registersByPlan: Record<string, ExportedRegister[]>;
  blobRefs: LocalBlobRef[];
  manifestHash: string;
}

const MANIFEST_DOMAIN = 'tripatlas.sync.binding-manifest.v1\n';

function parseJsonColumn<T>(raw: unknown, fallback: T, field: string): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw !== 'string') {
    throw new LocalRegisterExportError('INVALID_REGISTER_VALUE', `本地字段 ${field} 不是 JSON 文本`, { field });
  }
  if (raw.length === 0) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new LocalRegisterExportError('INVALID_REGISTER_VALUE', `本地字段 ${field} 不是合法 JSON`, { field });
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

class RegisterCollector {
  readonly registers: ExportedRegister[] = [];
  readonly values: Record<string, unknown> = {};

  constructor(
    readonly planId: string,
  ) {}

  add(path: string, value: unknown): void {
    const result = validateRegisterValue(path, value);
    if (!result.ok) {
      throw new LocalRegisterExportError('INVALID_REGISTER_VALUE', `寄存器 ${path} 校验失败：${result.message}`, {
        planId: this.planId,
        path,
        code: result.code,
      });
    }
    this.registers.push({ path: result.path, value: result.value, valueHash: result.valueHash });
    this.values[result.path] = result.value;
  }
}

async function collectPlan(executor: SqliteExecutor, plan: Row, out: RegisterCollector): Promise<void> {
  const planId = String(plan['id']);
  out.add('plan/title', String(plan['title'] ?? ''));
  out.add('plan/origin', String(plan['origin'] ?? ''));
  out.add('plan/destinations', parseJsonColumn<unknown>(plan['destinations_json'], [], 'plans.destinations_json'));
  out.add('plan/dates', { from: text(plan['date_from']), to: text(plan['date_to']) });
  out.add('plan/travelers', intOrNull(plan['travelers']) ?? 0);
  out.add('plan/budget', { minYuan: intOrNull(plan['budget_min']), maxYuan: intOrNull(plan['budget_max']) });
  out.add('plan/preferences', parseJsonColumn<unknown>(plan['preferences_json'], {}, 'plans.preferences_json'));
  out.add('plan/accommodationStandard', text(plan['accommodation_standard']));
  out.add('plan/memberRoles', parseJsonColumn<unknown>(plan['member_roles_json'], [], 'plans.member_roles_json'));
  out.add('plan/notes', text(plan['notes']));
  const originCoordsJson = text(plan['origin_coords_json']);
  out.add(
    'plan/originCoords',
    originCoordsJson ? parseJsonColumn<unknown>(originCoordsJson, null, 'plans.origin_coords_json') : null,
  );
  const deletedAt = text(plan['deleted_at']);
  out.add('plan/lifecycle', { deleted: deletedAt !== null, deletedAt });
  out.add('plan/activeVersionId', text(plan['active_version_id']));

  // 成员（同步档案：profile/role/lifecycle；账号链接不进寄存器，匿名成员允许）。
  const members = await executor.query<Row>(
    'SELECT member_id, role, display_name, seq, status FROM plan_members WHERE plan_id = ? ORDER BY seq ASC, member_id ASC',
    [planId],
  );
  const owners = members.filter((m) => m['role'] === 'owner' && String(m['status'] ?? 'active') === 'active');
  if (owners.length === 0) {
    throw new LocalRegisterExportError('MISSING_LOCAL_OWNER', `计划 ${planId} 缺少 active 状态的 owner 成员`, { planId });
  }
  if (owners.length > 1) {
    throw new LocalRegisterExportError('MULTIPLE_LOCAL_OWNERS', `计划 ${planId} 存在多个 active owner 成员`, { planId });
  }
  for (const member of members) {
    const memberId = String(member['member_id']);
    out.add(`member/${memberId.replace(/~/g, '~0').replace(/\//g, '~1')}/profile`, {
      displayName: String(member['display_name'] ?? ''),
      seq: intOrNull(member['seq']) ?? 0,
    });
    out.add(`member/${memberId.replace(/~/g, '~0').replace(/\//g, '~1')}/role`, String(member['role'] ?? 'participant'));
    out.add(`member/${memberId.replace(/~/g, '~0').replace(/\//g, '~1')}/lifecycle`, {
      status: String(member['status'] ?? 'active') === 'left' ? 'left' : 'active',
    });
  }

  // 行程版本（含墓碑与 phases）。
  const versions = await executor.query<Row>(
    'SELECT * FROM itinerary_versions WHERE plan_id = ? ORDER BY version_no ASC, id ASC',
    [planId],
  );
  for (const version of versions) {
    const vid = String(version['id']);
    const seg = vid.replace(/~/g, '~0').replace(/\//g, '~1');
    const rawImportReport = version['import_report_json'];
    const importReport =
      rawImportReport === null || rawImportReport === undefined
        ? null
        : parseJsonColumn<unknown>(rawImportReport, null, 'itinerary_versions.import_report_json');
    const archiveKind = text(version['archive_kind']);
    const archiveName = text(version['archive_name']);
    const archiveTrigger = text(version['archive_trigger']);
    const derivedFromVersionId = text(version['derived_from_version_id']);
    out.add(`itineraryVersion/${seg}/content`, {
      kind: version['kind'] === 'snapshot' ? 'snapshot' : 'version',
      ...(derivedFromVersionId ? { derivedFromVersionId } : {}),
      title: String(version['title'] ?? ''),
      dayCount: intOrNull(version['day_count']) ?? 0,
      data: parseJsonColumn<unknown>(version['data_json'], {}, 'itinerary_versions.data_json'),
      phases: parseJsonColumn<unknown>(version['phases_json'], [], 'itinerary_versions.phases_json'),
      fingerprint: String(version['fingerprint'] ?? ''),
      contractVersion: String(version['contract_version'] ?? ''),
      rendererVersion: String(version['renderer_version'] ?? ''),
      source: String(version['source'] ?? 'manual'),
      importLevel: String(version['import_level'] ?? 'L0'),
      ...(importReport !== null ? { importReport } : {}),
      ...(archiveKind ? { archiveKind } : {}),
      ...(archiveName ? { archiveName } : {}),
      ...(archiveTrigger ? { archiveTrigger } : {}),
      note: text(version['note']),
      createdByMemberId: text(version['created_by']),
    });
    const vDeletedAt = text(version['deleted_at']);
    out.add(`itineraryVersion/${seg}/lifecycle`, { deleted: vDeletedAt !== null, deletedAt: vDeletedAt });
  }

  // 账单整修订 + 生命周期。
  const expenses = await executor.query<Row>(
    'SELECT * FROM expenses WHERE plan_id = ? ORDER BY occurred_on ASC, id ASC',
    [planId],
  );
  for (const expense of expenses) {
    const eid = String(expense['id']);
    const seg = eid.replace(/~/g, '~0').replace(/\//g, '~1');
    out.add(`expense/${seg}/revision`, {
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
      participants: parseJsonColumn<unknown>(expense['participants_json'], [], 'expenses.participants_json'),
      shares: parseJsonColumn<unknown>(expense['shares_json'], {}, 'expenses.shares_json'),
      note: text(expense['note']),
      attachmentIds: parseJsonColumn<unknown>(expense['receipts_json'], [], 'expenses.receipts_json'),
      relatedExpenseId: text(expense['related_expense_id']),
      budgetItemId: text(expense['budget_item_id']),
      nodeKey: text(expense['node_key']),
      createdAt: String(expense['created_at'] ?? ''),
    });
    const eDeletedAt = text(expense['deleted_at']);
    out.add(`expense/${seg}/lifecycle`, { deleted: eDeletedAt !== null, deletedAt: eDeletedAt });
  }

  // 附件元数据 + 生命周期（仅导出有 sha256 的附件）。
  const attachments = await executor.query<Row>(
    'SELECT * FROM attachments WHERE plan_id = ? ORDER BY created_at ASC, id ASC',
    [planId],
  );
  for (const attachment of attachments) {
    const sha256 = text(attachment['sha256']);
    if (!sha256) continue;
    const aid = String(attachment['id']);
    const seg = aid.replace(/~/g, '~0').replace(/\//g, '~1');
    out.add(`attachment/${seg}/meta`, {
      fileName: String(attachment['file_name'] ?? aid),
      mimeType: String(attachment['mime_type'] ?? 'application/octet-stream'),
      byteSize: intOrNull(attachment['byte_size']) ?? 0,
      sha256,
      createdAt: String(attachment['created_at'] ?? ''),
    });
    const aDeletedAt = text(attachment['deleted_at']);
    out.add(`attachment/${seg}/lifecycle`, { deleted: aDeletedAt !== null, deletedAt: aDeletedAt });
  }
}

/**
 * 导出整个本地空间为规范寄存器集合（含回收站计划、匿名成员、多版本、账单、附件）。
 *
 * @throws LocalRegisterExportError owner 缺失/多 owner/寄存器校验失败。
 */
export async function exportLocalRegisters(executor: SqliteExecutor): Promise<LocalRegisterExportResult> {
  const plans = await executor.query<Row>('SELECT * FROM plans ORDER BY id ASC');
  const planIds = plans.map((plan) => String(plan['id'])).sort(compareUtf8);

  const registersByPlan: Record<string, ExportedRegister[]> = {};
  const localPlans: Record<string, Record<string, unknown>> = {};
  for (const plan of plans) {
    const planId = String(plan['id']);
    const collector = new RegisterCollector(planId);
    await collectPlan(executor, plan, collector);
    registersByPlan[planId] = collector.registers;
    localPlans[planId] = collector.values;
  }

  // blob 引用：仅活跃附件（过滤墓碑），同一 sha256 去重时优先活跃附件（按 sha256、id 稳定排序）。
  const attachmentRows = await executor.query<Row>(
    `SELECT id, plan_id, sha256, byte_size, mime_type FROM attachments
      WHERE sha256 IS NOT NULL AND deleted_at IS NULL ORDER BY sha256 ASC, id ASC`,
  );
  const seen = new Set<string>();
  const blobRefs: LocalBlobRef[] = [];
  for (const row of attachmentRows) {
    const sha256 = text(row['sha256']);
    if (!sha256 || seen.has(sha256)) continue;
    seen.add(sha256);
    blobRefs.push({
      sha256,
      byteSize: intOrNull(row['byte_size']) ?? 0,
      mimeType: String(row['mime_type'] ?? 'application/octet-stream'),
      attachmentId: String(row['id']),
      planId: String(row['plan_id']),
    });
  }

  const manifestHash = sha256Hex(MANIFEST_DOMAIN + canonicalJson(localPlans));
  return { planIds, localPlans, registersByPlan, blobRefs, manifestHash };
}
