/**
 * 服务端投影物化器：把共享合并引擎的 `PlanProjection` 确定性写回服务端旧业务表。
 *
 * 与本地物化器的差异：
 * - `plans` 使用服务端列名（`name` / `start_date` / `headcount` / `budget_low_cents` 等）；
 * - 成员账号链接存 `plan_member_accounts`，由 `accountLinks` 提供且不被同步寄存器覆盖；
 * - 附件元数据物化到统一附件表 `receipts`（`storage_path` 指向按 sha256 解析的 blob）；
 * - 全部 SQL 走驱动抽象层（SQLite / PostgreSQL 共用），调用方负责事务。
 */
import {
  attachmentRegisterPath,
  collectProjectedMembers,
  deriveExpenseAttachmentIds,
  deriveItineraryVersionNumbering,
  derivePlanProjectionColumns,
  deriveProjectionRevision,
  expenseRegisterPath,
  itineraryVersionRegisterPath,
  parseRegisterPath,
  type PlanProjection,
  type ProjectedRegister,
} from '@tripatlas/sync';

import type { ProjectedPlanMember } from '@tripatlas/sync';
import type { Database, Row, SqlParam, Tx } from '../../db/driver/types.js';
import { AppError } from '../../lib/errors.js';

/** 事务内/外 SQL 执行器。 */
type SqlExecutor = Pick<Database, 'query' | 'exec'>;

