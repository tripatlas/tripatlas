/**
 * 历史回填服务（账号计划库同步）。
 *
 * 将在线旧表（plans / plan_members / itinerary_versions / expenses / receipts）转换为规范同步寄存器，
 * 以确定的基线操作写入账号计划库，并把合并引擎投影重新物化回旧表。
 *
 * 设计要点：
 * - 单计划单事务：资格校验 → 计划库锁 → 旧票据迁移为内容寻址 blob → 提取寄存器 → fork 基线 →
 *   校验投影与旧表等价 → 分配连续 `library_seq` 写操作日志 → 物化投影 → 绑定与审计；
 * - 只有全部校验通过后才写入 `plan_library_bindings.backfill_status = 'complete'` 标记；
 * - 已完成的绑定重跑幂等：不重复写操作/分配序号，票据 blob 迁移自身按哈希与存在性幂等；
 * - 资格不满足时不建立绑定，并在事务外持久化 `plan_sync_eligibility` 原因快照；
 * - 旧票据缺失/损坏/类型或大小非法仅记录问题并省略该附件寄存器，不阻断计划回填；
 * - 无法用同步寄存器无损表达的旧字段（如预算分数不是 100 的整数倍）由投影等价校验拒绝并回滚；
 * - 审计只记录计数、序号与问题代码，不记录标题、备注、文件名或操作载荷正文。
 */
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

import {
  SYNC_MERGE_RULES_VERSION,
  SYNC_PROTOCOL_VERSION,
  SyncKernelError,
  applyOp,
  attachmentRegisterPath,
  canonicalJson,
  collectProjectedMembers,
  computeSnapshotForkMerge,
  createMergeState,
  derivePlanProjectionColumns,
  evaluatePlanSyncEligibility,
  expenseRegisterPath,
  itineraryVersionRegisterPath,
  listConflicts,
  memberRegisterPath,
  parseRegisterPath,
  planRegisterPath,
  projectPlan,
  type MergeState,
  type PlanProjection,
  type PlanSyncIneligibilityReason,
  type SyncOp,
} from '@tripatlas/sync';

import {
  blobPath,
  blobRootForDataDir,
  sha256HexOfBytes,
  tryNormalizeSha256,
  writeBlobBytes,
} from '../../blob/store.js';
import type { Database, Row } from '../../db/driver/types.js';
import { writeAudit } from '../../lib/audit.js';
import { AppError } from '../../lib/errors.js';
import { newId, nowIso } from '../../lib/ids.js';
import { newLibraryId } from './commandRunner.js';
import { materializeServerPlanProjection } from './projectionMaterializer.js';
import { SyncLibraryRepository, type SqlExecutor } from './repository.js';

/** 旧票据迁移允许的 MIME 类型（与票据上传路由一致）。 */
const ALLOWED_RECEIPT_MIME = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'application/pdf',
]);

/** 单个旧票据文件大小上限（5 MiB，与票据上传路由一致）。 */
const MAX_RECEIPT_BYTES = 5 * 1024 * 1024;

/** 回填问题条目（非致命；不包含文件内容或业务正文）。 */
export interface BackfillIssue {
  code: string;
  message: string;
  register?: string;
  memberId?: string;
  versionId?: string;
  expenseId?: string;
  receiptId?: string;
  details?: Record<string, unknown>;
}

/** 附件寄存器条目。 */
export interface LegacyAttachmentEntry {
  id: string;
  meta: {
    fileName: string;
    mimeType: string;
    createdAt: string;
    byteSize: number;
    sha256: string;
  };
  lifecycle: {
    deleted: boolean;
    deletedAt: string | null;
  };
}

/** 提取选项。 */
export interface ExtractLegacyPlanOptions {
  ownerUserId: string;
  now?: string;
  /**
   * 已通过附件迁移校验的附件条目；不传时从 receipts 旧行元数据尽力推导。
   * 回填流程会传入迁移结果，使缺失/损坏的旧票据被显式省略。
   */
  attachments?: readonly LegacyAttachmentEntry[];
}

/** 提取结果。 */
export interface ExtractLegacyPlanResult {
  registers: Record<string, unknown>;
  issues: BackfillIssue[];
}

/** 旧票据迁移参数。 */
export interface MigrateLegacyReceiptsInput {
  executor: SqlExecutor;
  libraryId: string;
  ownerUserId: string;
  planId: string;
  dataDir: string;
  now: string;
}

/** 旧票据迁移结果。 */
export interface LegacyReceiptMigrationResult {
  migrated: number;
  missing: number;
  corrupted: number;
  issues: BackfillIssue[];
  attachments: LegacyAttachmentEntry[];
  /** 成功迁移的附件/票据 id 集合（按 receipts 行 id 排序）。 */
  attachmentIds: string[];
}

/** 资格判定记录。 */
export interface PlanEligibilityRecord {
  planId: string;
  userId: string;
  eligible: boolean;
  reasons: PlanSyncIneligibilityReason[];
  evaluatedAt: string;
}

/** 单计划回填入参。 */
export interface BackfillPlanInput {
  db: Database;
  dataDir: string;
  ownerUserId: string;
  planId: string;
  bindingSessionId?: string;
  libraryId?: string;
  now?: string;
}

/** 单计划回填结果。 */
export interface BackfillPlanResult {
  planId: string;
  libraryId: string;
  baselineOps: number;
  librarySeq: number;
  verified: true;
  issues: BackfillIssue[];
  receipts: {
    migrated: number;
    missing: number;
    corrupted: number;
  };
  bindingSessionId: string;
}

/** 账号级回填入参。 */
export interface RunBackfillForAccountInput {
  db: Database;
  dataDir: string;
  ownerUserId: string;
  planIds?: readonly string[];
  now?: string;
}

/** 账号级回填结果。 */
export interface RunBackfillForAccountResult {
  attempted: number;
  results: BackfillPlanResult[];
  skipped: Array<{ planId: string; reasons: PlanSyncIneligibilityReason[] }>;
  failures: Array<{
    planId: string;
    code: string;
    message: string;
    details: Record<string, unknown>;
    reasons?: string[];
  }>;
}

/* ── 通用辅助 ─────────────────────────────────────────────── */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function parseJsonSafe(text: unknown): { ok: true; value: unknown } | { ok: false; value: null } {
  if (typeof text !== 'string') return { ok: false, value: null };
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, value: null };
  }
}

function nullableNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return value.length === 0 ? null : value;
}

function lifecycleFromDeletedAt(raw: unknown): { deleted: boolean; deletedAt: string | null } {
  const deletedAt = typeof raw === 'string' && raw.length > 0 ? raw : null;
  return { deleted: deletedAt !== null, deletedAt };
}

function safeNonNegativeInteger(value: unknown, fallback = 0): { value: number; ok: boolean } {
  if (value === null || value === undefined) return { value: fallback, ok: true };
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return { value: fallback, ok: false };
  return { value: parsed, ok: true };
}

function expandExponentialDecimal(text: string): string {
  const match = /^(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(text);
  if (!match) return text;
  const intPart = match[1] ?? '0';
  const fracPart = match[2] ?? '';
  const exponent = Number(match[3] ?? '0');
  const digits = `${intPart}${fracPart}`;
  const pointPos = intPart.length + exponent;
  if (pointPos <= 0) return `0.${'0'.repeat(-pointPos)}${digits}`;
  if (pointPos >= digits.length) return `${digits}${'0'.repeat(pointPos - digits.length)}`;
  return `${digits.slice(0, pointPos)}.${digits.slice(pointPos)}`;
}

/** 把旧 REAL 列转成规范的非负、无指数十进制字符串；null 保持 null。 */
function realToDecimalString(raw: unknown): { ok: boolean; value: string | null } {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(num) || num < 0) return { ok: false, value: null };
  if (num === 0) return { ok: true, value: '0' };
  const text = String(num);
  return { ok: true, value: /[eE]/.test(text) ? expandExponentialDecimal(text) : text };
}

