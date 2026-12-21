/**
 * 服务端投影一致性校验与全量重建。
 *
 * 事实来源：
 * - `sync_library_states.state_json` 保存的共享合并引擎状态（`MergeState`）；
 * - 若状态检查点缺失，则从 `sync_ops` 按 `library_seq` 顺序重放操作日志重建状态。
 *
 * 重建只依据合并引擎状态确定性地物化旧业务表与读模型，不读取旧表作为输入。
 */
import {
  applyOp,
  canonicalJson,
  collectProjectedMembers,
  createMergeState,
  deriveExpenseAttachmentIds,
  derivePlanProjectionColumns,
  deriveProjectionRevision,
  itineraryVersionRegisterPath,
  listConflicts,
  parseRegisterPath,
  projectPlan,
  type MergeState,
  type PlanProjection,
  type ProjectedRegister,
} from '@tripatlas/sync';

import type { Database, Row, Tx } from '../../db/driver/types.js';
import { writeAudit, type AuditEntry } from '../../lib/audit.js';
import { nowIso } from '../../lib/ids.js';
import { SyncLibraryRepository } from './repository.js';
import { materializeServerPlanProjection } from './projectionMaterializer.js';

type SqlExecutor = Pick<Database, 'query' | 'exec'> | Tx;

export interface ProjectionIssue {
  library_id: string;
  plan_id?: string;
  code: string;
  detail?: string;
}

export interface LibraryProjectionReport {
  library_id: string;
  ok: boolean;
  checked_plans: number;
  issues: ProjectionIssue[];
}

export interface ProjectionMaintenanceOptions {
  /** 仅处理指定库；缺省处理全部账号计划库。 */
  libraryId?: string;
  /** true 时在事务内重新物化每个计划的投影并刷新冲突表。 */
  apply?: boolean;
  /** 确定性测试用时间；缺省为当前时间。 */
  now?: string;
}

export interface ProjectionMaintenanceReport {
  ok: boolean;
  applied: boolean;
  libraries: LibraryProjectionReport[];
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function canonical(value: unknown): string {
  return canonicalJson(value as Parameters<typeof canonicalJson>[0]);
}

function resolved(projection: PlanProjection, register: string): Record<string, unknown> | undefined {
  const entry: ProjectedRegister | undefined = projection.registers[register];
  if (!entry || entry.status !== 'resolved') return undefined;
  return asObject(entry.value);
}

async function readState(executor: SqlExecutor, libraryId: string): Promise<MergeState | null> {
  const result = await executor.query<{ state_json: string }>(
    'SELECT state_json FROM sync_library_states WHERE library_id = ?',
    [libraryId],
  );
  const row = result.rows[0];
  if (!row) return null;
  try {
    return JSON.parse(row.state_json) as MergeState;
  } catch {
    return null;
  }
}

async function replayStateFromOps(
  executor: SqlExecutor,
  libraryId: string,
): Promise<{ state: MergeState; failedOps: string[] }> {
  const state = createMergeState({ libraryId });
  const failedOps: string[] = [];
  const ops = await executor.query<{ op_id: string; payload_json: string }>(
    'SELECT op_id, payload_json FROM sync_ops WHERE library_id = ? ORDER BY library_seq ASC',
    [libraryId],
  );
  for (const row of ops.rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.payload_json);
    } catch {
      failedOps.push(row.op_id);
      continue;
    }
    const result = applyOp(state, parsed as Parameters<typeof applyOp>[1]);
    if (result.status !== 'applied' && result.status !== 'duplicate') {
      failedOps.push(row.op_id);
    }
  }
  return { state, failedOps };
}

async function loadAccountLinks(
  executor: SqlExecutor,
  planId: string,
  projection: PlanProjection,
  ownerUserId: string | null,
): Promise<Record<string, string | null>> {
  const result = await executor.query<{ member_id: string; user_id: string | null }>(
    'SELECT member_id, user_id FROM plan_member_accounts WHERE plan_id = ?',
    [planId],
  );
  const links: Record<string, string | null> = {};
  for (const row of result.rows) links[row.member_id] = row.user_id;
  if (ownerUserId) {
    const ownerMembers: string[] = [];
    for (const [path, entry] of Object.entries(projection.registers)) {
      const match = /^member\/([^/]+)\/role$/.exec(path);
      if (!match) continue;
      if (entry.status !== 'resolved') continue;
      if (entry.value !== 'owner') continue;
      const lifecycle = resolved(projection, `member/${match[1]}/lifecycle`);
      if (lifecycle && lifecycle['status'] === 'left') continue;
      ownerMembers.push(match[1]!.replace(/~1/g, '/').replace(/~0/g, '~'));
    }
    if (ownerMembers.length === 1 && !links[ownerMembers[0]!]) {
      links[ownerMembers[0]!] = ownerUserId;
    }
  }
  return links;
}

