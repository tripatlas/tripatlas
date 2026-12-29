import {
  MAX_ATTACHMENT_BYTES,
  decodeBase64,
  encodeBase64,
  isAiReasoningEffort,
  validateWorkspaceBackupTables,
  withAttachmentFileLock,
} from '@tripatlas/core';
import { sha256Bytes } from '@tripatlas/core/contract';
import {
  compileStoredTrip,
  isTripV1,
  normalizeTripCoords,
  tripPlanContextFromTrip,
  type Trip,
  type TripData,
} from '@tripatlas/core';
import type {
  AttachmentFileStore,
  AttachmentMeta,
  AiConfigRecord,
  AiJobInput,
  AiJobRecord,
  DraftRecord,
  ExpenseRecord,
  ItineraryVersionDetail,
  MemberView,
  Plan,
  TemplateRecord,
  WorkspaceBackupPort,
  WorkspaceInfo,
  WorkspaceSnapshot,
  RestoreResult,
  WorkspaceStore,
} from '@tripatlas/core';
import type { SqliteDriver, SqliteExecutor } from './driver.js';
import { createSqliteOperatorBindingForExecutor } from './operatorBinding.js';
import {
  BACKUP_TABLES,
  LOCAL_MIGRATIONS,
  LOCAL_TABLE_COLUMNS,
  RESET_TABLES,
} from './localSchema.js';
import {
  applyPreparedAttachmentRestore,
  beginAttachmentRestore,
  markAttachmentRestoreCommitted,
  recoverAttachmentRestoreLocked,
  type PreparedAttachmentRestore,
} from './attachmentRestore.js';

type Row = Record<string, unknown>;

/** 备份与恢复统一把 deleted_at 空串归一为 NULL，避免活跃行被误判为已删除或反向漂移。 */
function normalizeBackupDeletedAt(row: Row): Row {
  return row['deleted_at'] === '' ? { ...row, deleted_at: null } : row;
}

function isBackupRowActive(row: Row): boolean {
  return row['deleted_at'] === null || row['deleted_at'] === undefined;
}

function text(row: Row, column: string): string {
  const value = row[column];
  return value === null || value === undefined ? '' : String(value);
}

function optText(row: Row, column: string): string | undefined {
  const value = row[column];
  if (value === null || value === undefined) return undefined;
  const result = String(value);
  return result.length > 0 ? result : undefined;
}

function num(row: Row, column: string): number {
  const value = row[column];
  return typeof value === 'number' ? value : Number(value ?? 0);
}

function optNum(row: Row, column: string): number | null {
  const value = row[column];
  if (value === null || value === undefined) return null;
  return typeof value === 'number' ? value : Number(value);
}

function bool(row: Row, column: string): boolean {
  return num(row, column) === 1;
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || value.length === 0) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function parseStoredTrip(value: unknown): Trip {
  const raw = typeof value === 'string' ? parseJson<unknown>(value, null) : value;
  if (!isTripV1(raw)) throw new Error('存储的行程数据不是有效的行程作者态（v:1），无法读取');
  return raw;
}

/** 把存储列中的行程真源编译成只读视图 + 真源。 */
function readStoredTrip(value: unknown, plan: Plan | undefined): { trip: Trip; data: TripData; phases: ItineraryVersionDetail['phases'] } {
  const trip = parseStoredTrip(value);
  const compiled = compileStoredTrip(trip, plan ?? tripPlanContextFromTrip(trip));
  return { trip: compiled.trip, data: compiled.view, phases: compiled.phases };
}

const MEMBER_SELECT = `SELECT m.plan_id, m.member_id, a.user_id, m.display_name, m.role,
  m.avatar_url, COALESCE(a.contact_type, 'none') AS contact_type, a.contact_value,
  m.joined_at, m.seq, m.status
  FROM plan_members m
  LEFT JOIN plan_member_accounts a ON a.plan_id = m.plan_id AND a.member_id = m.member_id`;

const VERSION_SELECT = `SELECT v.id, v.plan_id, v.kind, v.version_no, v.data_json, v.phases_json,
  v.fingerprint, v.contract_version, v.renderer_version, v.source, v.import_level,
  v.import_report_json, v.created_by, v.note, v.title, v.day_count, v.created_at,
  v.display_order, v.derived_from_version_id, v.deleted_at,
  v.archive_kind, v.archive_name, v.archive_trigger,
  CASE WHEN p.active_version_id = v.id THEN 1 ELSE 0 END AS is_active
  FROM itinerary_versions v
  LEFT JOIN plans p ON p.id = v.plan_id`;

function mapPlan(row: Row): Plan {
  const plan: Plan = {
    id: text(row, 'id'),
    title: text(row, 'title'),
    origin: text(row, 'origin'),
    destinations: parseJson<string[]>(row['destinations_json'], []),
    travelers: num(row, 'travelers'),
    preferences: parseJson<Record<string, unknown>>(row['preferences_json'], {}),
    member_roles: parseJson<string[]>(row['member_roles_json'], []),
    owner_user_id: text(row, 'owner_user_id'),
    revision: num(row, 'revision'),
    created_at: text(row, 'created_at'),
    updated_at: text(row, 'updated_at'),
  };
  const dateFrom = optText(row, 'date_from');
  const dateTo = optText(row, 'date_to');
  const budgetMin = optNum(row, 'budget_min');
  const budgetMax = optNum(row, 'budget_max');
  const accommodation = optText(row, 'accommodation_standard');
  const notes = optText(row, 'notes');
  const deletedAt = optText(row, 'deleted_at');
  if (dateFrom) plan.date_from = dateFrom;
  if (dateTo) plan.date_to = dateTo;
  if (budgetMin !== null) plan.budget_min = budgetMin;
  if (budgetMax !== null) plan.budget_max = budgetMax;
  const originCoords = normalizeTripCoords(parseJson<unknown>(row['origin_coords_json'], null));
  if (accommodation) plan.accommodation_standard = accommodation;
  if (notes) plan.notes = notes;
  if (deletedAt) plan.deleted_at = deletedAt;
  if (originCoords) plan.origin_coords = originCoords;
  return plan;
}

function mapMember(row: Row): MemberView {
  const member: MemberView = {
    id: text(row, 'member_id'),
    planId: text(row, 'plan_id'),
    displayName: text(row, 'display_name'),
    role: text(row, 'role') as MemberView['role'],
    contactType: text(row, 'contact_type') as MemberView['contactType'],
    joinedAt: text(row, 'joined_at'),
    seq: num(row, 'seq'),
    status: text(row, 'status') as MemberView['status'],
  };
  const userId = optText(row, 'user_id');
  const avatarUrl = optText(row, 'avatar_url');
  const contactValue = optText(row, 'contact_value');
  if (userId) member.userId = userId;
  if (avatarUrl) member.avatarUrl = avatarUrl;
  if (contactValue) member.contactValue = contactValue;
  return member;
}

