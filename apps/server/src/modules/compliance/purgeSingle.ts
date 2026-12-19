/**
 * 单条数据物理清除（后台合规 / GC 入口）。
 *
 * 规则（docs/sync-design.md §10.1）：
 * - 仅用于后台合规或 GC 运维，不提供普通用户 HTTP 入口；普通用户删除保持墓碑语义；
 * - 仅允许清除已墓碑（`deleted_at IS NOT NULL`）的行程版本、账单或票据附件；
 * - 清除前检查引用（生效版本、派生版本、草稿基线/采纳、未撤销冻结分享、关联账单、
 *   账单票据引用等），存在阻塞时拒绝并写入失败审计；
 * - 已绑定计划在单事务内移除目标寄存器、清理冲突与引用、提升库 epoch 并通过检查点
 *   压缩同步操作日志与旧快照，提交后回收无引用 blob 与票据文件；
 * - 审计只保留实体类型、ID、引用与清理计数等最小元数据，不记录正文或载荷。
 */
import { existsSync, rmSync, unlinkSync } from 'node:fs';

import {
  getProjectedRegister,
  projectPlan,
  type CanonicalValue,
  type MergeState,
} from '@tripatlas/sync';

import { blobPath, blobRootForDataDir, tryNormalizeSha256 } from '../../blob/store.js';
import type { Config } from '../../config.js';
import type { Database, Tx } from '../../db/driver/types.js';
import { writeAudit } from '../../lib/audit.js';
import { AppError } from '../../lib/errors.js';
import { nowIso } from '../../lib/ids.js';
import type { Logger } from '../../logger.js';
import { createCheckpoint } from '../syncLibrary/checkpoint.js';
import { SyncLibraryRepository, type LibraryRow } from '../syncLibrary/repository.js';

export const COMPLIANCE_SYSTEM_ACTOR_ID = 'system:compliance';

export type ComplianceEntityKind = 'itinerary_version' | 'expense' | 'attachment';

const ENTITY_KINDS: readonly ComplianceEntityKind[] = ['itinerary_version', 'expense', 'attachment'];

export interface CompliancePurgeInput {
  planId: string;
  kind: ComplianceEntityKind;
  entityId: string;
  reason: string;
  dryRun?: boolean;
}

export interface CompliancePurgeDeps {
  db: Database;
  config: Config;
  logger: Logger;
}

export interface PurgeBlockerSummary {
  code: string;
  count: number;
}

export interface CompliancePurgeReport {
  plan_id: string;
  entity_kind: ComplianceEntityKind;
  entity_id: string;
  status: 'purged' | 'would_purge' | 'blocked';
  library_id: string | null;
  epoch: number | null;
  blockers: PurgeBlockerSummary[];
  deleted_projection_rows: number;
  deleted_receipts: number;
  deleted_attachment_count: number;
  compacted_ops: number;
  redacted_command_receipts: number;
  released_blobs: number;
  released_receipt_files: number;
  purged_at: string | null;
}

interface TargetAttachmentRow {
  id: string;
  expense_id: string | null;
  storage_path: string;
  sha256: string | null;
}

interface BlockerAccumulator {
  counts: Map<string, number>;
}

function addBlocker(acc: BlockerAccumulator, code: string, count = 1): void {
  if (count <= 0) return;
  acc.counts.set(code, (acc.counts.get(code) ?? 0) + count);
}

function blockerSummaries(acc: BlockerAccumulator): PurgeBlockerSummary[] {
  return [...acc.counts.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([code, count]) => ({ code, count }));
}

