/**
 * 跨实例离线账号导出/导入包。
 *
 * 导出包只包含主账号及其名下计划、计划资源与同步库数据；不包含口令、会话、
 * 设备凭证、MCP 令牌、AI 配置、邀请与访问日志等凭证类数据。导入时执行 ID 冲突拒绝、
 * 凭证撤销、分享令牌重建、同步库 epoch 提升、实例 epoch 提升与最小审计。
 */
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';

import type { Config } from '../../config.js';
import type { Database, Row, SqlParam, Tx } from '../../db/driver/types.js';
import {
  computeInstanceChecksum,
  ensureInstanceIdentity,
  readInstanceControl,
  writeInstanceControl,
  writeInstanceMirror,
  type InstanceIdentity,
} from '../../instance/identity.js';
import {
  blobPath,
  blobRootForDataDir,
  readBlobBytes,
  sha256HexOfBytes,
  tryNormalizeSha256,
  writeBlobBytes,
} from '../../blob/store.js';
import { writeAudit } from '../../lib/audit.js';
import { newShareToken, encryptSecret } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { newUuid, nowIso } from '../../lib/ids.js';
import { hashShareToken, loadOrCreateShareTokenSalt } from '../../lib/shareTokens.js';
import type { Logger } from '../../logger.js';
import { revokeAllUserCredentials } from '../auth/revocation.js';
import { allocatePrivateDraftSeq } from '../drafts/privateSync.js';

export const MIGRATION_PACKAGE_FORMAT = 'tripatlas-migration-package';
export const MIGRATION_PACKAGE_FORMAT_VERSION = 1;
export const MIGRATION_PACKAGE_MANIFEST = 'manifest.json';
export const MIGRATION_PACKAGE_DATA = 'data.json';
export const INSTANCE_MIGRATION_ACTOR_ID = 'system:instance_migration';

type TableName =
  | 'users'
  | 'plans'
  | 'plan_members'
  | 'plan_member_accounts'
  | 'itinerary_versions'
  | 'expenses'
  | 'receipts'
  | 'drafts'
  | 'plan_flags'
  | 'share_links'
  | 'plan_libraries'
  | 'plan_library_bindings'
  | 'plan_sync_eligibility'
  | 'sync_ops'
  | 'sync_op_receipts'
  | 'sync_command_receipts'
  | 'sync_library_states'
  | 'sync_snapshots'
  | 'sync_conflicts'
  | 'sync_quota_usage'
  | 'sync_quota_limits'
  | 'plan_purge_tombstones'
  | 'sync_blobs'
  | 'sync_blob_uploads'
  | 'sync_blob_refs';

const USER_EXPORT_COLUMNS = [
  'id',
  'email',
  'phone',
  'display_name',
  'status',
  'created_at',
  'last_login_at',
  'updated_at',
  'deleted_at',
] as const;

const USER_IMPORT_COLUMNS = [
  'id',
  'email',
  'phone',
  'password_hash',
  'display_name',
  'platform_role',
  'status',
  'banned_until',
  'ban_reason',
  'search_text',
  'created_at',
  'last_login_at',
  'updated_at',
  'deleted_at',
  'deletion_requested_at',
  'deletion_scheduled_at',
] as const;

const TABLE_COLUMNS: Record<Exclude<TableName, 'users'>, readonly string[]> = {
  plans: [
    'id',
    'owner_user_id',
    'name',
    'subtitle',
    'origin',
    'destinations_json',
    'headcount',
    'headcount_pending',
    'start_date',
    'end_date',
    'days',
    'budget_low_cents',
    'budget_high_cents',
    'currency',
    'roles_json',
    'preferences_json',
    'must_visit_json',
    'avoid_json',
    'special_needs',
    'notes',
    'active_version_id',
    'status',
    'search_text',
    'public_roster_json',
    'revision',
    'deleted_at',
    'created_at',
    'updated_at',
    'accommodation_standard',
  ],
  plan_members: ['plan_id', 'member_id', 'role', 'display_name', 'avatar_url', 'joined_at', 'seq', 'status'],
  plan_member_accounts: ['plan_id', 'member_id', 'user_id', 'contact_type', 'contact_value'],
  itinerary_versions: [
    'id',
    'plan_id',
    'kind',
    'version_no',
    'display_order',
    'data_json',
    'phases_json',
    'fingerprint',
    'contract_version',
    'renderer_version',
    'source',
    'import_level',
    'import_report_json',
    'derived_from_version_id',
    'created_by',
    'note',
    'deleted_at',
    'created_at',
  ],
  expenses: [
    'id',
    'plan_id',
    'occurred_on',
    'phase_id',
    'phase_auto',
    'category',
    'payment_method',
    'payer_id',
    'amount',
    'amount_cny',
    'currency',
    'fx_rate',
    'unit_basis',
    'unit_price',
    'quantity',
    'split_mode',
    'participants_json',
    'shares_json',
    'note',
    'receipts_json',
    'related_expense_id',
    'budget_item_id',
    'node_key',
    'revision',
    'field_versions_json',
    'deleted_at',
    'created_at',
    'updated_at',
  ],
  receipts: [
    'id',
    'plan_id',
    'expense_id',
    'storage_path',
    'file_name',
    'mime',
    'size_bytes',
    'sha256',
    'created_at',
    'deleted_at',
  ],
  drafts: [
    'id',
    'plan_id',
    'version_no',
    'payload',
    'issues',
    'source_channel',
    'status',
    'reply',
    'created_by',
    'created_at',
    'expires_at',
    'adopted_version_id',
    'base_version_id',
    'updated_at',
    'writer_id',
    'revoked_reason',
  ],
  plan_flags: ['id', 'plan_id', 'flag', 'reason', 'created_by', 'created_at'],
  share_links: [
    'id',
    'plan_id',
    'token_hash',
    'token_ciphertext',
    'created_by',
    'include_budget',
    'show_members',
    'include_notes',
    'mode',
    'frozen_version_id',
    'show_map',
    'expires_at',
    'password_hash',
    'max_views',
    'view_count',
    'failed_attempts',
    'locked_until',
    'last_viewed_at',
    'revoked',
    'created_at',
    'revoked_at',
  ],
  plan_libraries: [
    'id',
    'account_user_id',
    'epoch',
    'library_seq',
    'purge_watermark',
    'protocol_version',
    'merge_rules_version',
    'created_at',
    'updated_at',
  ],
  plan_library_bindings: [
    'plan_id',
    'library_id',
    'owner_user_id',
    'binding_session_id',
    'bound_by_device_id',
    'baseline_seq',
    'bound_at',
    'created_at',
    'updated_at',
  ],
  plan_sync_eligibility: ['plan_id', 'user_id', 'eligible', 'reasons_json', 'evaluated_at'],
  sync_ops: [
    'library_id',
    'library_seq',
    'op_id',
    'plan_id',
    'replica_id',
    'replica_seq',
    'lamport',
    'actor_member_id',
    'actor_user_id',
    'device_id',
    'op_type',
    'payload_hash',
    'payload_json',
    'created_at',
  ],
  sync_op_receipts: ['library_id', 'op_id', 'plan_id', 'status', 'code', 'library_seq', 'receipt_json', 'created_at'],
  sync_command_receipts: [
    'library_id',
    'idempotency_key',
    'plan_id',
    'op_type',
    'status',
    'code',
    'op_id',
    'library_seq',
    'response_json',
    'created_at',
  ],
  sync_library_states: ['library_id', 'epoch', 'library_seq', 'state_json', 'updated_at'],
  sync_snapshots: ['id', 'library_id', 'epoch', 'library_seq', 'purge_watermark', 'snapshot_json', 'created_at'],
  sync_conflicts: [
    'library_id',
    'plan_id',
    'register',
    'conflict_id',
    'candidates_json',
    'status',
    'resolution_op_id',
    'created_at',
    'updated_at',
    'resolved_at',
  ],
  sync_quota_usage: ['library_id', 'storage_bytes', 'op_count', 'snapshot_bytes', 'blob_count', 'updated_at'],
  sync_quota_limits: ['library_id', 'max_storage_bytes', 'max_ops', 'max_snapshot_bytes', 'max_blobs', 'updated_at'],
  plan_purge_tombstones: [
    'plan_id',
    'library_id',
    'purged_at',
    'purged_by_user_id',
    'library_epoch',
    'purge_seq',
    'reason',
    'metadata_json',
  ],
  sync_blobs: ['sha256', 'byte_size', 'mime_type', 'storage_path', 'created_by_user_id', 'created_at'],
  sync_blob_uploads: ['library_id', 'sha256', 'byte_size', 'mime_type', 'uploaded_by_user_id', 'created_at'],
  sync_blob_refs: ['ref_id', 'sha256', 'library_id', 'plan_id', 'attachment_id', 'expense_id', 'created_at'],
};