function mapVersion(row: Row, plan: Plan | undefined): ItineraryVersionDetail {
  const stored = readStoredTrip(row['data_json'], plan);
  const detail: ItineraryVersionDetail = {
    id: text(row, 'id'),
    planId: text(row, 'plan_id'),
    kind: (optText(row, 'kind') ?? 'version') as ItineraryVersionDetail['kind'],
    versionNo: row['version_no'] === null || row['version_no'] === undefined ? 0 : num(row, 'version_no'),
    source: text(row, 'source') as ItineraryVersionDetail['source'],
    fingerprint: text(row, 'fingerprint'),
    contractVersion: text(row, 'contract_version'),
    rendererVersion: text(row, 'renderer_version'),
    isActive: bool(row, 'is_active'),
    createdAt: text(row, 'created_at'),
    title: text(row, 'title') || stored.trip.title,
    dayCount: num(row, 'day_count') || stored.trip.days.length,
    trip: stored.trip,
    data: stored.data,
    phases: stored.phases,
  };
  const importLevel = optText(row, 'import_level');
  const note = optText(row, 'note');
  const createdBy = optText(row, 'created_by');
  const importReport = optText(row, 'import_report_json');
  const derivedFrom = optText(row, 'derived_from_version_id');
  const deletedAt = optText(row, 'deleted_at');
  const archiveKind = optText(row, 'archive_kind');
  const archiveName = optText(row, 'archive_name');
  const archiveTrigger = optText(row, 'archive_trigger');
  if (archiveKind === 'named' || archiveKind === 'auto') detail.archiveKind = archiveKind;
  if (archiveName) detail.archiveName = archiveName;
  if (
    archiveTrigger === 'draft_apply' ||
    archiveTrigger === 'archive_restore' ||
    archiveTrigger === 'import_overwrite' ||
    archiveTrigger === 'ai_direct_write' ||
    archiveTrigger === 'mcp_direct_write'
  ) {
    detail.archiveTrigger = archiveTrigger;
  }
  if (row['display_order'] !== undefined && row['display_order'] !== null) {
    detail.displayOrder = num(row, 'display_order');
  }
  if (importLevel) detail.importLevel = importLevel as NonNullable<ItineraryVersionDetail['importLevel']>;
  if (note) detail.note = note;
  if (createdBy) detail.createdBy = createdBy;
  if (derivedFrom) detail.derivedFromVersionId = derivedFrom;
  if (deletedAt) detail.deletedAt = deletedAt;
  if (importReport) detail.importReport = parseJson<unknown>(importReport, undefined);
  return detail;
}

function mapExpense(row: Row): ExpenseRecord {
  const record: ExpenseRecord = {
    id: text(row, 'id'),
    planId: text(row, 'plan_id'),
    occurred_on: text(row, 'occurred_on'),
    phase_auto: bool(row, 'phase_auto'),
    category: text(row, 'category') as ExpenseRecord['category'],
    payment_method: text(row, 'payment_method') as ExpenseRecord['payment_method'],
    payer_id: text(row, 'payer_id'),
    amount: num(row, 'amount'),
    amount_cny: num(row, 'amount_cny'),
    currency: text(row, 'currency') || 'CNY',
    unit_basis: text(row, 'unit_basis') as ExpenseRecord['unit_basis'],
    split_mode: text(row, 'split_mode') as ExpenseRecord['split_mode'],
    participants: parseJson<string[]>(row['participants_json'], []),
    shares: parseJson<Record<string, number>>(row['shares_json'], {}),
    receipts: parseJson<string[]>(row['receipts_json'], []),
    revision: num(row, 'revision'),
    createdAt: text(row, 'created_at'),
    updatedAt: text(row, 'updated_at'),
  };
  const phaseId = optText(row, 'phase_id');
  const fxRate = optNum(row, 'fx_rate');
  const unitPrice = optNum(row, 'unit_price');
  const quantity = optNum(row, 'quantity');
  const note = optText(row, 'note');
  const related = optText(row, 'related_expense_id');
  const budgetItem = optText(row, 'budget_item_id');
  const nodeKey = optText(row, 'node_key');
  const deletedAt = optText(row, 'deleted_at');
  if (phaseId) record.phase_id = phaseId;
  if (fxRate !== null) record.fx_rate = fxRate;
  if (unitPrice !== null) record.unit_price = unitPrice;
  if (quantity !== null) record.quantity = quantity;
  if (note) record.note = note;
  if (related) record.related_expense_id = related;
  if (budgetItem) record.budget_item_id = budgetItem;
  if (nodeKey) record.node_key = nodeKey;
  if (deletedAt) record.deletedAt = deletedAt;
  return record;
}

function mapDraft(row: Row, plan: Plan | undefined): DraftRecord {
  const stored = readStoredTrip(row['payload_json'], plan);
  const draft: DraftRecord = {
    id: text(row, 'id'),
    planId: text(row, 'plan_id'),
    baseVersionId: optText(row, 'base_version_id') ?? null,
    baseVersionNo: num(row, 'version_no'),
    trip: stored.trip,
    payload: stored.data,
    sourceChannel: text(row, 'source_channel'),
    status: text(row, 'status') as DraftRecord['status'],
    createdAt: text(row, 'created_at'),
  };
  const issues = optText(row, 'issues_json');
  const adopted = optText(row, 'adopted_version_id');
  const aiReply = optText(row, 'ai_reply');
  const reply = optText(row, 'reply');
  const updatedAt = optText(row, 'updated_at');
  const expiresAt = optText(row, 'expires_at');
  if (issues) draft.issues = parseJson<unknown>(issues, undefined);
  if (adopted) draft.adoptedVersionId = adopted;
  if (aiReply) draft.aiReply = aiReply;
  if (reply) draft.reply = reply;
  if (updatedAt) draft.updatedAt = updatedAt;
  if (expiresAt) draft.expiresAt = expiresAt;
  return draft;
}

function mapTemplate(row: Row): TemplateRecord {
  const stored = readStoredTrip(row['data_json'], undefined);
  return {
    id: text(row, 'id'),
    name: text(row, 'name'),
    trip: stored.trip,
    data: stored.data,
    createdAt: text(row, 'created_at'),
    updatedAt: text(row, 'updated_at'),
  };
}

function mapAttachment(row: Row): AttachmentMeta {
  const attachment: AttachmentMeta = {
    id: text(row, 'id'),
    planId: text(row, 'plan_id'),
    fileName: text(row, 'file_name'),
    mimeType: text(row, 'mime_type') || 'application/octet-stream',
    byteSize: num(row, 'byte_size'),
    createdAt: text(row, 'created_at'),
  };
  const expenseId = optText(row, 'expense_id');
  const sha256 = optText(row, 'sha256');
  const deletedAt = optText(row, 'deleted_at');
  if (expenseId) attachment.expenseId = expenseId;
  if (sha256) attachment.sha256 = sha256;
  if (deletedAt) attachment.deletedAt = deletedAt;
  return attachment;
}

