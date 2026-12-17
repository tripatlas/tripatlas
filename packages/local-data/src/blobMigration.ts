/**
 * 本地旧附件哈希回填（TODO 4.5）。
 *
 * - 只读旧文件内容（`AttachmentFileStore.get`），计算 SHA-256 后写回 `attachments.sha256`；
 * - 不原地覆盖旧文件；可选通过注入的 `blobWriter` 写入内容寻址 blob 副本；
 * - 按 `id ASC` 分批、逐行提交更新，可带 `afterId` 游标续跑；缺失或大小不符的文件只报告不修改，
 *   下次重跑仍会被检查。
 */
import { sha256Bytes } from '@tripatlas/core/contract';
import type { AttachmentFileStore } from '@tripatlas/core';

import type { SqliteDriver } from './driver.js';

export interface LegacyBlobWriter {
  /** 写入内容寻址 blob 副本（内容哈希为键）；不需要修改源文件。 */
  write(sha256: string, bytes: Uint8Array): Promise<void>;
}

export interface LegacyAttachmentIssue {
  attachmentId: string;
  fileName: string;
  code: 'FILE_MISSING' | 'SIZE_MISMATCH';
  message: string;
  expectedSize: number;
  actualSize: number | null;
}

export interface LegacyAttachmentHashScanResult {
  scanned: number;
  hashed: number;
  missing: number;
  corrupted: number;
  issues: LegacyAttachmentIssue[];
  /** 全库尚未回填 SQL 哈希的活跃附件数量（不因扫描游标减少而失真）。 */
  remaining: number;
  /** 本批最后处理的行 id；无更多行时为 null。 */
  nextAfterId: string | null;
  hasMore: boolean;
}

interface PendingAttachmentRow extends Record<string, unknown> {
  id: string;
  file_name: string;
  byte_size: number;
}

export async function scanLegacyAttachmentHashes(input: {
  driver: SqliteDriver;
  filesStore: AttachmentFileStore;
  blobWriter?: LegacyBlobWriter;
  limit?: number;
  afterId?: string | null;
}): Promise<LegacyAttachmentHashScanResult> {
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error('limit 必须是正整数');
  const afterId = input.afterId ?? '';
  const rows = await input.driver.query<PendingAttachmentRow>(
    `SELECT id, file_name, byte_size
       FROM attachments
      WHERE sha256 IS NULL AND deleted_at IS NULL AND id > ?
      ORDER BY id ASC
      LIMIT ?`,
    [afterId, limit],
  );

  let hashed = 0;
  let missing = 0;
  let corrupted = 0;
  const issues: LegacyAttachmentIssue[] = [];
  let nextAfterId: string | null = null;

  for (const row of rows) {
    nextAfterId = row.id;
    const expectedSize = Number(row.byte_size);
    let bytes: Uint8Array | null;
    try {
      bytes = await input.filesStore.get(row.id);
    } catch {
      bytes = null;
    }
    if (!bytes) {
      missing += 1;
      issues.push({
        attachmentId: row.id,
        fileName: row.file_name,
        code: 'FILE_MISSING',
        message: '旧附件文件缺失，无法计算哈希',
        expectedSize,
        actualSize: null,
      });
      continue;
    }
    if (bytes.byteLength !== expectedSize) {
      corrupted += 1;
      issues.push({
        attachmentId: row.id,
        fileName: row.file_name,
        code: 'SIZE_MISMATCH',
        message: '旧附件文件大小与元数据不一致，未写入哈希',
        expectedSize,
        actualSize: bytes.byteLength,
      });
      continue;
    }
    const hash = sha256Bytes(bytes);
    if (input.blobWriter) {
      // 先写内容寻址副本（原子写入），再提交数据库哈希；崩溃重跑幂等。
      await input.blobWriter.write(hash, bytes);
    }
    await input.driver.transaction(async (tx) => {
      await tx.execute(
        'UPDATE attachments SET sha256 = ? WHERE id = ? AND sha256 IS NULL AND deleted_at IS NULL',
        [hash, row.id],
      );
    });
    hashed += 1;
  }

  const remainingRows = await input.driver.query<{ total: number }>(
    'SELECT COUNT(*) AS total FROM attachments WHERE sha256 IS NULL AND deleted_at IS NULL',
  );
  const remaining = Number(remainingRows[0]?.total ?? 0);
  return {
    scanned: rows.length,
    hashed,
    missing,
    corrupted,
    issues,
    remaining,
    nextAfterId,
    hasMore: rows.length === limit,
  };
}