const TABLE_ORDER: readonly TableName[] = [
  'users',
  'plans',
  'plan_members',
  'plan_member_accounts',
  'itinerary_versions',
  'expenses',
  'receipts',
  'drafts',
  'plan_flags',
  'share_links',
  'plan_libraries',
  'plan_library_bindings',
  'plan_sync_eligibility',
  'sync_ops',
  'sync_op_receipts',
  'sync_command_receipts',
  'sync_library_states',
  'sync_snapshots',
  'sync_conflicts',
  'sync_quota_usage',
  'sync_quota_limits',
  'plan_purge_tombstones',
  'sync_blobs',
  'sync_blob_uploads',
  'sync_blob_refs',
];

/** 导出包文件条目。 */
export interface MigrationPackageFileEntry {
  path: string;
  size: number;
  sha256: string;
}

/** 导出包清单。 */
export interface MigrationPackageManifest {
  format: typeof MIGRATION_PACKAGE_FORMAT;
  formatVersion: typeof MIGRATION_PACKAGE_FORMAT_VERSION;
  createdAt: string;
  primaryUserId: string;
  sourceInstance: { instanceId: string | null; epoch: number | null };
  files: MigrationPackageFileEntry[];
}

interface PackageData {
  formatVersion: 1;
  primaryUserId: string;
  sourceInstance: { instanceId: string | null; epoch: number | null };
  tables: Record<TableName, Row[]>;
}

export interface AccountPackageDeps {
  db: Database;
  config: Pick<Config, 'dataDir' | 'secretKey'>;
  logger: Logger;
}

export interface ExportAccountPackageInput {
  /** 账号 id 或邮箱。 */
  account: string;
  packageDir: string;
  reason: string;
  now?: string;
}

export interface ExportAccountPackageResult {
  package_dir: string;
  primary_user_id: string;
  exported_at: string;
  users_count: number;
  plans_count: number;
  libraries_count: number;
  attachments_count: number;
  blobs_count: number;
  revoked_credentials: { sessions: number; deviceCredentials: number; mcpTokens: number };
  source_instance: { instanceId: string | null; epoch: number | null };
}

export interface ImportAccountPackageInput {
  packageDir: string;
  reason: string;
  now?: string;
}

export interface RebuiltShareLink {
  share_id: string;
  plan_id: string;
  url: string;
  mode: string;
  expires_at: string | null;
}

export interface ImportAccountPackageResult {
  package_dir: string;
  primary_user_id: string;
  imported_at: string;
  users_count: number;
  plans_count: number;
  libraries_count: number;
  attachments_count: number;
  blobs_count: number;
  rebuilt_share_links: RebuiltShareLink[];
  source_instance: { instanceId: string | null; epoch: number | null };
  instance_id: string;
  instance_epoch: number;
}

function invalidPackage(detail: string, extra: Record<string, unknown> = {}): AppError {
  return new AppError(
    400,
    'VALIDATION_FAILED',
    { reason: 'migration_package_invalid', detail, ...extra },
    `迁移包校验失败：${detail}`,
  );
}

function validateReason(reason: string): string {
  const trimmed = reason.trim();
  if (!trimmed) throw AppError.validation({ reason: '必须填写原因' }, '必须填写原因');
  if (trimmed.length > 500) throw AppError.validation({ reason: '原因不能超过 500 字' }, '原因不能超过 500 字');
  return trimmed;
}

