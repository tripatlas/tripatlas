/**
 * 同步体检 CLI：检查实例身份、计划库序号/快照/冲突/绑定暂存与 blob 完整性。
 *
 * 输出只包含标识、计数与错误码，不包含令牌、载荷正文、标题、备注或文件名。
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadConfig, type Config } from '../../config.js';
import { createDatabase } from '../../db/connection.js';
import type { Database, Row } from '../../db/driver/types.js';
import { blobRootForDataDir, verifyBlob } from '../../blob/store.js';
import {
  computeInstanceChecksum,
  instanceControlPath,
  readInstanceControl,
  readInstanceMirror,
  type InstanceMirrorRow,
} from '../../instance/identity.js';
import { nowIso } from '../../lib/ids.js';

export interface SyncHealthIssue {
  code: string;
  library_id?: string;
  plan_id?: string;
  binding_session_id?: string;
  ref_id?: string;
  sha256?: string;
  detail?: string;
}

export interface SyncHealthLibrary {
  library_id: string;
  account_user_id: string;
  epoch: number;
  library_seq: number;
  state_present: boolean;
  state_epoch: number | null;
  state_library_seq: number | null;
  op_count: number;
  latest_op_seq: number | null;
  uncompressed_ops: number;
  snapshot_count: number;
  purge_watermark: number;
  open_conflicts: number;
  pending_bindings: number;
  expired_binding_sessions: number;
  staged_blobs: number;
}

export interface SyncHealthReport {
  ok: boolean;
  generated_at: string;
  instance: {
    control_present: boolean;
    control_valid: boolean;
    mirror_present: boolean;
    mirror_valid: boolean;
    instance_id: string | null;
    epoch: number | null;
    checksum_match: boolean | null;
  };
  libraries: SyncHealthLibrary[];
  blobs: {
    total: number;
    missing: number;
    corrupt: number;
    orphaned: number;
    dangling_refs: number;
  };
  issues: SyncHealthIssue[];
  summary: {
    library_count: number;
    issue_count: number;
  };
}

interface LibrarySummaryRow extends Row {
  id: string;
  account_user_id: string;
  epoch: number;
  library_seq: number;
  purge_watermark: number;
}

interface StateSummaryRow extends Row {
  epoch: number;
  library_seq: number;
}

interface CountRow extends Row {
  count: number;
}

interface OpSummaryRow extends Row {
  count: number;
  max_seq: number | null;
}

interface SnapshotSummaryRow extends Row {
  count: number;
  purge_watermark: number | null;
}

export async function runSyncHealthCheck(db: Database, config: Config, now = nowIso()): Promise<SyncHealthReport> {
  const issues: SyncHealthIssue[] = [];

  // 1. 实例控制文件与数据库镜像
  const controlPresent = existsSync(instanceControlPath(config.dataDir));
  let control: ReturnType<typeof readInstanceControl> = null;
  let controlValid = false;
  try {
    control = readInstanceControl(config.dataDir);
    controlValid = control !== null;
  } catch {
    controlValid = false;
  }
  if (!controlPresent) {
    issues.push({ code: 'instance_control_missing' });
  } else if (!controlValid || !control) {
    issues.push({ code: 'instance_control_invalid' });
  }

  let mirror: InstanceMirrorRow | null = null;
  let mirrorInvalid = false;
  try {
    mirror = await readInstanceMirror(db);
  } catch {
    mirrorInvalid = true;
  }
  const mirrorCountRows = await db.query<CountRow>('SELECT COUNT(*) AS count FROM server_instance_meta');
  const mirrorPresent = Number(mirrorCountRows.rows[0]?.count ?? 0) > 0;
  if (mirrorInvalid) {
    issues.push({ code: 'instance_mirror_invalid' });
  } else if (!mirrorPresent) {
    issues.push({ code: 'instance_mirror_missing' });
  } else if (!mirror) {
    issues.push({ code: 'instance_mirror_invalid' });
  }

  let checksumMatch: boolean | null = null;
  if (mirror) {
    const selfChecksum = computeInstanceChecksum(mirror.instance_id, Number(mirror.epoch));
    if (mirror.checksum !== selfChecksum) {
      issues.push({ code: 'instance_mirror_invalid', detail: 'mirror checksum mismatch' });
    }
  }
  if (control && mirror) {
    const expected = computeInstanceChecksum(control.instanceId, Number(control.epoch));
    checksumMatch = mirror.checksum === expected;
    if (control.instanceId !== mirror.instance_id || Number(control.epoch) !== Number(mirror.epoch) || !checksumMatch) {
      issues.push({ code: 'instance_diverged' });
    }
  } else if (control && controlValid) {
    checksumMatch = false;
  }

  // 2. 计划库
  const libraryRows = await db.query<LibrarySummaryRow>(
    'SELECT id, account_user_id, epoch, library_seq, purge_watermark FROM plan_libraries ORDER BY id',
  );
  const libraries: SyncHealthLibrary[] = [];
  for (const row of libraryRows.rows) {
    const libraryId = String(row.id);
    const epoch = Number(row.epoch);
    const librarySeq = Number(row.library_seq);

    const stateRows = await db.query<StateSummaryRow>(
      'SELECT epoch, library_seq FROM sync_library_states WHERE library_id = ?',
      [libraryId],
    );
    const state = stateRows.rows[0];
    const opsRows = await db.query<OpSummaryRow>(
      'SELECT COUNT(*) AS count, MAX(library_seq) AS max_seq FROM sync_ops WHERE library_id = ?',
      [libraryId],
    );
    const opCount = Number(opsRows.rows[0]?.count ?? 0);
    const latestOpSeq = opsRows.rows[0]?.max_seq === null || opsRows.rows[0]?.max_seq === undefined ? null : Number(opsRows.rows[0]?.max_seq);
    const snapshotsRows = await db.query<SnapshotSummaryRow>(
      'SELECT COUNT(*) AS count, COALESCE(MAX(purge_watermark), 0) AS purge_watermark FROM sync_snapshots WHERE library_id = ?',
      [libraryId],
    );
    const snapshotCount = Number(snapshotsRows.rows[0]?.count ?? 0);
    const snapshotPurgeWatermark = Number(snapshotsRows.rows[0]?.purge_watermark ?? 0);
    const conflictRows = await db.query<CountRow>(
      "SELECT COUNT(*) AS count FROM sync_conflicts WHERE library_id = ? AND status = 'open'",
      [libraryId],
    );
    const openConflicts = Number(conflictRows.rows[0]?.count ?? 0);

    const pendingBindingRows = await db.query<{ plan_id: string }>(
      "SELECT plan_id FROM plan_library_bindings WHERE library_id = ? AND backfill_status <> 'complete' ORDER BY plan_id",
      [libraryId],
    );
    for (const binding of pendingBindingRows.rows) {
      issues.push({ code: 'backfill_pending', library_id: libraryId, plan_id: String(binding.plan_id) });
    }

    const expiredSessionRows = await db.query<{ id: string }>(
      "SELECT id FROM sync_binding_sessions WHERE library_id = ? AND status IN ('begun', 'previewed') AND expires_at <= ? ORDER BY id",
      [libraryId, now],
    );
    for (const session of expiredSessionRows.rows) {
      issues.push({ code: 'binding_session_expired', library_id: libraryId, binding_session_id: String(session.id) });
    }

    const stagedRows = await db.query<CountRow>(
      'SELECT COUNT(*) AS count FROM sync_binding_staged_blobs s JOIN sync_binding_sessions b ON b.id = s.binding_session_id WHERE b.library_id = ?',
      [libraryId],
    );
    const stagedBlobs = Number(stagedRows.rows[0]?.count ?? 0);
    const staleStagedRows = await db.query<CountRow>(
      `SELECT COUNT(*) AS count FROM sync_binding_staged_blobs s
       JOIN sync_binding_sessions b ON b.id = s.binding_session_id
       WHERE b.library_id = ? AND (b.status NOT IN ('begun', 'previewed') OR b.expires_at <= ?)`,
      [libraryId, now],
    );
    const staleStaged = Number(staleStagedRows.rows[0]?.count ?? 0);
    if (staleStaged > 0) {
      issues.push({ code: 'binding_staging_not_cleaned', library_id: libraryId, detail: String(staleStaged) });
    }

    const statePresent = Boolean(state);
    const stateEpoch = state ? Number(state.epoch) : null;
    const stateLibrarySeq = state ? Number(state.library_seq) : null;
    if (!statePresent && (opCount > 0 || librarySeq > 0)) {
      issues.push({ code: 'library_state_missing', library_id: libraryId });
    }
    if (state && (stateEpoch !== epoch || stateLibrarySeq !== librarySeq)) {
      issues.push({
        code: 'library_state_mismatch',
        library_id: libraryId,
        detail: `state epoch=${String(stateEpoch)} seq=${String(stateLibrarySeq)}; library epoch=${epoch} seq=${librarySeq}`,
      });
    }
    if (latestOpSeq !== null && latestOpSeq > librarySeq) {
      issues.push({ code: 'library_sequence_behind', library_id: libraryId });
    }

    libraries.push({
      library_id: libraryId,
      account_user_id: String(row.account_user_id),
      epoch,
      library_seq: librarySeq,
      state_present: statePresent,
      state_epoch: stateEpoch,
      state_library_seq: stateLibrarySeq,
      op_count: opCount,
      latest_op_seq: latestOpSeq,
      uncompressed_ops: opCount,
      snapshot_count: snapshotCount,
      purge_watermark: Math.max(Number(row.purge_watermark), snapshotPurgeWatermark),
      open_conflicts: openConflicts,
      pending_bindings: pendingBindingRows.rows.length,
      expired_binding_sessions: expiredSessionRows.rows.length,
      staged_blobs: stagedBlobs,
    });
  }

  // 3. Blob 完整性、孤立行与悬空引用
  const blobRows = await db.query<{ sha256: string }>('SELECT sha256 FROM sync_blobs ORDER BY sha256');
  const blobRoot = blobRootForDataDir(config.dataDir);
  let missingBlobs = 0;
  let corruptBlobs = 0;
  for (const row of blobRows.rows) {
    const sha256 = String(row.sha256);
    const verdict = verifyBlob(blobRoot, sha256);
    if (!verdict.exists) {
      missingBlobs += 1;
      issues.push({ code: 'blob_missing', sha256 });
    } else if (!verdict.valid) {
      corruptBlobs += 1;
      issues.push({ code: 'blob_corrupt', sha256 });
    }
  }
  const orphanRows = await db.query<{ sha256: string }>(
    `SELECT b.sha256 FROM sync_blobs b
     WHERE NOT EXISTS (SELECT 1 FROM sync_blob_refs r WHERE r.sha256 = b.sha256)
     ORDER BY b.sha256`,
  );
  for (const row of orphanRows.rows) {
    issues.push({ code: 'blob_orphaned', sha256: String(row.sha256) });
  }
  const danglingRows = await db.query<{ ref_id: string; sha256: string }>(
    `SELECT r.ref_id, r.sha256 FROM sync_blob_refs r
     LEFT JOIN sync_blobs b ON b.sha256 = r.sha256
     WHERE b.sha256 IS NULL
     ORDER BY r.ref_id`,
  );
  for (const row of danglingRows.rows) {
    issues.push({ code: 'blob_ref_dangling', ref_id: String(row.ref_id), sha256: String(row.sha256) });
  }

  return {
    ok: issues.length === 0,
    generated_at: now,
    instance: {
      control_present: controlPresent,
      control_valid: controlValid,
      mirror_present: mirrorPresent,
      mirror_valid: mirror !== null && !mirrorInvalid,
      instance_id: control?.instanceId ?? mirror?.instance_id ?? null,
      epoch: control ? Number(control.epoch) : mirror ? Number(mirror.epoch) : null,
      checksum_match: checksumMatch,
    },
    libraries,
    blobs: {
      total: blobRows.rows.length,
      missing: missingBlobs,
      corrupt: corruptBlobs,
      orphaned: orphanRows.rows.length,
      dangling_refs: danglingRows.rows.length,
    },
    issues,
    summary: {
      library_count: libraries.length,
      issue_count: issues.length,
    },
  };
}

function parseArgs(argv: string[]): { help: boolean } {
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') return { help: true };
    throw new Error(`未知参数：${arg}`);
  }
  return { help: false };
}

async function main(): Promise<void> {
  let options: { help: boolean };
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `${JSON.stringify({ level: 'error', message: 'health.usage', detail, usage: 'health [--help]' })}\n`,
    );
    process.exit(2);
  }
  if (options.help) {
    process.stdout.write('用法: health [--help]\n');
    return;
  }
  const config = loadConfig();
  const db = createDatabase(config.databaseUrl, { max: config.dbPoolMax, ssl: config.dbSsl });
  try {
    const report = await runSyncHealthCheck(db, config);
    process.stdout.write(`${JSON.stringify({ command: 'health', ...report }, null, 2)}\n`);
    if (!report.ok) process.exitCode = 1;
  } finally {
    await db.close();
  }
}

const isDirectRun =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch((error: unknown) => {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${JSON.stringify({ level: 'error', message: 'health.failed', detail })}\n`);
    process.exit(1);
  });
}
