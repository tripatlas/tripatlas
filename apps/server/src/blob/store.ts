/**
 * 内容寻址 blob 存储。
 *
 * 规则：
 * - 内容键为小写 64 位十六进制 SHA-256；路径 `DATA_DIR/blobs/<前2位>/<完整哈希>`；
 * - 写入流程：临时文件（`wx`）→ 写入并 fsync → 校验大小与哈希 → 同目录原子 rename；
 * - 已存在同哈希且大小一致时去重，不覆盖已有内容；损坏的既有文件会被原子替换修复；
 * - 数据库提交是可见性唯一切换点：写 blob 可先发生，失败留下的孤儿由后续 GC 清理。
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import type { Database } from '../db/driver/types.js';

export const BLOB_ROOT_DIRNAME = 'blobs';
export const BLOB_TMP_DIRNAME = 'tmp';

export type BlobStoreErrorCode =
  | 'INVALID_SHA256'
  | 'BLOB_CORRUPT'
  | 'BLOB_TOO_LARGE'
  | 'BLOB_MISSING'
  | 'BLOB_IO_ERROR';

export class BlobStoreError extends Error {
  constructor(
    public readonly code: BlobStoreErrorCode,
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'BlobStoreError';
  }
}

/** 规范化 SHA-256：接受 `sha256:` 前缀（大小写不敏感）并返回 64 位小写十六进制。 */
export function normalizeSha256(value: string): string {
  const trimmed = String(value ?? '').trim();
  const hex = trimmed.toLowerCase().startsWith('sha256:') ? trimmed.slice('sha256:'.length) : trimmed;
  const normalized = hex.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    throw new BlobStoreError('INVALID_SHA256', 'SHA-256 必须是 64 位十六进制', { value });
  }
  return normalized;
}

/** 尝试规范化 SHA-256；无效时返回 null（不抛错）。 */
export function tryNormalizeSha256(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  try {
    return normalizeSha256(value);
  } catch {
    return null;
  }
}

/** 计算字节内容的 SHA-256（小写十六进制）。 */
export function sha256HexOfBytes(bytes: Uint8Array): string {
  return createHash('sha256').update(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)).digest('hex');
}

/** blob 在存储中的绝对路径。 */
export function blobPath(blobRootDir: string, sha256: string): string {
  const hex = normalizeSha256(sha256);
  return join(blobRootDir, hex.slice(0, 2), hex);
}

/** blob 存储根目录（`DATA_DIR/blobs`）。 */
export function blobRootForDataDir(dataDir: string): string {
  return join(dataDir, BLOB_ROOT_DIRNAME);
}

export interface BlobWriteResult {
  sha256: string;
  byteSize: number;
  path: string;
  deduplicated: boolean;
}

export interface WriteBlobOptions {
  expectedSha256?: string | null;
  expectedSize?: number | null;
  maxBytes?: number;
  /** 可注入的临时文件随机后缀（测试用）。 */
  tempSuffix?: string;
}

function writeAllSync(fd: number, bytes: Uint8Array): void {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  while (offset < buffer.length) {
    const written = writeSync(fd, buffer, offset, buffer.length - offset);
    if (written <= 0) throw new BlobStoreError('BLOB_IO_ERROR', '写入临时 blob 文件失败');
    offset += written;
  }
}