function pickColumns(row: Row, columns: readonly string[]): Row {
  const out: Row = {};
  for (const column of columns) {
    if (Object.prototype.hasOwnProperty.call(row, column)) out[column] = row[column];
  }
  return out;
}

function chunk<T>(values: readonly T[], size = 400): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    out.push(values.slice(index, index + size));
  }
  return out;
}

async function queryByIn(
  executor: Pick<Database, 'query'>,
  table: TableName,
  column: string,
  values: readonly string[],
): Promise<Row[]> {
  if (values.length === 0) return [];
  const unique = [...new Set(values)];
  const rows: Row[] = [];
  for (const part of chunk(unique)) {
    const placeholders = part.map(() => '?').join(', ');
    const result = await executor.query<Row>(
      `SELECT * FROM ${table} WHERE ${column} IN (${placeholders})`,
      part,
    );
    rows.push(...result.rows);
  }
  return rows;
}

async function resolvePrimaryUser(executor: Pick<Database, 'query'>, identifier: string): Promise<Row> {
  const trimmed = identifier.trim();
  if (!trimmed) throw AppError.validation({ account: '必须指定账号 id 或邮箱' }, '必须指定账号');
  const byId = await executor.query<Row>(
    `SELECT ${USER_EXPORT_COLUMNS.join(', ')} FROM users WHERE id = ? AND deleted_at IS NULL`,
    [trimmed],
  );
  if (byId.rows[0]) return byId.rows[0];
  const byEmail = await executor.query<Row>(
    `SELECT ${USER_EXPORT_COLUMNS.join(', ')} FROM users WHERE LOWER(email) = LOWER(?) AND deleted_at IS NULL`,
    [trimmed],
  );
  if (byEmail.rows[0]) return byEmail.rows[0];
  throw new AppError(404, 'NOT_FOUND', { reason: 'account_not_found', account: trimmed }, '账号不存在');
}

function safeFileRelativePath(path: string): boolean {
  if (!path || path.includes('\\') || isAbsolute(path)) return false;
  const normalized = normalize(path).replace(/\\/g, '/');
  if (normalized !== path || normalized.startsWith('../') || normalized.includes('/../')) return false;
  if (!/^(data\.json|files\/[A-Za-z0-9._/-]+)$/.test(path)) return false;
  return true;
}

function resolveInside(baseDir: string, relativePath: string): string {
  const root = resolve(baseDir);
  const target = resolve(root, ...relativePath.split('/'));
  if (target !== root && !target.startsWith(root + sep)) {
    throw invalidPackage('文件路径越界', { path: relativePath });
  }
  return target;
}

function sha256Buffer(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function toParam(value: unknown): SqlParam {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Uint8Array) return value;
  return JSON.stringify(value);
}

async function insertRows(tx: Tx, table: TableName, columns: readonly string[], rows: readonly Row[]): Promise<void> {
  if (rows.length === 0) return;
  const placeholders = columns.map(() => '?').join(', ');
  const sql = `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`;
  for (const row of rows) {
    await tx.exec(
      sql,
      columns.map((column) => toParam(row[column])),
    );
  }
}

async function collectRows(
  executor: Pick<Database, 'query'>,
  table: TableName,
  whereSql = '',
  params: SqlParam[] = [],
): Promise<Row[]> {
  const columns = TABLE_COLUMNS[table as Exclude<TableName, 'users'>];
  if (!columns) return [];
  const result = await executor.query<Row>(`SELECT * FROM ${table} ${whereSql}`, params);
  return result.rows.map((row) => pickColumns(row, columns));
}

async function collectInRows(
  executor: Pick<Database, 'query'>,
  table: TableName,
  column: string,
  values: readonly string[],
): Promise<Row[]> {
  const rows = await queryByIn(executor, table, column, values);
  const columns = TABLE_COLUMNS[table as Exclude<TableName, 'users'>] ?? [];
  return rows.map((row) => pickColumns(row, columns));
}