function mapAiConfig(row: Row): AiConfigRecord {
  const reasoning = text(row, 'reasoning_effort');
  const maxTokensMode = text(row, 'max_tokens_mode');
  const maxTokens = row['max_tokens'];
  const timeoutMode = text(row, 'timeout_mode');
  const timeoutSeconds = row['timeout_seconds'];
  return {
    id: text(row, 'id'),
    name: text(row, 'name'),
    enabled: Number(row['enabled']) === 1,
    protocol: text(row, 'protocol') as AiConfigRecord['protocol'],
    baseUrl: text(row, 'base_url'),
    model: text(row, 'model'),
    createdAt: text(row, 'created_at'),
    updatedAt: text(row, 'updated_at'),
    reasoningEffort: isAiReasoningEffort(reasoning) ? reasoning : 'provider_default',
    maxTokensMode:
      maxTokensMode === 'unlimited' || maxTokensMode === 'custom' ? maxTokensMode : 'auto',
    maxTokens: typeof maxTokens === 'number' && Number.isInteger(maxTokens) ? maxTokens : null,
    timeoutMode: timeoutMode === 'unlimited' || timeoutMode === 'custom' ? timeoutMode : 'auto',
    timeoutSeconds:
      typeof timeoutSeconds === 'number' && Number.isInteger(timeoutSeconds) ? timeoutSeconds : null,
  };
}

function mapAiJob(row: Row): AiJobRecord {
  const job: AiJobRecord = {
    id: text(row, 'id'),
    planId: text(row, 'plan_id'),
    mode: text(row, 'mode') as AiJobRecord['mode'],
    status: text(row, 'status') as AiJobRecord['status'],
    configId: optText(row, 'config_id') ?? null,
    model: text(row, 'model'),
    draftId: optText(row, 'draft_id') ?? null,
    errorCode: optText(row, 'error_code') ?? null,
    errorMessage: optText(row, 'error_message') ?? null,
    createdAt: text(row, 'created_at'),
    finishedAt: optText(row, 'finished_at') ?? null,
  };
  return job;
}