function writeTempFile(tempPath: string, bytes: Uint8Array): void {
  mkdirSync(dirname(tempPath), { recursive: true });
  const fd = openSync(tempPath, 'wx');
  try {
    writeAllSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * 写入内容寻址 blob：校验大小与哈希 → 临时文件 fsync → 原子 rename。
 * 目标已存在且大小一致视为去重；已存在但大小/哈希不一致时原子替换修复。
 */
export function writeBlobBytes(
  blobRootDir: string,
  bytes: Uint8Array,
  options: WriteBlobOptions = {},
): BlobWriteResult {
  if (!(bytes instanceof Uint8Array)) {
    throw new BlobStoreError('BLOB_IO_ERROR', 'blob 内容必须是 Uint8Array');
  }
  const byteSize = bytes.byteLength;
  if (options.maxBytes !== undefined && byteSize > options.maxBytes) {
    throw new BlobStoreError('BLOB_TOO_LARGE', 'blob 超过大小上限', { byteSize, maxBytes: options.maxBytes });
  }
  const sha256 = sha256HexOfBytes(bytes);
  if (options.expectedSize !== undefined && options.expectedSize !== null && options.expectedSize !== byteSize) {
    throw new BlobStoreError('BLOB_CORRUPT', 'blob 大小与预期不一致', {
      expectedSize: options.expectedSize,
      actualSize: byteSize,
    });
  }
  if (options.expectedSha256 !== undefined && options.expectedSha256 !== null) {
    const expected = normalizeSha256(options.expectedSha256);
    if (expected !== sha256) {
      throw new BlobStoreError('BLOB_CORRUPT', 'blob 内容 SHA-256 与预期不一致', {
        expectedSha256: expected,
        actualSha256: sha256,
      });
    }
  }

  const target = blobPath(blobRootDir, sha256);
  if (existsSync(target)) {
    try {
      const existing = statSync(target);
      if (existing.isFile() && existing.size === byteSize) {
        const existingBytes = readFileSync(target);
        if (sha256HexOfBytes(new Uint8Array(existingBytes)) === sha256) {
          return { sha256, byteSize, path: target, deduplicated: true };
        }
      }
      // 既有文件损坏（大小或哈希不符）→ 落到临时文件流程原子替换修复。
    } catch {
      // 落到临时文件流程尝试原子修复。
    }
  }

  const suffix = options.tempSuffix ?? randomBytes(8).toString('hex');
  const tempPath = join(blobRootDir, BLOB_TMP_DIRNAME, `${sha256}.${process.pid}.${Date.now()}.${suffix}.tmp`);
  try {
    writeTempFile(tempPath, bytes);
    mkdirSync(dirname(target), { recursive: true });
    renameSync(tempPath, target);
  } catch (error) {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // 清理失败不覆盖原始错误。
    }
    if (error instanceof BlobStoreError) throw error;
    throw new BlobStoreError('BLOB_IO_ERROR', `写入 blob 失败：${error instanceof Error ? error.message : String(error)}`);
  }
  return { sha256, byteSize, path: target, deduplicated: false };
}

/** 从本地文件读取并写入内容寻址 blob（不修改源文件）。 */
export function writeBlobFromFile(
  blobRootDir: string,
  sourcePath: string,
  options: WriteBlobOptions = {},
): BlobWriteResult {
  let bytes: Buffer;
  try {
    bytes = readFileSync(sourcePath);
  } catch (error) {
    throw new BlobStoreError('BLOB_MISSING', `源文件不存在或不可读：${sourcePath}`, {
      cause: error instanceof Error ? error.message : String(error),
    });
  }
  return writeBlobBytes(blobRootDir, new Uint8Array(bytes), {
    ...options,
    expectedSize: options.expectedSize ?? bytes.byteLength,
  });
}

/** 读取 blob 内容（不校验哈希；需要完整校验用 verifyBlob）。 */
export function readBlobBytes(blobRootDir: string, sha256: string): Uint8Array {
  const path = blobPath(blobRootDir, sha256);
  try {
    return new Uint8Array(readFileSync(path));
  } catch (error) {
    throw new BlobStoreError('BLOB_MISSING', `blob 不存在：${sha256}`, {
      path,
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

export interface BlobVerification {
  sha256: string;
  path: string;
  exists: boolean;
  valid: boolean;
  byteSize: number | null;
  actualSha256: string | null;
}

/** 校验内容寻址 blob 是否存在、大小与哈希是否匹配。 */
export function verifyBlob(blobRootDir: string, sha256: string): BlobVerification {
  const normalized = normalizeSha256(sha256);
  const path = blobPath(blobRootDir, normalized);
  if (!existsSync(path)) {
    return { sha256: normalized, path, exists: false, valid: false, byteSize: null, actualSha256: null };
  }
  try {
    const bytes = readFileSync(path);
    const actualSha256 = sha256HexOfBytes(new Uint8Array(bytes));
    return {
      sha256: normalized,
      path,
      exists: true,
      valid: actualSha256 === normalized,
      byteSize: bytes.byteLength,
      actualSha256,
    };
  } catch {
    return { sha256: normalized, path, exists: true, valid: false, byteSize: null, actualSha256: null };
  }
}

/** 统计同一内容寻址 blob 在票据与同步附件引用表中的引用数。 */
export interface BlobReferenceCounts {
  receipts: number;
  syncRefs: number;
  syncBlobRows: number;
}

export interface BlobReferenceOptions {
  /** 额外按字面量匹配的票据 storage_path（上传失败清理传入候选路径）。 */
  receiptStoragePath?: string;
  /** 只统计未墓碑票据（删除票据后回收时使用）。 */
  activeReceiptsOnly?: boolean;
}

/** 统计票据、同步附件引用与 sync_blobs 元数据行，调用方决定是否视为仍被引用。 */
export async function countBlobReferences(
  db: Pick<Database, 'query'>,
  sha256: string,
  options: BlobReferenceOptions = {},
): Promise<BlobReferenceCounts> {
  const normalized = normalizeSha256(sha256);
  const activeFilter = options.activeReceiptsOnly ? 'deleted_at IS NULL AND ' : '';
  const receiptPath = options.receiptStoragePath ?? `blob:${normalized}`;
  const receiptRows = await db.query<{ total: number | string }>(
    `SELECT COUNT(*) AS total FROM receipts
      WHERE ${activeFilter}(sha256 = ? OR storage_path = ? OR storage_path LIKE ? OR storage_path LIKE ?)`,
    [normalized, receiptPath, `%/${normalized}`, `%\\${normalized}`],
  );
  const syncRefRows = await db.query<{ total: number | string }>(
    'SELECT COUNT(*) AS total FROM sync_blob_refs WHERE sha256 = ?',
    [normalized],
  );
  const syncBlobRows = await db.query<{ total: number | string }>(
    'SELECT COUNT(*) AS total FROM sync_blobs WHERE sha256 = ?',
    [normalized],
  );
  return {
    receipts: Number(receiptRows.rows[0]?.total ?? 0),
    syncRefs: Number(syncRefRows.rows[0]?.total ?? 0),
    syncBlobRows: Number(syncBlobRows.rows[0]?.total ?? 0),
  };
}

/** 依据引用计数判断 blob 是否仍被使用；includeSyncBlobRow 时把未删除的元数据行也保守视为占用。 */
export function hasBlobReferences(counts: BlobReferenceCounts, includeSyncBlobRow = false): boolean {
  return counts.receipts > 0 || counts.syncRefs > 0 || (includeSyncBlobRow && counts.syncBlobRows > 0);
}

/** 删除 blob 文件；不存在或删除失败返回 false（失败不抛出）。 */
export async function removeBlobFile(blobRootDir: string, sha256: string): Promise<boolean> {
  try {
    const target = blobPath(blobRootDir, sha256);
    if (!existsSync(target)) return false;
    rmSync(target, { force: true });
    return true;
  } catch {
    return false;
  }
}

export interface BlobGcOptions {
  /** 已知候选 sha（计划清除前收集的引用与票据哈希）；缺省也会扫描孤儿 sync_blobs 行。 */
  candidateShas?: readonly string[];
  /** 回收 sync_blobs 行时可归属扣减配额的库 id。 */
  quotaLibraryId?: string | null;
}

/**
 * 回收没有任何票据或同步附件引用的 blob 行与磁盘文件。
 * 票据仍引用同一内容时不删除 sync_blobs 行与共享文件；同步附件仍引用时同样保留。
 */
export async function gcUnreferencedBlobs(
  db: Database,
  blobRootDir: string,
  options: BlobGcOptions = {},
): Promise<string[]> {
  const candidates = new Set<string>();
  for (const raw of options.candidateShas ?? []) {
    const sha = tryNormalizeSha256(raw);
    if (sha) candidates.add(sha);
  }

  // 同步附件删除或未绑定上传留下、同时也没有票据引用的 sync_blobs 孤儿行。
  const orphanRows = await db.query<{ sha256: string }>(
    `SELECT b.sha256 FROM sync_blobs b
      WHERE NOT EXISTS (SELECT 1 FROM sync_blob_refs r WHERE r.sha256 = b.sha256)
        AND NOT EXISTS (
          SELECT 1 FROM receipts rc
           WHERE rc.sha256 = b.sha256 OR rc.storage_path = 'blob:' || b.sha256
        )
      ORDER BY b.sha256`,
  );
  for (const row of orphanRows.rows) {
    const sha = tryNormalizeSha256(String(row.sha256));
    if (sha) candidates.add(sha);
  }

  const released: string[] = [];
  for (const sha256 of candidates) {
    const refs = await countBlobReferences(db, sha256);
    if (refs.receipts > 0 || refs.syncRefs > 0) continue;

    const blobRow = await db.query<{ byte_size: number | string }>(
      'SELECT byte_size FROM sync_blobs WHERE sha256 = ?',
      [sha256],
    );
    const hadBlobRow = blobRow.rows.length > 0;
    if (hadBlobRow) {
      const byteSize = Number(blobRow.rows[0]?.byte_size ?? 0);
      await db.transaction(async (tx) => {
        await tx.exec('DELETE FROM sync_blob_uploads WHERE sha256 = ?', [sha256]);
        await tx.exec('DELETE FROM sync_blobs WHERE sha256 = ?', [sha256]);
        if (options.quotaLibraryId) {
          await tx.exec(
            `UPDATE sync_quota_usage
             SET storage_bytes = CASE WHEN storage_bytes > ? THEN storage_bytes - ? ELSE 0 END,
                 blob_count = CASE WHEN blob_count > 0 THEN blob_count - 1 ELSE 0 END,
                 updated_at = ?
             WHERE library_id = ?`,
            [byteSize, byteSize, new Date().toISOString(), options.quotaLibraryId],
          );
        }
      });
    }
    const removedFile = await removeBlobFile(blobRootDir, sha256);
    if (hadBlobRow || removedFile) released.push(sha256);
  }
  return released;
}