function parseStringArray(text: string | null | undefined): string[] {
  if (!text) return [];
  try {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function registerPrefix(kind: ComplianceEntityKind, entityId: string): string {
  switch (kind) {
    case 'itinerary_version':
      return `itineraryVersion/${entityId}/`;
    case 'expense':
      return `expense/${entityId}/`;
    case 'attachment':
      return `attachment/${entityId}/`;
  }
}

function matchesPrefixes(register: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => register.startsWith(prefix));
}

function targetTypeOf(kind: ComplianceEntityKind): 'itinerary_version' | 'expense' | 'attachment' {
  return kind;
}

function parseState(stateRow: { state_json: string } | undefined, libraryId: string): MergeState {
  if (!stateRow) {
    throw new AppError(
      409,
      'CONFLICT',
      { reason: 'library_state_missing', library_id: libraryId },
      '计划库合并状态缺失，请先执行投影修复与体检',
    );
  }
  try {
    return JSON.parse(stateRow.state_json) as MergeState;
  } catch {
    throw new AppError(
      409,
      'CONFLICT',
      { reason: 'library_state_corrupt', library_id: libraryId },
      '计划库合并状态损坏，请先执行投影修复与体检',
    );
  }
}

/** 绑定计划合并状态中由当前修订引用的票据 ID 集合（按账单 ID 归类）。 */
function stateExpenseAttachmentMap(state: MergeState | null, planId: string): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  if (!state) return result;
  const plan = state.plans[planId];
  if (!plan) return result;
  const projection = projectPlan(state, planId);
  for (const register of Object.keys(plan.registers)) {
    const match = /^expense\/([^/]+)\/revision$/.exec(register);
    if (!match) continue;
    const expenseId = match[1];
    if (!expenseId) continue;
    const projected = getProjectedRegister(projection, register);
    if (projected.status !== 'resolved') continue;
    const value = projected.value as CanonicalValue | undefined;
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const ids = (value as Record<string, unknown>)['attachmentIds'];
    if (!Array.isArray(ids)) continue;
    const set = result.get(expenseId) ?? new Set<string>();
    for (const item of ids) {
      if (typeof item === 'string') set.add(item);
    }
    result.set(expenseId, set);
  }
  return result;
}

async function collectExpenseAttachmentIds(
  tx: Tx,
  planId: string,
  expenseId: string,
  receiptsJson: string | null,
  state: MergeState | null,
): Promise<string[]> {
  const ids = new Set<string>();
  for (const id of parseStringArray(receiptsJson)) ids.add(id);
  const receiptRows = await tx.query<{ id: string }>(
    'SELECT id FROM receipts WHERE plan_id = ? AND expense_id = ?',
    [planId, expenseId],
  );
  for (const row of receiptRows.rows) ids.add(row.id);
  const fromState = stateExpenseAttachmentMap(state, planId).get(expenseId);
  if (fromState) {
    for (const id of fromState) ids.add(id);
  }
  return [...ids].sort();
}

async function findOtherExpenseRefsToAttachments(
  tx: Tx,
  planId: string,
  excludedExpenseId: string | null,
  attachmentIds: readonly string[],
  state: MergeState | null,
): Promise<number> {
  if (attachmentIds.length === 0) return 0;
  const attachmentSet = new Set(attachmentIds);
  const referencing = new Set<string>();
  const rows = await tx.query<{ id: string; receipts_json: string | null }>(
    'SELECT id, receipts_json FROM expenses WHERE plan_id = ?',
    [planId],
  );
  for (const row of rows.rows) {
    if (row.id === excludedExpenseId) continue;
    if (parseStringArray(row.receipts_json).some((id) => attachmentSet.has(id))) referencing.add(row.id);
  }
  if (state) {
    for (const [expenseId, ids] of stateExpenseAttachmentMap(state, planId)) {
      if (expenseId === excludedExpenseId) continue;
      for (const id of ids) {
        if (attachmentSet.has(id)) referencing.add(expenseId);
      }
    }
  }
  return referencing.size;
}

interface ResolvedTarget {
  kind: ComplianceEntityKind;
  entityId: string;
  attachmentIds: string[];
  attachmentRows: TargetAttachmentRow[];
  versionNo: number | null;
}