/** 物化选项。 */
export interface MaterializeServerPlanOptions {
  /** 已有在线计划的显式天数；未设置时不改变原列。 */
  explicitPlanDays?: number;
  /** 新建行缺少时间戳时使用的 ISO 时间。 */
  now: string;
  /** 成员账号链接：memberId → userId（来自 plan_member_accounts）。 */
  accountLinks?: Readonly<Record<string, string | null | undefined>>;
  /** 新建计划行时的 owner 账号（当 accountLinks 未命中时兜底）。 */
  fallbackOwnerUserId?: string | null;
  /** 当前调用所属的计划库；提供时校验既有计划绑定归属。 */
  libraryId?: string;
  /** 显式所有权转移：允许在受信事务内改写既有计划的 owner。 */
  allowOwnerChange?: boolean;
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringIds(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : [];
}

function decimalNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function resolvedValue(
  projection: PlanProjection,
  register: string,
): { status: ProjectedRegister['status']; value: unknown } {
  const entry = projection.registers[register];
  if (!entry) return { status: 'absent', value: undefined };
  return { status: entry.status, value: entry.value };
}

function lifecycleState(
  projection: PlanProjection,
  register: string,
): { state: 'missing' | 'deleted' | 'alive'; deletedAt: string | null } {
  const entry = resolvedValue(projection, register);
  if (entry.status !== 'resolved') return { state: 'missing', deletedAt: null };
  const obj = asObject(entry.value);
  const deleted = obj?.['deleted'] === true;
  if (!deleted) return { state: 'alive', deletedAt: null };
  return { state: 'deleted', deletedAt: text(obj?.['deletedAt']) };
}

async function loadAccountLinks(executor: SqlExecutor, planId: string): Promise<Record<string, string | null>> {
  const result = await executor.query<{ member_id: string; user_id: string | null }>(
    'SELECT member_id, user_id FROM plan_member_accounts WHERE plan_id = ?',
    [planId],
  );
  const links: Record<string, string | null> = {};
  for (const row of result.rows) links[row.member_id] = row.user_id;
  return links;
}

async function materializePlanRow(
  executor: SqlExecutor,
  projection: PlanProjection,
  options: MaterializeServerPlanOptions,
  accountLinks: Record<string, string | null | undefined>,
): Promise<void> {
  const planId = projection.planId;
  const existingRows = await executor.query<Row>('SELECT * FROM plans WHERE id = ?', [planId]);
  const existing = existingRows.rows[0];
  const bindingRows = await executor.query<{ library_id: string; owner_user_id: string }>(
    'SELECT library_id, owner_user_id FROM plan_library_bindings WHERE plan_id = ?',
    [planId],
  );
  const binding = bindingRows.rows[0];
  if (binding && options.libraryId !== undefined && binding.library_id !== options.libraryId) {
    throw new AppError(
      403,
      'FORBIDDEN',
      { reason: 'plan_bound_to_other_library', plan_id: planId },
      '计划已绑定到其他同步计划库',
    );
  }
  const columns = derivePlanProjectionColumns(projection, { accountLinks });

  const name = columns.name ?? (existing ? String(existing['name'] ?? '') : '（未命名计划）');
  const origin = columns.origin ?? (existing ? (existing['origin'] as SqlParam ?? null) : null);
  const destinationsJson = columns.destinations_json;
  const startDate = columns.start_date;
  const endDate = columns.end_date;
  const headcount = columns.headcount;
  const budgetLow = columns.budget_low_cents;
  const budgetHigh = columns.budget_high_cents;
  const rolesJson = columns.roles_json;
  const preferencesJson = columns.preferences_json;
  const accommodation = columns.accommodation_standard;
  const notes = columns.notes;
  const originCoordsJson = columns.origin_coords_json;
  const activeVersionId = columns.active_version_id;
  const status = columns.status;
  const deletedAt = columns.deleted_at;
  const ownerUserId =
    columns.owner_user_id ??
    (existing && typeof existing['owner_user_id'] === 'string' && existing['owner_user_id'].length > 0
      ? existing['owner_user_id']
      : options.fallbackOwnerUserId ?? '');
  if (ownerUserId.length === 0) {
    throw new Error('已绑定计划缺少 owner 账号链接');
  }
  if (existing) {
    const existingOwner = typeof existing['owner_user_id'] === 'string' ? existing['owner_user_id'] : '';
    const trustedOwner =
      binding && (options.libraryId === undefined || binding.library_id === options.libraryId)
        ? binding.owner_user_id
        : options.fallbackOwnerUserId ?? '';
    if (!options.allowOwnerChange) {
      if (existingOwner.length > 0 && ownerUserId !== existingOwner) {
        throw new AppError(
          403,
          'FORBIDDEN',
          { reason: 'plan_owned_by_other_account', plan_id: planId },
          '禁止覆盖其他账号的计划',
        );
      }
      if (existingOwner.length > 0 && trustedOwner.length > 0 && existingOwner !== trustedOwner) {
        throw new AppError(
          403,
          'FORBIDDEN',
          { reason: 'plan_owned_by_other_account', plan_id: planId },
          '禁止覆盖其他账号的计划',
        );
      }
      if (
        options.fallbackOwnerUserId &&
        trustedOwner.length > 0 &&
        ownerUserId !== options.fallbackOwnerUserId
      ) {
        throw new AppError(
          403,
          'FORBIDDEN',
          { reason: 'plan_owned_by_other_account', plan_id: planId },
          '禁止覆盖其他账号的计划',
        );
      }
    }
  }
  const revision = columns.revision;

  if (!existing) {
    await executor.exec(
      `INSERT INTO plans
         (id, owner_user_id, name, subtitle, origin, destinations_json, headcount, headcount_pending,
          start_date, end_date, days, budget_low_cents, budget_high_cents, currency, roles_json,
          preferences_json, must_visit_json, avoid_json, special_needs, accommodation_standard, notes, origin_coords_json, active_version_id,
          status, search_text, public_roster_json, revision, deleted_at, created_at, updated_at)
       VALUES (?, ?, ?, NULL, ?, ?, ?, 0, ?, ?, NULL, ?, ?, 'CNY', ?, ?, '[]', '[]', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        planId,
        ownerUserId,
        name,
        origin,
        destinationsJson,
        headcount,
        startDate,
        endDate,
        budgetLow,
        budgetHigh,
        rolesJson,
        preferencesJson,
        accommodation,
        notes,
        originCoordsJson,
        activeVersionId,
        status,
        columns.search_text,
        columns.public_roster_json,
        revision,
        deletedAt,
        options.now,
        options.now,
      ],
    );
    return;
  }

  await executor.exec(
    `UPDATE plans SET
       owner_user_id = ?, name = ?, origin = ?, destinations_json = ?, headcount = ?, start_date = ?,
       end_date = ?, days = COALESCE(?, days), budget_low_cents = ?, budget_high_cents = ?, roles_json = ?, preferences_json = ?,
       accommodation_standard = ?, notes = ?, origin_coords_json = ?, active_version_id = ?, status = ?, search_text = ?,
       public_roster_json = ?, revision = ?, deleted_at = ?, updated_at = ?
     WHERE id = ?`,
    [
      ownerUserId,
      name,
      origin,
      destinationsJson,
      headcount,
      startDate,
      endDate,
      options.explicitPlanDays ?? null,
      budgetLow,
      budgetHigh,
      rolesJson,
      preferencesJson,
      accommodation,
      notes,
      originCoordsJson,
      activeVersionId,
      status,
      columns.search_text,
      columns.public_roster_json,
      revision,
      deletedAt,
      options.now,
      planId,
    ],
  );
}

async function materializeMembers(
  executor: SqlExecutor,
  projection: PlanProjection,
  now: string,
  accountLinks: Record<string, string | null | undefined>,
): Promise<void> {
  const planId = projection.planId;
  const members: ProjectedPlanMember[] = collectProjectedMembers(projection);
  for (const member of members) {
    const existingRows = await executor.query<Row>(
      'SELECT * FROM plan_members WHERE plan_id = ? AND member_id = ?',
      [planId, member.memberId],
    );
    const existing = existingRows.rows[0];
    const displayName =
      !member.displayNameConflict && typeof member.displayName === 'string' && member.displayName.length > 0
        ? member.displayName
        : existing
          ? String(existing['display_name'] ?? '')
          : '（未命名成员）';
    const seq =
      !member.seqConflict && typeof member.seq === 'number' && Number.isSafeInteger(member.seq)
        ? member.seq
        : existing
          ? Number(existing['seq'] ?? 0)
          : 0;
    const role =
      !member.roleConflict && member.role
        ? member.role
        : existing
          ? String(existing['role'] ?? 'participant')
          : 'participant';
    const status =
      member.status === 'active' || member.status === 'left'
        ? member.status
        : existing
          ? String(existing['status'] ?? 'active')
          : 'active';

    if (!existing) {
      await executor.exec(
        `INSERT INTO plan_members (plan_id, member_id, role, display_name, avatar_url, joined_at, seq, status)
         VALUES (?, ?, ?, ?, NULL, ?, ?, ?)`,
        [planId, member.memberId, role, displayName, now, seq, status],
      );
    } else {
      await executor.exec(
        'UPDATE plan_members SET role = ?, display_name = ?, seq = ?, status = ? WHERE plan_id = ? AND member_id = ?',
        [role, displayName, seq, status, planId, member.memberId],
      );
    }

    const link = accountLinks[member.memberId];
    if (link !== undefined) {
      if (link === null) {
        const cleared = await executor.exec(
          `UPDATE plan_member_accounts
              SET user_id = NULL, contact_type = 'none', contact_value = NULL
            WHERE plan_id = ? AND member_id = ?`,
          [planId, member.memberId],
        );
        if (cleared === 0) {
          await executor.exec(
            `INSERT INTO plan_member_accounts (plan_id, member_id, user_id, contact_type, contact_value)
             VALUES (?, ?, NULL, 'none', NULL)`,
            [planId, member.memberId],
          );
        }
      } else {
        await executor.exec(
          `INSERT INTO plan_member_accounts (plan_id, member_id, user_id, contact_type, contact_value)
           VALUES (?, ?, ?, 'none', NULL)
           ON CONFLICT (plan_id, member_id) DO UPDATE SET user_id = excluded.user_id`,
          [planId, member.memberId, link],
        );
      }
    } else if (!existing) {
      await executor.exec(
        `INSERT INTO plan_member_accounts (plan_id, member_id, user_id, contact_type, contact_value)
         VALUES (?, ?, NULL, 'none', NULL)
         ON CONFLICT (plan_id, member_id) DO NOTHING`,
        [planId, member.memberId],
      );
    }
  }
}

async function materializeVersions(executor: SqlExecutor, projection: PlanProjection, now: string): Promise<void> {
  const planId = projection.planId;
  const versionIds = new Set<string>();
  for (const path of Object.keys(projection.registers)) {
    try {
      const parsed = parseRegisterPath(path);
      if (parsed.kind === 'itineraryVersion') versionIds.add(parsed.entityId);
    } catch {
      // 忽略无法解析的寄存器路径（内核保证不会出现）。
    }
  }

  const numbering = deriveItineraryVersionNumbering(projection);
  const existingVersionRows = await executor.query<Row>(
    `SELECT id, version_no FROM itinerary_versions
     WHERE plan_id = ? AND kind = 'version' AND version_no IS NOT NULL`,
    [planId],
  );
  let numberingBase = 0;
  const projectedExisting: string[] = [];
  for (const row of existingVersionRows.rows) {
    const rowId = String(row['id']);
    if (numbering.has(rowId)) {
      projectedExisting.push(rowId);
    } else {
      const existingNo = Number(row['version_no']);
      if (Number.isSafeInteger(existingNo) && existingNo > numberingBase) numberingBase = existingNo;
    }
  }
  // 先挪到互不冲突的负数临时号，再写入确定性编号，避免唯一索引在重排时冲突。
  for (const [index, rowId] of projectedExisting.entries()) {
    await executor.exec(
      'UPDATE itinerary_versions SET version_no = ? WHERE plan_id = ? AND id = ?',
      [-(index + 1), planId, rowId],
    );
  }

  for (const versionId of [...versionIds].sort()) {
    const existingRows = await executor.query<Row>(
      'SELECT * FROM itinerary_versions WHERE plan_id = ? AND id = ?',
      [planId, versionId],
    );
    const existing = existingRows.rows[0];
    const contentReg = resolvedValue(projection, itineraryVersionRegisterPath(versionId, 'content'));
    const lifecycle = lifecycleState(projection, itineraryVersionRegisterPath(versionId, 'lifecycle'));
    const assignment = numbering.get(versionId);

    if (contentReg.status === 'resolved') {
      const content = asObject(contentReg.value);
      if (!content) continue;
      const kind = assignment?.kind ?? (content['kind'] === 'snapshot' ? 'snapshot' : 'version');
      const versionNo = assignment?.kind === 'version' && assignment.versionNo !== null
        ? numberingBase + assignment.versionNo
        : null;
      const displayOrder = assignment?.kind === 'version'
        ? numberingBase + assignment.displayOrder
        : 0;
      const derivedFrom = text(content['derivedFromVersionId']);
      const archiveKind = text(content['archiveKind']);
      const archiveName = text(content['archiveName']);
      const archiveTrigger = text(content['archiveTrigger']);
      const data = asObject(content['data']) ?? {};
      const phases = Array.isArray(content['phases']) ? content['phases'] : [];
      const deletedAt: SqlParam =
        lifecycle.state === 'deleted'
          ? (lifecycle.deletedAt ?? (existing ? ((existing['deleted_at'] as SqlParam | undefined) ?? now) : now))
          : lifecycle.state === 'alive'
            ? null
            : existing
              ? ((existing['deleted_at'] as SqlParam | undefined) ?? null)
              : null;

      if (!existing) {
        await executor.exec(
          `INSERT INTO itinerary_versions
             (id, plan_id, kind, version_no, display_order, data_json, phases_json, fingerprint,
              contract_version, renderer_version, source, import_level, import_report_json,
              derived_from_version_id, created_by, note, deleted_at, created_at,
              archive_kind, archive_name, archive_trigger)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            versionId,
            planId,
            kind,
            versionNo,
            displayOrder,
            JSON.stringify(data),
            JSON.stringify(phases),
            String(content['fingerprint'] ?? ''),
            String(content['contractVersion'] ?? ''),
            String(content['rendererVersion'] ?? ''),
            String(content['source'] ?? 'manual'),
            String(content['importLevel'] ?? 'L0'),
            content['importReport'] !== undefined ? JSON.stringify(content['importReport']) : null,
            derivedFrom,
            text(content['createdByMemberId']),
            text(content['note']),
            deletedAt,
            now,
            archiveKind,
            archiveName,
            archiveTrigger,
          ],
        );
      } else {
        await executor.exec(
          `UPDATE itinerary_versions SET
             kind = ?, version_no = ?, display_order = ?, derived_from_version_id = ?, data_json = ?, phases_json = ?, fingerprint = ?,
             contract_version = ?, renderer_version = ?, source = ?, import_level = ?,
             import_report_json = ?, created_by = ?, note = ?, deleted_at = ?,
             archive_kind = ?, archive_name = ?, archive_trigger = ?
           WHERE plan_id = ? AND id = ?`,
          [
            kind,
            versionNo,
            displayOrder,
            derivedFrom,
            JSON.stringify(data),
            JSON.stringify(phases),
            String(content['fingerprint'] ?? ''),
            String(content['contractVersion'] ?? ''),
            String(content['rendererVersion'] ?? ''),
            String(content['source'] ?? 'manual'),
            String(content['importLevel'] ?? 'L0'),
            content['importReport'] !== undefined ? JSON.stringify(content['importReport']) : null,
            text(content['createdByMemberId']),
            text(content['note']),
            deletedAt,
            archiveKind,
            archiveName,
            archiveTrigger,
            planId,
            versionId,
          ],
        );
      }
    } else if (existing && lifecycle.state !== 'missing') {
      const deletedAt: SqlParam = lifecycle.state === 'deleted' ? (lifecycle.deletedAt ?? now) : null;
      await executor.exec('UPDATE itinerary_versions SET deleted_at = ? WHERE plan_id = ? AND id = ?', [
        deletedAt,
        planId,
        versionId,
      ]);
    }
  }
}