const AI_CONFIG_COLS = 'id, name, enabled, protocol, base_url, model, reasoning_effort, max_tokens_mode, max_tokens, timeout_mode, timeout_seconds, created_at, updated_at';
const AI_Q = (n: number) => Array(n).fill('?').join(', ');
const AI_CONFIG_Q = AI_Q(13);
const AI_CONFIG_INSERT = 'INSERT INTO ai_configs (' + AI_CONFIG_COLS + ') VALUES (' + AI_CONFIG_Q + ')';
const AI_CONFIG_UPDATE = 'UPDATE ai_configs SET name = ?, enabled = ?, protocol = ?, base_url = ?, model = ?, reasoning_effort = ?, max_tokens_mode = ?, max_tokens = ?, timeout_mode = ?, timeout_seconds = ?, created_at = ?, updated_at = ? WHERE id = ?';
const AI_JOB_INSERT = 'INSERT INTO ai_jobs (id, plan_id, mode, status, config_id, model, draft_id, error_code, error_message, request_json, client_mutation_id, created_at, finished_at) VALUES (' + AI_Q(13) + ')';
function aiConfigParams(c: AiConfigRecord): Array<string | number | null> {
  return [c.name, c.enabled ? 1 : 0, c.protocol, c.baseUrl, c.model, c.reasoningEffort, c.maxTokensMode,
    c.maxTokens, c.timeoutMode, c.timeoutSeconds, c.createdAt, c.updatedAt];
}
function buildRepositories(executor: SqliteExecutor, rootDriver?: SqliteDriver): WorkspaceStore {
  async function planOf(planId: string): Promise<Plan | undefined> {
    const rows = await executor.query<Row>('SELECT * FROM plans WHERE id = ?', [planId]);
    return rows[0] ? mapPlan(rows[0]) : undefined;
  }

  const store: WorkspaceStore = {
    operatorBinding: createSqliteOperatorBindingForExecutor(executor),
    meta: {
      async get(key: string): Promise<string | null> {
        const rows = await executor.query<Row>('SELECT value FROM meta WHERE key = ?', [key]);
        return rows[0] ? String(rows[0]['value']) : null;
      },
      async set(key: string, value: string): Promise<void> {
        await executor.execute(
          'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
          [key, value],
        );
      },
    },

    plans: {
      async list(includeDeleted = false): Promise<Plan[]> {
        const rows = await executor.query<Row>(
          includeDeleted ? 'SELECT * FROM plans' : 'SELECT * FROM plans WHERE deleted_at IS NULL',
        );
        return rows.map(mapPlan);
      },
      async findById(id: string): Promise<Plan | undefined> {
        const rows = await executor.query<Row>('SELECT * FROM plans WHERE id = ?', [id]);
        const row = rows[0];
        return row ? mapPlan(row) : undefined;
      },
      async insert(plan: Plan): Promise<void> {
        await executor.execute(
          `INSERT INTO plans (id, title, origin, destinations_json, date_from, date_to, travelers,
            budget_min, budget_max, preferences_json, accommodation_standard, member_roles_json,
            notes, owner_user_id, revision, deleted_at, created_at, updated_at, origin_coords_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            plan.id, plan.title, plan.origin, JSON.stringify(plan.destinations ?? []),
            plan.date_from ?? null, plan.date_to ?? null, plan.travelers,
            plan.budget_min ?? null, plan.budget_max ?? null, JSON.stringify(plan.preferences ?? {}),
            plan.accommodation_standard ?? null, JSON.stringify(plan.member_roles ?? []),
            plan.notes ?? null, plan.owner_user_id, plan.revision, plan.deleted_at ?? null,
            plan.created_at, plan.updated_at, plan.origin_coords ? JSON.stringify(plan.origin_coords) : null,
          ],
        );
      },
      async update(plan: Plan): Promise<void> {
        await executor.execute(
          `UPDATE plans SET title = ?, origin = ?, destinations_json = ?, date_from = ?, date_to = ?,
            travelers = ?, budget_min = ?, budget_max = ?, preferences_json = ?,
            accommodation_standard = ?, member_roles_json = ?, notes = ?, owner_user_id = ?,
            revision = ?, deleted_at = ?, created_at = ?, updated_at = ?, origin_coords_json = ? WHERE id = ?`,
          [
            plan.title, plan.origin, JSON.stringify(plan.destinations ?? []),
            plan.date_from ?? null, plan.date_to ?? null, plan.travelers,
            plan.budget_min ?? null, plan.budget_max ?? null, JSON.stringify(plan.preferences ?? {}),
            plan.accommodation_standard ?? null, JSON.stringify(plan.member_roles ?? []),
            plan.notes ?? null, plan.owner_user_id, plan.revision, plan.deleted_at ?? null,
            plan.created_at, plan.updated_at, plan.origin_coords ? JSON.stringify(plan.origin_coords) : null,
            plan.id,
          ],
        );
      },
    },

    members: {
      async listByPlan(planId: string): Promise<MemberView[]> {
        const rows = await executor.query<Row>(
          `${MEMBER_SELECT} WHERE m.plan_id = ? ORDER BY m.seq ASC, m.member_id ASC`,
          [planId],
        );
        return rows.map(mapMember);
      },
      async findById(planId: string, memberId: string): Promise<MemberView | undefined> {
        const rows = await executor.query<Row>(
          `${MEMBER_SELECT} WHERE m.plan_id = ? AND m.member_id = ?`,
          [planId, memberId],
        );
        const row = rows[0];
        return row ? mapMember(row) : undefined;
      },
      async insert(member: MemberView): Promise<void> {
        await executor.execute(
          `INSERT INTO plan_members (plan_id, member_id, display_name, role, avatar_url,
            joined_at, seq, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            member.planId, member.id, member.displayName, member.role,
            member.avatarUrl ?? null, member.joinedAt, member.seq, member.status,
          ],
        );
        await executor.execute(
          `INSERT INTO plan_member_accounts (plan_id, member_id, user_id, contact_type, contact_value)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(plan_id, member_id) DO UPDATE SET
             user_id = excluded.user_id, contact_type = excluded.contact_type,
             contact_value = excluded.contact_value`,
          [
            member.planId, member.id, member.userId ?? null, member.contactType,
            member.contactValue ?? null,
          ],
        );
      },
      async update(member: MemberView): Promise<void> {
        await executor.execute(
          `UPDATE plan_members SET display_name = ?, role = ?, avatar_url = ?,
            joined_at = ?, seq = ?, status = ?
           WHERE plan_id = ? AND member_id = ?`,
          [
            member.displayName, member.role, member.avatarUrl ?? null,
            member.joinedAt, member.seq, member.status, member.planId, member.id,
          ],
        );
        await executor.execute(
          `INSERT INTO plan_member_accounts (plan_id, member_id, user_id, contact_type, contact_value)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(plan_id, member_id) DO UPDATE SET
             user_id = excluded.user_id, contact_type = excluded.contact_type,
             contact_value = excluded.contact_value`,
          [
            member.planId, member.id, member.userId ?? null, member.contactType,
            member.contactValue ?? null,
          ],
        );
      },
    },

    itinerary: {
      async listByPlan(planId: string): Promise<ItineraryVersionDetail[]> {
        const rows = await executor.query<Row>(
          `${VERSION_SELECT} WHERE v.plan_id = ? AND v.deleted_at IS NULL AND v.kind = 'version' AND v.archive_kind IS NULL
           ORDER BY v.version_no DESC, v.id ASC`,
          [planId],
        );
        const plan = await planOf(planId);
        return rows.map((row) => mapVersion(row, plan));
      },
      async listSnapshots(planId: string): Promise<ItineraryVersionDetail[]> {
        const rows = await executor.query<Row>(
          `${VERSION_SELECT} WHERE v.plan_id = ? AND v.deleted_at IS NULL AND v.kind = 'snapshot' AND v.archive_kind IS NULL
           ORDER BY v.created_at DESC, v.id DESC`,
          [planId],
        );
        const plan = await planOf(planId);
        return rows.map((row) => mapVersion(row, plan));
      },
      async listArchives(planId: string): Promise<ItineraryVersionDetail[]> {
        const rows = await executor.query<Row>(
          `${VERSION_SELECT} WHERE v.plan_id = ? AND v.deleted_at IS NULL AND v.archive_kind IS NOT NULL
           ORDER BY v.created_at DESC, v.id DESC`,
          [planId],
        );
        const plan = await planOf(planId);
        return rows.map((row) => mapVersion(row, plan));
      },
      async findById(planId: string, versionId: string): Promise<ItineraryVersionDetail | undefined> {
        const rows = await executor.query<Row>(
          `${VERSION_SELECT} WHERE v.plan_id = ? AND v.id = ? AND v.deleted_at IS NULL`,
          [planId, versionId],
        );
        const row = rows[0];
        return row ? mapVersion(row, await planOf(planId)) : undefined;
      },
      async findActive(planId: string): Promise<ItineraryVersionDetail | undefined> {
        const rows = await executor.query<Row>(
          `${VERSION_SELECT} WHERE v.plan_id = ? AND p.active_version_id = v.id AND v.deleted_at IS NULL
           LIMIT 1`,
          [planId],
        );
        const row = rows[0];
        return row ? mapVersion(row, await planOf(planId)) : undefined;
      },
      async maxVersionNo(planId: string): Promise<number> {
        const rows = await executor.query<Row>(
          "SELECT COALESCE(MAX(version_no), 0) AS n FROM itinerary_versions WHERE plan_id = ? AND kind = 'version'",
          [planId],
        );
        return num(rows[0] ?? {}, 'n');
      },
      async insert(version: ItineraryVersionDetail): Promise<void> {
        const kind = version.kind ?? 'version';
        await executor.execute(
          `INSERT INTO itinerary_versions (id, plan_id, kind, version_no, display_order, data_json,
            phases_json, fingerprint, contract_version, renderer_version, source, import_level,
            import_report_json, derived_from_version_id, created_by, note, title, day_count,
            deleted_at, created_at, archive_kind, archive_name, archive_trigger)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            version.id, version.planId, kind, kind === 'snapshot' ? null : version.versionNo,
            version.displayOrder ?? version.versionNo,
            JSON.stringify(version.trip), JSON.stringify(version.phases ?? []),
            version.fingerprint, version.contractVersion, version.rendererVersion, version.source,
            version.importLevel ?? 'L0',
            version.importReport !== undefined ? JSON.stringify(version.importReport) : null,
            version.derivedFromVersionId ?? null, version.createdBy ?? null, version.note ?? null,
            version.title, version.dayCount, version.deletedAt ?? null, version.createdAt,
            version.archiveKind ?? null, version.archiveName ?? null, version.archiveTrigger ?? null,
          ],
        );
      },
      async update(version: ItineraryVersionDetail): Promise<void> {
        await executor.execute(
          `UPDATE itinerary_versions SET archive_kind = ?, archive_name = ?, archive_trigger = ?, note = ?
           WHERE plan_id = ? AND id = ?`,
          [
            version.archiveKind ?? null,
            version.archiveName ?? null,
            version.archiveTrigger ?? null,
            version.note ?? null,
            version.planId,
            version.id,
          ],
        );
      },
      async setActiveVersion(planId: string, versionId: string | null): Promise<void> {
        await executor.execute('UPDATE plans SET active_version_id = ? WHERE id = ?', [versionId, planId]);
      },
      async deleteById(planId: string, versionId: string): Promise<void> {
        await executor.execute(
          'UPDATE itinerary_versions SET deleted_at = ? WHERE plan_id = ? AND id = ? AND deleted_at IS NULL',
          [new Date().toISOString(), planId, versionId],
        );
      },
    },

    expenses: {
      async listByPlan(planId: string, includeDeleted = false): Promise<ExpenseRecord[]> {
        const rows = await executor.query<Row>(
          includeDeleted
            ? 'SELECT * FROM expenses WHERE plan_id = ? AND sync_conflict = 0 ORDER BY occurred_on DESC, created_at DESC'
            : 'SELECT * FROM expenses WHERE plan_id = ? AND deleted_at IS NULL AND sync_conflict = 0 ORDER BY occurred_on DESC, created_at DESC',
          [planId],
        );
        return rows.map(mapExpense);
      },
      async listSettlementByPlan(planId: string): Promise<{ records: ExpenseRecord[]; complete: boolean }> {
        const rows = await executor.query<Row>(
          'SELECT * FROM expenses WHERE plan_id = ? AND (deleted_at IS NULL OR sync_conflict <> 0) ORDER BY occurred_on DESC, created_at DESC',
          [planId],
        );
        const cleanRows = rows.filter((row) => Number(row['sync_conflict']) === 0);
        return { records: cleanRows.map(mapExpense), complete: cleanRows.length === rows.length };
      },
      async findById(planId: string, expenseId: string): Promise<ExpenseRecord | undefined> {
        const rows = await executor.query<Row>(
          'SELECT * FROM expenses WHERE plan_id = ? AND id = ?',
          [planId, expenseId],
        );
        const row = rows[0];
        return row ? mapExpense(row) : undefined;
      },
      async insert(expense: ExpenseRecord): Promise<void> {
        await executor.execute(
          `INSERT INTO expenses (id, plan_id, occurred_on, phase_id, phase_auto, category,
            payment_method, payer_id, amount, amount_cny, currency, fx_rate, unit_basis,
            unit_price, quantity, split_mode, participants_json, shares_json, note, receipts_json,
            related_expense_id, budget_item_id, node_key, revision, deleted_at, created_at, updated_at, sync_conflict)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
          [
            expense.id, expense.planId, expense.occurred_on, expense.phase_id ?? null,
            expense.phase_auto ? 1 : 0, expense.category, expense.payment_method, expense.payer_id,
            expense.amount, expense.amount_cny ?? expense.amount, expense.currency ?? 'CNY',
            expense.fx_rate ?? null, expense.unit_basis, expense.unit_price ?? null,
            expense.quantity ?? null, expense.split_mode, JSON.stringify(expense.participants ?? []),
            JSON.stringify(expense.shares ?? {}), expense.note ?? null,
            JSON.stringify(expense.receipts ?? []), expense.related_expense_id ?? null,
            expense.budget_item_id ?? null, expense.node_key ?? null, expense.revision,
            expense.deletedAt ?? null, expense.createdAt, expense.updatedAt,
          ],
        );
      },
      async update(expense: ExpenseRecord): Promise<void> {
        await executor.execute(
          `UPDATE expenses SET occurred_on = ?, phase_id = ?, phase_auto = ?, category = ?,
            payment_method = ?, payer_id = ?, amount = ?, amount_cny = ?, currency = ?, fx_rate = ?,
            unit_basis = ?, unit_price = ?, quantity = ?, split_mode = ?, participants_json = ?,
            shares_json = ?, note = ?, receipts_json = ?, related_expense_id = ?,
            budget_item_id = ?, node_key = ?, revision = ?, deleted_at = ?, created_at = ?,
            updated_at = ?, sync_conflict = 0 WHERE plan_id = ? AND id = ?`,
          [
            expense.occurred_on, expense.phase_id ?? null, expense.phase_auto ? 1 : 0,
            expense.category, expense.payment_method, expense.payer_id, expense.amount,
            expense.amount_cny ?? expense.amount, expense.currency ?? 'CNY', expense.fx_rate ?? null,
            expense.unit_basis, expense.unit_price ?? null, expense.quantity ?? null,
            expense.split_mode, JSON.stringify(expense.participants ?? []),
            JSON.stringify(expense.shares ?? {}), expense.note ?? null,
            JSON.stringify(expense.receipts ?? []), expense.related_expense_id ?? null,
            expense.budget_item_id ?? null, expense.node_key ?? null, expense.revision,
            expense.deletedAt ?? null, expense.createdAt, expense.updatedAt, expense.planId,
            expense.id,
          ],
        );
      },
    },

    drafts: {
      async listByPlan(planId: string): Promise<DraftRecord[]> {
        const rows = await executor.query<Row>(
          'SELECT * FROM drafts WHERE plan_id = ? ORDER BY created_at DESC',
          [planId],
        );
        const plan = await planOf(planId);
        return rows.map((row) => mapDraft(row, plan));
      },
      async findById(id: string): Promise<DraftRecord | undefined> {
        const rows = await executor.query<Row>('SELECT * FROM drafts WHERE id = ?', [id]);
        const row = rows[0];
        if (!row) return undefined;
        return mapDraft(row, await planOf(text(row, 'plan_id')));
      },
      async insert(draft: DraftRecord): Promise<void> {
        await executor.execute(
          `INSERT INTO drafts (id, plan_id, base_version_id, version_no, payload_json, issues_json, ai_reply,
            reply, source_channel, status, created_at, updated_at, expires_at, adopted_version_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            draft.id, draft.planId, draft.baseVersionId, draft.baseVersionNo,
            JSON.stringify(draft.trip),
            draft.issues !== undefined ? JSON.stringify(draft.issues) : null,
            draft.aiReply ?? null,
            draft.reply ?? null,
            draft.sourceChannel, draft.status, draft.createdAt,
            draft.updatedAt ?? draft.createdAt, draft.expiresAt ?? null,
            draft.adoptedVersionId ?? null,
          ],
        );
      },
      async update(draft: DraftRecord): Promise<void> {
        await executor.execute(
          `UPDATE drafts SET base_version_id = ?, version_no = ?, payload_json = ?, issues_json = ?, ai_reply = ?,
            reply = ?, source_channel = ?, status = ?, created_at = ?, updated_at = ?, expires_at = ?,
            adopted_version_id = ? WHERE id = ?`,
          [
            draft.baseVersionId, draft.baseVersionNo, JSON.stringify(draft.trip),
            draft.issues !== undefined ? JSON.stringify(draft.issues) : null,
            draft.aiReply ?? null,
            draft.reply ?? null,
            draft.sourceChannel, draft.status, draft.createdAt,
            draft.updatedAt ?? draft.createdAt, draft.expiresAt ?? null,
            draft.adoptedVersionId ?? null,
            draft.id,
          ],
        );
      },
    },

    templates: {
      async list(): Promise<TemplateRecord[]> {
        const rows = await executor.query<Row>('SELECT * FROM templates ORDER BY updated_at DESC');
        return rows.map(mapTemplate);
      },
      async findById(id: string): Promise<TemplateRecord | undefined> {
        const rows = await executor.query<Row>('SELECT * FROM templates WHERE id = ?', [id]);
        const row = rows[0];
        return row ? mapTemplate(row) : undefined;
      },
      async insert(template: TemplateRecord): Promise<void> {
        await executor.execute(
          'INSERT INTO templates (id, name, data_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
          [template.id, template.name, JSON.stringify(template.trip), template.createdAt, template.updatedAt],
        );
      },
      async update(template: TemplateRecord): Promise<void> {
        await executor.execute(
          'UPDATE templates SET name = ?, data_json = ?, updated_at = ? WHERE id = ?',
          [template.name, JSON.stringify(template.trip), template.updatedAt, template.id],
        );
      },
      async deleteById(id: string): Promise<void> {
        await executor.execute('DELETE FROM templates WHERE id = ?', [id]);
      },
    },

    ai: {
      async listConfigs(): Promise<AiConfigRecord[]> {
        const rows = await executor.query<Row>('SELECT * FROM ai_configs ORDER BY created_at ASC, id ASC');
        return rows.map(mapAiConfig);
      },
      async getConfigById(id: string): Promise<AiConfigRecord | undefined> {
        const rows = await executor.query<Row>('SELECT * FROM ai_configs WHERE id = ?', [id]);
        const row = rows[0];
        return row ? mapAiConfig(row) : undefined;
      },
      async getConfig(): Promise<AiConfigRecord | undefined> {
        const rows = await executor.query<Row>('SELECT * FROM ai_configs WHERE enabled = 1');
        const row = rows[0];
        return row ? mapAiConfig(row) : undefined;
      },
      async createConfig(c: AiConfigRecord): Promise<void> {
        await executor.execute(AI_CONFIG_INSERT, [c.id, ...aiConfigParams(c)]);
      },
      async updateConfig(c: AiConfigRecord): Promise<void> {
        await executor.execute(AI_CONFIG_UPDATE, [...aiConfigParams(c), c.id]);
      },
      async deleteConfig(id: string): Promise<void> {
        await executor.execute('DELETE FROM ai_configs WHERE id = ?', [id]);
      },
      async clearEnabledConfigs(): Promise<void> {
        await executor.execute('UPDATE ai_configs SET enabled = 0 WHERE enabled = 1');
      },
      async setConfigEnabled(id: string, enabled: boolean): Promise<void> {
        await executor.execute('UPDATE ai_configs SET enabled = ? WHERE id = ?', [enabled ? 1 : 0, id]);
      },
      async findJob(id: string): Promise<AiJobRecord | undefined> {
        const rows = await executor.query<Row>('SELECT * FROM ai_jobs WHERE id = ?', [id]);
        return rows[0] ? mapAiJob(rows[0]) : undefined;
      },
      async findJobByMutation(planId: string, mutationId: string): Promise<{ job: AiJobRecord; input: AiJobInput } | undefined> {
        const rows = await executor.query<Row>('SELECT * FROM ai_jobs WHERE plan_id = ? AND client_mutation_id = ?', [planId, mutationId]);
        const row = rows[0];
        return row ? { job: mapAiJob(row), input: parseJson<AiJobInput>(row['request_json'], {}) } : undefined;
      },
      async insertJob(job: AiJobRecord, input: AiJobInput, mutationId?: string): Promise<void> {
        await executor.execute(AI_JOB_INSERT, [job.id, job.planId, job.mode, job.status, job.configId, job.model,
          job.draftId, job.errorCode, job.errorMessage, JSON.stringify(input), mutationId ?? null, job.createdAt, job.finishedAt]);
      },
      async updateJob(job: AiJobRecord): Promise<void> {
        await executor.execute('UPDATE ai_jobs SET status = ?, config_id = ?, model = ?, draft_id = ?, error_code = ?, error_message = ?, finished_at = ? WHERE id = ?',
          [job.status, job.configId, job.model, job.draftId, job.errorCode, job.errorMessage, job.finishedAt, job.id]);
      },
      async listJobs(planId: string): Promise<AiJobRecord[]> {
        const rows = await executor.query<Row>('SELECT * FROM ai_jobs WHERE plan_id = ? ORDER BY created_at DESC', [planId]);
        return rows.map(mapAiJob);
      },
      // AI_REPO_MARKER
    },

    attachments: {
      async listAll(): Promise<AttachmentMeta[]> {
        const rows = await executor.query<Row>(
          'SELECT * FROM attachments WHERE deleted_at IS NULL ORDER BY created_at ASC',
        );
        return rows.map(mapAttachment);
      },
      async listByPlan(planId: string): Promise<AttachmentMeta[]> {
        const rows = await executor.query<Row>(
          'SELECT * FROM attachments WHERE plan_id = ? AND deleted_at IS NULL ORDER BY created_at ASC',
          [planId],
        );
        return rows.map(mapAttachment);
      },
      async listByExpense(planId: string, expenseId: string): Promise<AttachmentMeta[]> {
        const rows = await executor.query<Row>(
          `SELECT * FROM attachments
            WHERE plan_id = ? AND expense_id = ? AND deleted_at IS NULL
            ORDER BY created_at ASC`,
          [planId, expenseId],
        );
        return rows.map(mapAttachment);
      },
      async findById(id: string): Promise<AttachmentMeta | undefined> {
        const rows = await executor.query<Row>(
          'SELECT * FROM attachments WHERE id = ? AND deleted_at IS NULL',
          [id],
        );
        const row = rows[0];
        return row ? mapAttachment(row) : undefined;
      },
      async insert(attachment: AttachmentMeta): Promise<void> {
        await executor.execute(
          `INSERT INTO attachments (id, plan_id, expense_id, file_name, mime_type, byte_size, sha256, created_at, deleted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            attachment.id, attachment.planId, attachment.expenseId ?? null, attachment.fileName,
            attachment.mimeType, attachment.byteSize, attachment.sha256 ?? null,
            attachment.createdAt, attachment.deletedAt ?? null,
          ],
        );
      },
      async deleteById(id: string): Promise<void> {
        await executor.execute(
          'UPDATE attachments SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL',
          [new Date().toISOString(), id],
        );
      },
    },

    transaction<T>(work: (tx: WorkspaceStore) => Promise<T>): Promise<T> {
      // 顶层 driver 实现事务；事务内 tx 上的 transaction 直接复用当前事务。
      if (rootDriver && executor === (rootDriver as SqliteExecutor)) {
        return rootDriver.transaction((tx) => work(buildRepositories(tx)));
      }
      return work(store);
    },

    async clearAll(): Promise<void> {
      const run = async (tx: SqliteExecutor) => {
        const generationRows = await tx.query<{ binding_generation?: number | string }>(
          'SELECT binding_generation FROM sync_binding WHERE id = 1',
        );
        const generation = Number(generationRows[0]?.binding_generation ?? 0) + 1;
        for (const table of [...RESET_TABLES].reverse()) {
          await tx.execute(`DELETE FROM "${table}"`);
        }
        await tx.execute(
          `INSERT INTO sync_binding (id, state, library_id, account_id, instance_id, epoch, binding_generation,
             replica_id, bound_at, updated_at, read_only)
           VALUES (1, 'unbound', NULL, NULL, NULL, NULL, ?, NULL, NULL, ?, 0)`,
          [generation, new Date().toISOString()],
        );
      };
      if (rootDriver && executor === (rootDriver as SqliteExecutor)) {
        await rootDriver.transaction(run);
      } else {
        await run(executor);
      }
    },
  };

  return store;
}