async function resolveTarget(
  tx: Tx,
  input: CompliancePurgeInput,
  state: MergeState | null,
): Promise<ResolvedTarget> {
  if (input.kind === 'itinerary_version') {
    const rows = await tx.query<{ id: string; version_no: number }>(
      'SELECT id, version_no FROM itinerary_versions WHERE plan_id = ? AND id = ?',
      [input.planId, input.entityId],
    );
    const row = rows.rows[0];
    if (!row) throw AppError.notFound('行程版本不存在');
    return {
      kind: input.kind,
      entityId: input.entityId,
      attachmentIds: [],
      attachmentRows: [],
      versionNo: Number(row.version_no),
    };
  }
  if (input.kind === 'expense') {
    const rows = await tx.query<{ id: string; receipts_json: string | null; deleted_at: string | null }>(
      'SELECT id, receipts_json, deleted_at FROM expenses WHERE plan_id = ? AND id = ?',
      [input.planId, input.entityId],
    );
    const row = rows.rows[0];
    if (!row) throw AppError.notFound('账单不存在');
    const attachmentIds = await collectExpenseAttachmentIds(
      tx,
      input.planId,
      input.entityId,
      row.receipts_json,
      state,
    );
    const attachmentRows = await loadAttachmentRows(tx, input.planId, attachmentIds);
    return {
      kind: input.kind,
      entityId: input.entityId,
      attachmentIds,
      attachmentRows,
      versionNo: null,
    };
  }
  const rows = await tx.query<{ id: string; deleted_at: string | null }>(
    'SELECT id, deleted_at FROM receipts WHERE plan_id = ? AND id = ?',
    [input.planId, input.entityId],
  );
  const row = rows.rows[0];
  if (!row) throw AppError.notFound('票据附件不存在');
  const attachmentRows = await loadAttachmentRows(tx, input.planId, [input.entityId]);
  return {
    kind: input.kind,
    entityId: input.entityId,
    attachmentIds: [input.entityId],
    attachmentRows,
    versionNo: null,
  };
}

async function loadAttachmentRows(
  tx: Tx,
  planId: string,
  ids: readonly string[],
): Promise<TargetAttachmentRow[]> {
  if (ids.length === 0) return [];
  const result: TargetAttachmentRow[] = [];
  for (const id of ids) {
    const rows = await tx.query<{
      id: string;
      expense_id: string | null;
      storage_path: string;
      sha256: string | null;
    }>('SELECT id, expense_id, storage_path, sha256 FROM receipts WHERE plan_id = ? AND id = ?', [planId, id]);
    const row = rows.rows[0];
    if (!row) continue;
    result.push({
      id: row.id,
      expense_id: row.expense_id ?? null,
      storage_path: row.storage_path,
      sha256: row.sha256 ?? null,
    });
  }
  return result;
}

async function wasTargetTombstoned(tx: Tx, input: CompliancePurgeInput): Promise<boolean> {
  if (input.kind === 'itinerary_version') {
    const rows = await tx.query<{ deleted_at: string | null }>(
      'SELECT deleted_at FROM itinerary_versions WHERE plan_id = ? AND id = ?',
      [input.planId, input.entityId],
    );
    if (rows.rows.length === 0) throw AppError.notFound('行程版本不存在');
    return rows.rows[0]?.deleted_at !== null && rows.rows[0]?.deleted_at !== undefined;
  }
  if (input.kind === 'expense') {
    const rows = await tx.query<{ deleted_at: string | null }>(
      'SELECT deleted_at FROM expenses WHERE plan_id = ? AND id = ?',
      [input.planId, input.entityId],
    );
    if (rows.rows.length === 0) throw AppError.notFound('账单不存在');
    return rows.rows[0]?.deleted_at !== null && rows.rows[0]?.deleted_at !== undefined;
  }
  const rows = await tx.query<{ deleted_at: string | null }>(
    'SELECT deleted_at FROM receipts WHERE plan_id = ? AND id = ?',
    [input.planId, input.entityId],
  );
  if (rows.rows.length === 0) throw AppError.notFound('票据附件不存在');
  return rows.rows[0]?.deleted_at !== null && rows.rows[0]?.deleted_at !== undefined;
}

