import { withAttachmentFileLock, type AttachmentFileStore } from '@tripatlas/core';
import { sha256Bytes } from '@tripatlas/core/contract';
import type { SqliteDriver, SqliteExecutor } from './driver.js';

const JOURNAL_TABLE = 'attachment_restore_journal';

export interface AttachmentRestoreEntry {
  id: string;
  newStageId: string;
  newSha256: string;
  oldStageId: string | null;
  oldSha256: string | null;
}

export interface PreparedAttachmentRestore {
  restoreId: string;
  entries: AttachmentRestoreEntry[];
  obsoleteIds: string[];
}

interface JournalRow extends Record<string, unknown> {
  restore_id: string;
  state: string;
  payload_json: string;
}

interface ParsedJournalPayload {
  entries: AttachmentRestoreEntry[];
  obsoleteIds: string[];
  clear?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let index = 0; index < a.byteLength; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

function makeRestoreToken(): string {
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function allocateStageId(
  usedIds: Set<string>,
  token: string,
  kind: 'new' | 'old',
  index: number,
): string {
  const base = `__restore_${token}_${kind}_${index}`;
  let candidate = base;
  let suffix = 1;
  while (usedIds.has(candidate)) {
    candidate = `${base}_${suffix}`;
    suffix += 1;
  }
  usedIds.add(candidate);
  return candidate;
}

function parseJournalPayload(raw: string): ParsedJournalPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('附件恢复日志内容损坏');
  }
  if (!isRecord(parsed) || !Array.isArray(parsed['entries']) || !Array.isArray(parsed['obsoleteIds'])) {
    throw new Error('附件恢复日志格式不正确');
  }
  const entries: AttachmentRestoreEntry[] = parsed['entries'].map((rawEntry) => {
    if (!isRecord(rawEntry)) throw new Error('附件恢复日志条目格式不正确');
    const id = rawEntry['id'];
    const newStageId = rawEntry['newStageId'];
    const newSha256 = rawEntry['newSha256'];
    const oldStageId = rawEntry['oldStageId'];
    const oldSha256 = rawEntry['oldSha256'];
    if (!isNonEmptyString(id) || !isNonEmptyString(newStageId) || !isNonEmptyString(newSha256)) {
      throw new Error('附件恢复日志条目格式不正确');
    }
    if (oldStageId === null) {
      if (oldSha256 !== null) throw new Error('附件恢复日志条目格式不正确');
      return { id, newStageId, newSha256, oldStageId: null, oldSha256: null };
    }
    if (!isNonEmptyString(oldStageId) || !isNonEmptyString(oldSha256)) {
      throw new Error('附件恢复日志条目格式不正确');
    }
    return { id, newStageId, newSha256, oldStageId, oldSha256 };
  });
  const obsoleteIds: string[] = parsed['obsoleteIds'].map((value) => {
    if (!isNonEmptyString(value)) throw new Error('附件恢复日志格式不正确');
    return value;
  });
  return { entries, obsoleteIds, clear: parsed['clear'] === true };
}

async function clearJournal(driver: SqliteDriver, restoreId: string): Promise<void> {
  const result = await driver.execute(
    `DELETE FROM ${JOURNAL_TABLE} WHERE id = 1 AND restore_id = ?`,
    [restoreId],
  );
  if (result.changes !== 1) throw new Error('附件恢复日志清理失败');
}

/** 日志尚未完成时保护收尾/回滚依赖的附件，不能把暂存文件当成孤儿。 */
export async function collectAttachmentRestoreIds(executor: SqliteExecutor): Promise<string[]> {
  const [row] = await executor.query<{ payload_json: string }>(
    `SELECT payload_json FROM ${JOURNAL_TABLE} WHERE id = 1`,
  );
  if (!row) return [];
  const { entries, obsoleteIds } = parseJournalPayload(row.payload_json);
  return [...obsoleteIds, ...entries.flatMap(({ id, oldStageId, newStageId }) =>
    oldStageId ? [id, newStageId, oldStageId] : [id, newStageId],
  )];
}

async function deleteStageFiles(
  filesStore: AttachmentFileStore,
  entries: readonly AttachmentRestoreEntry[],
  bestEffort = false,
): Promise<void> {
  const stageIds = new Set<string>();
  for (const entry of entries) {
    stageIds.add(entry.newStageId);
    if (entry.oldStageId) stageIds.add(entry.oldStageId);
  }
  for (const stageId of stageIds) {
    const remove = filesStore.delete(stageId);
    await (bestEffort ? remove.catch(() => undefined) : remove);
  }
}

async function rollbackPreparedRestore(
  driver: SqliteDriver,
  filesStore: AttachmentFileStore,
  restoreId: string,
  entries: readonly AttachmentRestoreEntry[],
): Promise<void> {
  for (const entry of entries) {
    if (entry.oldStageId === null) {
      await filesStore.delete(entry.id);
      continue;
    }
    const previous = await filesStore.get(entry.oldStageId);
    if (!previous) throw new Error(`附件恢复回滚缺少原文件：${entry.id}`);
    if (sha256Bytes(previous) !== entry.oldSha256) throw new Error(`附件恢复回滚内容校验失败：${entry.id}`);
    await filesStore.put(entry.id, previous);
  }
  await clearJournal(driver, restoreId);
  await deleteStageFiles(filesStore, entries, true);
}

