import {
  MAX_ATTACHMENT_BYTES,
  decodeBase64,
  encodeBase64,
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
  TripData,
  WorkspaceBackupPort,
  WorkspaceInfo,
  WorkspaceSnapshot,
  RestoreResult,
  WorkspaceStore,
} from '@tripatlas/core';
import { normalizeCostCategory } from '@tripatlas/shared/constants';
import { upgradeTripData } from '@tripatlas/shared/migrate';

import type { SqliteDriver, SqliteExecutor } from './driver.js';
import { LOCAL_MIGRATIONS, LOCAL_TABLES, LOCAL_TABLE_COLUMNS } from './localSchema.js';

type Row = Record<string, unknown>;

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

function parseTrip(value: unknown): TripData {
  const trip = parseJson<TripData>(value, {} as TripData);
  return Object.keys(trip).length > 0
    ? upgradeTripData(trip as unknown as Record<string, unknown>) as unknown as TripData
    : trip;
}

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
  if (accommodation) plan.accommodation_standard = accommodation;
  if (notes) plan.notes = notes;
  if (deletedAt) plan.deleted_at = deletedAt;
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

function mapVersion(row: Row): ItineraryVersionDetail {
  const detail: ItineraryVersionDetail = {
    id: text(row, 'id'),
    planId: text(row, 'plan_id'),
    versionNo: num(row, 'version_no'),
    source: text(row, 'source') as ItineraryVersionDetail['source'],
    fingerprint: text(row, 'fingerprint'),
    contractVersion: text(row, 'contract_version'),
    rendererVersion: text(row, 'renderer_version'),
    isActive: bool(row, 'is_active'),
    createdAt: text(row, 'created_at'),
    title: text(row, 'title'),
    dayCount: num(row, 'day_count'),
    data: parseTrip(row['data_json']),
    phases: parseJson<ItineraryVersionDetail['phases']>(row['phases_json'], []),
  };
  const importLevel = optText(row, 'import_level');
  const note = optText(row, 'note');
  const createdBy = optText(row, 'created_by');
  const importReport = optText(row, 'import_report_json');
  if (importLevel) detail.importLevel = importLevel as NonNullable<ItineraryVersionDetail['importLevel']>;
  if (note) detail.note = note;
  if (createdBy) detail.createdBy = createdBy;
  if (importReport) detail.importReport = parseJson<unknown>(importReport, undefined);
  return detail;
}