async function collectBlockers(
  tx: Tx,
  input: CompliancePurgeInput,
  target: ResolvedTarget,
  state: MergeState | null,
): Promise<PurgeBlockerSummary[]> {
  const acc: BlockerAccumulator = { counts: new Map() };
  if (!(await wasTargetTombstoned(tx, input))) {
    addBlocker(acc, 'entity_not_tombstoned');
  }

  if (input.kind === 'itinerary_version') {
    const versionNo = target.versionNo ?? 0;
    const planRows = await tx.query<{ active_version_id: string | null }>(
      'SELECT active_version_id FROM plans WHERE id = ?',
      [input.planId],
    );
    const activeDb = planRows.rows[0]?.active_version_id === input.entityId;
    let activeState = false;
    if (state) {
      const projection = projectPlan(state, input.planId);
      activeState = projection.activeVersionId === input.entityId;
    }
    if (activeDb || activeState) addBlocker(acc, 'active_version_pointer');

    const derived = await tx.query<{ total: number }>(
      `SELECT COUNT(*) AS total FROM itinerary_versions
        WHERE plan_id = ? AND id <> ? AND derived_from_version_id = ?`,
      [input.planId, input.entityId, input.entityId],
    );
    addBlocker(acc, 'derived_version_reference', Number(derived.rows[0]?.total ?? 0));

    const drafts = await tx.query<{ total: number }>(
      `SELECT COUNT(*) AS total FROM drafts
        WHERE plan_id = ?
          AND (adopted_version_id = ? OR base_version_id = ? OR (base_version_id IS NULL AND base_version_no = ?))`,
      [input.planId, input.entityId, input.entityId, versionNo],
    );
    addBlocker(acc, 'draft_version_reference', Number(drafts.rows[0]?.total ?? 0));

    const shares = await tx.query<{ total: number }>(
      `SELECT COUNT(*) AS total FROM share_links
        WHERE plan_id = ? AND mode = 'frozen' AND revoked = 0 AND frozen_version_id = ?`,
      [input.planId, input.entityId],
    );
    addBlocker(acc, 'frozen_share_reference', Number(shares.rows[0]?.total ?? 0));
    return blockerSummaries(acc);
  }

  if (input.kind === 'expense') {
    const related = await tx.query<{ total: number }>(
      `SELECT COUNT(*) AS total FROM expenses
        WHERE plan_id = ? AND id <> ? AND related_expense_id = ?`,
      [input.planId, input.entityId, input.entityId],
    );
    addBlocker(acc, 'related_expense_reference', Number(related.rows[0]?.total ?? 0));
    const attachmentRefs = await findOtherExpenseRefsToAttachments(
      tx,
      input.planId,
      input.entityId,
      target.attachmentIds,
      state,
    );
    addBlocker(acc, 'attachment_expense_reference', attachmentRefs);
    return blockerSummaries(acc);
  }

  const refs = await findOtherExpenseRefsToAttachments(tx, input.planId, null, target.attachmentIds, state);
  addBlocker(acc, 'attachment_expense_reference', refs);
  return blockerSummaries(acc);
}

interface ReceiptFileCandidate {
  storagePath: string;
  sha256: string | null;
}

interface PurgeTransactionOutcome {
  status: 'purged' | 'would_purge' | 'blocked';
  libraryId: string | null;
  epoch: number | null;
  blockers: PurgeBlockerSummary[];
  deletedProjectionRows: number;
  deletedReceipts: number;
  deletedAttachmentCount: number;
  compactedOps: number;
  redactedCommandReceipts: number;
  blobCandidates: string[];
  receiptFiles: ReceiptFileCandidate[];
  purgedAt: string | null;
}

function collectReceiptCandidates(rows: readonly TargetAttachmentRow[]): ReceiptFileCandidate[] {
  return rows.map((row) => ({ storagePath: row.storage_path, sha256: row.sha256 }));
}

