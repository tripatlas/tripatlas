/**
 * 上传暂存与配额预留（TODO 4.5）。
 *
 * 每次上传在 `DATA_DIR/blob-staging/` 创建一条暂存会话（JSON 元数据 + `.data` 暂存内容）：
 * - 绑定账号计划库 `libraryId`、`planId`、上传者 `uploaderUserId`；
 * - 记录 `fileName` / `mimeType` / 字节数 / 可选预期 SHA-256；
 * - 记录过期时间并**预留配额**（`quotaBytes` 限制所有未过期 staged 会话的预留之和）；
 * - 提交时校验大小与哈希，写入内容寻址 blob 并标记 `committed`（可幂等重放）；
 * - 取消 / 过期会释放预留并清理暂存内容；数据库提交是可见性唯一切换点。
 */
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import {
  normalizeSha256,
  sha256HexOfBytes,
  writeBlobBytes,
  type BlobWriteResult,
} from './store.js';

export const BLOB_STAGING_DIRNAME = 'blob-staging';
export const DEFAULT_STAGING_TTL_MS = 24 * 60 * 60 * 1000;

export type UploadStagingState = 'staged' | 'committed' | 'aborted' | 'expired';

export type StagingErrorCode =
  | 'STAGING_NOT_FOUND'
  | 'STAGING_INVALID'
  | 'STAGING_EXPIRED'
  | 'STAGING_STATE_INVALID'
  | 'STAGING_SIZE_MISMATCH'
  | 'STAGING_HASH_MISMATCH'
  | 'STAGING_DATA_MISSING'
  | 'QUOTA_EXCEEDED';

export class StagingError extends Error {
  constructor(
    public readonly code: StagingErrorCode,
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'StagingError';
  }
}

export interface UploadStagingRecord {
  formatVersion: 1;
  stagingId: string;
  state: UploadStagingState;
  libraryId: string;
  planId: string;
  uploaderUserId: string;
  fileName: string;
  mimeType: string;
  byteSize: number;
  sha256: string | null;
  reservationBytes: number;
  createdAt: string;
  expiresAt: string;
  committedAt: string | null;
  blobPath: string | null;
}

export interface UploadStagingEnv {
  /** 暂存目录（通常为 `DATA_DIR/blob-staging`）。 */
  rootDir: string;
  /** 可选配额上限（所有未过期 staged 会话预留字节数之和）。 */
  quotaBytes?: number;
  /** 默认过期时长（毫秒）。 */
  ttlMs?: number;
  now?: () => number;
}

export interface CreateUploadStagingInput {
  libraryId: string;
  planId: string;
  uploaderUserId: string;
  fileName: string;
  mimeType: string;
  byteSize: number;
  sha256?: string | null;
  ttlMs?: number;
}

function nowMs(env: UploadStagingEnv): number {
  return env.now ? env.now() : Date.now();
}

function recordPath(env: UploadStagingEnv, stagingId: string): string {
  assertStagingId(stagingId);
  return join(env.rootDir, `${stagingId}.json`);
}

function dataPath(env: UploadStagingEnv, stagingId: string): string {
  assertStagingId(stagingId);
  return join(env.rootDir, `${stagingId}.data`);
}

function assertStagingId(stagingId: string): void {
  if (!/^stg_[A-Za-z0-9_-]{8,64}$/.test(stagingId)) {
    throw new StagingError('STAGING_INVALID', '暂存会话 ID 格式不正确', { stagingId });
  }
}