function resolveReceiptSourcePath(dataDir: string, receipt: Row): string | null {
  const storagePath = typeof receipt.storage_path === 'string' ? receipt.storage_path : '';
  if (storagePath && !storagePath.startsWith('blob:') && !storagePath.startsWith('missing:') && existsSync(storagePath)) {
    return storagePath;
  }
  const sha = tryNormalizeSha256(typeof receipt.sha256 === 'string' ? receipt.sha256 : null);
  if (sha) {
    const candidate = blobPath(blobRootForDataDir(dataDir), sha);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function instanceSnapshot(dataDir: string): { instanceId: string | null; epoch: number | null } {
  const control = readInstanceControl(dataDir);
  if (!control) return { instanceId: null, epoch: null };
  return { instanceId: control.instanceId, epoch: control.epoch };
}

/**
 * 导出账号离线迁移包。
 */
export async function exportAccountPackage(
  deps: AccountPackageDeps,
  input: ExportAccountPackageInput,
): Promise<ExportAccountPackageResult> {
  const reason = validateReason(input.reason);
  const now = input.now ?? nowIso();

  const primary = await resolvePrimaryUser(deps.db, input.account);
  const primaryUserId = String(primary.id);
  const packageDir = resolve(input.packageDir);
  if (existsSync(packageDir)) {
    throw AppError.conflict({ reason: 'migration_package_exists', package_dir: packageDir }, '导出包目录已存在');
  }

  const plans = await collectRows(deps.db, 'plans', 'WHERE owner_user_id = ?', [primaryUserId]);
  const planIds = plans.map((row) => String(row.id));
  const planMembers = await collectInRows(deps.db, 'plan_members', 'plan_id', planIds);
  const planMemberAccounts = await collectInRows(deps.db, 'plan_member_accounts', 'plan_id', planIds);
  const linkedUserIds = [
    primaryUserId,
    ...planMemberAccounts
      .map((row) => (typeof row.user_id === 'string' ? row.user_id : null))
      .filter((value): value is string => Boolean(value)),
  ];
  const userRowsRaw = await queryByIn(deps.db, 'users', 'id', linkedUserIds);
  const users = userRowsRaw
    .map((row) => pickColumns(row, USER_EXPORT_COLUMNS))
    .sort((left, right) => String(left.id).localeCompare(String(right.id)));

  const libraries = await collectRows(deps.db, 'plan_libraries', 'WHERE account_user_id = ?', [primaryUserId]);
  const libraryIds = libraries.map((row) => String(row.id));
  const tables: Record<TableName, Row[]> = {
    users,
    plans,
    plan_members: planMembers,
    plan_member_accounts: planMemberAccounts,
    itinerary_versions: await collectInRows(deps.db, 'itinerary_versions', 'plan_id', planIds),
    expenses: await collectInRows(deps.db, 'expenses', 'plan_id', planIds),
    receipts: await collectInRows(deps.db, 'receipts', 'plan_id', planIds),
    drafts: await collectInRows(deps.db, 'drafts', 'plan_id', planIds),
    plan_flags: await collectInRows(deps.db, 'plan_flags', 'plan_id', planIds),
    share_links: await collectInRows(deps.db, 'share_links', 'plan_id', planIds),
    plan_libraries: libraries,
    plan_library_bindings:
      libraryIds.length > 0 && planIds.length > 0
        ? (await queryByIn(deps.db, 'plan_library_bindings', 'library_id', libraryIds)).filter((row) =>
            planIds.includes(String(row.plan_id)),
          ).map((row) => pickColumns(row, TABLE_COLUMNS.plan_library_bindings))
        : [],
    plan_sync_eligibility: await collectInRows(deps.db, 'plan_sync_eligibility', 'plan_id', planIds),
    sync_ops: await collectInRows(deps.db, 'sync_ops', 'library_id', libraryIds),
    sync_op_receipts: await collectInRows(deps.db, 'sync_op_receipts', 'library_id', libraryIds),
    sync_command_receipts: await collectInRows(deps.db, 'sync_command_receipts', 'library_id', libraryIds),
    sync_library_states: await collectInRows(deps.db, 'sync_library_states', 'library_id', libraryIds),
    sync_snapshots: await collectInRows(deps.db, 'sync_snapshots', 'library_id', libraryIds),
    sync_conflicts: await collectInRows(deps.db, 'sync_conflicts', 'library_id', libraryIds),
    sync_quota_usage: await collectInRows(deps.db, 'sync_quota_usage', 'library_id', libraryIds),
    sync_quota_limits: await collectInRows(deps.db, 'sync_quota_limits', 'library_id', libraryIds),
    plan_purge_tombstones: await collectInRows(deps.db, 'plan_purge_tombstones', 'library_id', libraryIds),
    sync_blobs: [],
    sync_blob_uploads: await collectInRows(deps.db, 'sync_blob_uploads', 'library_id', libraryIds),
    sync_blob_refs: await collectInRows(deps.db, 'sync_blob_refs', 'library_id', libraryIds),
  };

  const blobRoot = blobRootForDataDir(deps.config.dataDir);
  const blobShas = [
    ...new Set([
      ...tables.sync_blob_refs.map((row) => String(row.sha256)),
      ...tables.sync_blob_uploads.map((row) => String(row.sha256)),
    ].filter(Boolean)),
  ];
  tables.sync_blobs = (await queryByIn(deps.db, 'sync_blobs', 'sha256', blobShas)).map((row) =>
    pickColumns(row, TABLE_COLUMNS.sync_blobs),
  );

  const files = new Map<string, Buffer>();
  for (const blob of tables.sync_blobs) {
    const sha = String(blob.sha256);
    try {
      const bytes = Buffer.from(readBlobBytes(blobRoot, sha));
      files.set(`files/blobs/${sha}`, bytes);
    } catch {
      throw AppError.conflict(
        { reason: 'migration_blob_missing', sha256: sha },
        '同步 blob 文件缺失，无法导出迁移包',
      );
    }
  }
  for (const receipt of tables.receipts) {
    const receiptId = String(receipt.id);
    const sourcePath = resolveReceiptSourcePath(deps.config.dataDir, receipt);
    if (!sourcePath) {
      if (receipt.deleted_at) continue;
      throw AppError.conflict(
        { reason: 'migration_attachment_missing', receipt_id: receiptId },
        '票据文件缺失，无法导出迁移包',
      );
    }
    files.set(`files/attachments/${receiptId}`, readFileSync(sourcePath));
  }

  const sourceInstance = instanceSnapshot(deps.config.dataDir);
  const data: PackageData = { formatVersion: 1, primaryUserId, sourceInstance, tables };
  const fileEntries: MigrationPackageFileEntry[] = [];
  const dataBuffer = Buffer.from(JSON.stringify(data), 'utf8');
  files.set(MIGRATION_PACKAGE_DATA, dataBuffer);
  for (const [path, bytes] of files) {
    fileEntries.push({ path, size: bytes.byteLength, sha256: sha256Buffer(bytes) });
  }
  fileEntries.sort((left, right) => left.path.localeCompare(right.path));
  const manifest: MigrationPackageManifest = {
    format: MIGRATION_PACKAGE_FORMAT,
    formatVersion: MIGRATION_PACKAGE_FORMAT_VERSION,
    createdAt: now,
    primaryUserId,
    sourceInstance,
    files: fileEntries,
  };

  const parent = dirname(packageDir);
  mkdirSync(parent, { recursive: true });
  const tempDir = `${packageDir}.tmp-${newUuid()}`;
  let renamed = false;
  try {
    mkdirSync(tempDir, { recursive: true });
    for (const [path, bytes] of files) {
      const target = join(tempDir, ...path.split('/'));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes);
    }
    writeFileSync(join(tempDir, MIGRATION_PACKAGE_MANIFEST), JSON.stringify(manifest, null, 2));

    const revoked = await deps.db.transaction(async (tx) => {
      const counts = await revokeAllUserCredentials(tx, primaryUserId, now, 'account_export_package');
      await writeAudit(tx, {
        actorUserId: INSTANCE_MIGRATION_ACTOR_ID,
        actorRole: 'system',
        action: 'instance.migration.export',
        targetType: 'user',
        targetId: primaryUserId,
        result: 'success',
        beforeSnapshot: { account_id: primaryUserId, instance_id: sourceInstance.instanceId, epoch: sourceInstance.epoch },
        afterSnapshot: {
          account_id: primaryUserId,
          users_count: users.length,
          plans_count: plans.length,
          libraries_count: libraries.length,
          attachments_count: tables.receipts.length,
          blobs_count: tables.sync_blobs.length,
          revoked_sessions: counts.sessions,
          revoked_device_credentials: counts.deviceCredentials,
          revoked_mcp_tokens: counts.mcpTokens,
        },
        reason,
        ip: 'cli',
        requestId: `migration-export:${primaryUserId}`,
      });
      return counts;
    });

    renameSync(tempDir, packageDir);
    renamed = true;
    deps.logger.info('instance.migration.exported', {
      primaryUserId,
      plans: plans.length,
      libraries: libraries.length,
      attachments: tables.receipts.length,
      blobs: tables.sync_blobs.length,
    });
    return {
      package_dir: packageDir,
      primary_user_id: primaryUserId,
      exported_at: now,
      users_count: users.length,
      plans_count: plans.length,
      libraries_count: libraries.length,
      attachments_count: tables.receipts.length,
      blobs_count: tables.sync_blobs.length,
      revoked_credentials: revoked,
      source_instance: sourceInstance,
    };
  } finally {
    if (!renamed) {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // 清理临时导出目录失败不覆盖原始错误。
      }
    }
  }
}

