/**
 * 首次绑定期间的 blob 暂存与发布辅助。
 *
 * 暂存文件写入 `dataDir/sync-binding-staging/<bindingSessionId>/`，只记录在
 * `sync_binding_staged_blobs` 中，确认绑定前对下载接口不可见；确认时校验基线操作
 * 引用的附件哈希，复制到内容寻址 blob 仓库并在单事务中登记元数据与引用。
 */

import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import type { SyncOp } from '@tripatlas/sync';

import type { Config } from '../../config.js';
import { blobRootForDataDir, normalizeSha256, readBlobBytes, writeBlobBytes } from '../../blob/store.js';
import type { Database, Row, Tx } from '../../db/driver/types.js';
import { nowIso } from '../../lib/ids.js';
import type { PlanProjection } from '@tripatlas/sync';

export const BINDING_STAGING_ROOT_DIRNAME = 'sync-binding-staging';

export interface PublishedBindingBlob {
  sha256: string;
  byteSize: number;
  mimeType: string;
}

interface StagedBlobRow extends Row {
  sha256: string;
  byte_size: number;
  mime_type: string;
  storage_path: string;
}

export function bindingStagingDir(dataDir: string, sessionId: string): string {
  return join(dataDir, BINDING_STAGING_ROOT_DIRNAME, sessionId);
}

export function cleanupBindingStagingDir(dataDir: string, sessionId: string): void {
  try {
    rmSync(bindingStagingDir(dataDir, sessionId), { recursive: true, force: true });
  } catch {
    // 清理失败不阻塞主流程；健康检查会报告遗留暂存。
  }
}

function decodeSegment(segment: string): string {
  return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}

/** 从基线操作提取附件 meta 引用的 sha256（已归一化为裸 64 位十六进制）。 */
export function extractBaselineAttachmentHashes(ops: readonly SyncOp[]): string[] {
  const hashes = new Set<string>();
  for (const op of ops) {
    for (const write of op.writes ?? []) {
      const segments = write.register.split('/').map(decodeSegment);
      if (segments.length !== 3 || segments[0] !== 'attachment' || segments[2] !== 'meta') continue;
      const value = write.value;
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const raw = (value as Record<string, unknown>)['sha256'];
      if (typeof raw !== 'string') continue;
      try {
        hashes.add(normalizeSha256(raw));
      } catch {
        // 内核寄存器校验已拒绝非法值；这里防御性跳过。
      }
    }
  }
  return [...hashes].sort();
}

export interface PublishStagedBlobsResult {
  published: PublishedBindingBlob[];
  missing: string[];
}

/**
 * 把暂存区里被基线操作引用的附件复制到内容寻址仓库。
 * 缺失、尺寸或哈希不一致的哈希会进入 `missing`，由调用方回滚确认流程。
 */
export async function publishBindingStagedBlobs(input: {
  db: Database;
  config: Config;
  sessionId: string;
  baselineOps: readonly SyncOp[];
}): Promise<PublishStagedBlobsResult> {
  const { db, config, sessionId, baselineOps } = input;
  const required = extractBaselineAttachmentHashes(baselineOps);
  const missing: string[] = [];
  const verified: Array<{ row: StagedBlobRow; bytes: Uint8Array }> = [];

  for (const sha256 of required) {
    const globalRows = await db.query<{ sha256: string }>('SELECT sha256 FROM sync_blobs WHERE sha256 = ?', [sha256]);
    if (globalRows.rows.length > 0) continue;
    const stagedRows = await db.query<StagedBlobRow>(
      'SELECT sha256, byte_size, mime_type, storage_path FROM sync_binding_staged_blobs WHERE binding_session_id = ? AND sha256 = ?',
      [sessionId, sha256],
    );
    const row = stagedRows.rows[0];
    if (!row) {
      missing.push(sha256);
      continue;
    }
    let bytes: Uint8Array;
    try {
      bytes = readBlobBytes(bindingStagingDir(config.dataDir, sessionId), sha256);
    } catch {
      // 回退：部分测试或旧记录可能保存了绝对/相对路径。
      try {
        bytes = new Uint8Array(readFileSync(row.storage_path));
      } catch {
        missing.push(sha256);
        continue;
      }
    }
    if (bytes.byteLength !== Number(row.byte_size)) {
      missing.push(sha256);
      continue;
    }
    verified.push({ row, bytes });
  }

  if (missing.length > 0) return { published: [], missing };

  const published: PublishedBindingBlob[] = [];
  for (const { row, bytes } of verified) {
    try {
      writeBlobBytes(blobRootForDataDir(config.dataDir), bytes, {
        expectedSha256: row.sha256,
        expectedSize: Number(row.byte_size),
        maxBytes: config.maxUploadBytes,
      });
      published.push({ sha256: row.sha256, byteSize: Number(row.byte_size), mimeType: row.mime_type });
    } catch {
      missing.push(row.sha256);
    }
  }
  if (missing.length > 0) return { published: [], missing };
  return { published, missing: [] };
}

