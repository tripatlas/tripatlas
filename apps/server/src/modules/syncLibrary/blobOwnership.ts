/**
 * 全局内容寻址 blob 的本库上传登记与引用校验。
 *
 * `sync_blobs` 只保存全局物理去重后的内容元数据；附件引用只能指向当前计划库在
 * `sync_blob_uploads` 中登记过的 blob。缺失、跨库/跨账号未登记以及元数据不一致
 * 均返回同一个错误，避免调用方探测其他账号/库的 sha256 是否存在。
 */
import type { Database, Row, Tx } from '../../db/driver/types.js';
import { AppError } from '../../lib/errors.js';

type Queryable = Pick<Database, 'query'> | Pick<Tx, 'query'>;

export interface RegisterBlobUploadInput {
  libraryId: string;
  sha256: string;
  byteSize: number;
  mimeType: string;
  userId: string;
  now: string;
}

export interface RegisterBlobUploadResult {
  globalInserted: boolean;
  uploadInserted: boolean;
}

export interface RegisteredBlob {
  sha256: string;
  byte_size: number | string;
  mime_type: string;
  uploaded_by_user_id: string | null;
  created_at: string;
}

/** 统一的附件不可用错误：不区分缺失、未上传、无权引用或元数据不一致。 */
export function blobUnavailableError(): AppError {
  return new AppError(409, 'CONFLICT', { reason: 'blob_unavailable' }, '附件不存在或尚未上传');
}

/**
 * 登记一次本库上传：必要时插入全局 `sync_blobs` 并为首次出现的全局 blob 记账配额，
 * 然后为本库写入上传登记（同库重复上传幂等，保留首次登记）。
 */
export async function registerBlobUpload(
  tx: Tx,
  input: RegisterBlobUploadInput,
): Promise<RegisterBlobUploadResult> {
  const globalInserted = await tx.exec(
    `INSERT INTO sync_blobs (sha256, byte_size, mime_type, storage_path, created_by_user_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (sha256) DO NOTHING`,
    [input.sha256, input.byteSize, input.mimeType, `blob:${input.sha256}`, input.userId, input.now],
  );
  if (globalInserted > 0) {
    await tx.exec(
      `INSERT INTO sync_quota_usage (library_id, storage_bytes, op_count, snapshot_bytes, blob_count, updated_at)
       VALUES (?, ?, 0, 0, 1, ?)
       ON CONFLICT (library_id) DO UPDATE SET
         storage_bytes = sync_quota_usage.storage_bytes + excluded.storage_bytes,
         blob_count = sync_quota_usage.blob_count + 1,
         updated_at = excluded.updated_at`,
      [input.libraryId, input.byteSize, input.now],
    );
  }
  const uploadInserted = await insertUploadRegistration(tx, {
    libraryId: input.libraryId,
    sha256: input.sha256,
    userId: input.userId,
    now: input.now,
  });
  return { globalInserted: globalInserted > 0, uploadInserted };
}

/**
 * 仅写入本库上传登记（不新增全局 blob、不记账配额）。用于所有权转移等已在别处
 * 处理全局行与配额、但目标库必须获得本库上传登记的流程。
 */
export async function insertUploadRegistration(
  tx: Pick<Database, 'query' | 'exec'> | Pick<Tx, 'query' | 'exec'>,
  input: { libraryId: string; sha256: string; userId: string; now: string },
): Promise<boolean> {
  const rows = await tx.query<{ sha256: string }>(
    'SELECT sha256 FROM sync_blobs WHERE sha256 = ? LIMIT 1',
    [input.sha256],
  );
  if (!rows.rows[0]) return false;
  const inserted = await tx.exec(
    `INSERT INTO sync_blob_uploads (library_id, sha256, byte_size, mime_type, uploaded_by_user_id, created_at)
     SELECT ?, sha256, byte_size, mime_type, ?, ?
       FROM sync_blobs
      WHERE sha256 = ?
     ON CONFLICT (library_id, sha256) DO NOTHING`,
    [input.libraryId, input.userId, input.now, input.sha256],
  );
  return inserted > 0;
}

/** 查询本库已登记上传的 blob；未登记或全局缺失都返回 null。 */
export async function findRegisteredBlob(
  tx: Queryable,
  libraryId: string,
  sha256: string,
): Promise<RegisteredBlob | null> {
  const rows = await tx.query<RegisteredBlob & Row>(
    `SELECT b.sha256, b.byte_size, b.mime_type, u.uploaded_by_user_id, u.created_at
       FROM sync_blobs b
       JOIN sync_blob_uploads u ON u.sha256 = b.sha256 AND u.library_id = ?
      WHERE b.sha256 = ?
      LIMIT 1`,
    [libraryId, sha256],
  );
  return rows.rows[0] ?? null;
}

/** 本库是否登记过该 blob 上传。 */
export async function isBlobRegistered(tx: Queryable, libraryId: string, sha256: string): Promise<boolean> {
  const rows = await tx.query<{ found: number }>(
    `SELECT 1 AS found
       FROM sync_blob_uploads u
       JOIN sync_blobs b ON b.sha256 = u.sha256
      WHERE u.library_id = ? AND u.sha256 = ?
      LIMIT 1`,
    [libraryId, sha256],
  );
  return rows.rows.length > 0;
}