interface ConflictEntry {
  table: string;
  key: string;
  id: string;
}

interface ConflictSpec {
  table: TableName;
  key: string;
  columns: readonly string[];
}

const CONFLICT_SPECS: readonly ConflictSpec[] = [
  { table: 'users', key: 'id', columns: ['id'] },
  { table: 'users', key: 'email', columns: ['email'] },
  { table: 'plans', key: 'id', columns: ['id'] },
  { table: 'itinerary_versions', key: 'id', columns: ['id'] },
  { table: 'expenses', key: 'id', columns: ['id'] },
  { table: 'receipts', key: 'id', columns: ['id'] },
  { table: 'drafts', key: 'id', columns: ['id'] },
  { table: 'plan_flags', key: 'id', columns: ['id'] },
  { table: 'share_links', key: 'id', columns: ['id'] },
  { table: 'plan_libraries', key: 'id', columns: ['id'] },
  { table: 'plan_library_bindings', key: 'plan_id', columns: ['plan_id'] },
  { table: 'plan_sync_eligibility', key: 'plan_id', columns: ['plan_id'] },
  { table: 'sync_ops', key: 'op_id', columns: ['op_id'] },
  { table: 'sync_op_receipts', key: 'library_id+op_id', columns: ['library_id', 'op_id'] },
  { table: 'sync_command_receipts', key: 'library_id+idempotency_key', columns: ['library_id', 'idempotency_key'] },
  { table: 'sync_library_states', key: 'library_id', columns: ['library_id'] },
  { table: 'sync_snapshots', key: 'id', columns: ['id'] },
  { table: 'sync_conflicts', key: 'library_id+plan_id+register', columns: ['library_id', 'plan_id', 'register'] },
  { table: 'sync_quota_usage', key: 'library_id', columns: ['library_id'] },
  { table: 'sync_quota_limits', key: 'library_id', columns: ['library_id'] },
  { table: 'plan_purge_tombstones', key: 'plan_id', columns: ['plan_id'] },
  { table: 'sync_blobs', key: 'sha256', columns: ['sha256'] },
  { table: 'sync_blob_uploads', key: 'library_id+sha256', columns: ['library_id', 'sha256'] },
  { table: 'sync_blob_refs', key: 'ref_id', columns: ['ref_id'] },
  { table: 'plan_members', key: 'plan_id+member_id', columns: ['plan_id', 'member_id'] },
  { table: 'plan_member_accounts', key: 'plan_id+member_id', columns: ['plan_id', 'member_id'] },
];

async function findConflicts(tx: Tx, prepared: Record<TableName, Row[]>): Promise<ConflictEntry[]> {
  const conflicts: ConflictEntry[] = [];
  for (const spec of CONFLICT_SPECS) {
    const rows = prepared[spec.table];
    for (const row of rows) {
      const values = spec.columns.map((column) => row[column]);
      if (values.some((value) => value === null || value === undefined)) continue;
      const where = spec.columns.map((column) => `${column} = ?`).join(' AND ');
      const existing = await tx.query<Row>(`SELECT 1 AS found FROM ${spec.table} WHERE ${where} LIMIT 1`, values.map(toParam));
      if (existing.rows.length > 0) {
        conflicts.push({
          table: spec.table,
          key: spec.key,
          id: values.map((value) => String(value ?? '')).join(':'),
        });
      }
    }
  }
  return conflicts;
}

function readManifest(packageDir: string): MigrationPackageManifest {
  const manifestPath = join(packageDir, MIGRATION_PACKAGE_MANIFEST);
  if (!existsSync(manifestPath)) throw invalidPackage('缺少 manifest.json');
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch {
    throw invalidPackage('manifest.json 不是合法 JSON');
  }
  if (!parsed || typeof parsed !== 'object') throw invalidPackage('manifest.json 结构无效');
  const manifest = parsed as Partial<MigrationPackageManifest>;
  if (manifest.format !== MIGRATION_PACKAGE_FORMAT) throw invalidPackage('未知的迁移包格式');
  if (manifest.formatVersion !== MIGRATION_PACKAGE_FORMAT_VERSION) throw invalidPackage('不支持的迁移包版本');
  if (typeof manifest.primaryUserId !== 'string' || !manifest.primaryUserId) throw invalidPackage('清单缺少主账号');
  if (!Array.isArray(manifest.files)) throw invalidPackage('清单缺少文件列表');
  return manifest as MigrationPackageManifest;
}