/**
 * 在已打开的 SQLite 驱动上创建本地工作空间仓储。
 * 调用方负责先执行 `migrate(driver, LOCAL_MIGRATIONS)`。
 */
export function createSqliteWorkspaceStore(driver: SqliteDriver): WorkspaceStore {
  return buildRepositories(driver, driver);
}

/**
 * 在已经打开的 SQLite 事务执行器上构建仓储集合。
 *
 * 供同步命令执行器等需要把业务读写、发件箱与物化放进同一个事务的调用方使用；
 * 不要把这个仓储集合传给 `driver.transaction`（会重入驱动），直接在当前事务回调内使用。
 */
export function createSqliteWorkspaceStoreForExecutor(executor: SqliteExecutor): WorkspaceStore {
  return buildRepositories(executor);
}

/**
 * 本地工作空间备份端口：导出一致性表快照（含附件文件，Base64 内嵌）。
 * 恢复先校验格式、表、列、附件内容与大小，再通过附件暂存与 SQLite 恢复日志完成换库；
 * 未完成的恢复会在下次进入或导出/恢复前自动回滚或收尾。
 */
export function createSqliteBackupPort(
  driver: SqliteDriver,
  nowIso?: () => string,
  filesStore?: AttachmentFileStore,
): WorkspaceBackupPort {
  const clock = nowIso ?? (() => new Date().toISOString());

  return {
    async exportSnapshot(): Promise<WorkspaceSnapshot> {
      const exportUnderLock = async (): Promise<WorkspaceSnapshot> => {
        if (filesStore) await recoverAttachmentRestoreLocked(driver, filesStore);
        let tables: Record<string, Row[]> = {};
      let workspace: WorkspaceInfo = {
        id: 'local',
        name: '我的旅行空间',
        createdAt: clock(),
        mode: 'local',
      };
      await driver.transaction(async (tx) => {
        const collected: Record<string, Row[]> = {};
        for (const table of BACKUP_TABLES) {
          const columns = LOCAL_TABLE_COLUMNS[table] ?? [];
          const select = columns.map((column) => `"${column}"`).join(', ');
          collected[table] = (await tx.query<Row>(`SELECT ${select} FROM "${table}"`)).map(normalizeBackupDeletedAt);
        }
        // 备份导出剥离账号 ID：owner_user_id 归一为本地占位，账号链接表清空账号与联系方式。
        if (collected['plans']) {
          collected['plans'] = collected['plans'].map((row) => ({ ...row, owner_user_id: 'local-owner' }));
        }
        if (collected['plan_member_accounts']) {
          collected['plan_member_accounts'] = collected['plan_member_accounts'].map((row) => ({
            ...row,
            user_id: null,
            contact_type: 'none',
            contact_value: null,
          }));
        }
        tables = collected;
      });
      const attachmentRows = tables['attachments'] ?? [];
      const activeAttachmentRows = attachmentRows.filter(isBackupRowActive);
      const embeddedFiles: Record<string, string> = {};
      const missingFiles: string[] = [];
      if (activeAttachmentRows.length > 0) {
        for (const row of activeAttachmentRows) {
          const id = typeof row['id'] === 'string' ? row['id'] : '';
          if (!id) throw new Error('附件元数据缺少 ID，无法生成完整备份');
          const bytes = filesStore ? await filesStore.get(id) : null;
          if (bytes) {
            embeddedFiles[id] = encodeBase64(bytes);
          } else {
            // v2：按需下载 / 内容缺失的附件显式记入 missingFiles，不默认报错阻断备份。
            missingFiles.push(id);
          }
        }
      }
      missingFiles.sort();
      const metaRows = tables['meta'] ?? [];
      const workspaceRow = metaRows.find((row) => row['key'] === 'workspace');
      if (workspaceRow && typeof workspaceRow['value'] === 'string') {
        try {
          const parsed = JSON.parse(workspaceRow['value']) as Partial<WorkspaceInfo>;
          if (parsed.id && parsed.name && parsed.createdAt) {
            workspace = { id: parsed.id, name: parsed.name, createdAt: parsed.createdAt, mode: 'local' };
          }
        } catch {
          // 保留默认信息
        }
      }
      return {
        format: 'tripatlas-local-backup',
        formatVersion: 2,
        exportedAt: clock(),
        workspace,
        tables: tables as WorkspaceSnapshot['tables'],
        files: embeddedFiles,
        missingFiles,
      };
      };
      return filesStore ? withAttachmentFileLock(filesStore, exportUnderLock) : exportUnderLock();
    },

    async importSnapshot(snapshot: unknown): Promise<RestoreResult> {
      if (!snapshot || typeof snapshot !== 'object') throw new Error('备份内容格式不正确');
      const data = snapshot as Partial<WorkspaceSnapshot>;
      if (data.format !== 'tripatlas-local-backup' || data.formatVersion !== 2) {
        throw new Error('备份文件格式或版本不受支持');
      }
      const tables = { ...validateWorkspaceBackupTables(data.tables) };
      for (const table of BACKUP_TABLES) {
        tables[table] = tables[table].map((row) => normalizeBackupDeletedAt({ ...row }));
      }

      // 恢复时防御性剥离账号链接信息（导出已剥离，此处对导入内容再次强制）。
      const hasOwn = (row: Row, column: string): boolean => Object.prototype.hasOwnProperty.call(row, column);
      for (const row of tables.itinerary_versions) {
        const level = typeof row['import_level'] === 'string' ? row['import_level'].trim() : '';
        if (level && level !== 'L0' && level !== 'L1' && level !== 'L2' && level !== 'L3') {
          throw new Error(`备份行程版本含无效 import_level：${level}`);
        }
        row['import_level'] = level || 'L0';
        const kind = row['kind'] === 'snapshot' ? 'snapshot' : 'version';
        row['kind'] = kind;
        const versionNo = row['version_no'];
        if (kind === 'version' && (typeof versionNo !== 'number' || !Number.isInteger(versionNo) || versionNo <= 0)) {
          throw new Error('备份行程版本缺少有效 version_no');
        }
        if (kind === 'snapshot' && versionNo !== null && versionNo !== undefined) {
          throw new Error('备份未封存快照不应带 version_no');
        }
      }
      tables.plans = tables.plans.map((row) => ({
        ...row,
        owner_user_id: 'local-owner',
      }));
      tables.plan_member_accounts = tables.plan_member_accounts.map((row) => ({
        ...row,
        user_id: null,
        contact_type: 'none',
        contact_value: null,
      }));
      for (const row of tables.plan_members) {
        if (hasOwn(row, 'user_id') || hasOwn(row, 'contact_type') || hasOwn(row, 'contact_value')) {
          throw new Error('备份成员表包含账号列，结构不受支持');
        }
      }
      tables.attachments = tables.attachments.map((row) => ({
        ...row,
        sha256: row['sha256'] ?? null,
        deleted_at: row['deleted_at'] ?? null,
      }));

      for (const table of BACKUP_TABLES) {
        const allowed = new Set(LOCAL_TABLE_COLUMNS[table] ?? []);
        for (const row of tables[table]) {
          for (const column of Object.keys(row)) {
            if (!allowed.has(column)) throw new Error(`备份数据表 ${table} 含未知列 ${column}`);
          }
        }
      }

      // 附件完整性校验：仅未删除附件需要处理；missingFiles 显式声明“元数据有、内容未下载”。
      const activeAttachmentRows = tables.attachments.filter(isBackupRowActive);
      const expected = new Map<string, { size: number; row: Row }>();
      for (const row of activeAttachmentRows) {
        const id = typeof row['id'] === 'string' ? row['id'] : '';
        const size = row['byte_size'];
        if (!id) throw new Error('备份中附件元数据缺少 ID');
        if (expected.has(id)) throw new Error(`备份中附件 ID 重复：${id}`);
        if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0 || size > MAX_ATTACHMENT_BYTES) {
          throw new Error(`备份中附件大小无效：${row['file_name'] ?? id}`);
        }
        expected.set(id, { size, row });
      }
      const rawFilesInput = data.files;
      if (rawFilesInput !== undefined && (!rawFilesInput || typeof rawFilesInput !== 'object' || Array.isArray(rawFilesInput))) {
        throw new Error('备份中附件内容格式不正确');
      }
      const rawFiles = (rawFilesInput ?? {}) as Record<string, unknown>;
      const missingIds = new Set<string>();
      if (data.missingFiles !== undefined) {
        if (!Array.isArray(data.missingFiles) || data.missingFiles.some((id) => typeof id !== 'string')) {
          throw new Error('备份中未下载附件列表格式不正确');
        }
        for (const rawId of data.missingFiles) {
          const id = rawId as string;
          if (!expected.has(id)) throw new Error(`备份中未下载附件列表含未知附件：${id}`);
          if (missingIds.has(id)) throw new Error(`备份中未下载附件列表重复：${id}`);
          if (Object.prototype.hasOwnProperty.call(rawFiles, id)) {
            throw new Error(`备份中附件同时标记为未下载与已提供内容：${id}`);
          }
          missingIds.add(id);
        }
      }
      const decodedFiles = new Map<string, Uint8Array>();
      if (rawFilesInput !== undefined || expected.size > 0) {
        for (const [id, entry] of expected) {
          if (missingIds.has(id)) continue;
          const raw = rawFiles[id];
          if (typeof raw !== 'string') throw new Error(`备份缺少附件文件内容：${id}`);
          let bytes: Uint8Array;
          try {
            bytes = decodeBase64(raw);
          } catch {
            throw new Error(`备份中附件内容损坏：${id}`);
          }
          if (bytes.byteLength !== entry.size) throw new Error(`备份中附件大小不一致：${id}`);
          const actualHash = sha256Bytes(bytes);
          const recordedRaw = entry.row['sha256'];
          if (typeof recordedRaw === 'string' && recordedRaw.trim() !== '') {
            const normalized = recordedRaw.trim().toLowerCase().startsWith('sha256:')
              ? recordedRaw.trim().slice('sha256:'.length).toLowerCase()
              : recordedRaw.trim().toLowerCase();
            if (!/^[0-9a-f]{64}$/.test(normalized)) throw new Error(`备份中附件哈希格式不正确：${id}`);
            if (normalized !== actualHash) throw new Error(`备份中附件哈希不一致：${id}`);
          } else {
            // 旧备份没有哈希列或为空：导入时计算并回填哈希。
            entry.row['sha256'] = actualHash;
          }
          decodedFiles.set(id, bytes);
        }
        for (const id of Object.keys(rawFiles)) {
          if (!expected.has(id)) throw new Error(`备份包含多余的附件文件：${id}`);
          if (missingIds.has(id)) throw new Error(`备份中附件同时标记为未下载与已提供内容：${id}`);
        }
      }
      if (decodedFiles.size > 0 && !filesStore) {
        throw new Error('当前平台未配置附件文件存储，无法恢复该备份中的附件');
      }

      const runRestore = async (): Promise<RestoreResult> => {
        if (filesStore) await recoverAttachmentRestoreLocked(driver, filesStore);
        const existingIds = filesStore ? await filesStore.listIds() : [];
        let prepared: PreparedAttachmentRestore | null = null;
        if (filesStore) {
          prepared = await beginAttachmentRestore(driver, filesStore, decodedFiles, existingIds, clock());
        }
        try {
          if (filesStore && prepared) {
            await applyPreparedAttachmentRestore(filesStore, decodedFiles, prepared.entries);
          }
          await driver.transaction(async (tx) => {
            const generationRows = await tx.query<{ binding_generation?: number | string }>(
              'SELECT binding_generation FROM sync_binding WHERE id = 1',
            );
            const generation = Number(generationRows[0]?.binding_generation ?? 0) + 1;
            // 恢复统一清空业务表与同步元数据表，再回填备份中的业务表，得到未绑定空间。
            for (const table of [...RESET_TABLES].reverse()) {
              await tx.execute(`DELETE FROM "${table}"`);
            }
            await tx.execute(
              `INSERT INTO sync_binding (id, state, library_id, account_id, instance_id, epoch, binding_generation,
                 replica_id, bound_at, updated_at, read_only)
               VALUES (1, 'unbound', NULL, NULL, NULL, NULL, ?, NULL, NULL, ?, 0)`,
              [generation, new Date().toISOString()],
            );
            for (const table of BACKUP_TABLES) {
              const columns = LOCAL_TABLE_COLUMNS[table] ?? [];
              for (const row of tables[table]) {
                const present = columns.filter((column) => Object.prototype.hasOwnProperty.call(row, column));
                if (present.length === 0) continue;
                const placeholders = present.map(() => '?').join(', ');
                const values = present.map((column) => {
                  const value = row[column];
                  if (value === undefined) return null;
                  if (typeof value === 'boolean') return value ? 1 : 0;
                  if (typeof value === 'number' || typeof value === 'string' || value === null) return value;
                  return JSON.stringify(value);
                });
                await tx.execute(
                  `INSERT INTO "${table}" (${present.map((column) => `"${column}"`).join(', ')}) VALUES (${placeholders})`,
                  values,
                );
              }
            }
            if (prepared) await markAttachmentRestoreCommitted(tx, prepared.restoreId, clock());
          });
        } catch (error) {
          if (filesStore && prepared) {
            try {
              await recoverAttachmentRestoreLocked(driver, filesStore);
            } catch (rollbackError) {
              const original = error instanceof Error ? error.message : String(error);
              const rollback = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
              throw new Error(`恢复失败且附件回滚未完成：${rollback}（原始错误：${original}）`);
            }
          }
          throw error;
        }
        if (filesStore) {
          if (prepared) {
            try {
              await recoverAttachmentRestoreLocked(driver, filesStore);
            } catch (finalizeError) {
              const detail = finalizeError instanceof Error ? finalizeError.message : String(finalizeError);
              throw new Error(`数据已恢复，但附件恢复收尾未完成：${detail}。请重新打开应用继续恢复附件。`);
            }
          } else {
            // 无附件文件变更时仍需清理旧数据中不再引用的文件；残留不影响一致性。
            for (const id of existingIds) {
              if (!decodedFiles.has(id)) await filesStore.delete(id).catch(() => undefined);
            }
          }
        }
        return {
          restored: true,
          plans: tables.plans.length,
          expenses: tables.expenses.length,
          versions: tables.itinerary_versions.length,
          attachments: activeAttachmentRows.length,
          missingAttachments: missingIds.size,
        };
      };

      return filesStore ? withAttachmentFileLock(filesStore, runRestore) : runRestore();
    },
  };
}

export { LOCAL_MIGRATIONS };