function compareIdentitySets(legacyIds: readonly string[], projectedIds: readonly string[]): boolean {
  if (legacyIds.length !== projectedIds.length) return false;
  const legacySorted = [...legacyIds].sort();
  const projectedSorted = [...projectedIds].sort();
  return legacySorted.every((id, index) => id === projectedSorted[index]);
}

/* ── 旧票据迁移为 blob ───────────────────────────────────── */

function resolveLegacyReceiptPath(row: Row, dataDir: string, blobRoot: string): string | null {
  const storagePath = typeof row['storage_path'] === 'string' ? row['storage_path'] : '';
  const candidates: string[] = [];
  if (storagePath.length > 0) {
    candidates.push(storagePath);
    if (!isAbsolute(storagePath)) {
      candidates.push(join(dataDir, storagePath));
      if (storagePath.startsWith('data/') || storagePath.startsWith('data\\')) {
        candidates.push(join(dataDir, storagePath.slice(5)));
      }
    }
  }
  const recordedHash = tryNormalizeSha256(typeof row['sha256'] === 'string' ? row['sha256'] : null);
  if (recordedHash) {
    try {
      candidates.push(blobPath(blobRoot, recordedHash));
    } catch {
      // 无效哈希在后续比较时按损坏报告。
    }
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * 把计划下旧 `receipts` 行迁移为内容寻址 blob，并登记 `sync_blobs` / `sync_blob_refs`。
 *
 * 幂等：blob 写入按哈希去重；`sync_blobs` 走 `ON CONFLICT DO NOTHING`；
 * `sync_blob_refs` 按 `(library_id, plan_id, attachment_id, sha256)` 存在性检查后再插入。
 * 缺失/损坏/非法类型或大小的票据只记录问题并省略附件，不抛出异常。
 */
export async function migrateLegacyReceiptsForPlan(
  input: MigrateLegacyReceiptsInput,
): Promise<LegacyReceiptMigrationResult> {
  const { executor, libraryId, ownerUserId, planId, dataDir, now } = input;
  const blobRoot = blobRootForDataDir(dataDir);
  const rowsResult = await executor.query<Row>(
    'SELECT * FROM receipts WHERE plan_id = ? ORDER BY id ASC',
    [planId],
  );
  const issues: BackfillIssue[] = [];
  const attachments: LegacyAttachmentEntry[] = [];
  const attachmentIds: string[] = [];
  let migrated = 0;
  let missing = 0;
  let corrupted = 0;

  for (const row of rowsResult.rows) {
    const receiptId = typeof row['id'] === 'string' ? row['id'] : '';
    if (receiptId.length === 0) continue;

    const sourcePath = resolveLegacyReceiptPath(row, dataDir, blobRoot);
    if (!sourcePath) {
      missing += 1;
      issues.push({
        code: 'RECEIPT_FILE_MISSING',
        message: '旧票据文件缺失',
        receiptId,
      });
      continue;
    }

    let bytes: Buffer;
    try {
      bytes = readFileSync(sourcePath);
    } catch {
      missing += 1;
      issues.push({
        code: 'RECEIPT_FILE_MISSING',
        message: '旧票据文件不可读',
        receiptId,
      });
      continue;
    }

    const actualBytes = new Uint8Array(bytes);
    const actualHash = sha256HexOfBytes(actualBytes);
    const actualSize = actualBytes.byteLength;

    const recordedRaw = row['sha256'];
    if (recordedRaw !== null && recordedRaw !== undefined && String(recordedRaw).trim().length > 0) {
      const recordedHash = tryNormalizeSha256(String(recordedRaw));
      if (recordedHash === null || recordedHash !== actualHash) {
        corrupted += 1;
        issues.push({
          code: 'RECEIPT_HASH_MISMATCH',
          message: '旧票据文件哈希与记录不一致',
          receiptId,
          details: {
            recorded: recordedHash ?? String(recordedRaw),
            actual: actualHash,
          },
        });
        continue;
      }
    }

    const mimeRaw = typeof row['mime'] === 'string' ? row['mime'].trim() : '';
    if (mimeRaw.length === 0 || !ALLOWED_RECEIPT_MIME.has(mimeRaw.toLowerCase())) {
      corrupted += 1;
      issues.push({
        code: 'RECEIPT_INVALID_MIME',
        message: '旧票据 MIME 类型不受支持',
        receiptId,
        details: { mime: mimeRaw.length > 0 ? mimeRaw : null },
      });
      continue;
    }
    const mimeType = mimeRaw.toLowerCase();

    if (actualSize > MAX_RECEIPT_BYTES) {
      corrupted += 1;
      issues.push({
        code: 'RECEIPT_INVALID_SIZE',
        message: '旧票据文件超过大小上限',
        receiptId,
        details: { byteSize: actualSize, maxBytes: MAX_RECEIPT_BYTES },
      });
      continue;
    }
    const recordedSizeRaw = row['size_bytes'];
    if (recordedSizeRaw !== null && recordedSizeRaw !== undefined) {
      const recordedSize = Number(recordedSizeRaw);
      if (!Number.isSafeInteger(recordedSize) || recordedSize !== actualSize) {
        corrupted += 1;
        issues.push({
          code: 'RECEIPT_SIZE_MISMATCH',
          message: '旧票据文件大小与记录不一致',
          receiptId,
          details: { recorded: recordedSize, actual: actualSize },
        });
        continue;
      }
    }

    let written: { sha256: string; byteSize: number; path: string };
    try {
      written = writeBlobBytes(blobRoot, actualBytes, {
        expectedSha256: actualHash,
        expectedSize: actualSize,
        maxBytes: MAX_RECEIPT_BYTES,
      });
    } catch {
      corrupted += 1;
      issues.push({
        code: 'RECEIPT_BLOB_WRITE_FAILED',
        message: '旧票据 blob 写入失败',
        receiptId,
      });
      continue;
    }

    await executor.exec(
      `INSERT INTO sync_blobs
         (sha256, byte_size, mime_type, storage_path, created_by_user_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (sha256) DO NOTHING`,
      [written.sha256, written.byteSize, mimeType, written.path, ownerUserId, now],
    );

    const existingRef = await executor.query<{ ref_id: string }>(
      `SELECT ref_id FROM sync_blob_refs
        WHERE library_id = ? AND plan_id = ? AND attachment_id = ? AND sha256 = ?`,
      [libraryId, planId, receiptId, written.sha256],
    );
    const expenseId = nullableNonEmptyString(row['expense_id']);
    if (existingRef.rows.length === 0) {
      await executor.exec(
        `INSERT INTO sync_blob_refs
           (ref_id, sha256, library_id, plan_id, attachment_id, expense_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [newId('bref'), written.sha256, libraryId, planId, receiptId, expenseId, now],
      );
    }

    const fileNameRaw = row['file_name'];
    const fileName =
      typeof fileNameRaw === 'string' && fileNameRaw.trim().length > 0 ? fileNameRaw : receiptId;
    const createdAtRaw = row['created_at'];
    const createdAt = typeof createdAtRaw === 'string' && createdAtRaw.length > 0 ? createdAtRaw : now;

    attachments.push({
      id: receiptId,
      meta: {
        fileName,
        mimeType,
        createdAt,
        byteSize: written.byteSize,
        sha256: written.sha256,
      },
      lifecycle: lifecycleFromDeletedAt(row['deleted_at']),
    });
    attachmentIds.push(receiptId);
    migrated += 1;
  }

  return { migrated, missing, corrupted, issues, attachments, attachmentIds };
}

/** 不读取磁盘时，从 receipts 行元数据尽力推导附件寄存器（仅用于单独调用提取函数）。 */
function deriveAttachmentsFromReceiptRows(
  rows: readonly Row[],
  fallbackNow: string,
  issues: BackfillIssue[],
): LegacyAttachmentEntry[] {
  const attachments: LegacyAttachmentEntry[] = [];
  for (const row of rows) {
    const receiptId = typeof row['id'] === 'string' ? row['id'] : '';
    if (receiptId.length === 0) continue;
    const sha256 = tryNormalizeSha256(typeof row['sha256'] === 'string' ? row['sha256'] : null);
    const mimeRaw = typeof row['mime'] === 'string' ? row['mime'].trim().toLowerCase() : '';
    const size = safeNonNegativeInteger(row['size_bytes'], 0);
    if (!sha256 || mimeRaw.length === 0 || !size.ok) {
      issues.push({
        code: 'RECEIPT_METADATA_INVALID',
        message: '旧票据元数据不足以生成附件寄存器',
        receiptId,
      });
      continue;
    }
    const fileNameRaw = row['file_name'];
    const fileName =
      typeof fileNameRaw === 'string' && fileNameRaw.trim().length > 0 ? fileNameRaw : receiptId;
    const createdAtRaw = row['created_at'];
    const createdAt = typeof createdAtRaw === 'string' && createdAtRaw.length > 0 ? createdAtRaw : fallbackNow;
    attachments.push({
      id: receiptId,
      meta: {
        fileName,
        mimeType: mimeRaw,
        createdAt,
        byteSize: size.value,
        sha256,
      },
      lifecycle: lifecycleFromDeletedAt(row['deleted_at']),
    });
  }
  return attachments;
}

/* ── 旧表 → 同步寄存器 ───────────────────────────────────── */

function centsToYuan(
  raw: unknown,
  field: 'budget_low_cents' | 'budget_high_cents',
  issues: BackfillIssue[],
): number | null {
  if (raw === null || raw === undefined) return null;
  const cents = Number(raw);
  if (!Number.isSafeInteger(cents)) {
    issues.push({
      code: 'LEGACY_INVALID_FIELD',
      message: '计划预算字段不是安全整数',
      register: planRegisterPath('budget'),
      details: { field },
    });
    return null;
  }
  if (cents % 100 !== 0) {
    issues.push({
      code: 'BUDGET_NOT_DIVISIBLE_BY_100',
      message: '计划预算分数无法无损换算为整数元',
      register: planRegisterPath('budget'),
      details: { field },
    });
    return null;
  }
  return cents / 100;
}

function parseStringArrayForRegister(
  raw: unknown,
  register: string,
  issues: BackfillIssue[],
): unknown[] {
  if (raw === null || raw === undefined) return [];
  const parsed = parseJsonSafe(raw);
  if (!parsed.ok || !Array.isArray(parsed.value)) {
    issues.push({
      code: 'LEGACY_INVALID_JSON',
      message: '旧字段不是合法 JSON 字符串数组',
      register,
    });
    return [];
  }
  return parsed.value;
}

function parsePlainObjectForRegister(
  raw: unknown,
  register: string,
  issues: BackfillIssue[],
): Record<string, unknown> {
  if (raw === null || raw === undefined) return {};
  const parsed = parseJsonSafe(raw);
  if (!parsed.ok || !isPlainObject(parsed.value)) {
    issues.push({
      code: 'LEGACY_INVALID_JSON',
      message: '旧字段不是合法 JSON 对象',
      register,
    });
    return {};
  }
  return parsed.value;
}

/**
 * 从旧表提取一个计划的完整同步寄存器映射。
 *
 * 不修改数据库；问题写入 `issues`（非致命字段缺失/预算精度/票据引用等）。
 */
export async function extractLegacyPlanRegisters(
  executor: SqlExecutor,
  planId: string,
  options: ExtractLegacyPlanOptions,
): Promise<ExtractLegacyPlanResult> {
  void options.ownerUserId;
  const fallbackNow = options.now ?? nowIso();
  const issues: BackfillIssue[] = [];
  const registers: Record<string, unknown> = {};

  const planRows = await executor.query<Row>('SELECT * FROM plans WHERE id = ?', [planId]);
  const plan = planRows.rows[0];
  if (!plan) throw AppError.notFound('计划不存在');

  /* 计划字段 */
  registers[planRegisterPath('title')] =
    typeof plan['name'] === 'string' ? plan['name'] : '';
  registers[planRegisterPath('origin')] =
    typeof plan['origin'] === 'string' ? plan['origin'] : '';

  const destinations = parseStringArrayForRegister(
    plan['destinations_json'],
    planRegisterPath('destinations'),
    issues,
  );
  registers[planRegisterPath('destinations')] = destinations;

  const memberRoles = parseStringArrayForRegister(
    plan['roles_json'],
    planRegisterPath('memberRoles'),
    issues,
  );
  registers[planRegisterPath('memberRoles')] = memberRoles;

  const startDateRaw = plan['start_date'];
  const endDateRaw = plan['end_date'];
  registers[planRegisterPath('dates')] = {
    from: typeof startDateRaw === 'string' && startDateRaw.length > 0 ? startDateRaw : null,
    to: typeof endDateRaw === 'string' && endDateRaw.length > 0 ? endDateRaw : null,
  };

  const headcountRaw = plan['headcount'];
  let travelers = 0;
  if (headcountRaw !== null && headcountRaw !== undefined) {
    const parsed = safeNonNegativeInteger(headcountRaw, 0);
    if (!parsed.ok) {
      issues.push({
        code: 'LEGACY_INVALID_FIELD',
        message: '计划人数不是非负安全整数',
        register: planRegisterPath('travelers'),
      });
    }
    travelers = parsed.value;
  }
  registers[planRegisterPath('travelers')] = travelers;

  registers[planRegisterPath('budget')] = {
    minYuan: centsToYuan(plan['budget_low_cents'], 'budget_low_cents', issues),
    maxYuan: centsToYuan(plan['budget_high_cents'], 'budget_high_cents', issues),
  };

  registers[planRegisterPath('preferences')] = parsePlainObjectForRegister(
    plan['preferences_json'],
    planRegisterPath('preferences'),
    issues,
  );

  const accommodationRaw = plan['accommodation_standard'];
  registers[planRegisterPath('accommodationStandard')] =
    typeof accommodationRaw === 'string' && accommodationRaw.length > 0 ? accommodationRaw : null;

  const notesRaw = plan['notes'];
  registers[planRegisterPath('notes')] =
    notesRaw === null || notesRaw === undefined ? null : String(notesRaw);

  registers[planRegisterPath('lifecycle')] = lifecycleFromDeletedAt(plan['deleted_at']);
  registers[planRegisterPath('activeVersionId')] = nullableNonEmptyString(plan['active_version_id']);

  /* 成员 */
  const memberRows = await executor.query<Row>(
    `SELECT member_id, role, display_name, seq, status
       FROM plan_members
      WHERE plan_id = ?
      ORDER BY member_id ASC`,
    [planId],
  );
  for (const row of memberRows.rows) {
    const memberId = typeof row['member_id'] === 'string' ? row['member_id'] : '';
    if (memberId.length === 0) {
      issues.push({ code: 'LEGACY_INVALID_ID', message: '成员 ID 为空' });
      continue;
    }
    const seqParsed = safeNonNegativeInteger(row['seq'], 0);
    if (!seqParsed.ok) {
      issues.push({
        code: 'LEGACY_INVALID_FIELD',
        message: '成员顺序号不是非负安全整数',
        memberId,
        register: memberRegisterPath(memberId, 'profile'),
      });
    }
    const displayName = typeof row['display_name'] === 'string' ? row['display_name'] : '';
    registers[memberRegisterPath(memberId, 'profile')] = {
      displayName,
      seq: seqParsed.value,
    };
    registers[memberRegisterPath(memberId, 'role')] = row['role'];
    registers[memberRegisterPath(memberId, 'lifecycle')] = {
      status: row['status'] === 'left' ? 'left' : 'active',
    };
  }

  /* 行程版本（包含墓碑行） */
  const versionRows = await executor.query<Row>(
    'SELECT * FROM itinerary_versions WHERE plan_id = ? ORDER BY id ASC',
    [planId],
  );
  for (const row of versionRows.rows) {
    const versionId = typeof row['id'] === 'string' ? row['id'] : '';
    if (versionId.length === 0) continue;
    const contentRegister = itineraryVersionRegisterPath(versionId, 'content');

    const dataParsed = parseJsonSafe(row['data_json']);
    let data: Record<string, unknown> = {};
    if (dataParsed.ok && isPlainObject(dataParsed.value)) {
      data = dataParsed.value;
    } else {
      issues.push({
        code: 'LEGACY_INVALID_JSON',
        message: '行程版本 data_json 不是合法 JSON 对象',
        versionId,
        register: contentRegister,
      });
    }

    const phasesParsed = parseJsonSafe(row['phases_json']);
    let phases: unknown[] = [];
    if (phasesParsed.ok && Array.isArray(phasesParsed.value)) {
      phases = phasesParsed.value;
    } else {
      issues.push({
        code: 'LEGACY_INVALID_JSON',
        message: '行程版本 phases_json 不是合法 JSON 数组',
        versionId,
        register: contentRegister,
      });
    }

    const rawDays = data['days'];
    const dayCount = Array.isArray(rawDays) ? rawDays.length : phases.length;
    const rawTitle = data['title'];
    const title =
      typeof rawTitle === 'string' && rawTitle.trim().length > 0 ? rawTitle.trim() : '未命名行程';

    const content: Record<string, unknown> = {
      title,
      dayCount,
      data,
      phases,
      fingerprint: typeof row['fingerprint'] === 'string' ? row['fingerprint'] : '',
      contractVersion: typeof row['contract_version'] === 'string' ? row['contract_version'] : '',
      rendererVersion: typeof row['renderer_version'] === 'string' ? row['renderer_version'] : '',
      source: row['source'],
      importLevel:
        typeof row['import_level'] === 'string' && row['import_level'].length > 0
          ? row['import_level']
          : 'L0',
      note: row['note'] === null || row['note'] === undefined ? null : String(row['note']),
      createdByMemberId: nullableNonEmptyString(row['created_by']),
    };
    const importReportRaw = row['import_report_json'];
    if (importReportRaw !== null && importReportRaw !== undefined) {
      const reportParsed = parseJsonSafe(importReportRaw);
      if (reportParsed.ok && (reportParsed.value === null || isPlainObject(reportParsed.value))) {
        content['importReport'] = reportParsed.value;
      } else {
        issues.push({
          code: 'LEGACY_INVALID_JSON',
          message: '行程版本 import_report_json 不是合法 JSON 对象',
          versionId,
          register: contentRegister,
        });
      }
    }
    registers[contentRegister] = content;
    registers[itineraryVersionRegisterPath(versionId, 'lifecycle')] = lifecycleFromDeletedAt(
      row['deleted_at'],
    );
  }

  /* 附件（先确定可用集合，再过滤账单 attachmentIds） */
  const receiptRows = await executor.query<Row>(
    'SELECT * FROM receipts WHERE plan_id = ? ORDER BY id ASC',
    [planId],
  );
  const attachmentEntries =
    options.attachments !== undefined
      ? options.attachments
      : deriveAttachmentsFromReceiptRows(receiptRows.rows, fallbackNow, issues);
  const validAttachmentIds = new Set<string>();
  for (const entry of attachmentEntries) {
    registers[attachmentRegisterPath(entry.id, 'meta')] = entry.meta;
    registers[attachmentRegisterPath(entry.id, 'lifecycle')] = entry.lifecycle;
    validAttachmentIds.add(entry.id);
  }
  const knownReceiptIds = new Set<string>();
  for (const row of receiptRows.rows) {
    if (typeof row['id'] === 'string' && row['id'].length > 0) knownReceiptIds.add(row['id']);
  }

  /* 账单（包含软删除行） */
  const expenseRows = await executor.query<Row>(
    'SELECT * FROM expenses WHERE plan_id = ? ORDER BY id ASC',
    [planId],
  );
  for (const row of expenseRows.rows) {
    const expenseId = typeof row['id'] === 'string' ? row['id'] : '';
    if (expenseId.length === 0) continue;
    const revisionRegister = expenseRegisterPath(expenseId, 'revision');

    const attachmentIds: string[] = [];
    const seenAttachments = new Set<string>();
    const rawExpenseReceiptIds = row['receipts_json'];
    if (rawExpenseReceiptIds !== null && rawExpenseReceiptIds !== undefined) {
      const parsed = parseJsonSafe(rawExpenseReceiptIds);
      if (!parsed.ok || !Array.isArray(parsed.value)) {
        issues.push({
          code: 'LEGACY_INVALID_JSON',
          message: '账单 receipts_json 不是合法 JSON 数组',
          expenseId,
          register: revisionRegister,
        });
      } else {
        for (const item of parsed.value) {
          if (typeof item !== 'string' || item.length === 0) continue;
          if (validAttachmentIds.has(item)) {
            if (!seenAttachments.has(item)) {
              seenAttachments.add(item);
              attachmentIds.push(item);
            }
          } else if (!knownReceiptIds.has(item)) {
            issues.push({
              code: 'EXPENSE_RECEIPT_NOT_FOUND',
              message: '账单引用的票据不存在',
              expenseId,
              receiptId: item,
              register: revisionRegister,
            });
          }
          // 已存在但迁移失败的票据由票据迁移问题报告，并从此处省略。
        }
      }
    }

    const participantsParsed = parseJsonSafe(row['participants_json']);
    let participants: string[] = [];
    if (participantsParsed.ok && Array.isArray(participantsParsed.value)) {
      participants = participantsParsed.value.filter(
        (item): item is string => typeof item === 'string' && item.length > 0,
      );
    } else if (row['participants_json'] !== null && row['participants_json'] !== undefined) {
      issues.push({
        code: 'LEGACY_INVALID_JSON',
        message: '账单 participants_json 不是合法 JSON 数组',
        expenseId,
        register: revisionRegister,
      });
    }

    const sharesParsed = parseJsonSafe(row['shares_json']);
    let shares: Record<string, number> = {};
    if (sharesParsed.ok && isPlainObject(sharesParsed.value)) {
      shares = sharesParsed.value as Record<string, number>;
    } else if (row['shares_json'] !== null && row['shares_json'] !== undefined) {
      issues.push({
        code: 'LEGACY_INVALID_JSON',
        message: '账单 shares_json 不是合法 JSON 对象',
        expenseId,
        register: revisionRegister,
      });
    }

    const fxRate = realToDecimalString(row['fx_rate']);
    if (!fxRate.ok) {
      issues.push({
        code: 'LEGACY_INVALID_DECIMAL',
        message: '账单汇率不是非负有限数值',
        expenseId,
        register: revisionRegister,
      });
    }
    const quantity = realToDecimalString(row['quantity']);
    if (!quantity.ok) {
      issues.push({
        code: 'LEGACY_INVALID_DECIMAL',
        message: '账单数量不是非负有限数值',
        expenseId,
        register: revisionRegister,
      });
    }

    let unitPriceCents: number | null = null;
    const unitPriceRaw = row['unit_price'];
    if (unitPriceRaw !== null && unitPriceRaw !== undefined) {
      const parsed = Number(unitPriceRaw);
      if (Number.isSafeInteger(parsed)) unitPriceCents = parsed;
      else {
        issues.push({
          code: 'LEGACY_INVALID_FIELD',
          message: '账单单价不是安全整数',
          expenseId,
          register: revisionRegister,
        });
      }
    }

    const amountRaw = Number(row['amount'] ?? 0);
    const amountCnyRaw = Number(row['amount_cny'] ?? 0);
    const createdAtRaw = row['created_at'];
    const createdAt =
      typeof createdAtRaw === 'string' && createdAtRaw.length > 0 ? createdAtRaw : fallbackNow;

    const revision: Record<string, unknown> = {
      occurredOn: typeof row['occurred_on'] === 'string' ? row['occurred_on'] : '',
      phaseId: nullableNonEmptyString(row['phase_id']),
      phaseAuto: Number(row['phase_auto'] ?? 0) !== 0,
      category: row['category'],
      paymentMethod: row['payment_method'],
      createdAt,
      payerId: typeof row['payer_id'] === 'string' ? row['payer_id'] : '',
      amountCents: Number.isSafeInteger(amountRaw) ? amountRaw : 0,
      amountCnyCents: Number.isSafeInteger(amountCnyRaw) ? amountCnyRaw : 0,
      currency: typeof row['currency'] === 'string' ? row['currency'] : 'CNY',
      fxRate: fxRate.value,
      unitBasis: row['unit_basis'],
      unitPriceCents,
      quantity: quantity.value,
      splitMode: row['split_mode'],
      participants,
      shares,
      note: nullableNonEmptyString(row['note']),
      attachmentIds,
      relatedExpenseId: nullableNonEmptyString(row['related_expense_id']),
      budgetItemId: nullableNonEmptyString(row['budget_item_id']),
      nodeKey: nullableNonEmptyString(row['node_key']),
    };
    registers[revisionRegister] = revision;
    registers[expenseRegisterPath(expenseId, 'lifecycle')] = lifecycleFromDeletedAt(row['deleted_at']);
  }

  return { registers, issues };
}

/* ── 计划同步资格 ─────────────────────────────────────────── */

async function evaluateLegacyEligibility(
  executor: SqlExecutor,
  planId: string,
  now: string,
  currentUserIdOverride?: string,
): Promise<{ userId: string; eligible: boolean; reasons: PlanSyncIneligibilityReason[] }> {
  const planRows = await executor.query<Row>(
    'SELECT id, owner_user_id, deleted_at FROM plans WHERE id = ?',
    [planId],
  );
  const plan = planRows.rows[0];
  if (!plan) throw AppError.notFound('计划不存在');

  const ownerUserId =
    typeof plan['owner_user_id'] === 'string' && plan['owner_user_id'].length > 0
      ? plan['owner_user_id']
      : null;
  const currentUserId = currentUserIdOverride ?? ownerUserId ?? '';

  const memberRows = await executor.query<Row>(
    `SELECT m.member_id, m.role, m.status, a.user_id
       FROM plan_members m
       LEFT JOIN plan_member_accounts a
         ON a.plan_id = m.plan_id AND a.member_id = m.member_id
      WHERE m.plan_id = ?
      ORDER BY m.member_id ASC`,
    [planId],
  );
  const members = memberRows.rows.map((row) => {
    const userIdRaw = row['user_id'];
    const userId =
      typeof userIdRaw === 'string' && userIdRaw.length > 0 ? userIdRaw : null;
    const roleRaw = row['role'];
    const role: 'owner' | 'admin' | 'participant' =
      roleRaw === 'owner' || roleRaw === 'admin' ? roleRaw : 'participant';
    const status: 'active' | 'left' = row['status'] === 'left' ? 'left' : 'active';
    return {
      memberId: typeof row['member_id'] === 'string' ? row['member_id'] : '',
      userId,
      role,
      status,
    };
  });

  const invitationRows = await executor.query<Row>(
    'SELECT expires_at, max_uses, use_count FROM invitations WHERE plan_id = ?',
    [planId],
  );
  const invitations = invitationRows.rows.map((row) => ({
    expiresAt: typeof row['expires_at'] === 'string' ? row['expires_at'] : String(row['expires_at'] ?? ''),
    maxUses:
      row['max_uses'] === null || row['max_uses'] === undefined ? null : Number(row['max_uses']),
    useCount: Number(row['use_count'] ?? 0),
  }));

  const shareRows = await executor.query<Row>('SELECT revoked FROM share_links WHERE plan_id = ?', [
    planId,
  ]);
  const shareLinks = shareRows.rows.map((row) => ({
    revoked: Number(row['revoked'] ?? 0) !== 0,
  }));

  const deletedAtRaw = plan['deleted_at'];
  const deletedAt = typeof deletedAtRaw === 'string' && deletedAtRaw.length > 0 ? deletedAtRaw : null;

  const result = evaluatePlanSyncEligibility({
    deletedAt,
    ownerUserId,
    currentUserId,
    members,
    invitations,
    shareLinks,
    now,
  });
  return { userId: currentUserId, eligible: result.eligible, reasons: result.reasons };
}

async function recordLegacyEligibility(
  executor: SqlExecutor,
  planId: string,
  now: string,
  currentUserIdOverride?: string,
): Promise<PlanEligibilityRecord> {
  const evaluated = await evaluateLegacyEligibility(executor, planId, now, currentUserIdOverride);
  await executor.exec(
    `INSERT INTO plan_sync_eligibility (plan_id, user_id, eligible, reasons_json, evaluated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (plan_id) DO UPDATE SET
       user_id = excluded.user_id,
       eligible = excluded.eligible,
       reasons_json = excluded.reasons_json,
       evaluated_at = excluded.evaluated_at`,
    [planId, evaluated.userId, evaluated.eligible ? 1 : 0, JSON.stringify(evaluated.reasons), now],
  );
  return {
    planId,
    userId: evaluated.userId,
    eligible: evaluated.eligible,
    reasons: evaluated.reasons,
    evaluatedAt: now,
  };
}

/**
 * 按旧表数据判定「仅本人可同步计划」并写入/更新 `plan_sync_eligibility` 快照。
 * 判定账号为计划当前 `owner_user_id`。
 */
export async function evaluateAndRecordPlanEligibility(
  executor: SqlExecutor,
  planId: string,
  now: string,
): Promise<PlanEligibilityRecord> {
  return recordLegacyEligibility(executor, planId, now);
}

/* ── 投影等价校验 ─────────────────────────────────────────── */

interface BackfillMismatch {
  field: string;
  legacy: unknown;
  projected: unknown;
}

function canonicalJsonOrRaw(value: unknown): string {
  try {
    return canonicalJson(value);
  } catch {
    return JSON.stringify(value);
  }
}

function canonicalJsonTextEqual(legacyRaw: unknown, projectedRaw: unknown): boolean {
  const legacyParsed = parseJsonSafe(legacyRaw);
  const projectedParsed = parseJsonSafe(projectedRaw);
  if (legacyParsed.ok && projectedParsed.ok) {
    return canonicalJsonOrRaw(legacyParsed.value) === canonicalJsonOrRaw(projectedParsed.value);
  }
  return String(legacyRaw ?? '') === String(projectedRaw ?? '');
}

async function loadAccountLinks(
  executor: SqlExecutor,
  planId: string,
): Promise<Record<string, string | null>> {
  const result = await executor.query<{ member_id: string; user_id: string | null }>(
    'SELECT member_id, user_id FROM plan_member_accounts WHERE plan_id = ?',
    [planId],
  );
  const links: Record<string, string | null> = {};
  for (const row of result.rows) {
    links[row.member_id] = typeof row.user_id === 'string' && row.user_id.length > 0 ? row.user_id : null;
  }
  return links;
}

async function collectBackfillMismatches(
  executor: SqlExecutor,
  planId: string,
  projection: PlanProjection,
  accountLinks: Readonly<Record<string, string | null>>,
): Promise<BackfillMismatch[]> {
  const mismatches: BackfillMismatch[] = [];
  const legacyRows = await executor.query<Row>('SELECT * FROM plans WHERE id = ?', [planId]);
  const legacy = legacyRows.rows[0];
  if (!legacy) {
    mismatches.push({ field: 'plan', legacy: null, projected: planId });
    return mismatches;
  }

  const columns = derivePlanProjectionColumns(projection, { accountLinks });
  const add = (field: string, legacyValue: unknown, projectedValue: unknown): void => {
    mismatches.push({ field, legacy: legacyValue, projected: projectedValue });
  };

  const legacyName = typeof legacy['name'] === 'string' ? legacy['name'] : null;
  if (legacyName !== columns.name) add('name', legacyName, columns.name);

  const legacyOrigin = typeof legacy['origin'] === 'string' ? legacy['origin'] : '';
  const projectedOrigin = columns.origin ?? '';
  if (legacyOrigin !== projectedOrigin) add('origin', legacy['origin'] ?? null, columns.origin);

  if (!canonicalJsonTextEqual(legacy['destinations_json'], columns.destinations_json)) {
    add('destinations_json', legacy['destinations_json'] ?? null, columns.destinations_json);
  }

  const legacyStart = typeof legacy['start_date'] === 'string' ? legacy['start_date'] : null;
  if (legacyStart !== columns.start_date) add('start_date', legacyStart, columns.start_date);
  const legacyEnd = typeof legacy['end_date'] === 'string' ? legacy['end_date'] : null;
  if (legacyEnd !== columns.end_date) add('end_date', legacyEnd, columns.end_date);

  const legacyHeadcountRaw = legacy['headcount'];
  const legacyHeadcount =
    legacyHeadcountRaw === null || legacyHeadcountRaw === undefined ? 0 : Number(legacyHeadcountRaw);
  const projectedHeadcount = columns.headcount === null ? 0 : columns.headcount;
  if (legacyHeadcount !== projectedHeadcount) {
    add('headcount', legacy['headcount'] ?? null, columns.headcount);
  }

  const legacyBudgetLow = legacy['budget_low_cents'] ?? null;
  if (legacyBudgetLow !== columns.budget_low_cents) {
    add('budget_low_cents', legacyBudgetLow, columns.budget_low_cents);
  }
  const legacyBudgetHigh = legacy['budget_high_cents'] ?? null;
  if (legacyBudgetHigh !== columns.budget_high_cents) {
    add('budget_high_cents', legacyBudgetHigh, columns.budget_high_cents);
  }

  const legacyNotes = legacy['notes'] ?? null;
  if (legacyNotes !== columns.notes) add('notes', legacyNotes, columns.notes);

  if (!canonicalJsonTextEqual(legacy['roles_json'], columns.roles_json)) {
    add('roles_json', legacy['roles_json'] ?? null, columns.roles_json);
  }
  if (!canonicalJsonTextEqual(legacy['preferences_json'], columns.preferences_json)) {
    add('preferences_json', legacy['preferences_json'] ?? null, columns.preferences_json);
  }
  const legacyAccommodation = legacy['accommodation_standard'] ?? null;
  if (legacyAccommodation !== columns.accommodation_standard) {
    add('accommodation_standard', legacyAccommodation, columns.accommodation_standard);
  }

  const legacyStatus = typeof legacy['status'] === 'string' ? legacy['status'] : null;
  if (legacyStatus !== columns.status) add('status', legacyStatus, columns.status);

  const legacyDeletedAt = legacy['deleted_at'] ?? null;
  if (legacyDeletedAt !== columns.deleted_at) add('deleted_at', legacyDeletedAt, columns.deleted_at);

  const legacyActiveVersion = legacy['active_version_id'] ?? null;
  if (legacyActiveVersion !== columns.active_version_id) {
    add('active_version_id', legacyActiveVersion, columns.active_version_id);
  }

  /* 成员 / 版本 / 账单 数量与存在性 */
  const legacyMembers = await executor.query<{ member_id: string }>(
    'SELECT member_id FROM plan_members WHERE plan_id = ? ORDER BY member_id ASC',
    [planId],
  );
  const projectedMemberIds = collectProjectedMembers(projection).map((member) => member.memberId);
  if (
    !compareIdentitySets(
      legacyMembers.rows.map((row) => row.member_id),
      projectedMemberIds,
    )
  ) {
    add('members', { count: legacyMembers.rows.length }, { count: projectedMemberIds.length });
  }

  const legacyVersions = await executor.query<{ id: string }>(
    'SELECT id FROM itinerary_versions WHERE plan_id = ? ORDER BY id ASC',
    [planId],
  );
  const projectedVersionIds: string[] = [];
  const projectedExpenseIds: string[] = [];
  const seenVersionIds = new Set<string>();
  const seenExpenseIds = new Set<string>();
  for (const path of Object.keys(projection.registers)) {
    try {
      const parsed = parseRegisterPath(path);
      if (parsed.kind === 'itineraryVersion' && !seenVersionIds.has(parsed.entityId)) {
        seenVersionIds.add(parsed.entityId);
        projectedVersionIds.push(parsed.entityId);
      } else if (parsed.kind === 'expense' && !seenExpenseIds.has(parsed.entityId)) {
        seenExpenseIds.add(parsed.entityId);
        projectedExpenseIds.push(parsed.entityId);
      }
    } catch {
      // 投影中的非法路径不会发生；忽略。
    }
  }
  const legacyVersionIds = legacyVersions.rows.map((row) => row.id);
  if (!compareIdentitySets(legacyVersionIds, projectedVersionIds)) {
    add('itinerary_versions', { count: legacyVersionIds.length }, { count: projectedVersionIds.length });
  }

  const legacyExpenses = await executor.query<{ id: string }>(
    'SELECT id FROM expenses WHERE plan_id = ? ORDER BY id ASC',
    [planId],
  );
  const legacyExpenseIds = legacyExpenses.rows.map((row) => row.id);
  if (!compareIdentitySets(legacyExpenseIds, projectedExpenseIds)) {
    add('expenses', { count: legacyExpenseIds.length }, { count: projectedExpenseIds.length });
  }

  return mismatches;
}

function projectionEntityCounts(projection: PlanProjection): {
  members: number;
  itinerary_versions: number;
  expenses: number;
  attachments: number;
} {
  const memberIds = new Set<string>();
  const versionIds = new Set<string>();
  const expenseIds = new Set<string>();
  const attachmentIds = new Set<string>();
  for (const path of Object.keys(projection.registers)) {
    try {
      const parsed = parseRegisterPath(path);
      if (parsed.kind === 'member') memberIds.add(parsed.entityId);
      else if (parsed.kind === 'itineraryVersion') versionIds.add(parsed.entityId);
      else if (parsed.kind === 'expense') expenseIds.add(parsed.entityId);
      else if (parsed.kind === 'attachment') attachmentIds.add(parsed.entityId);
    } catch {
      // 忽略。
    }
  }
  return {
    members: memberIds.size,
    itinerary_versions: versionIds.size,
    expenses: expenseIds.size,
    attachments: attachmentIds.size,
  };
}

/* ── 绑定完成标记校验 ─────────────────────────────────────── */

/**
 * 断言计划的回填已完成（`plan_library_bindings.backfill_status = 'complete'`）。
 * 回填完成前不得放行该计划绑定。
 */
/**
 * 绑定发布前检查：若计划已有绑定记录，其回填状态必须为 `complete`。
 * 尚无绑定记录的本地计划正常放行；处于 `pending`/`none` 的记录拒绝绑定发布。
 */
export async function assertNoIncompleteBackfillBinding(
  executor: SqlExecutor,
  planIds: readonly string[],
): Promise<void> {
  const repo = new SyncLibraryRepository(executor);
  for (const planId of [...new Set(planIds)].sort()) {
    const binding = await repo.findBindingByPlan(planId);
    if (binding && binding.backfill_status !== 'complete') {
      throw new AppError(
        409,
        'CONFLICT',
        {
          reason: 'BACKFILL_INCOMPLETE',
          code: 'BACKFILL_INCOMPLETE',
          plan_id: planId,
          backfill_status: binding.backfill_status,
        },
        '计划回填尚未完成，不能建立绑定',
      );
    }
  }
}

/** 断言计划已有完整回填的绑定记录（回填完成标记校验）。 */
export async function assertBackfillCompleteBeforeBinding(
  executor: SqlExecutor,
  planId: string,
): Promise<void> {
  const repo = new SyncLibraryRepository(executor);
  const binding = await repo.findBindingByPlan(planId);
  if (!binding || binding.backfill_status !== 'complete') {
    throw new AppError(
      409,
      'CONFLICT',
      {
        reason: 'BACKFILL_INCOMPLETE',
        code: 'BACKFILL_INCOMPLETE',
        plan_id: planId,
        backfill_status: binding?.backfill_status ?? null,
      },
      '计划回填尚未完成，不能建立绑定',
    );
  }
}

/* ── 单计划回填 ───────────────────────────────────────────── */

function planNotEligibleError(
  planId: string,
  reasons: readonly PlanSyncIneligibilityReason[],
): AppError {
  return new AppError(
    409,
    'CONFLICT',
    {
      reason: 'PLAN_NOT_ELIGIBLE',
      code: 'PLAN_NOT_ELIGIBLE',
      plan_id: planId,
      reasons: [...reasons],
    },
    '计划不符合同步资格',
  );
}

function verificationError(
  planId: string,
  mismatches: readonly Record<string, unknown>[],
): AppError {
  return new AppError(
    409,
    'CONFLICT',
    {
      reason: 'BACKFILL_VERIFY_FAILED',
      code: 'BACKFILL_VERIFY_FAILED',
      plan_id: planId,
      mismatches: [...mismatches],
    },
    '回填投影与旧表不等价',
  );
}

/**
 * 把单个符合资格的自有单人旧计划回填为账号计划库绑定计划。
 *
 * 全部步骤在同一数据库事务中完成；已完成的绑定重跑返回原摘要（幂等）。
 */
export async function backfillPlanForBinding(input: BackfillPlanInput): Promise<BackfillPlanResult> {
  const now = input.now ?? nowIso();
  const generatedSessionId = input.bindingSessionId ?? newId('bind');

  try {
    return await input.db.transaction(async (tx) => {
      const repo = new SyncLibraryRepository(tx);
      const existingBinding = await repo.findBindingByPlan(input.planId);

      if (existingBinding) {
        if (existingBinding.backfill_status === 'complete') {
          if (existingBinding.owner_user_id !== input.ownerUserId) {
            throw AppError.forbidden(
              { reason: 'bound_plan_owner_only', plan_id: input.planId },
              '仅绑定账号本人可重跑回填',
            );
          }
          // 幂等：不写操作/不分配序号，仅重跑幂等的票据 blob 迁移并重读摘要。
          const receipts = await migrateLegacyReceiptsForPlan({
            executor: tx,
            libraryId: existingBinding.library_id,
            ownerUserId: existingBinding.owner_user_id,
            planId: input.planId,
            dataDir: input.dataDir,
            now,
          });
          const countResult = await tx.query<{ total: number | string }>(
            `SELECT COUNT(*) AS total FROM sync_ops
              WHERE library_id = ? AND plan_id = ? AND op_type = 'baseline'`,
            [existingBinding.library_id, input.planId],
          );
          const baselineOps = Number(countResult.rows[0]?.total ?? 0);
          return {
            planId: input.planId,
            libraryId: existingBinding.library_id,
            baselineOps,
            librarySeq: Number(existingBinding.baseline_seq),
            verified: true,
            issues: receipts.issues,
            receipts: {
              migrated: receipts.migrated,
              missing: receipts.missing,
              corrupted: receipts.corrupted,
            },
            bindingSessionId: existingBinding.binding_session_id ?? generatedSessionId,
          };
        }
        throw new AppError(
          409,
          'CONFLICT',
          {
            reason: 'PLAN_ALREADY_BOUND',
            code: 'PLAN_ALREADY_BOUND',
            plan_id: input.planId,
            backfill_status: existingBinding.backfill_status,
          },
          '计划已绑定账号计划库',
        );
      }

      const eligibility = await recordLegacyEligibility(tx, input.planId, now, input.ownerUserId);
      if (!eligibility.eligible) {
        throw planNotEligibleError(input.planId, eligibility.reasons);
      }

      const library = await repo.ensureLibrary(
        input.ownerUserId,
        () => input.libraryId ?? newLibraryId(),
        now,
      );
      if (input.libraryId && library.id !== input.libraryId) {
        throw new AppError(
          409,
          'CONFLICT',
          {
            reason: 'LIBRARY_ID_MISMATCH',
            code: 'LIBRARY_ID_MISMATCH',
            plan_id: input.planId,
            requested_library_id: input.libraryId,
            actual_library_id: library.id,
          },
          '指定计划库与账号计划库不一致',
        );
      }
      const lockedLibrary = await repo.lockLibrary(library.id);
      if (!lockedLibrary) {
        throw new AppError(
          409,
          'CONFLICT',
          { reason: 'LIBRARY_MISSING', plan_id: input.planId },
          '账号计划库不存在',
        );
      }

      const receiptMigration = await migrateLegacyReceiptsForPlan({
        executor: tx,
        libraryId: library.id,
        ownerUserId: input.ownerUserId,
        planId: input.planId,
        dataDir: input.dataDir,
        now,
      });
      const extraction = await extractLegacyPlanRegisters(tx, input.planId, {
        ownerUserId: input.ownerUserId,
        now,
        attachments: receiptMigration.attachments,
      });
      const issues: BackfillIssue[] = [...extraction.issues, ...receiptMigration.issues];

      let ops: SyncOp[];
      try {
        const fork = computeSnapshotForkMerge({
          libraryId: library.id,
          protocolVersion: SYNC_PROTOCOL_VERSION,
          mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
          bindingSessionId: generatedSessionId,
          localPlans: { [input.planId]: extraction.registers },
          remotePlans: {},
        });
        ops = fork.ops;
      } catch (error) {
        if (error instanceof SyncKernelError) {
          throw verificationError(input.planId, [
            {
              field: 'registers',
              legacy: null,
              projected: null,
              code: error.code,
              message: error.message,
            },
          ]);
        }
        throw error;
      }

      // 用于等价校验的干净状态（必须与后续持久化状态中的该计划投影一致）。
      const verifyState = createMergeState({
        libraryId: library.id,
        protocolVersion: SYNC_PROTOCOL_VERSION,
        mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      });
      for (const op of ops) {
        const applied = applyOp(verifyState, op);
        if (applied.status !== 'applied') {
          throw verificationError(input.planId, [
            {
              field: 'baseline_ops',
              legacy: null,
              projected: null,
              op_id: op.opId,
              status: applied.status,
              code: applied.code ?? null,
            },
          ]);
        }
      }
      const verifyProjection = projectPlan(verifyState, input.planId);
      const accountLinks = await loadAccountLinks(tx, input.planId);
      const mismatches = await collectBackfillMismatches(
        tx,
        input.planId,
        verifyProjection,
        accountLinks,
      );
      if (mismatches.length > 0) {
        throw verificationError(
          input.planId,
          mismatches.map((item) => ({ ...item })),
        );
      }

      // 持久化状态：保留同库其它已绑定计划的寄存器与历史。
      const stateRow = await repo.findState(library.id);
      let state: MergeState;
      let nextProjection: PlanProjection;
      if (stateRow) {
        state = JSON.parse(stateRow.state_json) as MergeState;
        if (state.libraryId !== library.id) {
          throw verificationError(input.planId, [
            { field: 'library_state', legacy: state.libraryId, projected: library.id },
          ]);
        }
        for (const op of ops) {
          const applied = applyOp(state, op);
          if (applied.status !== 'applied') {
            throw verificationError(input.planId, [
              {
                field: 'baseline_ops',
                legacy: null,
                projected: null,
                op_id: op.opId,
                status: applied.status,
                code: applied.code ?? null,
              },
            ]);
          }
        }
        nextProjection = projectPlan(state, input.planId);
      } else {
        state = verifyState;
        nextProjection = verifyProjection;
      }

      let lastSeq = Number(lockedLibrary.library_seq);
      let epoch = Number(lockedLibrary.epoch);
      for (const op of ops) {
        const allocated = await repo.allocateLibrarySeq(library.id, now);
        lastSeq = allocated.librarySeq;
        epoch = allocated.epoch;
        const payloadJson = JSON.stringify(op);
        await repo.insertOp({
          libraryId: library.id,
          librarySeq: allocated.librarySeq,
          opId: op.opId,
          planId: input.planId,
          replicaId: op.replicaId,
          replicaSeq: op.replicaSeq,
          lamport: op.lamport,
          actorMemberId: op.actorMemberId,
          actorUserId: input.ownerUserId,
          deviceId: null,
          opType: 'baseline',
          payloadHash: op.payloadHash,
          payloadJson,
          createdAt: now,
        });
        await repo.bumpQuotaUsage(library.id, Buffer.byteLength(payloadJson, 'utf8'), now);
      }

      await materializeServerPlanProjection(tx, nextProjection, {
        now,
        accountLinks,
        fallbackOwnerUserId: input.ownerUserId,
        libraryId: library.id,
      });

      const planConflicts = listConflicts(state).filter((conflict) => conflict.planId === input.planId);
      await repo.replaceConflicts(
        library.id,
        input.planId,
        planConflicts.map((conflict) => ({
          conflictId: conflict.conflictId,
          register: conflict.register,
          candidates: conflict.candidates,
        })),
        now,
      );

      await repo.upsertState({
        libraryId: library.id,
        epoch,
        librarySeq: lastSeq,
        stateJson: JSON.stringify(state),
        now,
      });

      await tx.exec(
        `INSERT INTO plan_library_bindings
           (plan_id, library_id, owner_user_id, binding_session_id, bound_by_device_id, baseline_seq,
            backfill_status, backfilled_at, bound_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, ?, 'complete', ?, ?, ?, ?)`,
        [
          input.planId,
          library.id,
          input.ownerUserId,
          generatedSessionId,
          lastSeq,
          now,
          now,
          now,
          now,
        ],
      );

      // 绑定前已签发的邀请全部作废：把仍在有效期内的邀请过期时间置为 now。
      // （资格判定已保证没有未完成邀请，本更新作为切换时的纵深防御与确定性收尾。）
      await tx.exec(
        'UPDATE invitations SET expires_at = ? WHERE plan_id = ? AND expires_at > ?',
        [now, input.planId, now],
      );

      const counts = projectionEntityCounts(nextProjection);
      await writeAudit(tx, {
        actorUserId: input.ownerUserId,
        actorRole: 'user',
        action: 'plan.backfill.complete',
        targetType: 'plan_library',
        targetId: input.planId,
        result: 'success',
        afterSnapshot: {
          plan_id: input.planId,
          library_id: library.id,
          baseline_ops: ops.length,
          library_seq: lastSeq,
          verified: true,
          binding_status: 'complete',
          counts: {
            ...counts,
            issues: issues.length,
          },
          receipts: {
            migrated: receiptMigration.migrated,
            missing: receiptMigration.missing,
            corrupted: receiptMigration.corrupted,
          },
          issues: issues.map((issue) => issue.code),
        },
        reason: null,
        ip: 'system',
        userAgent: null,
        requestId: null,
      });

      await assertBackfillCompleteBeforeBinding(tx, input.planId);

      return {
        planId: input.planId,
        libraryId: library.id,
        baselineOps: ops.length,
        librarySeq: lastSeq,
        verified: true,
        issues,
        receipts: {
          migrated: receiptMigration.migrated,
          missing: receiptMigration.missing,
          corrupted: receiptMigration.corrupted,
        },
        bindingSessionId: generatedSessionId,
      };
    });
  } catch (error) {
    if (
      error instanceof AppError &&
      error.status === 409 &&
      error.details['reason'] === 'PLAN_NOT_ELIGIBLE'
    ) {
      // 事务已回滚；在事务外持久化资格原因，便于管理与诊断界面展示。
      try {
        await recordLegacyEligibility(input.db, input.planId, now, input.ownerUserId);
      } catch {
        // 二次记录失败不掩盖原始资格错误。
      }
    }
    throw error;
  }
}

/* ── 账号级批量回填 ───────────────────────────────────────── */

/**
 * 回填某账号的全部（或指定）自有未删除计划。每个计划独立事务，互不回滚；
 * 不符合资格的计划跳过并返回原因，已完成绑定重跑幂等。
 */
export async function runBackfillForAccount(
  input: RunBackfillForAccountInput,
): Promise<RunBackfillForAccountResult> {
  const now = input.now ?? nowIso();
  const ownedRows = await input.db.query<{ id: string }>(
    `SELECT id FROM plans
      WHERE owner_user_id = ? AND deleted_at IS NULL
      ORDER BY created_at ASC, id ASC`,
    [input.ownerUserId],
  );
  const ownedIds = ownedRows.rows.map((row) => row.id);
  let planIds = ownedIds;
  if (input.planIds) {
    const ownedSet = new Set(ownedIds);
    const seen = new Set<string>();
    const filtered: string[] = [];
    for (const id of input.planIds) {
      if (seen.has(id) || !ownedSet.has(id)) continue;
      seen.add(id);
      filtered.push(id);
    }
    planIds = filtered;
  }

  const results: BackfillPlanResult[] = [];
  const skipped: Array<{ planId: string; reasons: PlanSyncIneligibilityReason[] }> = [];
  const failures: RunBackfillForAccountResult['failures'] = [];

  for (const planId of planIds) {
    try {
      const result = await backfillPlanForBinding({
        db: input.db,
        dataDir: input.dataDir,
        ownerUserId: input.ownerUserId,
        planId,
        now,
      });
      results.push(result);
    } catch (error) {
      if (
        error instanceof AppError &&
        error.status === 409 &&
        error.details['reason'] === 'PLAN_NOT_ELIGIBLE'
      ) {
        const rawReasons = error.details['reasons'];
        const reasons = Array.isArray(rawReasons)
          ? rawReasons.filter((item): item is PlanSyncIneligibilityReason => typeof item === 'string')
          : [];
        skipped.push({ planId, reasons });
        continue;
      }
      if (error instanceof AppError) {
        const rawReasons = error.details['reasons'];
        failures.push({
          planId,
          code: error.code,
          message: error.message,
          details: error.details,
          ...(Array.isArray(rawReasons)
            ? { reasons: rawReasons.filter((item): item is string => typeof item === 'string') }
            : {}),
        });
        continue;
      }
      failures.push({
        planId,
        code: 'INTERNAL_ERROR',
        message: error instanceof Error ? error.message : String(error),
        details: {},
      });
    }
  }

  return { attempted: planIds.length, results, skipped, failures };
}