function pushIssue(
  issues: ProjectionIssue[],
  libraryId: string,
  planId: string | undefined,
  code: string,
  detail?: string,
): void {
  issues.push({ library_id: libraryId, ...(planId ? { plan_id: planId } : {}), code, ...(detail ? { detail } : {}) });
}

function sameValue(actual: unknown, expected: unknown): boolean {
  if (actual === expected) return true;
  if (actual === null || actual === undefined) return expected === null || expected === undefined;
  if (expected === null || expected === undefined) return false;
  if (typeof actual === 'number' || typeof expected === 'number') {
    if (typeof actual === 'number' && Number.isNaN(actual)) return false;
    return Number(actual) === Number(expected);
  }
  return String(actual) === String(expected);
}

async function verifyLibrary(
  executor: SqlExecutor,
  libraryId: string,
  state: MergeState,
  issues: ProjectionIssue[],
): Promise<number> {
  const repository = new SyncLibraryRepository(executor);
  const bindings = await repository.listBindingsByLibrary(libraryId);
  const bindingByPlan = new Map(bindings.map((row) => [row.plan_id, row]));
  let checkedPlans = 0;

  for (const planId of Object.keys(state.plans).sort()) {
    checkedPlans += 1;
    if (!state.plans[planId]) continue;
    const projection = projectPlan(state, planId);
    const binding = bindingByPlan.get(planId);
    const ownerUserId = binding?.owner_user_id ?? null;
    const accountLinks = await loadAccountLinks(executor, planId, projection, ownerUserId);
    const expected = derivePlanProjectionColumns(projection, { accountLinks });
    const expectedRevision = deriveProjectionRevision(projection);

    const planResult = await executor.query<Row>('SELECT * FROM plans WHERE id = ?', [planId]);
    const planRow = planResult.rows[0];
    if (!planRow) {
      pushIssue(issues, libraryId, planId, 'plan_missing');
    } else {
      if (!sameValue(planRow['revision'], expectedRevision)) {
        pushIssue(issues, libraryId, planId, 'plan_revision_mismatch', `db=${String(planRow['revision'])} expected=${expectedRevision}`);
      }
      if (expected.name !== null && !sameValue(planRow['name'], expected.name)) {
        pushIssue(issues, libraryId, planId, 'plan_name_mismatch');
      }
      if (expected.origin !== null && !sameValue(planRow['origin'], expected.origin)) {
        pushIssue(issues, libraryId, planId, 'plan_origin_mismatch');
      }
      for (const key of ['destinations_json', 'roles_json', 'preferences_json', 'start_date', 'end_date', 'headcount', 'budget_low_cents', 'budget_high_cents', 'accommodation_standard', 'notes', 'origin_coords_json', 'active_version_id', 'public_roster_json', 'search_text'] as const) {
        if (!sameValue(planRow[key], expected[key])) {
          pushIssue(issues, libraryId, planId, `plan_${key}_mismatch`, `db=${String(planRow[key])} expected=${String(expected[key])}`);
        }
      }
      if (!sameValue(planRow['status'], expected.status)) {
        pushIssue(issues, libraryId, planId, 'plan_status_mismatch');
      }
      if (ownerUserId && expected.owner_user_id !== null && !sameValue(planRow['owner_user_id'], expected.owner_user_id)) {
        pushIssue(issues, libraryId, planId, 'plan_owner_mismatch');
      }
      if (!sameValue(planRow['deleted_at'], expected.deleted_at)) {
        pushIssue(issues, libraryId, planId, 'plan_deleted_at_mismatch');
      }
    }

    const memberRows = await executor.query<Row>(
      'SELECT member_id, display_name, role, seq, status FROM plan_members WHERE plan_id = ?',
      [planId],
    );
    const memberById = new Map(memberRows.rows.map((row) => [String(row['member_id']), row]));
    for (const member of collectProjectedMembers(projection)) {
      const row = memberById.get(member.memberId);
      if (!row) {
        pushIssue(issues, libraryId, planId, 'member_missing', member.memberId);
        continue;
      }
      if (!member.displayNameConflict && typeof member.displayName === 'string' && member.displayName.length > 0) {
        if (!sameValue(row['display_name'], member.displayName)) {
          pushIssue(issues, libraryId, planId, 'member_display_name_mismatch', member.memberId);
        }
      }
      if (!member.seqConflict && typeof member.seq === 'number') {
        if (!sameValue(row['seq'], member.seq)) pushIssue(issues, libraryId, planId, 'member_seq_mismatch', member.memberId);
      }
      if (!member.roleConflict && member.role !== null) {
        if (!sameValue(row['role'], member.role)) pushIssue(issues, libraryId, planId, 'member_role_mismatch', member.memberId);
      }
      if (member.status === 'active' || member.status === 'left') {
        if (!sameValue(row['status'], member.status)) pushIssue(issues, libraryId, planId, 'member_status_mismatch', member.memberId);
      }
    }

    for (const path of Object.keys(projection.registers).sort()) {
      let parsed: ReturnType<typeof parseRegisterPath>;
      try {
        parsed = parseRegisterPath(path);
      } catch {
        continue;
      }
      if (parsed.kind === 'itineraryVersion' && parsed.field === 'content') {
        const content = resolved(projection, path);
        if (!content) continue;
        const versionResult = await executor.query<Row>(
          'SELECT * FROM itinerary_versions WHERE plan_id = ? AND id = ?',
          [planId, parsed.entityId],
        );
        const row = versionResult.rows[0];
        if (!row) {
          pushIssue(issues, libraryId, planId, 'version_missing', parsed.entityId);
          continue;
        }
        const checks: Array<[string, unknown, unknown]> = [
          ['fingerprint', row['fingerprint'], content['fingerprint']],
          ['contract_version', row['contract_version'], content['contractVersion']],
          ['renderer_version', row['renderer_version'], content['rendererVersion']],
          ['source', row['source'], content['source'] ?? 'manual'],
          ['import_level', row['import_level'], content['importLevel'] ?? 'L0'],
          ['note', row['note'], content['note'] ?? null],
          ['created_by', row['created_by'], content['createdByMemberId'] ?? null],
        ];
        for (const [name, actual, expectedValue] of checks) {
          if (!sameValue(actual, expectedValue)) pushIssue(issues, libraryId, planId, `version_${name}_mismatch`, parsed.entityId);
        }
        for (const [name, column] of [['data', 'data_json'], ['phases', 'phases_json']] as const) {
          try {
            if (canonical(JSON.parse(String(row[column] ?? 'null'))) !== canonical(content[name])) {
              pushIssue(issues, libraryId, planId, `version_${name}_mismatch`, parsed.entityId);
            }
          } catch {
            pushIssue(issues, libraryId, planId, `version_${name}_mismatch`, parsed.entityId);
          }
        }
        const lifecycle = resolved(projection, itineraryVersionRegisterPath(parsed.entityId, 'lifecycle'));
        if (lifecycle) {
          if (lifecycle['deleted'] === true && row['deleted_at'] === null) {
            pushIssue(issues, libraryId, planId, 'version_deleted_mismatch', parsed.entityId);
          }
          if (lifecycle['deleted'] === false && row['deleted_at'] !== null) {
            pushIssue(issues, libraryId, planId, 'version_deleted_mismatch', parsed.entityId);
          }
        }
      } else if (parsed.kind === 'attachment' && parsed.field === 'meta') {
        const meta = resolved(projection, path);
        if (!meta) continue;
        const receiptResult = await executor.query<Row>('SELECT * FROM receipts WHERE plan_id = ? AND id = ?', [
          planId,
          parsed.entityId,
        ]);
        const row = receiptResult.rows[0];
        if (!row) {
          pushIssue(issues, libraryId, planId, 'attachment_missing', parsed.entityId);
          continue;
        }
        const checks: Array<[string, unknown, unknown]> = [
          ['file_name', row['file_name'], meta['fileName'] ?? parsed.entityId],
          ['mime', row['mime'], meta['mimeType'] ?? 'application/octet-stream'],
          ['size_bytes', row['size_bytes'], meta['byteSize'] ?? 0],
          ['sha256', row['sha256'], meta['sha256'] ?? null],
        ];
        for (const [name, actual, expectedValue] of checks) {
          if (!sameValue(actual, expectedValue)) pushIssue(issues, libraryId, planId, `attachment_${name}_mismatch`, parsed.entityId);
        }
      } else if (parsed.kind === 'expense' && parsed.field === 'revision') {
        const revision = resolved(projection, path);
        if (!revision) continue;
        const expenseResult = await executor.query<Row>('SELECT * FROM expenses WHERE plan_id = ? AND id = ?', [
          planId,
          parsed.entityId,
        ]);
        const row = expenseResult.rows[0];
        if (!row) {
          pushIssue(issues, libraryId, planId, 'expense_missing', parsed.entityId);
          continue;
        }
        const receipts = deriveExpenseAttachmentIds(projection, parsed.entityId);
        const checks: Array<[string, unknown, unknown]> = [
          ['amount', row['amount'], revision['amountCents'] ?? 0],
          ['amount_cny', row['amount_cny'], revision['amountCnyCents'] ?? 0],
          ['currency', row['currency'], revision['currency'] ?? 'CNY'],
          ['payer_id', row['payer_id'], revision['payerId'] ?? ''],
          ['occurred_on', row['occurred_on'], revision['occurredOn'] ?? ''],
          ['phase_id', row['phase_id'], revision['phaseId'] ?? null],
          ['phase_auto', row['phase_auto'], revision['phaseAuto'] === true ? 1 : 0],
          ['category', row['category'], revision['category'] ?? '其他'],
          ['payment_method', row['payment_method'], revision['paymentMethod'] ?? '未指定'],
          ['unit_basis', row['unit_basis'], revision['unitBasis'] ?? 'per_item'],
          ['unit_price', row['unit_price'], revision['unitPriceCents'] ?? null],
          ['split_mode', row['split_mode'], revision['splitMode'] ?? 'equal'],
          ['note', row['note'], revision['note'] ?? null],
          ['revision', row['revision'], expectedRevision],
        ];
        for (const [name, actual, expectedValue] of checks) {
          if (!sameValue(actual, expectedValue)) pushIssue(issues, libraryId, planId, `expense_${name}_mismatch`, parsed.entityId);
        }
        for (const [name, column, value] of [
          ['participants', 'participants_json', revision['participants']],
          ['shares', 'shares_json', revision['shares']],
        ] as const) {
          try {
            if (canonical(JSON.parse(String(row[column] ?? 'null'))) !== canonical(value)) {
              pushIssue(issues, libraryId, planId, `expense_${name}_mismatch`, parsed.entityId);
            }
          } catch {
            pushIssue(issues, libraryId, planId, `expense_${name}_mismatch`, parsed.entityId);
          }
        }
        try {
          if (canonical(JSON.parse(String(row['receipts_json'] ?? 'null'))) !== canonical(receipts)) {
            pushIssue(issues, libraryId, planId, 'expense_receipts_mismatch', parsed.entityId);
          }
        } catch {
          pushIssue(issues, libraryId, planId, 'expense_receipts_mismatch', parsed.entityId);
        }
      }
    }

    const expectedConflicts = listConflicts(state).filter((conflict) => conflict.planId === planId);
    const dbConflicts = await repository.listOpenConflicts(libraryId, planId);
    const expectedIds = expectedConflicts.map((conflict) => `${conflict.register}:${conflict.conflictId}`).sort();
    const actualIds = dbConflicts.map((row) => `${row.register}:${row.conflict_id}`).sort();
    if (canonical(expectedIds) !== canonical(actualIds)) {
      pushIssue(issues, libraryId, planId, 'conflicts_mismatch', `db=${actualIds.length} expected=${expectedIds.length}`);
    } else {
      for (const conflict of expectedConflicts) {
        const row = dbConflicts.find((item) => item.conflict_id === conflict.conflictId);
        if (!row) continue;
        try {
          if (canonical(JSON.parse(row.candidates_json)) !== canonical(conflict.candidates)) {
            pushIssue(issues, libraryId, planId, 'conflict_candidates_mismatch', conflict.register);
          }
        } catch {
          pushIssue(issues, libraryId, planId, 'conflict_candidates_mismatch', conflict.register);
        }
      }
    }
  }
  return checkedPlans;
}

