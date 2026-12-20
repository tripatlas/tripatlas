/**
 * 统一 blob 存储、上传暂存配额与票据对账。
 */
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  blobPath,
  blobRootForDataDir,
  BlobStoreError,
  readBlobBytes,
  sha256HexOfBytes,
  verifyBlob,
  writeBlobBytes,
  writeBlobFromFile,
} from '../src/blob/store.js';
import {
  abortUploadStaging,
  commitUploadStaging,
  createUploadStagingSession,
  currentStagingReservationBytes,
  reapExpiredStaging,
  stageUploadBytes,
  StagingError,
} from '../src/blob/staging.js';
import { reconcileReceipts } from '../src/blob/reconcile.js';
import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';

const tempDirs: string[] = [];
const harnesses: Harness[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.cleanup().catch(() => undefined);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function sha256Text(text: string): string {
  return sha256HexOfBytes(new TextEncoder().encode(text));
}

describe('content-addressed blob store', () => {
  it('writes atomically with fsync/rename, deduplicates by hash and verifies content', () => {
    const root = join(tempDir('tripatlas-blob-'), 'blobs');
    const bytes = new TextEncoder().encode('receipt-payload-v1');
    const hash = sha256HexOfBytes(bytes);

    const first = writeBlobBytes(root, bytes, { expectedSha256: hash, expectedSize: bytes.byteLength });
    expect(first).toMatchObject({ sha256: hash, byteSize: bytes.byteLength, deduplicated: false });
    expect(first.path).toBe(blobPath(root, hash));
    expect(first.path).toContain(join(hash.slice(0, 2), hash));
    expect(new Uint8Array(readFileSync(first.path))).toEqual(bytes);
    expect(readdirSync(join(root, 'tmp'))).toEqual([]);

    // 同内容第二次写入去重，不重写文件。
    const second = writeBlobBytes(root, bytes);
    expect(second.deduplicated).toBe(true);
    expect(second.path).toBe(first.path);

    // 校验：存在且哈希一致；磁盘损坏后 verify 失败，再写入原子修复。
    expect(verifyBlob(root, hash)).toMatchObject({ exists: true, valid: true, byteSize: bytes.byteLength });
    writeFileSync(first.path, new Uint8Array(bytes.byteLength).fill(0x41));
    expect(verifyBlob(root, hash)).toMatchObject({ exists: true, valid: false });
    const repaired = writeBlobBytes(root, bytes);
    expect(repaired.deduplicated).toBe(false);
    expect(verifyBlob(root, hash)).toMatchObject({ exists: true, valid: true });
    expect(readBlobBytes(root, `sha256:${hash}`)).toEqual(bytes);
  });

  it('rejects mismatched size/hash/oversize before publishing and leaves no temp files', () => {
    const root = join(tempDir('tripatlas-blob-bad-'), 'blobs');
    const bytes = new TextEncoder().encode('abc');
    const wrongHash = sha256Text('other');

    expect(() => writeBlobBytes(root, bytes, { expectedSha256: wrongHash })).toThrowError(BlobStoreError);
    try {
      writeBlobBytes(root, bytes, { expectedSha256: wrongHash });
    } catch (error) {
      expect((error as BlobStoreError).code).toBe('BLOB_CORRUPT');
    }
    expect(() => writeBlobBytes(root, bytes, { expectedSize: 99 })).toThrowError(BlobStoreError);
    expect(() => writeBlobBytes(root, bytes, { maxBytes: 2 })).toThrowError(BlobStoreError);
    expect(() => blobPath(root, 'not-a-hash')).toThrowError(BlobStoreError);
    expect(verifyBlob(root, sha256HexOfBytes(bytes)).exists).toBe(false);
    expect(existsSync(join(root, 'tmp')) ? readdirSync(join(root, 'tmp')) : []).toEqual([]);
  });

  it('writes a local file into the blob store without overwriting the source file', () => {
    const dataDir = tempDir('tripatlas-blob-file-');
    const sourceDir = join(dataDir, 'uploads');
    mkdirSync(sourceDir, { recursive: true });
    const sourcePath = join(sourceDir, 'source.png');
    writeFileSync(sourcePath, Buffer.from('source-file-bytes'));
    const root = blobRootForDataDir(dataDir);

    const result = writeBlobFromFile(root, sourcePath);
    expect(result.sha256).toBe(sha256Text('source-file-bytes'));
    expect(result.path).toBe(blobPath(root, result.sha256));
    expect(readFileSync(sourcePath, 'utf8')).toBe('source-file-bytes');
    expect(verifyBlob(root, result.sha256).valid).toBe(true);
  });
});

describe('upload staging bound to library/plan/uploader with quota reservation', () => {
  function stagingEnv(rootDir: string, options: { quotaBytes?: number; ttlMs?: number; now: () => number }) {
    return { rootDir, ...options };
  }

  it('reserves quota, validates size/hash, commits idempotently and releases reservation', () => {
    let clock = Date.parse('2026-01-01T00:00:00.000Z');
    const dataDir = tempDir('tripatlas-stage-');
    const env = stagingEnv(join(dataDir, 'blob-staging'), {
      quotaBytes: 8,
      ttlMs: 60_000,
      now: () => clock,
    });
    const blobRoot = blobRootForDataDir(dataDir);

    const session = createUploadStagingSession(env, {
      libraryId: 'lib-1',
      planId: 'plan-1',
      uploaderUserId: 'user-1',
      fileName: 'receipt.png',
      mimeType: 'image/png',
      byteSize: 6,
      sha256: sha256Text('123456'),
    });
    expect(session).toMatchObject({
      state: 'staged',
      libraryId: 'lib-1',
      planId: 'plan-1',
      uploaderUserId: 'user-1',
      byteSize: 6,
      reservationBytes: 6,
      sha256: sha256Text('123456'),
    });
    expect(currentStagingReservationBytes(env)).toBe(6);

    // 配额不足 → 拒绝新会话（6 + 3 > 8）。
    expect(() =>
      createUploadStagingSession(env, {
        libraryId: 'lib-1',
        planId: 'plan-1',
        uploaderUserId: 'user-1',
        fileName: 'b.png',
        mimeType: 'image/png',
        byteSize: 3,
      }),
    ).toThrowError(StagingError);

    // 大小 / 哈希不符不会写入暂存内容。
    expect(() => stageUploadBytes(env, session.stagingId, new TextEncoder().encode('12345'))).toThrowError(StagingError);
    try {
      stageUploadBytes(env, session.stagingId, new TextEncoder().encode('654321'));
    } catch (error) {
      expect((error as StagingError).code).toBe('STAGING_HASH_MISMATCH');
    }
    const staged = stageUploadBytes(env, session.stagingId, new TextEncoder().encode('123456'));
    expect(staged.sha256).toBe(sha256Text('123456'));

    const committed = commitUploadStaging(env, session.stagingId, blobRoot);
    expect(committed.sha256).toBe(sha256Text('123456'));
    expect(verifyBlob(blobRoot, committed.sha256).valid).toBe(true);
    // 提交后预留释放，暂存内容清理。
    expect(currentStagingReservationBytes(env)).toBe(0);
    expect(existsSync(join(env.rootDir, `${session.stagingId}.data`))).toBe(false);

    // 幂等重放提交返回同一 blob。
    const again = commitUploadStaging(env, session.stagingId, blobRoot);
    expect(again).toMatchObject({ sha256: committed.sha256, path: committed.path });

    // 取消另一个会话释放配额。
    const second = createUploadStagingSession(env, {
      libraryId: 'lib-1',
      planId: 'plan-1',
      uploaderUserId: 'user-1',
      fileName: 'c.png',
      mimeType: 'image/png',
      byteSize: 8,
    });
    expect(currentStagingReservationBytes(env)).toBe(8);
    abortUploadStaging(env, second.stagingId);
    expect(currentStagingReservationBytes(env)).toBe(0);
    expect(() => commitUploadStaging(env, second.stagingId, blobRoot)).toThrowError(StagingError);

    // 过期会话自动释放预留并拒绝提交。
    clock += 60_000;
    const expiring = createUploadStagingSession(env, {
      libraryId: 'lib-1',
      planId: 'plan-1',
      uploaderUserId: 'user-1',
      fileName: 'd.png',
      mimeType: 'image/png',
      byteSize: 4,
      ttlMs: 1000,
    });
    clock += 2000;
    expect(reapExpiredStaging(env)).toBe(1);
    expect(currentStagingReservationBytes(env)).toBe(0);
    expect(() => stageUploadBytes(env, expiring.stagingId, new TextEncoder().encode('1234'))).toThrowError(StagingError);
  });
});

describe('receipt reconciliation and projection repair', () => {
  it('reports dry-run issues, then apply repairs hashes/sizes/projections and keeps missing/corrupt unresolved', async () => {
    const harness = await createHarness();
    harnesses.push(harness);
    const owner = await registerUser(harness, 'reconcile@example.com', 'password-123', '对账用户');
    const { planId } = await createPlan(harness, owner.token, '票据对账计划');
    const memberId = String(
      (await harness.request().get(`/api/plans/${planId}/members`).set('Authorization', `Bearer ${owner.token}`)).body[0].id,
    );
    const created = await harness
      .request()
      .post(`/api/plans/${planId}/expenses`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        occurred_on: '2027-05-01',
        category: '餐饮',
        payment_method: '现金',
        payer_id: memberId,
        amount: 1000,
        unit_basis: 'per_group',
        split_mode: 'equal',
        participants: [memberId],
      });
    expect(created.status).toBe(201);
    const expenseId = String(created.body['id']);

    const uploads = join(harness.dir, 'uploads');
    mkdirSync(uploads, { recursive: true });
    const blobRoot = blobRootForDataDir(harness.dir);
    const now = '2026-01-01T00:00:00.000Z';

    const missingHashBytes = Buffer.from('hash-missing-bytes');
    const missingHash = sha256HexOfBytes(new Uint8Array(missingHashBytes));
    const missingHashBlob = writeBlobBytes(blobRoot, new Uint8Array(missingHashBytes), { expectedSha256: missingHash });
    const sizeBytes = Buffer.from('size-mismatch-bytes');
    const sizeHash = sha256HexOfBytes(new Uint8Array(sizeBytes));
    const sizeBlob = writeBlobBytes(blobRoot, new Uint8Array(sizeBytes), { expectedSha256: sizeHash });
    const blobRefBytes = Buffer.from('blob-ref-bytes');
    const blobRefHash = sha256HexOfBytes(new Uint8Array(blobRefBytes));
    writeBlobBytes(blobRoot, new Uint8Array(blobRefBytes), { expectedSha256: blobRefHash });
    const corruptFile = join(uploads, 'corrupt-receipt.png');
    writeFileSync(corruptFile, Buffer.from('tampered-bytes'));
    const expectedCorruptHash = sha256Text('expected-bytes');
    const missingFile = join(uploads, 'missing.png');

    await harness.db.exec(
      `INSERT INTO receipts (id, plan_id, expense_id, storage_path, file_name, mime, size_bytes, sha256, created_at)
       VALUES (?, ?, ?, ?, 'hash-missing.png', 'image/png', ?, NULL, ?),
              (?, ?, ?, ?, 'size-bad.png', 'image/png', 1, ?, ?),
              (?, ?, ?, ?, 'corrupt.png', 'image/png', ?, ?, ?),
              (?, ?, ?, ?, 'missing.png', 'image/png', 5, ?, ?),
              (?, ?, ?, ?, 'blob-ref.png', 'image/png', ?, ?, ?)`,
      [
        'rcpt_hash_missing', planId, expenseId, missingHashBlob.path, missingHashBytes.length, now,
        'rcpt_size_bad', planId, expenseId, sizeBlob.path, sizeHash, '2026-01-01T00:00:01.000Z',
        'rcpt_corrupt', planId, expenseId, corruptFile, Buffer.byteLength('tampered-bytes'), expectedCorruptHash, '2026-01-01T00:00:02.000Z',
        'rcpt_missing', planId, expenseId, missingFile, sha256Text('missing'), '2026-01-01T00:00:03.000Z',
        'rcpt_blob_ref', planId, expenseId, `blob:${blobRefHash}`, blobRefBytes.length, blobRefHash, '2026-01-01T00:00:04.000Z',
      ],
    );
    await harness.db.exec('UPDATE expenses SET receipts_json = ? WHERE id = ?', [
      JSON.stringify(['rcpt_hash_missing', 'rcpt_corrupt', 'rcpt_missing', 'ghost-id']),
      expenseId,
    ]);

    const dryRun = await reconcileReceipts(harness.db, { dataDir: harness.dir });
    expect(dryRun.dryRun).toBe(true);
    expect(dryRun.summary.missingFiles).toBe(1);
    expect(dryRun.summary.corruptedFiles).toBe(1);
    expect(dryRun.summary.fixed).toBe(0);
    expect(dryRun.summary.unresolved).toBe(dryRun.summary.issues);
    const codes = dryRun.issues.map((issue) => `${issue.code}:${issue.receipt_id ?? issue.expense_id ?? ''}`);
    expect(codes).toContain('FILE_MISSING:rcpt_missing');
    expect(codes).toContain('HASH_MISMATCH:rcpt_corrupt');
    expect(codes).toContain('HASH_MISSING:rcpt_hash_missing');
    expect(codes).toContain('SIZE_MISMATCH:rcpt_size_bad');
    expect(codes).toContain(`PROJECTION_DANGLING_ID:${expenseId}`);
    expect(codes).toContain(`PROJECTION_MISSING_ID:${expenseId}`);
    expect(codes.some((code) => code.endsWith(':rcpt_blob_ref'))).toBe(false);

    // dry-run 不改库。
    const beforeHash = await harness.db.query<{ storage_path: string; sha256: string | null; size_bytes: number }>(
      'SELECT storage_path, sha256, size_bytes FROM receipts WHERE id = ?',
      ['rcpt_hash_missing'],
    );
    expect(beforeHash.rows[0]).toEqual({
      storage_path: missingHashBlob.path,
      sha256: null,
      size_bytes: missingHashBytes.length,
    });
    const beforeSize = await harness.db.query<{ size_bytes: number }>(
      'SELECT size_bytes FROM receipts WHERE id = ?',
      ['rcpt_size_bad'],
    );
    expect(Number(beforeSize.rows[0]?.size_bytes)).toBe(1);

    const applied = await reconcileReceipts(harness.db, { dataDir: harness.dir, apply: true });
    expect(applied.dryRun).toBe(false);
    expect(applied.summary.fixed).toBe(4);
    // 缺失与损坏保持未解决，其余可修复项已清理。
    expect(applied.summary.unresolved).toBe(2);

    const hashAfter = await harness.db.query<{ storage_path: string; sha256: string | null; size_bytes: number }>(
      'SELECT storage_path, sha256, size_bytes FROM receipts WHERE id = ?',
      ['rcpt_hash_missing'],
    );
    expect(hashAfter.rows[0]).toEqual({
      storage_path: missingHashBlob.path,
      sha256: missingHash,
      size_bytes: missingHashBytes.length,
    });
    expect(verifyBlob(blobRoot, missingHash).valid).toBe(true);
    const sizeAfter = await harness.db.query<{ storage_path: string; sha256: string | null; size_bytes: number }>(
      'SELECT storage_path, sha256, size_bytes FROM receipts WHERE id = ?',
      ['rcpt_size_bad'],
    );
    expect(sizeAfter.rows[0]).toEqual({
      storage_path: sizeBlob.path,
      sha256: sizeHash,
      size_bytes: sizeBytes.length,
    });
    const blobRefAfter = await harness.db.query<{ storage_path: string; sha256: string | null; size_bytes: number }>(
      'SELECT storage_path, sha256, size_bytes FROM receipts WHERE id = ?',
      ['rcpt_blob_ref'],
    );
    expect(blobRefAfter.rows[0]).toEqual({
      storage_path: `blob:${blobRefHash}`,
      sha256: blobRefHash,
      size_bytes: blobRefBytes.length,
    });

    // 损坏票据保持原样，未被错误地“修复”为错误哈希。
    const corruptAfter = await harness.db.query<{ storage_path: string; sha256: string }>(
      'SELECT storage_path, sha256 FROM receipts WHERE id = ?',
      ['rcpt_corrupt'],
    );
    expect(corruptAfter.rows[0]?.storage_path).toBe(corruptFile);
    expect(corruptAfter.rows[0]?.sha256).toBe(expectedCorruptHash);

    const projection = await harness.db.query<{ receipts_json: string; revision: number }>(
      'SELECT receipts_json, revision FROM expenses WHERE id = ?',
      [expenseId],
    );
    const ids = JSON.parse(projection.rows[0]?.receipts_json ?? '[]') as string[];
    for (const id of ['rcpt_hash_missing', 'rcpt_size_bad', 'rcpt_corrupt', 'rcpt_missing', 'rcpt_blob_ref']) {
      expect(ids).toContain(id);
    }
    expect(ids).not.toContain('ghost-id');
    expect(Number(projection.rows[0]?.revision)).toBe(1);

    // 再跑一次 apply：可修复问题不再出现，仅剩缺失/损坏两项未解决。
    const secondRun = await reconcileReceipts(harness.db, { dataDir: harness.dir, apply: true });
    expect(secondRun.summary.fixed).toBe(0);
    expect(secondRun.summary.unresolved).toBe(2);
    expect(secondRun.issues.map((issue) => issue.code).sort()).toEqual(['FILE_MISSING', 'HASH_MISMATCH']);
  });
});