function writeFileAtomic(path: string, bytes: Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
  const fd = openSync(temp, 'wx');
  try {
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 0;
    while (offset < buffer.length) {
      const written = writeSync(fd, buffer, offset, buffer.length - offset);
      if (written <= 0) throw new Error('写入暂存文件失败');
      offset += written;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
}

function writeRecord(env: UploadStagingEnv, record: UploadStagingRecord): void {
  mkdirSync(env.rootDir, { recursive: true });
  writeFileAtomic(recordPath(env, record.stagingId), new TextEncoder().encode(JSON.stringify(record)));
}

function readRecord(env: UploadStagingEnv, stagingId: string): UploadStagingRecord {
  const path = recordPath(env, stagingId);
  if (!existsSync(path)) {
    throw new StagingError('STAGING_NOT_FOUND', '上传暂存会话不存在', { stagingId });
  }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as UploadStagingRecord;
    if (!parsed || parsed.formatVersion !== 1 || parsed.stagingId !== stagingId) {
      throw new Error('invalid record');
    }
    return parsed;
  } catch (error) {
    throw new StagingError('STAGING_INVALID', '上传暂存会话元数据损坏', {
      stagingId,
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

function isExpired(record: UploadStagingRecord, env: UploadStagingEnv): boolean {
  return record.state === 'staged' && Date.parse(record.expiresAt) <= nowMs(env);
}

function removeDataQuietly(env: UploadStagingEnv, stagingId: string): void {
  try {
    rmSync(dataPath(env, stagingId), { force: true });
  } catch {
    // 清理失败不阻断流程。
  }
}

/** 清理所有已过期的 staged 会话（标记 expired、删除暂存内容、释放配额）。 */
export function reapExpiredStaging(env: UploadStagingEnv): number {
  if (!existsSync(env.rootDir)) return 0;
  let reaped = 0;
  for (const name of readdirSync(env.rootDir)) {
    if (!name.endsWith('.json')) continue;
    const stagingId = name.slice(0, -'.json'.length);
    let record: UploadStagingRecord;
    try {
      record = readRecord(env, stagingId);
    } catch {
      continue;
    }
    if (!isExpired(record, env)) continue;
    record.state = 'expired';
    removeDataQuietly(env, stagingId);
    writeRecord(env, record);
    reaped += 1;
  }
  return reaped;
}

/** 统计当前未过期 staged 会话的预留字节总数。 */
export function currentStagingReservationBytes(env: UploadStagingEnv): number {
  reapExpiredStaging(env);
  if (!existsSync(env.rootDir)) return 0;
  let total = 0;
  for (const name of readdirSync(env.rootDir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const record = readRecord(env, name.slice(0, -'.json'.length));
      if (record.state === 'staged' && !isExpired(record, env)) total += record.reservationBytes;
    } catch {
      // 忽略损坏记录。
    }
  }
  return total;
}

/** 创建上传暂存会话：绑定账号库 / 计划 / 上传者 / 过期时间并预留配额。 */
export function createUploadStagingSession(
  env: UploadStagingEnv,
  input: CreateUploadStagingInput,
): UploadStagingRecord {
  for (const [key, value] of [
    ['libraryId', input.libraryId],
    ['planId', input.planId],
    ['uploaderUserId', input.uploaderUserId],
    ['fileName', input.fileName],
  ] as const) {
    if (typeof value !== 'string' || value.trim() === '') {
      throw new StagingError('STAGING_INVALID', `上传暂存缺少必填字段：${key}`, { field: key });
    }
  }
  if (!Number.isSafeInteger(input.byteSize) || input.byteSize < 0) {
    throw new StagingError('STAGING_INVALID', '上传暂存字节数必须是非负安全整数', { byteSize: input.byteSize });
  }
  const sha256 = input.sha256 === undefined || input.sha256 === null || input.sha256 === ''
    ? null
    : normalizeSha256(input.sha256);
  reapExpiredStaging(env);
  if (env.quotaBytes !== undefined) {
    const reserved = currentStagingReservationBytes(env);
    if (reserved + input.byteSize > env.quotaBytes) {
      throw new StagingError('QUOTA_EXCEEDED', '上传暂存配额不足', {
        quotaBytes: env.quotaBytes,
        reservedBytes: reserved,
        requestedBytes: input.byteSize,
      });
    }
  }
  const at = nowMs(env);
  const ttl = input.ttlMs ?? env.ttlMs ?? DEFAULT_STAGING_TTL_MS;
  const stagingId = `stg_${randomBytes(16).toString('hex')}`;
  const record: UploadStagingRecord = {
    formatVersion: 1,
    stagingId,
    state: 'staged',
    libraryId: input.libraryId,
    planId: input.planId,
    uploaderUserId: input.uploaderUserId,
    fileName: input.fileName,
    mimeType: input.mimeType,
    byteSize: input.byteSize,
    sha256,
    reservationBytes: input.byteSize,
    createdAt: new Date(at).toISOString(),
    expiresAt: new Date(at + ttl).toISOString(),
    committedAt: null,
    blobPath: null,
  };
  writeRecord(env, record);
  return record;
}

/** 写入暂存内容并校验大小与（可选的）预期 SHA-256；不进入正式 blob 存储。 */
export function stageUploadBytes(
  env: UploadStagingEnv,
  stagingId: string,
  bytes: Uint8Array,
): UploadStagingRecord {
  const record = readRecord(env, stagingId);
  if (record.state !== 'staged') {
    throw new StagingError('STAGING_STATE_INVALID', '暂存会话不处于 staging 状态', {
      stagingId,
      state: record.state,
    });
  }
  if (isExpired(record, env)) {
    record.state = 'expired';
    removeDataQuietly(env, stagingId);
    writeRecord(env, record);
    throw new StagingError('STAGING_EXPIRED', '上传暂存会话已过期', { stagingId });
  }
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== record.byteSize) {
    throw new StagingError('STAGING_SIZE_MISMATCH', '上传内容大小与暂存会话不一致', {
      stagingId,
      expected: record.byteSize,
      actual: bytes instanceof Uint8Array ? bytes.byteLength : null,
    });
  }
  const actualHash = sha256HexOfBytes(bytes);
  if (record.sha256 && record.sha256 !== actualHash) {
    throw new StagingError('STAGING_HASH_MISMATCH', '上传内容 SHA-256 与暂存会话不一致', {
      stagingId,
      expected: record.sha256,
      actual: actualHash,
    });
  }
  record.sha256 = actualHash;
  writeFileAtomic(dataPath(env, stagingId), bytes);
  writeRecord(env, record);
  return record;
}

/**
 * 提交上传暂存：校验暂存内容 → 原子写入内容寻址 blob → 标记 committed 并释放预留。
 * 幂等：已提交的会话再次提交返回同一 blob 结果。
 */
export function commitUploadStaging(
  env: UploadStagingEnv,
  stagingId: string,
  blobRootDir: string,
): BlobWriteResult {
  const record = readRecord(env, stagingId);
  if (record.state === 'committed') {
    if (!record.sha256 || !record.blobPath) {
      throw new StagingError('STAGING_INVALID', '已提交的暂存会话缺少 blob 信息', { stagingId });
    }
    return { sha256: record.sha256, byteSize: record.byteSize, path: record.blobPath, deduplicated: true };
  }
  if (record.state !== 'staged') {
    throw new StagingError('STAGING_STATE_INVALID', '暂存会话不可提交', { stagingId, state: record.state });
  }
  if (isExpired(record, env)) {
    record.state = 'expired';
    removeDataQuietly(env, stagingId);
    writeRecord(env, record);
    throw new StagingError('STAGING_EXPIRED', '上传暂存会话已过期', { stagingId });
  }
  const path = dataPath(env, stagingId);
  if (!existsSync(path)) {
    throw new StagingError('STAGING_DATA_MISSING', '暂存内容尚未上传', { stagingId });
  }
  const bytes = new Uint8Array(readFileSync(path));
  if (bytes.byteLength !== record.byteSize) {
    throw new StagingError('STAGING_SIZE_MISMATCH', '暂存内容大小不一致', {
      stagingId,
      expected: record.byteSize,
      actual: bytes.byteLength,
    });
  }
  const hash = sha256HexOfBytes(bytes);
  if (record.sha256 && record.sha256 !== hash) {
    throw new StagingError('STAGING_HASH_MISMATCH', '暂存内容 SHA-256 不一致', {
      stagingId,
      expected: record.sha256,
      actual: hash,
    });
  }
  const result = writeBlobBytes(blobRootDir, bytes, {
    expectedSha256: record.sha256 ?? hash,
    expectedSize: record.byteSize,
  });
  record.state = 'committed';
  record.sha256 = result.sha256;
  record.committedAt = new Date(nowMs(env)).toISOString();
  record.blobPath = result.path;
  writeRecord(env, record);
  removeDataQuietly(env, stagingId);
  return result;
}

/** 取消暂存会话并清理暂存内容、释放预留配额。 */
export function abortUploadStaging(env: UploadStagingEnv, stagingId: string): UploadStagingRecord {
  const record = readRecord(env, stagingId);
  if (record.state === 'staged') {
    record.state = 'aborted';
    removeDataQuietly(env, stagingId);
    writeRecord(env, record);
  }
  return record;
}