function verifyPackageFiles(packageDir: string, manifest: MigrationPackageManifest): Map<string, Buffer> {
  const seen = new Set<string>();
  const buffers = new Map<string, Buffer>();
  for (const entry of manifest.files) {
    if (!entry || typeof entry.path !== 'string' || typeof entry.size !== 'number' || typeof entry.sha256 !== 'string') {
      throw invalidPackage('清单文件条目格式无效');
    }
    if (!safeFileRelativePath(entry.path)) throw invalidPackage('清单包含非法文件路径', { path: entry.path });
    if (seen.has(entry.path)) throw invalidPackage('清单包含重复文件路径', { path: entry.path });
    seen.add(entry.path);
    if (entry.sha256.toLowerCase() === '') throw invalidPackage('清单文件缺少哈希', { path: entry.path });
    const filePath = resolveInside(packageDir, entry.path);
    if (!existsSync(filePath) || !statSync(filePath).isFile()) {
      throw invalidPackage('迁移包文件缺失', { path: entry.path });
    }
    const bytes = readFileSync(filePath);
    if (bytes.byteLength !== entry.size) {
      throw invalidPackage('迁移包文件大小不匹配', { path: entry.path });
    }
    if (sha256Buffer(bytes) !== entry.sha256.toLowerCase()) {
      throw invalidPackage('迁移包文件哈希不匹配', { path: entry.path });
    }
    buffers.set(entry.path, bytes);
  }
  if (!buffers.has(MIGRATION_PACKAGE_DATA)) throw invalidPackage('迁移包缺少 data.json');
  return buffers;
}

function parsePackageData(buffers: Map<string, Buffer>): PackageData {
  let parsed: unknown;
  try {
    parsed = JSON.parse(buffers.get(MIGRATION_PACKAGE_DATA)!.toString('utf8'));
  } catch {
    throw invalidPackage('data.json 不是合法 JSON');
  }
  if (!parsed || typeof parsed !== 'object') throw invalidPackage('data.json 结构无效');
  const data = parsed as Partial<PackageData>;
  if (data.formatVersion !== 1 || typeof data.primaryUserId !== 'string' || !data.tables || typeof data.tables !== 'object') {
    throw invalidPackage('data.json 缺少必要字段');
  }
  const tables = {} as Record<TableName, Row[]>;
  for (const table of TABLE_ORDER) {
    const rows = (data.tables as Record<string, unknown>)[table];
    if (!Array.isArray(rows)) throw invalidPackage(`data.json 缺少表 ${table}`);
    for (const row of rows) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        throw invalidPackage(`表 ${table} 行结构无效`);
      }
    }
    tables[table] = rows as Row[];
  }
  return {
    formatVersion: 1,
    primaryUserId: data.primaryUserId,
    sourceInstance: data.sourceInstance ?? { instanceId: null, epoch: null },
    tables,
  };
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/**
 * 导入账号离线迁移包。
 */
