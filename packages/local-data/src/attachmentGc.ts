/**
 * 本地附件文件与 blob 缓存引用对账（GC）。
 *
 * 引用根：活跃 `attachments` 行（墓碑不保护文件）、账单 `receipts_json`、冲突候选、待发发件箱、
 * 同步合并基线中的附件寄存器/值。GC 只回收不再被任何引用根指向的文件与 `sync_blob_cache` 行；
 * 活跃附件缺文件只报告，不修改元数据。删除前在同一事务内重新收集引用，避免误删刚新增的活跃引用。
 */
import { withAttachmentFileLock, type AttachmentFileStore } from '@tripatlas/core';

import { collectAttachmentRestoreIds } from './attachmentRestore.js';
import type { SqliteDriver, SqliteExecutor } from './driver.js';

type Row = Record<string, unknown>;

export interface AttachmentReferenceSet {
  readonly attachmentIds: ReadonlySet<string>;
  readonly sha256s: ReadonlySet<string>;
}

export interface AttachmentGcReport {
  readonly protectedAttachmentIds: string[];
  readonly retainedAttachmentIds: string[];
  readonly deletedAttachmentIds: string[];
  readonly missingAttachmentIds: string[];
  readonly removedBlobCacheShas: string[];
  readonly cleanedTempFiles: number;
}

const ATTACHMENT_REGISTER = /^attachment\/([^/]+)(?:\/|$)/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

function normalizeSha256(value: string): string | null {
  const raw = value.startsWith('sha256:') ? value.slice('sha256:'.length) : value;
  const normalized = raw.toLowerCase();
  return SHA256_HEX.test(normalized) ? normalized : null;
}

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string' || value.length === 0) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function collectValueReferences(value: unknown, into: { ids: Set<string>; shas: Set<string> }): void {
  if (Array.isArray(value)) {
    for (const item of value) collectValueReferences(item, into);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'attachmentIds' && Array.isArray(child)) {
      for (const id of child) {
        if (typeof id === 'string' && id.length > 0) into.ids.add(id);
      }
    }
    if (key === 'attachmentId' && typeof child === 'string' && child.length > 0) {
      into.ids.add(child);
    }
    if (key === 'sha256' && typeof child === 'string') {
      const normalized = normalizeSha256(child);
      if (normalized) into.shas.add(normalized);
    }
    if (key === 'register' && typeof child === 'string') {
      const match = ATTACHMENT_REGISTER.exec(child);
      if (match?.[1]) into.ids.add(match[1]);
    }
    collectValueReferences(child, into);
  }
}

function addAttachmentRegisterReferences(
  register: unknown,
  into: { ids: Set<string>; shas: Set<string> },
): void {
  if (typeof register !== 'string') return;
  const match = ATTACHMENT_REGISTER.exec(register);
  if (match?.[1]) into.ids.add(match[1]);
}

/** 收集本地持久数据中仍被引用的附件 ID 与 blob SHA-256。 */
export async function collectAttachmentReferences(executor: SqliteExecutor): Promise<AttachmentReferenceSet> {
  const ids = new Set<string>();
  const shas = new Set<string>();
  const into = { ids, shas };

  for (const id of await collectAttachmentRestoreIds(executor)) ids.add(id);

  const attachments = await executor.query<Row>('SELECT id, sha256 FROM attachments WHERE deleted_at IS NULL');
  for (const row of attachments) {
    if (typeof row['id'] === 'string') ids.add(row['id']);
    if (typeof row['sha256'] === 'string') {
      const normalized = normalizeSha256(row['sha256']);
      if (normalized) shas.add(normalized);
    }
  }

  const expenses = await executor.query<Row>('SELECT receipts_json FROM expenses');
  for (const row of expenses) {
    const parsed = parseJson(row['receipts_json']);
    if (Array.isArray(parsed)) {
      for (const id of parsed) {
        if (typeof id === 'string' && id.length > 0) ids.add(id);
      }
    }
  }

  const conflicts = await executor.query<Row>('SELECT register, candidates_json FROM sync_conflicts');
  for (const row of conflicts) {
    addAttachmentRegisterReferences(row['register'], into);
    collectValueReferences(parseJson(row['candidates_json']), into);
  }

  const outbox = await executor.query<Row>(
    "SELECT envelope_json FROM sync_outbox WHERE state = 'pending'",
  );
  for (const row of outbox) {
    collectValueReferences(parseJson(row['envelope_json']), into);
  }

  const mergeStates: unknown[] = [];
  const mergeRows = await executor.query<Row>('SELECT state_json FROM sync_merge_state WHERE id = 1');
  mergeStates.push(parseJson(mergeRows[0]?.['state_json']));
  const sharedCopies = await executor.query<Row>('SELECT state_json FROM sync_shared_copies');
  for (const row of sharedCopies) mergeStates.push(parseJson(row['state_json']));
  for (const merge of mergeStates) {
    if (merge && typeof merge === 'object' && !Array.isArray(merge)) {
      const plans = (merge as Record<string, unknown>)['plans'];
      if (plans && typeof plans === 'object' && !Array.isArray(plans)) {
        for (const plan of Object.values(plans as Record<string, unknown>)) {
          const registers =
            plan && typeof plan === 'object' && !Array.isArray(plan)
              ? (plan as Record<string, unknown>)['registers']
              : null;
          if (!registers || typeof registers !== 'object' || Array.isArray(registers)) continue;
          for (const [register, candidates] of Object.entries(registers as Record<string, unknown>)) {
            addAttachmentRegisterReferences(register, into);
            collectValueReferences(candidates, into);
          }
        }
      }
    }
  }

  const sharedConflicts = await executor.query<Row>('SELECT register, candidates_json FROM sync_shared_conflicts');
  for (const row of sharedConflicts) {
    addAttachmentRegisterReferences(row['register'], into);
    collectValueReferences(parseJson(row['candidates_json']), into);
  }
  const sharedOutbox = await executor.query<Row>(
    "SELECT envelope_json FROM sync_shared_outbox WHERE state = 'pending'",
  );
  for (const row of sharedOutbox) {
    collectValueReferences(parseJson(row['envelope_json']), into);
  }

  return { attachmentIds: ids, sha256s: shas };
}

