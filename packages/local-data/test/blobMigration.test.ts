import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import { sha256Bytes } from '@tripatlas/core/contract';

import {
  createMemoryAttachmentFileStore,
  LOCAL_MIGRATIONS,
  migrate,
  scanLegacyAttachmentHashes,
  type LegacyBlobWriter,
} from '../src/index.js';
import { createNodeSqliteDriver } from '../src/nodeDriver.js';

const tempDirs: string[] = [];
const drivers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.close().catch(() => undefined);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function memoryBlobWriter(): LegacyBlobWriter & { blobs: Map<string, Uint8Array> } {
  const blobs = new Map<string, Uint8Array>();
  return {
    blobs,
    async write(sha256, bytes) {
      blobs.set(sha256, new Uint8Array(bytes));
    },
  };
}

describe('local legacy attachment hash backfill (TODO 4.5)', () => {
  it('hashes legacy files in resumable batches without overwriting source files, reports missing/corrupt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tripatlas-blobmig-'));
    tempDirs.push(dir);
    const driver = createNodeSqliteDriver(join(dir, 'workspace.db'));
    drivers.push(driver);
    await driver.open();
    await migrate(driver, LOCAL_MIGRATIONS);

    const files = createMemoryAttachmentFileStore();
    const writer = memoryBlobWriter();
    const createdAt = '2026-01-01T00:00:00.000Z';
    const originalA = new TextEncoder().encode('legacy-attachment-A');
    const originalB = new TextEncoder().encode('legacy-attachment-B');
    const originalC = new TextEncoder().encode('legacy-attachment-C');

    const insert = async (id: string, byteSize: number) => {
      await driver.execute(
        `INSERT INTO attachments (id, plan_id, expense_id, file_name, mime_type, byte_size, sha256, created_at, deleted_at)
         VALUES (?, 'p1', NULL, ?, 'image/png', ?, NULL, ?, NULL)`,
        [id, `${id}.png`, byteSize, createdAt],
      );
    };
    await insert('a-legacy', originalA.byteLength);
    await insert('b-legacy', originalB.byteLength);
    await insert('c-missing', 10);
    await insert('d-size', 999);
    await files.put('a-legacy', originalA);
    await files.put('b-legacy', originalB);
    await files.put('d-size', originalC);

    const first = await scanLegacyAttachmentHashes({
      driver,
      filesStore: files,
      blobWriter: writer,
      limit: 1,
    });
    expect(first).toMatchObject({ scanned: 1, hashed: 1, missing: 0, corrupted: 0, hasMore: true });
    expect(first.nextAfterId).toBe('a-legacy');
    const rowA = await driver.query<{ sha256: string | null }>('SELECT sha256 FROM attachments WHERE id = ?', ['a-legacy']);
    expect(rowA[0]?.sha256).toBe(sha256Bytes(originalA));
    expect(writer.blobs.get(sha256Bytes(originalA))).toEqual(originalA);
    // 旧文件内容不变。
    expect(await files.get('a-legacy')).toEqual(originalA);

    // 断点续跑：带 afterId 继续下一批。
    const second = await scanLegacyAttachmentHashes({
      driver,
      filesStore: files,
      blobWriter: writer,
      limit: 10,
      afterId: first.nextAfterId,
    });
    expect(second).toMatchObject({ scanned: 3, hashed: 1, missing: 1, corrupted: 1, hasMore: false });
    expect(second.issues.map((issue) => `${issue.attachmentId}:${issue.code}`)).toEqual([
      'c-missing:FILE_MISSING',
      'd-size:SIZE_MISMATCH',
    ]);
    expect(second.remaining).toBe(2); // 缺失与大小不符的行保持 sha256 为空，供后续人工处理。

    const rowB = await driver.query<{ sha256: string | null; deleted_at: string | null }>(
      'SELECT sha256, deleted_at FROM attachments WHERE id = ?',
      ['b-legacy'],
    );
    expect(rowB[0]?.sha256).toBe(sha256Bytes(originalB));
    expect(rowB[0]?.deleted_at).toBeNull();

    // 已墓碑的旧附件不参与回填。
    await driver.execute(
      `INSERT INTO attachments (id, plan_id, expense_id, file_name, mime_type, byte_size, sha256, created_at, deleted_at)
       VALUES ('e-deleted', 'p1', NULL, 'deleted.png', 'image/png', 3, NULL, ?, ?)`,
      [createdAt, createdAt],
    );
    const third = await scanLegacyAttachmentHashes({
      driver,
      filesStore: files,
      blobWriter: writer,
      limit: 10,
    });
    expect(third.hashed).toBe(0);
    expect(third.missing).toBe(1);
    expect(third.corrupted).toBe(1);
  });
});