/** 在确认事务内登记已发布 blob 的全局元数据并占用配额。 */
export async function recordPublishedBindingBlobs(
  tx: Tx,
  input: { libraryId: string; userId: string; blobs: readonly PublishedBindingBlob[]; now: string },
): Promise<void> {
  for (const blob of input.blobs) {
    const inserted = await tx.exec(
      `INSERT INTO sync_blobs (sha256, byte_size, mime_type, storage_path, created_by_user_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (sha256) DO NOTHING`,
      [blob.sha256, blob.byteSize, blob.mimeType, `blob:${blob.sha256}`, input.userId, input.now],
    );
    if (inserted > 0) {
      await tx.exec(
        `INSERT INTO sync_quota_usage (library_id, storage_bytes, op_count, snapshot_bytes, blob_count, updated_at)
         VALUES (?, ?, 0, 0, 1, ?)
         ON CONFLICT (library_id) DO UPDATE SET
           storage_bytes = sync_quota_usage.storage_bytes + excluded.storage_bytes,
           blob_count = sync_quota_usage.blob_count + 1,
           updated_at = excluded.updated_at`,
        [input.libraryId, blob.byteSize, input.now],
      );
    }
  }
}

/** 在确认事务内为投影中引用的附件登记下载引用。 */
export async function registerProjectionBlobRefs(
  tx: Tx,
  input: { libraryId: string; planId: string; projection: PlanProjection; now: string },
): Promise<void> {
  const attachmentOwner = new Map<string, string | null>();
  const attachments = new Map<string, string>();
  for (const [register, projected] of Object.entries(input.projection.registers)) {
    const segments = register.split('/').map(decodeSegment);
    if (segments.length !== 3 || projected.status !== 'resolved') continue;
    if (segments[0] === 'expense' && segments[2] === 'revision') {
      const revision = projected.value;
      if (!revision || typeof revision !== 'object' || Array.isArray(revision)) continue;
      const ids = (revision as Record<string, unknown>)['attachmentIds'];
      if (!Array.isArray(ids)) continue;
      for (const id of ids) {
        if (typeof id === 'string' && !attachmentOwner.has(id)) attachmentOwner.set(id, segments[1] ?? null);
      }
    } else if (segments[0] === 'attachment' && segments[2] === 'meta') {
      const meta = projected.value;
      if (!meta || typeof meta !== 'object' || Array.isArray(meta)) continue;
      const raw = (meta as Record<string, unknown>)['sha256'];
      if (typeof raw !== 'string') continue;
      try {
        attachments.set(segments[1] ?? '', normalizeSha256(raw));
      } catch {
        // 跳过非法元数据。
      }
    }
  }
  for (const [attachmentId, sha256] of attachments) {
    const expenseId = attachmentOwner.get(attachmentId) ?? null;
    await tx.exec(
      `INSERT INTO sync_blob_refs (ref_id, sha256, library_id, plan_id, attachment_id, expense_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (ref_id) DO NOTHING`,
      [`${input.planId}:${attachmentId}:${sha256}`, sha256, input.libraryId, input.planId, attachmentId, expenseId, input.now],
    );
  }
}

/** 惰性清理已过期的绑定会话暂存数据与文件。 */
export async function cleanupExpiredBindingStaging(db: Database, config: Config, now = nowIso()): Promise<number> {
  const expired = await db.query<{ id: string }>(
    `SELECT id FROM sync_binding_sessions
     WHERE status IN ('begun', 'previewed') AND expires_at <= ?`,
    [now],
  );
  for (const row of expired.rows) {
    await db.transaction(async (tx) => {
      await tx.exec('DELETE FROM sync_binding_staged_blobs WHERE binding_session_id = ?', [row.id]);
      await tx.exec(
        `UPDATE sync_binding_sessions SET status = 'expired'
         WHERE id = ? AND status IN ('begun', 'previewed')`,
        [row.id],
      );
    });
    cleanupBindingStagingDir(config.dataDir, row.id);
  }
  return expired.rows.length;
}
