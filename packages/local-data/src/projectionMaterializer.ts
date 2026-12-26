/**
 * 本地投影物化器：把共享合并引擎的 `PlanProjection` 确定性写回旧业务表。
 *
 * - 只依赖 `PlanProjection` 与表内既有行，不读取时钟（`created_at` 等缺省值由调用方传入）；
 * - 寄存器冲突/缺失时不覆盖既有列，避免擅自挑选候选；
 * - 保持 `expenses.receipts_json` 为派生投影（来自修订 `attachmentIds` 过滤墓碑/冲突附件）；
 * - 全部 SQL 走传入的 SQLite 执行器（调用方负责放在同一事务中）。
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
  projectPlan,
  type PlanProjection,
  type ProjectedRegister,
} from '@tripatlas/sync';

import type { SqliteExecutor, SqlValue } from './driver.js';

type Row = Record<string, unknown>;

export interface MaterializePlanOptions {
  /** 新建行缺少时间戳时使用的 ISO 时间。 */
  now: string;
  /** 成员账号链接（按成员 ID 索引；传入时视为完整映射，缺省成员会清空账号链接）。 */
  accountLinks?: Readonly<Record<string, string | null | undefined>>;
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function safeDecimalString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed) ? trimmed : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function resolvedValue(projection: PlanProjection, register: string): { status: ProjectedRegister['status']; value: unknown } {
  const entry = projection.registers[register];
  if (!entry) return { status: 'absent', value: undefined };
  return { status: entry.status, value: entry.value };
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function lifecycleDeletedAt(projection: PlanProjection, register: string): { state: 'missing' | 'deleted' | 'alive'; deletedAt: string | null } {
  const entry = resolvedValue(projection, register);
  if (entry.status !== 'resolved') return { state: 'missing', deletedAt: null };
  const obj = asObject(entry.value);
  const deleted = obj?.['deleted'] === true;
  if (!deleted) return { state: 'alive', deletedAt: null };
  return { state: 'deleted', deletedAt: text(obj?.['deletedAt']) };
}

function stringIds(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.length > 0) : [];
}