/** 校验单个账号计划库的物化投影与合并状态是否一致。 */
export async function verifyLibraryProjection(
  db: Database,
  libraryId: string,
): Promise<LibraryProjectionReport> {
  const issues: ProjectionIssue[] = [];
  const repository = new SyncLibraryRepository(db);
  const state = await readState(db, libraryId);
  if (!state) {
    const library = await repository.findLibraryById(libraryId);
    if (!library) {
      pushIssue(issues, libraryId, undefined, 'library_missing');
      return { library_id: libraryId, ok: false, checked_plans: 0, issues };
    }
    const replayed = await replayStateFromOps(db, libraryId);
    for (const opId of replayed.failedOps) {
      pushIssue(issues, libraryId, undefined, 'op_replay_failed', opId);
    }
    const checked = await verifyLibrary(db, libraryId, replayed.state, issues);
    return { library_id: libraryId, ok: issues.length === 0, checked_plans: checked, issues };
  }
  const checked = await verifyLibrary(db, libraryId, state, issues);
  return { library_id: libraryId, ok: issues.length === 0, checked_plans: checked, issues };
}

/** 在单个事务内从合并状态全量重建某个库的投影与冲突表。 */
export async function rebuildLibraryProjection(
  db: Database,
  libraryId: string,
  options: { now?: string } = {},
): Promise<LibraryProjectionReport> {
  const now = options.now ?? nowIso();
  await db.transaction(async (tx) => {
    const repository = new SyncLibraryRepository(tx);
    const library = await repository.findLibraryById(libraryId);
    if (!library) throw new Error(`账号计划库不存在：${libraryId}`);
    await repository.lockLibrary(libraryId);
    let state = await readState(tx, libraryId);
    if (!state) {
      const replayed = await replayStateFromOps(tx, libraryId);
      state = replayed.state;
    }
    const bindings = await repository.listBindingsByLibrary(libraryId);
    const bindingByPlan = new Map(bindings.map((row) => [row.plan_id, row]));
    const allConflicts = listConflicts(state);
    for (const planId of Object.keys(state.plans).sort()) {
      const projection = projectPlan(state, planId);
      const binding = bindingByPlan.get(planId);
      const accountLinks = await loadAccountLinks(tx, planId, projection, binding?.owner_user_id ?? null);
      await materializeServerPlanProjection(tx, projection, {
        now,
        accountLinks,
        fallbackOwnerUserId: binding?.owner_user_id ?? library.account_user_id,
        libraryId,
      });
      await repository.replaceConflicts(
        libraryId,
        planId,
        allConflicts.filter((conflict) => conflict.planId === planId),
        now,
      );
    }
    await repository.upsertState({
      libraryId,
      epoch: Number(library.epoch),
      librarySeq: Number(library.library_seq),
      stateJson: JSON.stringify(state),
      now,
    });
    const audit: AuditEntry = {
      actorUserId: library.account_user_id,
      actorRole: 'system',
      action: 'sync.projection.rebuild',
      targetType: 'plan_library',
      targetId: libraryId,
      result: 'success',
      afterSnapshot: { plan_count: Object.keys(state.plans).length },
      reason: 'projection_rebuild',
      ip: 'system',
    };
    await writeAudit(tx, audit);
  });
  return verifyLibraryProjection(db, libraryId);
}

/** 运维入口：校验或重建全部（或指定）账号计划库的投影。 */
export async function runProjectionMaintenance(
  db: Database,
  options: ProjectionMaintenanceOptions = {},
): Promise<ProjectionMaintenanceReport> {
  const repository = new SyncLibraryRepository(db);
  const libraries = options.libraryId
    ? await (async () => {
        const row = await repository.findLibraryById(options.libraryId!);
        return row ? [row] : [];
      })()
    : (await db.query<{ id: string }>('SELECT id FROM plan_libraries ORDER BY id ASC')).rows;

  const reports: LibraryProjectionReport[] = [];
  for (const library of libraries) {
    const report = options.apply
      ? await rebuildLibraryProjection(db, library.id, { ...(options.now ? { now: options.now } : {}) })
      : await verifyLibraryProjection(db, library.id);
    reports.push(report);
  }
  return {
    ok: reports.every((report) => report.ok),
    applied: Boolean(options.apply),
    libraries: reports,
  };
}