async function scrubBoundState(
  tx: Tx,
  input: CompliancePurgeInput,
  target: ResolvedTarget,
  library: LibraryRow,
  nowIsoValue: string,
  state: MergeState,
): Promise<{
  epoch: number;
  compactedOps: number;
  deletedProjectionRows: number;
  deletedReceipts: number;
  redactedCommandReceipts: number;
  blobCandidates: string[];
}> {
  const libraryId = library.id;
  const libraryEpoch = Number(library.epoch);
  const librarySeq = Number(library.library_seq);
  const entityIds = [target.entityId, ...target.attachmentIds];
  const prefixes = [
    registerPrefix(input.kind, target.entityId),
    ...target.attachmentIds
      .filter((id) => id !== target.entityId)
      .map((id) => registerPrefix('attachment', id)),
  ];
  const prefixed = (register: string): boolean => matchesPrefixes(register, prefixes);

  const planState = state.plans[input.planId];
  if (planState) {
    for (const register of Object.keys(planState.registers)) {
      if (prefixed(register)) delete planState.registers[register];
    }
  }
  for (const meta of Object.values(state.appliedOps)) {
    if (!Array.isArray(meta.writes)) continue;
    meta.writes = meta.writes.filter((write) => !prefixed(write.register));
  }

  // 冲突与快照中的目标寄存器候选内容会由检查点重建；先移除冲突行。
  const conflicts = await tx.query<{ register: string }>(
    'SELECT register FROM sync_conflicts WHERE library_id = ? AND plan_id = ?',
    [libraryId, input.planId],
  );
  for (const row of conflicts.rows) {
    if (!prefixed(row.register)) continue;
    await tx.exec('DELETE FROM sync_conflicts WHERE library_id = ? AND plan_id = ? AND register = ?', [
      libraryId,
      input.planId,
      row.register,
    ]);
  }

  const blobCandidates = new Set<string>();
  const refs = await tx.query<{
    ref_id: string;
    sha256: string;
    attachment_id: string | null;
    expense_id: string | null;
  }>('SELECT ref_id, sha256, attachment_id, expense_id FROM sync_blob_refs WHERE library_id = ? AND plan_id = ?', [
    libraryId,
    input.planId,
  ]);
  const attachmentSet = new Set(target.attachmentIds);
  for (const ref of refs.rows) {
    const matchesAttachment = ref.attachment_id !== null && attachmentSet.has(ref.attachment_id);
    const matchesExpense = input.kind === 'expense' && ref.expense_id === target.entityId;
    if (!matchesAttachment && !matchesExpense) continue;
    await tx.exec('DELETE FROM sync_blob_refs WHERE ref_id = ?', [ref.ref_id]);
    const normalized = tryNormalizeSha256(ref.sha256);
    if (normalized) blobCandidates.add(normalized);
  }
  for (const row of target.attachmentRows) {
    const normalized = tryNormalizeSha256(row.sha256);
    if (normalized) blobCandidates.add(normalized);
  }

  let redactedCommandReceipts = 0;
  const commandReceipts = await tx.query<{ idempotency_key: string; response_json: string | null }>(
    'SELECT idempotency_key, response_json FROM sync_command_receipts WHERE library_id = ? AND plan_id = ?',
    [libraryId, input.planId],
  );
  for (const receipt of commandReceipts.rows) {
    const response = receipt.response_json ?? '';
    if (!entityIds.some((id) => response.includes(id))) continue;
    await tx.exec(
      'UPDATE sync_command_receipts SET response_json = ? WHERE library_id = ? AND idempotency_key = ?',
      [
        JSON.stringify({ purged: true, entity_kind: input.kind, entity_id: target.entityId }),
        libraryId,
        receipt.idempotency_key,
      ],
    );
    redactedCommandReceipts += 1;
  }

  let deletedProjectionRows = 0;
  let deletedReceipts = 0;
  if (input.kind === 'itinerary_version') {
    deletedProjectionRows = await tx.exec('DELETE FROM itinerary_versions WHERE plan_id = ? AND id = ?', [
      input.planId,
      target.entityId,
    ]);
  } else if (input.kind === 'expense') {
    for (const row of target.attachmentRows) {
      deletedReceipts += await tx.exec('DELETE FROM receipts WHERE plan_id = ? AND id = ?', [
        input.planId,
        row.id,
      ]);
    }
    deletedProjectionRows = await tx.exec('DELETE FROM expenses WHERE plan_id = ? AND id = ?', [
      input.planId,
      target.entityId,
    ]);
  } else {
    deletedReceipts = await tx.exec('DELETE FROM receipts WHERE plan_id = ? AND id = ?', [
      input.planId,
      target.entityId,
    ]);
  }

  for (const id of entityIds) {
    await tx.exec('DELETE FROM online_write_receipts WHERE plan_id = ? AND result_id = ?', [input.planId, id]);
  }

  const newEpoch = libraryEpoch + 1;
  await tx.exec('UPDATE plan_libraries SET epoch = ?, updated_at = ? WHERE id = ?', [newEpoch, nowIsoValue, libraryId]);
  const checkpoint = await createCheckpoint(tx, {
    library: { ...library, epoch: newEpoch, updated_at: nowIsoValue },
    librarySeq,
    state,
    now: nowIsoValue,
  });
  return {
    epoch: newEpoch,
    compactedOps: checkpoint.compactedOps,
    deletedProjectionRows,
    deletedReceipts,
    redactedCommandReceipts,
    blobCandidates: [...blobCandidates].sort(),
  };
}