async function materializePlanRow(
  executor: SqliteExecutor,
  projection: PlanProjection,
  options: MaterializePlanOptions,
): Promise<void> {
  const planId = projection.planId;
  const existingRows = await executor.query<Row>('SELECT * FROM plans WHERE id = ?', [planId]);
  const existing = existingRows[0];
  const columns = derivePlanProjectionColumns(projection, { accountLinks: options.accountLinks });

  const titleValue = resolvedValue(projection, 'plan/title');
  const title = titleValue.status === 'resolved' && typeof titleValue.value === 'string'
    ? titleValue.value
    : existing ? String(existing['title'] ?? '') : (columns.name ?? '');
  const originValue = resolvedValue(projection, 'plan/origin');
  const origin = originValue.status === 'resolved' && typeof originValue.value === 'string'
    ? originValue.value
    : existing ? String(existing['origin'] ?? '') : (columns.origin ?? '');
  const destinationsValue = resolvedValue(projection, 'plan/destinations');
  const destinationsJson = destinationsValue.status === 'resolved'
    ? JSON.stringify(stringIds(destinationsValue.value))
    : existing ? String(existing['destinations_json'] ?? '[]') : columns.destinations_json;
  const datesValue = resolvedValue(projection, 'plan/dates');
  const datesObj = datesValue.status === 'resolved' ? asObject(datesValue.value) : undefined;
  const dateFrom = datesValue.status === 'resolved'
    ? text(datesObj?.['from'])
    : existing ? (existing['date_from'] as SqlValue ?? null) : columns.start_date;
  const dateTo = datesValue.status === 'resolved'
    ? text(datesObj?.['to'])
    : existing ? (existing['date_to'] as SqlValue ?? null) : columns.end_date;
  const travelersValue = resolvedValue(projection, 'plan/travelers');
  const travelers = travelersValue.status === 'resolved' && typeof travelersValue.value === 'number'
    ? Math.trunc(travelersValue.value)
    : existing ? Number(existing['travelers'] ?? 0) : (columns.headcount ?? 0);
  const budgetValue = resolvedValue(projection, 'plan/budget');
  const budgetObj = budgetValue.status === 'resolved' ? asObject(budgetValue.value) : undefined;
  const budgetMin = budgetValue.status === 'resolved'
    ? (typeof budgetObj?.['minYuan'] === 'number' ? budgetObj['minYuan'] : null)
    : existing ? (existing['budget_min'] as SqlValue ?? null) : null;
  const budgetMax = budgetValue.status === 'resolved'
    ? (typeof budgetObj?.['maxYuan'] === 'number' ? budgetObj['maxYuan'] : null)
    : existing ? (existing['budget_max'] as SqlValue ?? null) : null;
  const prefsValue = resolvedValue(projection, 'plan/preferences');
  const prefsJson = prefsValue.status === 'resolved'
    ? JSON.stringify(asObject(prefsValue.value) ?? {})
    : existing ? String(existing['preferences_json'] ?? '{}') : columns.preferences_json;
  const accommodationValue = resolvedValue(projection, 'plan/accommodationStandard');
  const accommodation = accommodationValue.status === 'resolved'
    ? text(accommodationValue.value)
    : existing ? (existing['accommodation_standard'] as SqlValue ?? null) : columns.accommodation_standard;
  const rolesValue = resolvedValue(projection, 'plan/memberRoles');
  const rolesJson = rolesValue.status === 'resolved'
    ? JSON.stringify(stringIds(rolesValue.value))
    : existing ? String(existing['member_roles_json'] ?? '[]') : columns.roles_json;
  const notesValue = resolvedValue(projection, 'plan/notes');
  const notes = notesValue.status === 'resolved'
    ? text(notesValue.value)
    : existing ? (existing['notes'] as SqlValue ?? null) : columns.notes;
  const lifecycleReg = resolvedValue(projection, 'plan/lifecycle');
  const deletedAt = lifecycleReg.status === 'resolved'
    ? (lifecycleReg.value && asObject(lifecycleReg.value)?.['deleted'] === true
      ? (text(asObject(lifecycleReg.value)?.['deletedAt']) ?? options.now)
      : null)
    : existing ? (existing['deleted_at'] as SqlValue ?? null) : null;

  const pointerReg = resolvedValue(projection, 'plan/activeVersionId');
  // 生效指针冲突时必须与服务端投影一致地清空 active_version_id：不能继续把旧生效行当成可编辑的当前行程。
  const activeVersionId: SqlValue = pointerReg.status === 'resolved'
    ? (typeof pointerReg.value === 'string' ? pointerReg.value : null)
    : pointerReg.status === 'conflict'
      ? null
      : existing ? (existing['active_version_id'] as SqlValue ?? null) : projection.activeVersionId;

  const ownerUserId = columns.owner_user_id
    ?? (existing && typeof existing['owner_user_id'] === 'string' && existing['owner_user_id'].length > 0
      ? existing['owner_user_id']
      : 'local-owner');
  const revision = deriveProjectionRevision(projection);
  const originReg = resolvedValue(projection, 'plan/originCoords');
  const originCoordsJson: SqlValue = originReg.status === 'resolved'
    ? (originReg.value === null ? null : JSON.stringify(originReg.value))
    : existing ? (existing['origin_coords_json'] as SqlValue ?? null) : null;

  if (!existing) {
    await executor.execute(
      `INSERT INTO plans (id, title, origin, destinations_json, date_from, date_to, travelers,
        budget_min, budget_max, preferences_json, accommodation_standard, member_roles_json,
        notes, owner_user_id, revision, deleted_at, active_version_id, created_at, updated_at, origin_coords_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        planId, title, origin, destinationsJson, dateFrom, dateTo, travelers,
        budgetMin, budgetMax, prefsJson, accommodation, rolesJson, notes, ownerUserId,
        revision, deletedAt, activeVersionId, options.now, options.now, originCoordsJson,
      ],
    );
  } else {
    await executor.execute(
      `UPDATE plans SET title = ?, origin = ?, destinations_json = ?, date_from = ?, date_to = ?,
        travelers = ?, budget_min = ?, budget_max = ?, preferences_json = ?,
        accommodation_standard = ?, member_roles_json = ?, notes = ?, owner_user_id = ?,
        revision = ?, deleted_at = ?, active_version_id = ?, updated_at = ?, origin_coords_json = ? WHERE id = ?`,
      [
        title, origin, destinationsJson, dateFrom, dateTo, travelers, budgetMin, budgetMax,
        prefsJson, accommodation, rolesJson, notes, ownerUserId, revision, deletedAt,
        activeVersionId, options.now, originCoordsJson, planId,
      ],
    );
  }
}

async function materializeMembers(
  executor: SqliteExecutor,
  projection: PlanProjection,
  now: string,
  accountLinks?: Readonly<Record<string, string | null | undefined>>,
): Promise<void> {
  const planId = projection.planId;
  const members = collectProjectedMembers(projection);
  const authoritativeLinks = accountLinks !== undefined;
  for (const member of members) {
    const existingRows = await executor.query<Row>(
      'SELECT * FROM plan_members WHERE plan_id = ? AND member_id = ?',
      [planId, member.memberId],
    );
    const existing = existingRows[0];
    const displayName = !member.displayNameConflict && typeof member.displayName === 'string' && member.displayName.length > 0
      ? member.displayName
      : existing ? String(existing['display_name'] ?? '') : '（未命名成员）';
    const seq = !member.seqConflict && typeof member.seq === 'number' && Number.isSafeInteger(member.seq)
      ? member.seq
      : existing ? Number(existing['seq'] ?? 0) : 0;
    const role = !member.roleConflict && member.role
      ? member.role
      : existing ? String(existing['role'] ?? 'participant') : 'participant';
    const status = member.status === 'active' || member.status === 'left'
      ? member.status
      : existing ? String(existing['status'] ?? 'active') : 'active';

    if (!existing) {
      await executor.execute(
        `INSERT INTO plan_members (plan_id, member_id, role, display_name, avatar_url, joined_at, seq, status)
         VALUES (?, ?, ?, ?, NULL, ?, ?, ?)`,
        [planId, member.memberId, role, displayName, now, seq, status],
      );
    } else {
      await executor.execute(
        `UPDATE plan_members SET role = ?, display_name = ?, seq = ?, status = ?
         WHERE plan_id = ? AND member_id = ?`,
        [role, displayName, seq, status, planId, member.memberId],
      );
    }

    if (!authoritativeLinks) {
      if (!existing) {
        await executor.execute(
          `INSERT INTO plan_member_accounts (plan_id, member_id, user_id, contact_type, contact_value)
           VALUES (?, ?, NULL, 'none', NULL)
           ON CONFLICT(plan_id, member_id) DO NOTHING`,
          [planId, member.memberId],
        );
      }
      continue;
    }

    const rawLink = accountLinks[member.memberId];
    const link = typeof rawLink === 'string' && rawLink.length > 0 ? rawLink : null;
    if (link === null) {
      await executor.execute(
        `INSERT INTO plan_member_accounts (plan_id, member_id, user_id, contact_type, contact_value)
         VALUES (?, ?, NULL, 'none', NULL)
         ON CONFLICT(plan_id, member_id) DO UPDATE SET
           user_id = NULL, contact_type = 'none', contact_value = NULL`,
        [planId, member.memberId],
      );
    } else {
      await executor.execute(
        `INSERT INTO plan_member_accounts (plan_id, member_id, user_id, contact_type, contact_value)
         VALUES (?, ?, ?, 'none', NULL)
         ON CONFLICT(plan_id, member_id) DO UPDATE SET user_id = excluded.user_id`,
        [planId, member.memberId, link],
      );
    }
  }
}

async function materializeVersions(executor: SqliteExecutor, projection: PlanProjection, now: string): Promise<void> {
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
  for (const row of existingVersionRows) {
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
    await executor.execute(
      'UPDATE itinerary_versions SET version_no = ? WHERE plan_id = ? AND id = ?',
      [-(index + 1), planId, rowId],
    );
  }

  for (const versionId of [...versionIds].sort()) {
    const existingRows = await executor.query<Row>(
      'SELECT * FROM itinerary_versions WHERE plan_id = ? AND id = ?',
      [planId, versionId],
    );
    const existing = existingRows[0];
    const contentReg = resolvedValue(projection, itineraryVersionRegisterPath(versionId, 'content'));
    const lifecycle = lifecycleDeletedAt(projection, itineraryVersionRegisterPath(versionId, 'lifecycle'));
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
      const title = text(content['title']) ?? (existing ? String(existing['title'] ?? '') : '');
      const dayCount = typeof content['dayCount'] === 'number' ? Math.trunc(content['dayCount']) : 0;
      const deletedAt: SqlValue = lifecycle.state === 'deleted'
        ? (lifecycle.deletedAt ?? (existing ? ((existing['deleted_at'] as SqlValue | undefined) ?? now) : now))
        : lifecycle.state === 'alive'
          ? null
          : existing ? (existing['deleted_at'] as SqlValue ?? null) : null;

      if (!existing) {
        await executor.execute(
          `INSERT INTO itinerary_versions (id, plan_id, kind, version_no, display_order, data_json,
            phases_json, fingerprint, contract_version, renderer_version, source, import_level,
            import_report_json, derived_from_version_id, created_by, note, title, day_count,
            deleted_at, created_at, archive_kind, archive_name, archive_trigger)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            versionId, planId, kind, versionNo, displayOrder, JSON.stringify(data), JSON.stringify(phases),
            String(content['fingerprint'] ?? ''), String(content['contractVersion'] ?? ''),
            String(content['rendererVersion'] ?? ''), String(content['source'] ?? 'manual'),
            String(content['importLevel'] ?? 'L0'),
            content['importReport'] !== undefined ? JSON.stringify(content['importReport']) : null,
            derivedFrom, text(content['createdByMemberId']), text(content['note']), title, dayCount,
            deletedAt, now, archiveKind, archiveName, archiveTrigger,
          ],
        );
      } else {
        await executor.execute(
          `UPDATE itinerary_versions SET kind = ?, version_no = ?, display_order = ?, derived_from_version_id = ?,
            data_json = ?, phases_json = ?, fingerprint = ?, contract_version = ?, renderer_version = ?,
            source = ?, import_level = ?, import_report_json = ?, created_by = ?, note = ?, title = ?,
            day_count = ?, deleted_at = ?, archive_kind = ?, archive_name = ?, archive_trigger = ?
           WHERE plan_id = ? AND id = ?`,
          [
            kind, versionNo, displayOrder, derivedFrom, JSON.stringify(data), JSON.stringify(phases),
            String(content['fingerprint'] ?? ''),
            String(content['contractVersion'] ?? ''), String(content['rendererVersion'] ?? ''),
            String(content['source'] ?? 'manual'), String(content['importLevel'] ?? 'L0'),
            content['importReport'] !== undefined ? JSON.stringify(content['importReport']) : null,
            text(content['createdByMemberId']), text(content['note']), title, dayCount, deletedAt,
            archiveKind, archiveName, archiveTrigger, planId, versionId,
          ],
        );
      }
    } else if (existing && lifecycle.state !== 'missing') {
      const deletedAt: SqlValue = lifecycle.state === 'deleted'
        ? (lifecycle.deletedAt ?? now)
        : null;
      await executor.execute(
        'UPDATE itinerary_versions SET deleted_at = ? WHERE plan_id = ? AND id = ?',
        [deletedAt, planId, versionId],
      );
    }
  }
}