export async function importAccountPackage(
  deps: AccountPackageDeps,
  input: ImportAccountPackageInput,
): Promise<ImportAccountPackageResult> {
  const reason = validateReason(input.reason);
  const now = input.now ?? nowIso();
  const packageDir = resolve(input.packageDir);
  if (!existsSync(packageDir) || !statSync(packageDir).isDirectory()) {
    throw AppError.notFound('迁移包目录不存在');
  }
  const manifest = readManifest(packageDir);
  const buffers = verifyPackageFiles(packageDir, manifest);
  const data = parsePackageData(buffers);
  if (data.primaryUserId !== manifest.primaryUserId) {
    throw invalidPackage('清单与 data.json 的主账号不一致');
  }

  const sourceTables = data.tables;
  const librariesById = new Map<string, number>();
  for (const row of sourceTables.plan_libraries) {
    if (typeof row.id !== 'string') throw invalidPackage('同步库缺少 id');
    librariesById.set(row.id, Number(row.epoch ?? 1) + 1);
  }
  const epochOf = (libraryId: unknown): number => {
    const id = typeof libraryId === 'string' ? libraryId : '';
    return librariesById.get(id) ?? 1;
  };

  const sanitizedUsers: Row[] = sourceTables.users.map((row) => {
    if (typeof row.id !== 'string' || typeof row.email !== 'string') {
      throw invalidPackage('用户行缺少 id 或邮箱');
    }
    const createdAt = typeof row.created_at === 'string' ? row.created_at : now;
    return {
      id: row.id,
      email: row.email.trim().toLowerCase(),
      phone: stringOrNull(row.phone),
      password_hash: 'migrated$credentials_revoked',
      display_name: typeof row.display_name === 'string' ? row.display_name : row.email,
      platform_role: 'user',
      status: 'active',
      banned_until: null,
      ban_reason: null,
      search_text: null,
      created_at: createdAt,
      last_login_at: null,
      updated_at: now,
      deleted_at: stringOrNull(row.deleted_at),
      deletion_requested_at: null,
      deletion_scheduled_at: null,
    };
  });

  // 预先落盘 blob 与附件内容，事务失败时清理本次新建文件。
  const blobRoot = blobRootForDataDir(deps.config.dataDir);
  const createdFiles = new Set<string>();
  const cleanupCreatedFiles = (): void => {
    for (const path of createdFiles) {
      try {
        rmSync(path, { force: true });
      } catch {
        // 清理失败不覆盖导入错误。
      }
    }
  };

  const shareTokenSalt = loadOrCreateShareTokenSalt(deps.config.dataDir);
  const rebuiltShareLinks: RebuiltShareLink[] = [];

  let prepared: Record<TableName, Row[]>;
  try {
    const syncBlobs: Row[] = [];
    for (const row of sourceTables.sync_blobs) {
      const sha = String(row.sha256 ?? '').toLowerCase();
      if (!sha) throw invalidPackage('同步 blob 缺少 sha256');
      const filePath = `files/blobs/${sha}`;
      const bytes = buffers.get(filePath);
      if (!bytes) throw invalidPackage('迁移包缺少 blob 文件', { sha256: sha });
      if (sha256HexOfBytes(new Uint8Array(bytes)) !== sha) {
        throw invalidPackage('迁移包 blob 内容与 sha256 不一致', { sha256: sha });
      }
      const written = writeBlobBytes(blobRoot, new Uint8Array(bytes), {
        expectedSha256: sha,
        expectedSize: bytes.byteLength,
      });
      if (!written.deduplicated) createdFiles.add(written.path);
      syncBlobs.push({
        sha256: sha,
        byte_size: written.byteSize,
        mime_type: row.mime_type ?? null,
        storage_path: `blob:${sha}`,
        created_by_user_id: row.created_by_user_id ?? null,
        created_at: typeof row.created_at === 'string' ? row.created_at : now,
      });
    }

    const receipts: Row[] = [];
    for (const row of sourceTables.receipts) {
      if (typeof row.id !== 'string') throw invalidPackage('附件行缺少 id');
      const filePath = `files/attachments/${row.id}`;
      const bytes = buffers.get(filePath);
      if (bytes) {
        const written = writeBlobBytes(blobRoot, new Uint8Array(bytes));
        if (!written.deduplicated) createdFiles.add(written.path);
        receipts.push({
          ...pickColumns(row, TABLE_COLUMNS.receipts),
          storage_path: written.path,
          size_bytes: written.byteSize,
          sha256: written.sha256,
        });
      } else {
        if (!row.deleted_at) throw invalidPackage('迁移包缺少附件文件', { receipt_id: row.id });
        receipts.push({
          ...pickColumns(row, TABLE_COLUMNS.receipts),
          storage_path: `missing:${row.id}`,
        });
      }
    }

    const shareLinks: Row[] = sourceTables.share_links.map((row) => {
      if (typeof row.id !== 'string' || typeof row.plan_id !== 'string') throw invalidPackage('分享链接行不完整');
      const token = newShareToken();
      const rebuilt = {
        ...pickColumns(row, TABLE_COLUMNS.share_links),
        token_hash: hashShareToken(token, shareTokenSalt),
        token_ciphertext: encryptSecret(token, deps.config.secretKey),
        view_count: 0,
        failed_attempts: 0,
        locked_until: null,
        last_viewed_at: null,
      };
      if (Number(row.revoked ?? 0) === 0) {
        rebuiltShareLinks.push({
          share_id: row.id,
          plan_id: row.plan_id,
          url: `/s/${token}`,
          mode: String(row.mode ?? 'latest'),
          expires_at: stringOrNull(row.expires_at),
        });
      }
      return rebuilt;
    });

    const libraries = sourceTables.plan_libraries.map((row) => ({
      ...pickColumns(row, TABLE_COLUMNS.plan_libraries),
      epoch: Number(row.epoch ?? 1) + 1,
      updated_at: now,
    }));
    const bindings = sourceTables.plan_library_bindings.map((row) => ({
      ...pickColumns(row, TABLE_COLUMNS.plan_library_bindings),
      binding_session_id: null,
      bound_by_device_id: null,
      updated_at: now,
    }));
    const states = sourceTables.sync_library_states.map((row) => ({
      ...pickColumns(row, TABLE_COLUMNS.sync_library_states),
      epoch: epochOf(row.library_id),
      updated_at: now,
    }));
    const snapshots = sourceTables.sync_snapshots.map((row) => {
      const epoch = epochOf(row.library_id);
      let snapshotJson = String(row.snapshot_json ?? '');
      try {
        const payload = JSON.parse(snapshotJson) as Record<string, unknown>;
        if (payload && typeof payload === 'object') {
          payload.epoch = epoch;
          snapshotJson = JSON.stringify(payload);
        }
      } catch {
        throw invalidPackage('同步快照 JSON 损坏', { snapshot_id: String(row.id ?? '') });
      }
      return {
        ...pickColumns(row, TABLE_COLUMNS.sync_snapshots),
        epoch,
        snapshot_json: snapshotJson,
      };
    });
    const tombstones = sourceTables.plan_purge_tombstones.map((row) => ({
      ...pickColumns(row, TABLE_COLUMNS.plan_purge_tombstones),
      library_epoch: epochOf(row.library_id),
    }));

    prepared = {
      users: sanitizedUsers,
      plans: sourceTables.plans.map((row) => pickColumns(row, TABLE_COLUMNS.plans)),
      plan_members: sourceTables.plan_members.map((row) => pickColumns(row, TABLE_COLUMNS.plan_members)),
      plan_member_accounts: sourceTables.plan_member_accounts.map((row) =>
        pickColumns(row, TABLE_COLUMNS.plan_member_accounts),
      ),
      itinerary_versions: sourceTables.itinerary_versions.map((row) =>
        pickColumns(row, TABLE_COLUMNS.itinerary_versions),
      ),
      expenses: sourceTables.expenses.map((row) => pickColumns(row, TABLE_COLUMNS.expenses)),
      receipts,
      drafts: sourceTables.drafts.map((row) => pickColumns(row, TABLE_COLUMNS.drafts)),
      plan_flags: sourceTables.plan_flags.map((row) => pickColumns(row, TABLE_COLUMNS.plan_flags)),
      share_links: shareLinks,
      plan_libraries: libraries,
      plan_library_bindings: bindings,
      plan_sync_eligibility: sourceTables.plan_sync_eligibility.map((row) =>
        pickColumns(row, TABLE_COLUMNS.plan_sync_eligibility),
      ),
      sync_ops: sourceTables.sync_ops.map((row) => pickColumns(row, TABLE_COLUMNS.sync_ops)),
      sync_op_receipts: sourceTables.sync_op_receipts.map((row) =>
        pickColumns(row, TABLE_COLUMNS.sync_op_receipts),
      ),
      sync_command_receipts: sourceTables.sync_command_receipts.map((row) =>
        pickColumns(row, TABLE_COLUMNS.sync_command_receipts),
      ),
      sync_library_states: states,
      sync_snapshots: snapshots,
      sync_conflicts: sourceTables.sync_conflicts.map((row) => pickColumns(row, TABLE_COLUMNS.sync_conflicts)),
      sync_quota_usage: sourceTables.sync_quota_usage.map((row) =>
        pickColumns(row, TABLE_COLUMNS.sync_quota_usage),
      ),
      sync_quota_limits: sourceTables.sync_quota_limits.map((row) =>
        pickColumns(row, TABLE_COLUMNS.sync_quota_limits),
      ),
      plan_purge_tombstones: tombstones,
      sync_blobs: syncBlobs,
      sync_blob_uploads: sourceTables.sync_blob_uploads.map((row) =>
        pickColumns(row, TABLE_COLUMNS.sync_blob_uploads),
      ),
      sync_blob_refs: sourceTables.sync_blob_refs.map((row) => pickColumns(row, TABLE_COLUMNS.sync_blob_refs)),
    };
  } catch (error) {
    cleanupCreatedFiles();
    throw error;
  }

  const currentIdentity = await ensureInstanceIdentity(deps.db, deps.config.dataDir);
  const nextIdentity: InstanceIdentity = {
    instanceId: currentIdentity.instanceId,
    epoch: currentIdentity.epoch + 1,
    updatedAt: now,
    checksum: computeInstanceChecksum(currentIdentity.instanceId, currentIdentity.epoch + 1),
  };

  let committed = false;
  try {
    const outcome = await deps.db.transaction(async (tx) => {
      const conflicts = await findConflicts(tx, prepared);
      if (conflicts.length > 0) {
        await writeAudit(tx, {
          actorUserId: INSTANCE_MIGRATION_ACTOR_ID,
          actorRole: 'system',
          action: 'instance.migration.import',
          targetType: 'system',
          result: 'failed',
          beforeSnapshot: { target_instance_id: currentIdentity.instanceId, target_epoch: currentIdentity.epoch },
          afterSnapshot: {
            primary_user_id: data.primaryUserId,
            source_instance_id: data.sourceInstance.instanceId,
            conflict_count: conflicts.length,
            conflict_tables: [...new Set(conflicts.map((entry) => entry.table))],
          },
          reason: 'id_conflict',
          ip: 'cli',
          requestId: `migration-import:${data.primaryUserId}`,
        });
        return { kind: 'conflict' as const, conflicts };
      }

      for (const table of TABLE_ORDER) {
        if (table === 'users') {
          await insertRows(tx, 'users', USER_IMPORT_COLUMNS, prepared.users);
        } else {
          await insertRows(tx, table, TABLE_COLUMNS[table], prepared[table]);
        }
      }
      // 私有草稿的账号内序号不随包迁移（sync_seq 默认 0），导入后按作者与创建顺序重建。
      await tx.exec('DELETE FROM private_draft_counters', []);
      const draftSeqRows = await tx.query<{ id: string; created_by: string }>(
        `SELECT id, created_by FROM drafts
          WHERE created_by IS NOT NULL
          ORDER BY created_by ASC, created_at ASC, id ASC`,
      );
      for (const draftRow of draftSeqRows.rows) {
        const seq = await allocatePrivateDraftSeq(tx, draftRow.created_by);
        await tx.exec('UPDATE drafts SET sync_seq = ? WHERE id = ?', [seq, draftRow.id]);
      }
      for (const user of prepared.users) {
        await revokeAllUserCredentials(tx, String(user.id), now, 'instance_migration_import');
      }
      await writeInstanceMirror(tx, nextIdentity);
      await writeAudit(tx, {
        actorUserId: INSTANCE_MIGRATION_ACTOR_ID,
        actorRole: 'system',
        action: 'instance.migration.import',
        targetType: 'system',
        result: 'success',
        beforeSnapshot: {
          target_instance_id: currentIdentity.instanceId,
          target_epoch: currentIdentity.epoch,
        },
        afterSnapshot: {
          primary_user_id: data.primaryUserId,
          source_instance_id: data.sourceInstance.instanceId,
          source_instance_epoch: data.sourceInstance.epoch,
          target_instance_id: nextIdentity.instanceId,
          target_instance_epoch: nextIdentity.epoch,
          users_count: prepared.users.length,
          plans_count: prepared.plans.length,
          libraries_count: prepared.plan_libraries.length,
          attachments_count: prepared.receipts.length,
          blobs_count: prepared.sync_blobs.length,
          rebuilt_share_links: rebuiltShareLinks.length,
        },
        reason,
        ip: 'cli',
        requestId: `migration-import:${data.primaryUserId}`,
      });
      return { kind: 'imported' as const };
    });

    if (outcome.kind === 'conflict') {
      cleanupCreatedFiles();
      throw AppError.conflict(
        { reason: 'id_conflict', conflicts: outcome.conflicts.slice(0, 50), conflict_count: outcome.conflicts.length },
        '导入包中的 ID 与目标实例冲突',
      );
    }
    committed = true;
    writeInstanceControl(deps.config.dataDir, {
      formatVersion: 1,
      instanceId: nextIdentity.instanceId,
      epoch: nextIdentity.epoch,
      updatedAt: nextIdentity.updatedAt,
    });
  } catch (error) {
    if (!committed) cleanupCreatedFiles();
    throw error;
  }

  deps.logger.info('instance.migration.imported', {
    primaryUserId: data.primaryUserId,
    instanceId: nextIdentity.instanceId,
    instanceEpoch: nextIdentity.epoch,
    plans: prepared.plans.length,
    libraries: prepared.plan_libraries.length,
  });
  return {
    package_dir: packageDir,
    primary_user_id: data.primaryUserId,
    imported_at: now,
    users_count: prepared.users.length,
    plans_count: prepared.plans.length,
    libraries_count: prepared.plan_libraries.length,
    attachments_count: prepared.receipts.length,
    blobs_count: prepared.sync_blobs.length,
    rebuilt_share_links: rebuiltShareLinks,
    source_instance: data.sourceInstance,
    instance_id: nextIdentity.instanceId,
    instance_epoch: nextIdentity.epoch,
  };
}

/** 供测试读取导出包内文件列表的目录帮助函数（不参与写路径）。 */
export function listPackageFiles(packageDir: string): string[] {
  const root = resolve(packageDir);
  const out: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), rel);
      else out.push(rel);
    }
  };
  walk(root, '');
  return out.sort();
}