export async function purgeSingleEntity(
  deps: CompliancePurgeDeps,
  input: CompliancePurgeInput,
): Promise<CompliancePurgeReport> {
  if (!ENTITY_KINDS.includes(input.kind)) {
    throw AppError.validation({ kind: input.kind }, '不支持的清除实体类型');
  }
  const planId = input.planId.trim();
  const entityId = input.entityId.trim();
  const reason = input.reason.trim();
  if (!planId) throw AppError.validation({ plan_id: '必填' }, '缺少计划 ID');
  if (!entityId) throw AppError.validation({ entity_id: '必填' }, '缺少实体 ID');
  if (!reason) throw AppError.validation({ reason: '必填' }, '缺少清除原因');
  if (reason.length > 500) throw AppError.validation({ reason: '最长 500 字符' }, '清除原因过长');

  const now = nowIso();
  const dryRun = input.dryRun === true;
  const normalizedInput: CompliancePurgeInput = { planId, kind: input.kind, entityId, reason, ...(dryRun ? { dryRun: true } : {}) };

  const outcome = await deps.db.transaction<PurgeTransactionOutcome>(async (tx) => {
    const planRows = await tx.query<{ id: string }>('SELECT id FROM plans WHERE id = ?', [planId]);
    if (planRows.rows.length === 0) throw AppError.notFound('计划不存在');
    await tx.exec('UPDATE plans SET updated_at = updated_at WHERE id = ?', [planId]);

    const repo = new SyncLibraryRepository(tx);
    const binding = await repo.findBindingByPlan(planId);
    let library: LibraryRow | null = null;
    let state: MergeState | null = null;
    if (binding) {
      const locked = await repo.lockLibrary(binding.library_id);
      if (!locked) throw AppError.notFound('账号计划库不存在');
      library = locked;
      const stateRow = await repo.findState(locked.id);
      state = parseState(stateRow, locked.id);
    }
    const libraryId: string | null = library ? library.id : null;
    const libraryEpoch = library ? Number(library.epoch) : null;

    const target = await resolveTarget(tx, normalizedInput, state);
    const blockers = await collectBlockers(tx, normalizedInput, target, state);
    if (blockers.length > 0) {
      if (!dryRun) {
        await writeAudit(tx, {
          actorUserId: COMPLIANCE_SYSTEM_ACTOR_ID,
          actorRole: 'system',
          action: 'compliance.data.purge',
          targetType: input.kind,
          targetId: target.entityId,
          result: 'failed',
          afterSnapshot: {
            plan_id: planId,
            entity_kind: input.kind,
            entity_id: target.entityId,
            library_id: libraryId,
            requested_reason: reason,
            blockers,
            deleted: false,
          },
          reason: blockers.some((item) => item.code === 'entity_not_tombstoned')
            ? 'entity_not_tombstoned'
            : 'purge_references_unresolved',
          ip: 'system',
          requestId: `compliance-purge:${input.kind}:${target.entityId}`,
        });
      }
      return {
        status: 'blocked',
        libraryId,
        epoch: libraryEpoch,
        blockers,
        deletedProjectionRows: 0,
        deletedReceipts: 0,
        deletedAttachmentCount: 0,
        compactedOps: 0,
        redactedCommandReceipts: 0,
        blobCandidates: [],
        receiptFiles: [],
        purgedAt: null,
      };
    }

    if (dryRun) {
      return {
        status: 'would_purge',
        libraryId,
        epoch: libraryEpoch,
        blockers: [],
        deletedProjectionRows: 0,
        deletedReceipts: 0,
        deletedAttachmentCount: 0,
        compactedOps: 0,
        redactedCommandReceipts: 0,
        blobCandidates: [],
        receiptFiles: [],
        purgedAt: null,
      };
    }

    let deletedProjectionRows = 0;
    let deletedReceipts = 0;
    let compactedOps = 0;
    let redactedCommandReceipts = 0;
    let blobCandidates: string[] = [];
    let epoch: number | null = null;
    if (library !== null && state !== null) {
      const boundResult = await scrubBoundState(tx, normalizedInput, target, library, now, state);
      epoch = boundResult.epoch;
      compactedOps = boundResult.compactedOps;
      deletedProjectionRows = boundResult.deletedProjectionRows;
      deletedReceipts = boundResult.deletedReceipts;
      redactedCommandReceipts = boundResult.redactedCommandReceipts;
      blobCandidates = boundResult.blobCandidates;
      await repo.upsertState({
        libraryId: library.id,
        epoch,
        librarySeq: Number(library.library_seq),
        stateJson: JSON.stringify(state),
        now,
      });
    } else {
      // 未绑定计划直接清理投影行与在线幂等记录。
      if (input.kind === 'itinerary_version') {
        deletedProjectionRows = await tx.exec('DELETE FROM itinerary_versions WHERE plan_id = ? AND id = ?', [
          planId,
          target.entityId,
        ]);
      } else if (input.kind === 'expense') {
        for (const row of target.attachmentRows) {
          deletedReceipts += await tx.exec('DELETE FROM receipts WHERE plan_id = ? AND id = ?', [
            planId,
            row.id,
          ]);
        }
        deletedProjectionRows = await tx.exec('DELETE FROM expenses WHERE plan_id = ? AND id = ?', [
          planId,
          target.entityId,
        ]);
      } else {
        deletedReceipts = await tx.exec('DELETE FROM receipts WHERE plan_id = ? AND id = ?', [
          planId,
          target.entityId,
        ]);
      }
      for (const id of [target.entityId, ...target.attachmentIds]) {
        await tx.exec('DELETE FROM online_write_receipts WHERE plan_id = ? AND result_id = ?', [planId, id]);
      }
      blobCandidates = target.attachmentRows
        .map((row) => tryNormalizeSha256(row.sha256))
        .filter((sha): sha is string => sha !== null);
    }

    await writeAudit(tx, {
      actorUserId: COMPLIANCE_SYSTEM_ACTOR_ID,
      actorRole: 'system',
      action: 'compliance.data.purge',
      targetType: targetTypeOf(input.kind),
      targetId: target.entityId,
      result: 'success',
      afterSnapshot: {
        plan_id: planId,
        entity_kind: input.kind,
        entity_id: target.entityId,
        library_id: libraryId,
        epoch,
        deleted_projection_rows: deletedProjectionRows,
        deleted_receipts: deletedReceipts,
        deleted_attachment_count: target.attachmentIds.length,
        compacted_ops: compactedOps,
        redacted_command_receipts: redactedCommandReceipts,
        candidate_blobs: blobCandidates.length,
      },
      reason,
      ip: 'system',
      requestId: `compliance-purge:${input.kind}:${target.entityId}`,
    });

    return {
      status: 'purged',
      libraryId,
      epoch,
      blockers: [],
      deletedProjectionRows,
      deletedReceipts,
      deletedAttachmentCount: target.attachmentIds.length,
      compactedOps,
      redactedCommandReceipts,
      blobCandidates: [...new Set(blobCandidates)].sort(),
      receiptFiles: collectReceiptCandidates(target.attachmentRows),
      purgedAt: now,
    };
  });

  if (outcome.status !== 'purged') {
    if (outcome.status === 'blocked') {
      deps.logger.warn('compliance.data.purge_blocked', {
        planId,
        entityKind: input.kind,
        entityId,
        blockers: outcome.blockers.map((item) => `${item.code}:${item.count}`).join(','),
      });
    }
    return {
      plan_id: planId,
      entity_kind: input.kind,
      entity_id: entityId,
      status: outcome.status,
      library_id: outcome.libraryId,
      epoch: outcome.epoch,
      blockers: outcome.blockers,
      deleted_projection_rows: 0,
      deleted_receipts: 0,
      deleted_attachment_count: 0,
      compacted_ops: 0,
      redacted_command_receipts: 0,
      released_blobs: 0,
      released_receipt_files: 0,
      purged_at: null,
    };
  }

  const blobRoot = blobRootForDataDir(deps.config.dataDir);
  let releasedBlobs = 0;
  for (const sha256 of outcome.blobCandidates) {
    const refs = await deps.db.query<{ total: number }>(
      'SELECT COUNT(*) AS total FROM sync_blob_refs WHERE sha256 = ?',
      [sha256],
    );
    if (Number(refs.rows[0]?.total ?? 0) > 0) continue;
    const receiptRefs = await deps.db.query<{ total: number }>(
      'SELECT COUNT(*) AS total FROM receipts WHERE sha256 = ? OR storage_path = ?',
      [sha256, `blob:${sha256}`],
    );
    if (Number(receiptRefs.rows[0]?.total ?? 0) > 0) continue;
    const blobRow = await deps.db.query<{ byte_size: number }>(
      'SELECT byte_size FROM sync_blobs WHERE sha256 = ?',
      [sha256],
    );
    if (blobRow.rows.length === 0) continue;
    const byteSize = Number(blobRow.rows[0]?.byte_size ?? 0);
    const cleanupAt = nowIso();
    await deps.db.transaction(async (tx) => {
      await tx.exec('DELETE FROM sync_blobs WHERE sha256 = ?', [sha256]);
      if (outcome.libraryId) {
        await tx.exec(
          `UPDATE sync_quota_usage
           SET storage_bytes = CASE WHEN storage_bytes > ? THEN storage_bytes - ? ELSE 0 END,
               blob_count = CASE WHEN blob_count > 0 THEN blob_count - 1 ELSE 0 END,
               updated_at = ?
           WHERE library_id = ?`,
          [byteSize, byteSize, cleanupAt, outcome.libraryId],
        );
      }
    });
    try {
      rmSync(blobPath(blobRoot, sha256), { force: true });
    } catch {
      // 物理文件删除失败不改变已提交清除结果，由后续 blob 对账处理。
    }
    releasedBlobs += 1;
  }

  let releasedReceiptFiles = 0;
  for (const candidate of outcome.receiptFiles) {
    const path = candidate.storagePath;
    if (!path || path.startsWith('blob:')) continue;
    const sha256 = tryNormalizeSha256(candidate.sha256);
    const refs = await deps.db.query<{ total: number }>(
      sha256
        ? 'SELECT COUNT(*) AS total FROM receipts WHERE storage_path = ? OR sha256 = ?'
        : 'SELECT COUNT(*) AS total FROM receipts WHERE storage_path = ?',
      sha256 ? [path, sha256] : [path],
    );
    if (Number(refs.rows[0]?.total ?? 0) > 0) continue;
    if (sha256) {
      const blobRefs = await deps.db.query<{ total: number }>(
        'SELECT COUNT(*) AS total FROM sync_blob_refs WHERE sha256 = ?',
        [sha256],
      );
      if (Number(blobRefs.rows[0]?.total ?? 0) > 0) continue;
    }
    if (!existsSync(path)) continue;
    try {
      unlinkSync(path);
      releasedReceiptFiles += 1;
    } catch {
      // 与 blob 清理一致：失败留待对账处理。
    }
  }

  return {
    plan_id: planId,
    entity_kind: input.kind,
    entity_id: entityId,
    status: 'purged',
    library_id: outcome.libraryId,
    epoch: outcome.epoch,
    blockers: [],
    deleted_projection_rows: outcome.deletedProjectionRows,
    deleted_receipts: outcome.deletedReceipts,
    deleted_attachment_count: outcome.deletedAttachmentCount,
    compacted_ops: outcome.compactedOps,
    redacted_command_receipts: outcome.redactedCommandReceipts,
    released_blobs: releasedBlobs,
    released_receipt_files: releasedReceiptFiles,
    purged_at: outcome.purgedAt,
  };
}