async function materializeAttachments(executor: SqliteExecutor, projection: PlanProjection, now: string): Promise<void> {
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
      'SELECT * FROM attachments WHERE id = ? AND plan_id = ?',
      [attachmentId, planId],
    );
    const existing = existingRows[0];
    const metaReg = resolvedValue(projection, attachmentRegisterPath(attachmentId, 'meta'));
    const lifecycle = lifecycleDeletedAt(projection, attachmentRegisterPath(attachmentId, 'lifecycle'));
    if (metaReg.status === 'resolved') {
      const meta = asObject(metaReg.value);
      if (!meta) continue;
      const deletedAt: SqlValue = lifecycle.state === 'deleted'
        ? (lifecycle.deletedAt ?? (existing ? ((existing['deleted_at'] as SqlValue | undefined) ?? now) : now))
        : lifecycle.state === 'alive'
          ? null
          : existing ? (existing['deleted_at'] as SqlValue ?? null) : null;
      const expenseId = attachmentOwner.get(attachmentId)
        ?? (existing ? (existing['expense_id'] as SqlValue ?? null) : null);
      if (!existing) {
        await executor.execute(
          `INSERT INTO attachments (id, plan_id, expense_id, file_name, mime_type, byte_size, sha256, created_at, deleted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            attachmentId, planId, expenseId, String(meta['fileName'] ?? attachmentId),
            String(meta['mimeType'] ?? 'application/octet-stream'), Number(meta['byteSize'] ?? 0),
            text(meta['sha256']), text(meta['createdAt']) ?? now, deletedAt,
          ],
        );
      } else {
        await executor.execute(
          `UPDATE attachments SET expense_id = ?, file_name = ?, mime_type = ?, byte_size = ?,
            sha256 = ?, deleted_at = ? WHERE id = ? AND plan_id = ?`,
          [
            expenseId, String(meta['fileName'] ?? attachmentId),
            String(meta['mimeType'] ?? 'application/octet-stream'), Number(meta['byteSize'] ?? 0),
            text(meta['sha256']), deletedAt, attachmentId, planId,
          ],
        );
      }
    } else if (existing && lifecycle.state !== 'missing') {
      const deletedAt: SqlValue = lifecycle.state === 'deleted' ? (lifecycle.deletedAt ?? now) : null;
      await executor.execute(
        'UPDATE attachments SET deleted_at = ? WHERE id = ? AND plan_id = ?',
        [deletedAt, attachmentId, planId],
      );
    }
  }
}

async function materializeExpenses(executor: SqliteExecutor, projection: PlanProjection, now: string): Promise<void> {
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
    const existing = existingRows[0];
    const revisionReg = resolvedValue(projection, expenseRegisterPath(expenseId, 'revision'));
    const lifecycleReg = resolvedValue(projection, expenseRegisterPath(expenseId, 'lifecycle'));
    const lifecycleConflict = lifecycleReg.status === 'conflict';
    const lifecycle = lifecycleDeletedAt(projection, expenseRegisterPath(expenseId, 'lifecycle'));

    if (revisionReg.status === 'resolved') {
      const revision = asObject(revisionReg.value);
      if (!revision) continue;
      const receipts = deriveExpenseAttachmentIds(projection, expenseId);
      const deletedAt: SqlValue = lifecycle.state === 'deleted'
        ? (lifecycle.deletedAt ?? (existing ? ((existing['deleted_at'] as SqlValue | undefined) ?? now) : now))
        : lifecycle.state === 'alive'
          ? null
          : existing ? (existing['deleted_at'] as SqlValue ?? null) : null;
      const createdAt = text(revision['createdAt']) ?? (existing ? String(existing['created_at'] ?? now) : now);
      const values: SqlValue[] = [
        String(revision['occurredOn'] ?? ''),
        text(revision['phaseId']),
        revision['phaseAuto'] === true ? 1 : 0,
        String(revision['category'] ?? 'other'),
        String(revision['paymentMethod'] ?? 'other'),
        String(revision['payerId'] ?? ''),
        typeof revision['amountCents'] === 'number' ? Math.trunc(revision['amountCents']) : 0,
        typeof revision['amountCnyCents'] === 'number' ? Math.trunc(revision['amountCnyCents']) : 0,
        String(revision['currency'] ?? 'CNY'),
        safeDecimalString(revision['fxRate']),
        String(revision['unitBasis'] ?? 'per_item'),
        typeof revision['unitPriceCents'] === 'number' ? Math.trunc(revision['unitPriceCents']) : null,
        safeDecimalString(revision['quantity']),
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
        await executor.execute(
          `INSERT INTO expenses (plan_id, id, occurred_on, phase_id, phase_auto, category, payment_method,
            payer_id, amount, amount_cny, currency, fx_rate, unit_basis, unit_price, quantity,
            split_mode, participants_json, shares_json, note, receipts_json, related_expense_id,
            budget_item_id, node_key, revision, deleted_at, created_at, updated_at, sync_conflict)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [planId, expenseId, ...values],
        );
      } else {
        await executor.execute(
          `UPDATE expenses SET occurred_on = ?, phase_id = ?, phase_auto = ?, category = ?,
            payment_method = ?, payer_id = ?, amount = ?, amount_cny = ?, currency = ?, fx_rate = ?,
            unit_basis = ?, unit_price = ?, quantity = ?, split_mode = ?, participants_json = ?,
            shares_json = ?, note = ?, receipts_json = ?, related_expense_id = ?, budget_item_id = ?,
            node_key = ?, revision = ?, deleted_at = ?, created_at = ?, updated_at = ?, sync_conflict = ?
           WHERE plan_id = ? AND id = ?`,
          [...values, planId, expenseId],
        );
      }
    } else if (existing) {
      if (revisionReg.status === 'conflict' || lifecycleConflict) {
        // 修订或生命周期冲突：保留最近一次物化的旧内容用于对照，但标记为冲突，列表 / 汇总 / 结算均排除。
        await executor.execute(
          'UPDATE expenses SET sync_conflict = 1, updated_at = ? WHERE plan_id = ? AND id = ?',
          [now, planId, expenseId],
        );
      } else if (lifecycle.state !== 'missing') {
        const deletedAt: SqlValue = lifecycle.state === 'deleted' ? (lifecycle.deletedAt ?? now) : null;
        await executor.execute(
          'UPDATE expenses SET deleted_at = ?, sync_conflict = 0, updated_at = ? WHERE plan_id = ? AND id = ?',
          [deletedAt, now, planId, expenseId],
        );
      }
    }
  }
}