async function finalizeCommittedRestore(
  driver: SqliteDriver,
  filesStore: AttachmentFileStore,
  restoreId: string,
  payload: ParsedJournalPayload,
): Promise<void> {
  for (const entry of payload.entries) {
    const current = await filesStore.get(entry.id);
    if (current && sha256Bytes(current) === entry.newSha256) continue;
    const staged = await filesStore.get(entry.newStageId);
    if (!staged) throw new Error(`附件恢复收尾缺少暂存文件：${entry.id}`);
    if (sha256Bytes(staged) !== entry.newSha256) throw new Error(`附件恢复收尾内容校验失败：${entry.id}`);
    await filesStore.put(entry.id, staged);
  }
  for (const id of payload.obsoleteIds) {
    // 若在收尾前有新写入重新使用该 ID，不能删除新附件。
    if (payload.clear) {
      const referenced = await driver.query('SELECT id FROM attachments WHERE id = ? AND deleted_at IS NULL', [id]);
      if (referenced.length > 0) continue;
    }
    await filesStore.delete(id);
  }
  await deleteStageFiles(filesStore, payload.entries);
  await clearJournal(driver, restoreId);
}

export async function recoverAttachmentRestoreLocked(
  driver: SqliteDriver,
  filesStore?: AttachmentFileStore,
): Promise<boolean> {
  const rows = await driver.query<JournalRow>(
    `SELECT restore_id, state, payload_json FROM ${JOURNAL_TABLE} WHERE id = 1`,
  );
  if (rows.length === 0) return false;
  if (!filesStore) throw new Error('当前平台未配置附件文件存储，无法完成未结束的附件恢复');
  const row = rows[0]!;
  const payload = parseJournalPayload(row.payload_json);
  if (row.state === 'prepared') {
    await rollbackPreparedRestore(driver, filesStore, row.restore_id, payload.entries);
    return true;
  }
  if (row.state === 'committed') {
    await finalizeCommittedRestore(driver, filesStore, row.restore_id, payload);
    return true;
  }
  throw new Error(`附件恢复日志状态无效：${row.state}`);
}

export function recoverAttachmentRestore(
  driver: SqliteDriver,
  filesStore?: AttachmentFileStore,
): Promise<boolean> {
  if (!filesStore) return recoverAttachmentRestoreLocked(driver, undefined);
  return withAttachmentFileLock(filesStore, () => recoverAttachmentRestoreLocked(driver, filesStore));
}

export async function beginAttachmentRestore(
  driver: SqliteDriver,
  filesStore: AttachmentFileStore,
  decodedFiles: ReadonlyMap<string, Uint8Array>,
  existingIds: readonly string[],
  now: string,
  clear = false,
): Promise<PreparedAttachmentRestore | null> {
  const token = makeRestoreToken();
  const usedIds = new Set<string>([...existingIds, ...decodedFiles.keys()]);
  const entries: AttachmentRestoreEntry[] = [];
  const writtenStageIds: string[] = [];
  try {
    for (const [id, bytes] of decodedFiles) {
      const oldBytes = await filesStore.get(id);
      if (oldBytes !== null && bytesEqual(oldBytes, bytes)) continue;
      const newStageId = allocateStageId(usedIds, token, 'new', entries.length);
      await filesStore.put(newStageId, bytes);
      writtenStageIds.push(newStageId);
      let oldStageId: string | null = null;
      let oldSha256: string | null = null;
      if (oldBytes !== null) {
        oldStageId = allocateStageId(usedIds, token, 'old', entries.length);
        await filesStore.put(oldStageId, oldBytes);
        writtenStageIds.push(oldStageId);
        oldSha256 = sha256Bytes(oldBytes);
      }
      entries.push({
        id,
        newStageId,
        newSha256: sha256Bytes(bytes),
        oldStageId,
        oldSha256,
      });
    }
    const obsoleteIds = existingIds.filter((id) => !decodedFiles.has(id));
    if (entries.length === 0 && obsoleteIds.length === 0) return null;
    const restoreId = `restore_${token}`;
    const payloadJson = JSON.stringify({ entries, obsoleteIds, ...(clear ? { clear } : {}) });
    await driver.transaction(async (tx) => {
      await tx.execute(
        `INSERT INTO ${JOURNAL_TABLE} (id, restore_id, state, payload_json, updated_at)
         VALUES (1, ?, 'prepared', ?, ?)`,
        [restoreId, payloadJson, now],
      );
    });
    return { restoreId, entries, obsoleteIds };
  } catch (error) {
    for (const stageId of writtenStageIds) {
      await filesStore.delete(stageId).catch(() => undefined);
    }
    throw error;
  }
}

export async function applyPreparedAttachmentRestore(
  filesStore: AttachmentFileStore,
  decodedFiles: ReadonlyMap<string, Uint8Array>,
  entries: readonly AttachmentRestoreEntry[],
): Promise<void> {
  for (const entry of entries) {
    const bytes = decodedFiles.get(entry.id);
    if (!bytes) throw new Error(`恢复附件缺少内容：${entry.id}`);
    await filesStore.put(entry.id, bytes);
  }
}

export async function markAttachmentRestoreCommitted(
  tx: SqliteExecutor,
  restoreId: string,
  now: string,
): Promise<void> {
  const result = await tx.execute(
    `UPDATE ${JOURNAL_TABLE}
        SET state = 'committed', updated_at = ?
      WHERE id = 1 AND restore_id = ? AND state = 'prepared'`,
    [now, restoreId],
  );
  if (result.changes !== 1) throw new Error('附件恢复日志提交标记失败');
}