export interface AttachmentGcInput {
  readonly driver: SqliteDriver;
  readonly files?: AttachmentFileStore;
}

/**
 * 提交后 GC 与启动对账：清理无引用附件文件、无引用 blob 缓存行与遗留临时文件，
 * 并报告活跃附件缺失文件。可重复执行。
 */
export async function collectAttachmentGarbage(input: AttachmentGcInput): Promise<AttachmentGcReport> {
  const files = input.files;
  const run = async (): Promise<AttachmentGcReport> => {
    const presentSet = new Set(files ? await files.listIds() : []);
    const report = {
      protectedAttachmentIds: [] as string[],
      retainedAttachmentIds: [] as string[],
      deletedAttachmentIds: [] as string[],
      missingAttachmentIds: [] as string[],
      removedBlobCacheShas: [] as string[],
      cleanedTempFiles: 0,
    };
    const filesToDelete: string[] = [];

    await input.driver.transaction(async (tx) => {
      // 删除前在事务内重新收集引用：期间新写入的活跃附件/待发操作不会被误删。
      const refs = await collectAttachmentReferences(tx);
      const protectedIds = new Set(refs.attachmentIds);
      const protectedShas = new Set(refs.sha256s);
      report.protectedAttachmentIds = [...protectedIds].sort();

      const cacheRows = await tx.query<Row>('SELECT sha256, state FROM sync_blob_cache');
      const removableShas: string[] = [];
      for (const row of cacheRows) {
        if (typeof row['sha256'] !== 'string') continue;
        // 下载中的条目可能正被并发写入，留给下次对账处理。
        if (row['state'] === 'downloading') continue;
        const normalized = normalizeSha256(row['sha256']);
        if (!normalized || protectedShas.has(normalized)) continue;
        removableShas.push(row['sha256']);
      }
      for (const sha256 of removableShas) {
        await tx.execute('DELETE FROM sync_blob_cache WHERE sha256 = ?', [sha256]);
      }
      report.removedBlobCacheShas = removableShas.map((sha) => normalizeSha256(sha) ?? sha).sort();

      if (files) {
        for (const id of [...presentSet].sort()) {
          if (protectedIds.has(id)) {
            report.retainedAttachmentIds.push(id);
            continue;
          }
          filesToDelete.push(id);
        }

        const activeRows = await tx.query<Row>('SELECT id FROM attachments WHERE deleted_at IS NULL');
        for (const row of activeRows) {
          if (typeof row['id'] === 'string' && !presentSet.has(row['id'])) {
            report.missingAttachmentIds.push(row['id']);
          }
        }
        report.missingAttachmentIds.sort();
      }
    });

    // 数据库事务提交后再删文件，避免回滚时已误删；仍持有文件锁，与并发新增互斥。
    if (files) {
      for (const id of filesToDelete) {
        await files.delete(id);
        report.deletedAttachmentIds.push(id);
      }
      if (files.cleanupTemp) {
        report.cleanedTempFiles = await files.cleanupTemp();
      }
    }
    return report;
  };

  return files ? withAttachmentFileLock(files, run) : run();
}