/** 账号模式下把投影中的 active owner 映射到当前账号，供绑定计划的本地物化使用。 */
export function ownerAccountLinks(
  projection: PlanProjection,
  accountId: string | null | undefined,
): Readonly<Record<string, string>> | undefined {
  if (typeof accountId !== 'string' || accountId.length === 0) return undefined;
  const owner = collectProjectedMembers(projection).find(
    (member) => member.status === 'active' && member.role === 'owner',
  );
  return owner ? { [owner.memberId]: accountId } : {};
}

/**
 * 将单个计划的投影物化到本地业务表。
 *
 * @param executor 当前事务内的 SQLite 执行器。
 * @param projection 共享合并引擎投影。
 * @param options 缺省时间戳等选项。
 */
export async function materializePlanProjection(
  executor: SqliteExecutor,
  projection: PlanProjection,
  options: MaterializePlanOptions,
): Promise<void> {
  await materializePlanRow(executor, projection, options);
  await materializeMembers(executor, projection, options.now, options.accountLinks);
  await materializeVersions(executor, projection, options.now);
  await materializeAttachments(executor, projection, options.now);
  await materializeExpenses(executor, projection, options.now);
}

/**
 * 便捷入口：先按合并状态投影，再物化。
 */
export async function materializePlanFromState(
  executor: SqliteExecutor,
  state: Parameters<typeof projectPlan>[0],
  planId: string,
  options: MaterializePlanOptions,
): Promise<PlanProjection> {
  const projection = projectPlan(state, planId);
  await materializePlanProjection(executor, projection, options);
  return projection;
}