function mapExpense(row: Row): ExpenseRecord {
  const record: ExpenseRecord = {
    id: text(row, 'id'),
    planId: text(row, 'plan_id'),
    occurred_on: text(row, 'occurred_on'),
    phase_auto: bool(row, 'phase_auto'),
    category: normalizeCostCategory(text(row, 'category')) as ExpenseRecord['category'],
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

function mapDraft(row: Row): DraftRecord {
  const draft: DraftRecord = {
    id: text(row, 'id'),
    planId: text(row, 'plan_id'),
    baseVersionNo: num(row, 'base_version_no'),
    payload: parseJson<TripData>(row['payload_json'], {} as TripData),
    sourceChannel: text(row, 'source_channel'),
    status: text(row, 'status') as DraftRecord['status'],
    createdAt: text(row, 'created_at'),
  };
  const issues = optText(row, 'issues_json');
  const adopted = optText(row, 'adopted_version_id');
  if (issues) draft.issues = parseJson<unknown>(issues, undefined);
  if (adopted) draft.adoptedVersionId = adopted;
  return draft;
}

function mapTemplate(row: Row): TemplateRecord {
  return {
    id: text(row, 'id'),
    name: text(row, 'name'),
    data: parseTrip(row['data_json']),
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
  if (expenseId) attachment.expenseId = expenseId;
  return attachment;
}

function mapAiConfig(row: Row): AiConfigRecord {
  return {
    protocol: text(row, 'protocol') as AiConfigRecord['protocol'],
    baseUrl: text(row, 'base_url'),
    model: text(row, 'model'),
    updatedAt: text(row, 'updated_at'),
  };
}

function mapAiJob(row: Row): AiJobRecord {
  const job: AiJobRecord = {
    id: text(row, 'id'),
    planId: text(row, 'plan_id'),
    mode: text(row, 'mode') as AiJobRecord['mode'],
    status: text(row, 'status') as AiJobRecord['status'],
    model: text(row, 'model'),
    draftId: optText(row, 'draft_id') ?? null,
    errorCode: optText(row, 'error_code') ?? null,
    errorMessage: optText(row, 'error_message') ?? null,
    createdAt: text(row, 'created_at'),
    finishedAt: optText(row, 'finished_at') ?? null,
  };
  return job;
}

function buildRepositories(executor: SqliteExecutor): WorkspaceStore {
  const store: WorkspaceStore = {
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
            notes, owner_user_id, revision, deleted_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            plan.id, plan.title, plan.origin, JSON.stringify(plan.destinations ?? []),
            plan.date_from ?? null, plan.date_to ?? null, plan.travelers,
            plan.budget_min ?? null, plan.budget_max ?? null, JSON.stringify(plan.preferences ?? {}),
            plan.accommodation_standard ?? null, JSON.stringify(plan.member_roles ?? []),
            plan.notes ?? null, plan.owner_user_id, plan.revision, plan.deleted_at ?? null,
            plan.created_at, plan.updated_at,
          ],
        );
      },
      async update(plan: Plan): Promise<void> {
        await executor.execute(
          `UPDATE plans SET title = ?, origin = ?, destinations_json = ?, date_from = ?, date_to = ?,
            travelers = ?, budget_min = ?, budget_max = ?, preferences_json = ?,
            accommodation_standard = ?, member_roles_json = ?, notes = ?, owner_user_id = ?,
            revision = ?, deleted_at = ?, created_at = ?, updated_at = ? WHERE id = ?`,
          [
            plan.title, plan.origin, JSON.stringify(plan.destinations ?? []),
            plan.date_from ?? null, plan.date_to ?? null, plan.travelers,
            plan.budget_min ?? null, plan.budget_max ?? null, JSON.stringify(plan.preferences ?? {}),
            plan.accommodation_standard ?? null, JSON.stringify(plan.member_roles ?? []),
            plan.notes ?? null, plan.owner_user_id, plan.revision, plan.deleted_at ?? null,
            plan.created_at, plan.updated_at, plan.id,
          ],
        );
      },
    },

    members: {
      async listByPlan(planId: string): Promise<MemberView[]> {
        const rows = await executor.query<Row>(
          'SELECT * FROM plan_members WHERE plan_id = ? ORDER BY seq ASC',
          [planId],
        );
        return rows.map(mapMember);
      },
      async findById(planId: string, memberId: string): Promise<MemberView | undefined> {
        const rows = await executor.query<Row>(
          'SELECT * FROM plan_members WHERE plan_id = ? AND member_id = ?',
          [planId, memberId],
        );
        const row = rows[0];
        return row ? mapMember(row) : undefined;
      },
      async insert(member: MemberView): Promise<void> {
        await executor.execute(
          `INSERT INTO plan_members (plan_id, member_id, user_id, display_name, role, avatar_url,
            contact_type, contact_value, joined_at, seq, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            member.planId, member.id, member.userId ?? null, member.displayName, member.role,
            member.avatarUrl ?? null, member.contactType, member.contactValue ?? null,
            member.joinedAt, member.seq, member.status,
          ],
        );
      },
      async update(member: MemberView): Promise<void> {
        await executor.execute(
          `UPDATE plan_members SET user_id = ?, display_name = ?, role = ?, avatar_url = ?,
            contact_type = ?, contact_value = ?, joined_at = ?, seq = ?, status = ?
           WHERE plan_id = ? AND member_id = ?`,
          [
            member.userId ?? null, member.displayName, member.role, member.avatarUrl ?? null,
            member.contactType, member.contactValue ?? null, member.joinedAt, member.seq,
            member.status, member.planId, member.id,
          ],
        );
      },
    },

    itinerary: {
      async listByPlan(planId: string): Promise<ItineraryVersionDetail[]> {
        const rows = await executor.query<Row>(
          'SELECT * FROM itinerary_versions WHERE plan_id = ? ORDER BY version_no DESC',
          [planId],
        );
        return rows.map(mapVersion);
      },
      async findById(planId: string, versionId: string): Promise<ItineraryVersionDetail | undefined> {
        const rows = await executor.query<Row>(
          'SELECT * FROM itinerary_versions WHERE plan_id = ? AND id = ?',
          [planId, versionId],
        );
        const row = rows[0];
        return row ? mapVersion(row) : undefined;
      },
      async findActive(planId: string): Promise<ItineraryVersionDetail | undefined> {
        const rows = await executor.query<Row>(
          'SELECT * FROM itinerary_versions WHERE plan_id = ? AND is_active = 1 ORDER BY version_no DESC LIMIT 1',
          [planId],
        );
        const row = rows[0];
        return row ? mapVersion(row) : undefined;
      },
      async maxVersionNo(planId: string): Promise<number> {
        const rows = await executor.query<Row>(
          'SELECT COALESCE(MAX(version_no), 0) AS n FROM itinerary_versions WHERE plan_id = ?',
          [planId],
        );
        return num(rows[0] ?? {}, 'n');
      },
      async insert(version: ItineraryVersionDetail): Promise<void> {
        await executor.execute(
          `INSERT INTO itinerary_versions (id, plan_id, version_no, data_json, phases_json,
            fingerprint, contract_version, renderer_version, source, import_level,
            import_report_json, is_active, created_by, note, title, day_count, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            version.id, version.planId, version.versionNo, JSON.stringify(version.data),
            JSON.stringify(version.phases ?? []), version.fingerprint, version.contractVersion,
            version.rendererVersion, version.source, version.importLevel ?? null,
            version.importReport !== undefined ? JSON.stringify(version.importReport) : null,
            version.isActive ? 1 : 0, version.createdBy ?? null, version.note ?? null,
            version.title, version.dayCount, version.createdAt,
          ],
        );
      },
      async deactivateAll(planId: string): Promise<void> {
        await executor.execute('UPDATE itinerary_versions SET is_active = 0 WHERE plan_id = ?', [planId]);
      },
      async deleteById(planId: string, versionId: string): Promise<void> {
        await executor.execute(
          'DELETE FROM itinerary_versions WHERE plan_id = ? AND id = ?',
          [planId, versionId],
        );
      },
    },

    expenses: {
      async listByPlan(planId: string, includeDeleted = false): Promise<ExpenseRecord[]> {
        const rows = await executor.query<Row>(
          includeDeleted
            ? 'SELECT * FROM expenses WHERE plan_id = ? ORDER BY occurred_on DESC, created_at DESC'
            : 'SELECT * FROM expenses WHERE plan_id = ? AND deleted_at IS NULL ORDER BY occurred_on DESC, created_at DESC',
          [planId],
        );
        return rows.map(mapExpense);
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
            related_expense_id, budget_item_id, node_key, revision, deleted_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
            updated_at = ? WHERE plan_id = ? AND id = ?`,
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
        return rows.map(mapDraft);
      },
      async findById(id: string): Promise<DraftRecord | undefined> {
        const rows = await executor.query<Row>('SELECT * FROM drafts WHERE id = ?', [id]);
        const row = rows[0];
        return row ? mapDraft(row) : undefined;
      },
      async insert(draft: DraftRecord): Promise<void> {
        await executor.execute(
          `INSERT INTO drafts (id, plan_id, base_version_no, payload_json, issues_json,
            source_channel, status, created_at, adopted_version_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            draft.id, draft.planId, draft.baseVersionNo, JSON.stringify(draft.payload),
            draft.issues !== undefined ? JSON.stringify(draft.issues) : null,
            draft.sourceChannel, draft.status, draft.createdAt, draft.adoptedVersionId ?? null,
          ],
        );
      },
      async update(draft: DraftRecord): Promise<void> {
        await executor.execute(
          `UPDATE drafts SET base_version_no = ?, payload_json = ?, issues_json = ?,
            source_channel = ?, status = ?, created_at = ?, adopted_version_id = ? WHERE id = ?`,
          [
            draft.baseVersionNo, JSON.stringify(draft.payload),
            draft.issues !== undefined ? JSON.stringify(draft.issues) : null,
            draft.sourceChannel, draft.status, draft.createdAt, draft.adoptedVersionId ?? null,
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
          [template.id, template.name, JSON.stringify(template.data), template.createdAt, template.updatedAt],
        );
      },
      async update(template: TemplateRecord): Promise<void> {
        await executor.execute(
          'UPDATE templates SET name = ?, data_json = ?, updated_at = ? WHERE id = ?',
          [template.name, JSON.stringify(template.data), template.updatedAt, template.id],
        );
      },
      async deleteById(id: string): Promise<void> {
        await executor.execute('DELETE FROM templates WHERE id = ?', [id]);
      },
    },

    ai: {
      async getConfig(): Promise<AiConfigRecord | undefined> {
        const rows = await executor.query<Row>('SELECT * FROM ai_config WHERE id = 1');
        const row = rows[0];
        return row ? mapAiConfig(row) : undefined;
      },
      async saveConfig(config: AiConfigRecord): Promise<void> {
        await executor.execute(
          `INSERT INTO ai_config (id, protocol, base_url, model, updated_at) VALUES (1, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET protocol = excluded.protocol, base_url = excluded.base_url,
             model = excluded.model, updated_at = excluded.updated_at`,
          [config.protocol, config.baseUrl, config.model, config.updatedAt],
        );
      },
      async deleteConfig(): Promise<void> {
        await executor.execute('DELETE FROM ai_config WHERE id = 1');
      },
      async findJob(id: string): Promise<AiJobRecord | undefined> {
        const rows = await executor.query<Row>('SELECT * FROM ai_jobs WHERE id = ?', [id]);
        const row = rows[0];
        return row ? mapAiJob(row) : undefined;
      },
      async findJobByMutation(planId: string, mutationId: string): Promise<{ job: AiJobRecord; input: AiJobInput } | undefined> {
        const rows = await executor.query<Row>(
          'SELECT * FROM ai_jobs WHERE plan_id = ? AND client_mutation_id = ?',
          [planId, mutationId],
        );
        const row = rows[0];
        if (!row) return undefined;
        return {
          job: mapAiJob(row),
          input: parseJson<AiJobInput>(row['request_json'], {}),
        };
      },
      async insertJob(job: AiJobRecord, input: AiJobInput, mutationId?: string): Promise<void> {
        await executor.execute(
          `INSERT INTO ai_jobs (id, plan_id, mode, status, model, draft_id, error_code,
            error_message, request_json, client_mutation_id, created_at, finished_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            job.id, job.planId, job.mode, job.status, job.model, job.draftId,
            job.errorCode, job.errorMessage, JSON.stringify(input), mutationId ?? null,
            job.createdAt, job.finishedAt,
          ],
        );
      },
      async updateJob(job: AiJobRecord): Promise<void> {
        await executor.execute(
          `UPDATE ai_jobs SET status = ?, model = ?, draft_id = ?, error_code = ?,
            error_message = ?, finished_at = ? WHERE id = ?`,
          [job.status, job.model, job.draftId, job.errorCode, job.errorMessage, job.finishedAt, job.id],
        );
      },
      async listJobs(planId: string): Promise<AiJobRecord[]> {
        const rows = await executor.query<Row>(
          'SELECT * FROM ai_jobs WHERE plan_id = ? ORDER BY created_at DESC',
          [planId],
        );
        return rows.map(mapAiJob);
      },
    },

    attachments: {
      async listAll(): Promise<AttachmentMeta[]> {
        const rows = await executor.query<Row>('SELECT * FROM attachments ORDER BY created_at ASC');
        return rows.map(mapAttachment);
      },
      async listByPlan(planId: string): Promise<AttachmentMeta[]> {
        const rows = await executor.query<Row>(
          'SELECT * FROM attachments WHERE plan_id = ? ORDER BY created_at ASC',
          [planId],
        );
        return rows.map(mapAttachment);
      },
      async listByExpense(planId: string, expenseId: string): Promise<AttachmentMeta[]> {
        const rows = await executor.query<Row>(
          'SELECT * FROM attachments WHERE plan_id = ? AND expense_id = ? ORDER BY created_at ASC',
          [planId, expenseId],
        );
        return rows.map(mapAttachment);
      },
      async findById(id: string): Promise<AttachmentMeta | undefined> {
        const rows = await executor.query<Row>('SELECT * FROM attachments WHERE id = ?', [id]);
        const row = rows[0];
        return row ? mapAttachment(row) : undefined;
      },
      async insert(attachment: AttachmentMeta): Promise<void> {
        await executor.execute(
          `INSERT INTO attachments (id, plan_id, expense_id, file_name, mime_type, byte_size, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            attachment.id, attachment.planId, attachment.expenseId ?? null, attachment.fileName,
            attachment.mimeType, attachment.byteSize, attachment.createdAt,
          ],
        );
      },
      async deleteById(id: string): Promise<void> {
        await executor.execute('DELETE FROM attachments WHERE id = ?', [id]);
      },
    },

    transaction<T>(work: (tx: WorkspaceStore) => Promise<T>): Promise<T> {
      // 顶层 driver 实现事务；事务内 tx 上的 transaction 直接复用当前事务。
      if (executor === (driverRef as SqliteExecutor)) {
        return (executor as SqliteDriver).transaction((tx) => work(buildRepositories(tx)));
      }
      return work(store);
    },

    async clearAll(): Promise<void> {
      const run = async (tx: SqliteExecutor) => {
        for (const table of [...LOCAL_TABLES].reverse()) {
          await tx.execute(`DELETE FROM "${table}"`);
        }
      };
      if (executor === (driverRef as SqliteExecutor)) {
        await (executor as SqliteDriver).transaction(run);
      } else {
        await run(executor);
      }
    },
  };

  const driverRef: SqliteDriver = executor as SqliteDriver;
  return store;
}