async function materializeReceipts(executor: SqlExecutor, projection: PlanProjection, now: string): Promise<void> {
  const planId = projection.planId;
  const attachmentOwner = new Map<string, string>();
  for (const path of Object.keys(projection.registers)) {
    try {
      const parsed = parseRegisterPath(path);
      if (parsed.kind !== 'expense' || parsed.field !== 'revision') continue;
      const revisionReg = resolvedValue(projection, expenseRegisterPath(parsed.entityId, 'revision'));
      const revision = revisionReg.status === 'resolved' ? asObject(revisionReg.value) : undefined;
      for (const attachmentId of stringIds(revision?.['attachmentIds'])) {
        if (!attachmentOwner.has(attachmentId)) attachmentOwner.set(attachmentId, parsed.entityId);
      }
    } catch {
      // 忽略。
    }
  }

  const attachmentIds = new Set<string>([...attachmentOwner.keys()]);
  for (const path of Object.keys(projection.registers)) {
    try {
      const parsed = parseRegisterPath(path);
      if (parsed.kind === 'attachment') attachmentIds.add(parsed.entityId);
    } catch {
      // 忽略。
    }
  }

  for (const attachmentId of [...attachmentIds].sort()) {
    const existingRows = await executor.query<Row>(
      'SELECT * FROM receipts WHERE id = ? AND plan_id = ?',
      [attachmentId, planId],
    );
    const existing = existingRows.rows[0];
    const metaReg = resolvedValue(projection, attachmentRegisterPath(attachmentId, 'meta'));
    const lifecycle = lifecycleState(projection, attachmentRegisterPath(attachmentId, 'lifecycle'));
    if (metaReg.status === 'resolved') {
      const meta = asObject(metaReg.value);
      if (!meta) continue;
      const deletedAt: SqlParam =
        lifecycle.state === 'deleted'
          ? (lifecycle.deletedAt ?? (existing ? ((existing['deleted_at'] as SqlParam | undefined) ?? now) : now))
          : lifecycle.state === 'alive'
            ? null
            : existing
              ? ((existing['deleted_at'] as SqlParam | undefined) ?? null)
              : null;
      const expenseId =
        attachmentOwner.get(attachmentId) ?? (existing ? ((existing['expense_id'] as SqlParam | undefined) ?? null) : null);
      const sha256 = text(meta['sha256']);
      const storagePath = existing && typeof existing['storage_path'] === 'string' && existing['storage_path'].length > 0
        ? existing['storage_path']
        : `blob:${sha256 ?? attachmentId}`;
      if (!existing) {
        await executor.exec(
          `INSERT INTO receipts
             (id, plan_id, expense_id, storage_path, file_name, mime, size_bytes, sha256, created_at, deleted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            attachmentId,
            planId,
            expenseId,
            storagePath,
            String(meta['fileName'] ?? attachmentId),
            String(meta['mimeType'] ?? 'application/octet-stream'),
            Number(meta['byteSize'] ?? 0),
            sha256,
            text(meta['createdAt']) ?? now,
            deletedAt,
          ],
        );
      } else {
        await executor.exec(
          `UPDATE receipts SET expense_id = ?, file_name = ?, mime = ?, size_bytes = ?, sha256 = ?, deleted_at = ?
           WHERE id = ? AND plan_id = ?`,
          [
            expenseId,
            String(meta['fileName'] ?? attachmentId),
            String(meta['mimeType'] ?? 'application/octet-stream'),
            Number(meta['byteSize'] ?? 0),
            sha256,
            deletedAt,
            attachmentId,
            planId,
          ],
        );
      }
    } else if (existing && lifecycle.state !== 'missing') {
      const deletedAt: SqlParam = lifecycle.state === 'deleted' ? (lifecycle.deletedAt ?? now) : null;
      await executor.exec('UPDATE receipts SET deleted_at = ? WHERE id = ? AND plan_id = ?', [
        deletedAt,
        attachmentId,
        planId,
      ]);
    }
  }
}

async function materializeExpenses(executor: SqlExecutor, projection: PlanProjection, now: string): Promise<void> {
  const planId = projection.planId;
  const expenseIds = new Set<string>();
  for (const path of Object.keys(projection.registers)) {
    try {
      const parsed = parseRegisterPath(path);
      if (parsed.kind === 'expense') expenseIds.add(parsed.entityId);
    } catch {
      // 忽略。
    }
  }
  const planRevision = deriveProjectionRevision(projection);

  for (const expenseId of [...expenseIds].sort()) {
    const existingRows = await executor.query<Row>(
      'SELECT * FROM expenses WHERE plan_id = ? AND id = ?',
      [planId, expenseId],
    );
    const existing = existingRows.rows[0];
    const revisionReg = resolvedValue(projection, expenseRegisterPath(expenseId, 'revision'));
    const lifecycleReg = resolvedValue(projection, expenseRegisterPath(expenseId, 'lifecycle'));
    const lifecycleConflict = lifecycleReg.status === 'conflict';
    const lifecycle = lifecycleState(projection, expenseRegisterPath(expenseId, 'lifecycle'));

    if (revisionReg.status === 'resolved') {
      const revision = asObject(revisionReg.value);
      if (!revision) continue;
      const receipts = deriveExpenseAttachmentIds(projection, expenseId);
      const deletedAt: SqlParam =
        lifecycle.state === 'deleted'
          ? (lifecycle.deletedAt ?? (existing ? ((existing['deleted_at'] as SqlParam | undefined) ?? now) : now))
          : lifecycle.state === 'alive'
            ? null
            : existing
              ? ((existing['deleted_at'] as SqlParam | undefined) ?? null)
              : null;
      const createdAt = text(revision['createdAt']) ?? (existing ? String(existing['created_at'] ?? now) : now);
      const values: SqlParam[] = [
        String(revision['occurredOn'] ?? ''),
        text(revision['phaseId']),
        revision['phaseAuto'] === true ? 1 : 0,
        String(revision['category'] ?? '其他'),
        String(revision['paymentMethod'] ?? '未指定'),
        String(revision['payerId'] ?? ''),
        typeof revision['amountCents'] === 'number' ? Math.trunc(revision['amountCents']) : 0,
        typeof revision['amountCnyCents'] === 'number' ? Math.trunc(revision['amountCnyCents']) : 0,
        String(revision['currency'] ?? 'CNY'),
        decimalNumber(revision['fxRate']),
        String(revision['unitBasis'] ?? 'per_item'),
        typeof revision['unitPriceCents'] === 'number' ? Math.trunc(revision['unitPriceCents']) : null,
        decimalNumber(revision['quantity']),
        String(revision['splitMode'] ?? 'equal'),
        JSON.stringify(stringIds(revision['participants'])),
        JSON.stringify(asObject(revision['shares']) ?? {}),
        text(revision['note']),
        JSON.stringify(receipts),
        text(revision['relatedExpenseId']),
        text(revision['budgetItemId']),
        text(revision['nodeKey']),
        planRevision,
        deletedAt,
        createdAt,
        now,
        // 生命周期冲突时虽然修订内容可读，但账单归属/删除状态未定，同样不参与列表与结算。
        lifecycleConflict ? 1 : 0,
      ];

      if (!existing) {
        await executor.exec(
          `INSERT INTO expenses
             (plan_id, id, occurred_on, phase_id, phase_auto, category, payment_method, payer_id, amount,
              amount_cny, currency, fx_rate, unit_basis, unit_price, quantity, split_mode, participants_json,
              shares_json, note, receipts_json, related_expense_id, budget_item_id, node_key, revision,
              deleted_at, created_at, updated_at, sync_conflict)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [planId, expenseId, ...values],
        );
      } else {
        await executor.exec(
          `UPDATE expenses SET
             occurred_on = ?, phase_id = ?, phase_auto = ?, category = ?, payment_method = ?, payer_id = ?,
             amount = ?, amount_cny = ?, currency = ?, fx_rate = ?, unit_basis = ?, unit_price = ?, quantity = ?,
             split_mode = ?, participants_json = ?, shares_json = ?, note = ?, receipts_json = ?,
             related_expense_id = ?, budget_item_id = ?, node_key = ?, revision = ?, deleted_at = ?,
             created_at = ?, updated_at = ?, sync_conflict = ?
           WHERE plan_id = ? AND id = ?`,
          [...values, planId, expenseId],
        );
      }
    } else if (existing) {
      if (revisionReg.status === 'conflict' || lifecycleConflict) {
        // 修订或生命周期冲突：保留最近一次物化的旧内容用于对照，但标记为冲突，列表 / 汇总 / 结算均排除。
        await executor.exec(
          'UPDATE expenses SET sync_conflict = 1, updated_at = ? WHERE plan_id = ? AND id = ?',
          [now, planId, expenseId],
        );
      } else if (lifecycle.state !== 'missing') {
        const deletedAt: SqlParam = lifecycle.state === 'deleted' ? (lifecycle.deletedAt ?? now) : null;
        await executor.exec(
          'UPDATE expenses SET deleted_at = ?, sync_conflict = 0, updated_at = ? WHERE plan_id = ? AND id = ?',
          [deletedAt, now, planId, expenseId],
        );
      }
    }
  }
}

/**
 * 将单个已绑定计划的投影物化到服务端旧表与读模型列。
 *
 * @param executor 事务内执行器。
 * @param projection 共享合并引擎投影。
 * @param options 时间戳与账号链接等选项。
 */
export async function materializeServerPlanProjection(
  executor: SqlExecutor,
  projection: PlanProjection,
  options: MaterializeServerPlanOptions,
): Promise<void> {
  const loadedLinks =
    options.accountLinks !== undefined
      ? options.accountLinks
      : await loadAccountLinks(executor, projection.planId);
  const accountLinks: Record<string, string | null | undefined> = { ...loadedLinks };
  await materializePlanRow(executor, projection, options, accountLinks);
  await materializeMembers(executor, projection, options.now, accountLinks);
  await materializeVersions(executor, projection, options.now);
  await materializeReceipts(executor, projection, options.now);
  await materializeExpenses(executor, projection, options.now);
}

export type { Tx };