/**
 * 在已打开的 SQLite 驱动上创建本地工作空间仓储。
 * 调用方负责先执行 `migrate(driver, LOCAL_MIGRATIONS)`。
 */
export function createSqliteWorkspaceStore(driver: SqliteDriver): WorkspaceStore {
  const store = buildRepositories(driver);
  // 由于闭包内 driverRef 使用上方定义的变量，此处直接返回即可。
  return store;
}

/**
 * 本地工作空间备份端口：导出一致性表快照（含附件文件，Base64 内嵌），
 * 恢复时校验格式、表、列、附件内容与大小，再整库替换（失败回滚数据库与附件文件）。
 */
export function createSqliteBackupPort(
  driver: SqliteDriver,
  nowIso?: () => string,
  filesStore?: AttachmentFileStore,
): WorkspaceBackupPort {
  const clock = nowIso ?? (() => new Date().toISOString());

  async function restorePriorFiles(prior: Map<string, Uint8Array | null>): Promise<void> {
    if (!filesStore) return;
    for (const [id, bytes] of prior) {
      try {
        if (bytes) await filesStore.put(id, bytes);
        else await filesStore.delete(id);
      } catch {
        // 回滚尽力而为；数据库事务已回滚，原库仍是事实来源
      }
    }
  }

  return {
    async exportSnapshot(): Promise<WorkspaceSnapshot> {
      let tables: Record<string, Row[]> = {};
      let workspace: WorkspaceInfo = {
        id: 'local',
        name: '我的旅行空间',
        createdAt: clock(),
        mode: 'local',
      };
      await driver.transaction(async (tx) => {
        const collected: Record<string, Row[]> = {};
        for (const table of LOCAL_TABLES) {
          const columns = LOCAL_TABLE_COLUMNS[table] ?? [];
          const select = columns.map((column) => `"${column}"`).join(', ');
          collected[table] = await tx.query<Row>(`SELECT ${select} FROM "${table}"`);
        }
        tables = collected;
      });
      const attachmentRows = tables['attachments'] ?? [];
      const embeddedFiles: Record<string, string> = {};
      if (attachmentRows.length > 0) {
        if (!filesStore) throw new Error('当前平台未配置附件文件存储，无法备份含附件的本地空间');
        for (const row of attachmentRows) {
          const id = typeof row['id'] === 'string' ? row['id'] : '';
          const fileName = typeof row['file_name'] === 'string' ? row['file_name'] : id;
          if (!id) throw new Error('附件元数据缺少 ID，无法生成完整备份');
          const bytes = await filesStore.get(id);
          if (!bytes) throw new Error(`附件文件缺失，无法生成完整备份：${fileName}`);
          embeddedFiles[id] = encodeBase64(bytes);
        }
      }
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
        formatVersion: 1,
        exportedAt: clock(),
        workspace,
        tables: tables as WorkspaceSnapshot['tables'],
        files: embeddedFiles,
      };
    },

    async importSnapshot(snapshot: unknown): Promise<RestoreResult> {
      if (!snapshot || typeof snapshot !== 'object') throw new Error('备份内容格式不正确');
      const data = snapshot as Partial<WorkspaceSnapshot>;
      if (data.format !== 'tripatlas-local-backup' || data.formatVersion !== 1) {
        throw new Error('备份文件格式或版本不受支持');
      }
      const tables = data.tables;
      if (!tables || typeof tables !== 'object' || Array.isArray(tables)) {
        throw new Error('备份文件缺少数据表');
      }
      for (const table of Object.keys(tables)) {
        if (!LOCAL_TABLES.includes(table)) throw new Error(`备份包含未知数据表：${table}`);
        const rows = (tables as Record<string, unknown>)[table];
        if (!Array.isArray(rows)) throw new Error(`备份数据表 ${table} 格式不正确`);
        const allowed = new Set(LOCAL_TABLE_COLUMNS[table] ?? []);
        for (const row of rows) {
          if (!row || typeof row !== 'object') throw new Error(`备份数据表 ${table} 含无效行`);
          for (const column of Object.keys(row as Record<string, unknown>)) {
            if (!allowed.has(column)) throw new Error(`备份数据表 ${table} 含未知列 ${column}`);
          }
        }
      }

      // 附件完整性校验：元数据与文件必须一一对应，大小一致，单项不超过上限。
      const attachmentRows = ((tables as Record<string, unknown>)['attachments'] as Row[] | undefined) ?? [];
      const expected = new Map<string, number>();
      for (const row of attachmentRows) {
        const id = typeof row['id'] === 'string' ? row['id'] : '';
        const size = row['byte_size'];
        if (!id) throw new Error('备份中附件元数据缺少 ID');
        if (expected.has(id)) throw new Error(`备份中附件 ID 重复：${id}`);
        if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0 || size > MAX_ATTACHMENT_BYTES) {
          throw new Error(`备份中附件大小无效：${row['file_name'] ?? id}`);
        }
        expected.set(id, size);
      }
      const decodedFiles = new Map<string, Uint8Array>();
      if (data.files !== undefined) {
        if (!data.files || typeof data.files !== 'object' || Array.isArray(data.files)) {
          throw new Error('备份中附件内容格式不正确');
        }
        const rawFiles = data.files as Record<string, unknown>;
        for (const id of expected.keys()) {
          const raw = rawFiles[id];
          if (typeof raw !== 'string') throw new Error(`备份缺少附件文件内容：${id}`);
          let bytes: Uint8Array;
          try {
            bytes = decodeBase64(raw);
          } catch {
            throw new Error(`备份中附件内容损坏：${id}`);
          }
          if (bytes.byteLength !== expected.get(id)) throw new Error(`备份中附件大小不一致：${id}`);
          decodedFiles.set(id, bytes);
        }
        for (const id of Object.keys(rawFiles)) {
          if (!expected.has(id)) throw new Error(`备份包含多余的附件文件：${id}`);
        }
      } else if (attachmentRows.length > 0) {
        // 旧版备份没有 files 字段；若含附件元数据则无法恢复出文件
        throw new Error('备份缺少附件文件内容，无法完整恢复');
      }
      if (decodedFiles.size > 0 && !filesStore) {
        throw new Error('当前平台未配置附件文件存储，无法恢复该备份中的附件');
      }

      const priorFiles = new Map<string, Uint8Array | null>();
      const existingIds = filesStore ? await filesStore.listIds() : [];
      if (filesStore) {
        const touched = new Set<string>([...existingIds, ...decodedFiles.keys()]);
        for (const id of touched) priorFiles.set(id, await filesStore.get(id));
        try {
          for (const [id, bytes] of decodedFiles) await filesStore.put(id, bytes);
        } catch (error) {
          await restorePriorFiles(priorFiles);
          throw error;
        }
      }

      try {
        await driver.transaction(async (tx) => {
          for (const table of [...LOCAL_TABLES].reverse()) {
            await tx.execute(`DELETE FROM "${table}"`);
          }
          for (const table of LOCAL_TABLES) {
            const rows = ((tables as Record<string, unknown>)[table] as Row[] | undefined) ?? [];
            const columns = LOCAL_TABLE_COLUMNS[table] ?? [];
            for (const row of rows) {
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
        });
      } catch (error) {
        await restorePriorFiles(priorFiles);
        throw error;
      }

      // 数据库恢复成功后再清理旧数据中不再引用的附件文件（尽力而为，残留文件不影响一致性）
      if (filesStore) {
        for (const id of existingIds) {
          if (!decodedFiles.has(id)) await filesStore.delete(id).catch(() => undefined);
        }
      }

      const restoredPlans = ((tables['plans'] as Row[] | undefined) ?? []).length;
      const restoredExpenses = ((tables['expenses'] as Row[] | undefined) ?? []).length;
      const restoredVersions = ((tables['itinerary_versions'] as Row[] | undefined) ?? []).length;
      return {
        restored: true,
        plans: restoredPlans,
        expenses: restoredExpenses,
        versions: restoredVersions,
        attachments: decodedFiles.size,
      };
    },
  };
}

export { LOCAL_MIGRATIONS };
