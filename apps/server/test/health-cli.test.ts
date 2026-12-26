import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { blobPath, blobRootForDataDir, writeBlobBytes } from '../src/blob/store.js';
import { ensureInstanceIdentity } from '../src/instance/identity.js';
import { runSyncHealthCheck } from '../src/modules/syncLibrary/health-cli.js';
import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

describe('同步体检 CLI', () => {
  let harness: Harness;
  let userId: string;
  let planId: string;
  const libraryId = 'lib_health_test';
  const now = '2026-12-18T00:00:00.000Z';

  beforeAll(async () => {
    harness = await createHarness();
    const user = await registerUser(harness, 'health-cli@example.com');
    userId = user.userId;
    const plan = await createPlan(harness, user.token, '体检测试计划');
    planId = plan.planId;
    await ensureInstanceIdentity(harness.db, harness.config.dataDir);
    await harness.db.exec(
      `INSERT INTO plan_libraries (id, account_user_id, epoch, library_seq, purge_watermark, protocol_version, merge_rules_version, created_at, updated_at)
       VALUES (?, ?, 1, 0, 0, 1, 1, ?, ?)`,
      [libraryId, userId, now, now],
    );
  });

  afterAll(async () => {
    await harness.cleanup();
  });

  it('健康库返回 ok，并报告缺失、损坏与孤立 blob', async () => {
    const bytes = new TextEncoder().encode('health-blob-payload');
    const sha = sha256Hex(bytes);
    const root = blobRootForDataDir(harness.config.dataDir);
    writeBlobBytes(root, bytes, { expectedSha256: sha });
    await harness.db.exec(
      `INSERT INTO sync_blobs (sha256, byte_size, mime_type, storage_path, created_by_user_id, created_at)
       VALUES (?, ?, 'text/plain', ?, ?, ?)`,
      [sha, bytes.byteLength, `blob:${sha}`, userId, now],
    );
    await harness.db.exec(
      `INSERT INTO sync_blob_uploads (library_id, sha256, byte_size, mime_type, uploaded_by_user_id, created_at)
       VALUES (?, ?, ?, 'text/plain', ?, ?)`,
      [libraryId, sha, bytes.byteLength, userId, now],
    );
    await harness.db.exec(
      `INSERT INTO sync_blob_refs (ref_id, sha256, library_id, plan_id, attachment_id, expense_id, created_at)
       VALUES (?, ?, ?, ?, 'att_health', NULL, ?)`,
      [`${planId}:att_health:${sha}`, sha, libraryId, planId, now],
    );

    const healthy = await runSyncHealthCheck(harness.db, harness.config, now);
    expect(healthy.ok).toBe(true);
    expect(healthy.blobs.total).toBe(1);

    rmSync(blobPath(root, sha), { force: true });
    const missing = await runSyncHealthCheck(harness.db, harness.config, now);
    expect(missing.ok).toBe(false);
    expect(missing.issues.map((issue) => issue.code)).toContain('blob_missing');

    writeBlobBytes(root, bytes, { expectedSha256: sha });
    const restored = await runSyncHealthCheck(harness.db, harness.config, now);
    expect(restored.ok).toBe(true);

    const orphanBytes = new TextEncoder().encode('orphan-blob');
    const orphanSha = sha256Hex(orphanBytes);
    writeBlobBytes(root, orphanBytes, { expectedSha256: orphanSha });
    await harness.db.exec(
      `INSERT INTO sync_blobs (sha256, byte_size, mime_type, storage_path, created_by_user_id, created_at)
       VALUES (?, ?, 'text/plain', ?, ?, ?)`,
      [orphanSha, orphanBytes.byteLength, `blob:${orphanSha}`, userId, now],
    );
    const orphaned = await runSyncHealthCheck(harness.db, harness.config, now);
    expect(orphaned.ok).toBe(false);
    expect(orphaned.issues.some((issue) => issue.code === 'blob_orphaned' && issue.sha256 === orphanSha)).toBe(true);
    await harness.db.exec('DELETE FROM sync_blobs WHERE sha256 = ?', [orphanSha]);
    rmSync(blobPath(root, orphanSha), { force: true });
  });

  it('报告过期绑定会话、未清理暂存与库状态不一致', async () => {
    await harness.db.exec(
      `INSERT INTO sync_binding_sessions
         (id, library_id, user_id, device_id, manifest_hash, epoch, library_seq, preview_token_hash, preview_hash, status, created_at, expires_at)
       VALUES ('bind_expired_health', ?, ?, 'dev_health', 'manifest', 1, 0, 'token_hash', 'preview_hash', 'previewed', ?, '2020-01-01T00:00:00.000Z')`,
      [libraryId, userId, now],
    );
    await harness.db.exec(
      `INSERT INTO sync_binding_staged_blobs (binding_session_id, sha256, byte_size, mime_type, storage_path, created_at)
       VALUES ('bind_expired_health', ?, 3, 'text/plain', 'staging:expired', ?)`,
      ['a'.repeat(64), now],
    );
    await harness.db.exec(
      `INSERT INTO sync_library_states (library_id, epoch, library_seq, state_json, updated_at)
       VALUES (?, 1, 5, '{}', ?)`,
      [libraryId, now],
    );

    const report = await runSyncHealthCheck(harness.db, harness.config, now);
    expect(report.ok).toBe(false);
    const codes = report.issues.map((issue) => issue.code);
    expect(codes).toContain('binding_session_expired');
    expect(codes).toContain('binding_staging_not_cleaned');
    expect(codes).toContain('library_state_mismatch');

    await harness.db.exec("DELETE FROM sync_binding_staged_blobs WHERE binding_session_id = 'bind_expired_health'");
    await harness.db.exec("DELETE FROM sync_binding_sessions WHERE id = 'bind_expired_health'");
    await harness.db.exec('DELETE FROM sync_library_states WHERE library_id = ?', [libraryId]);
    const cleaned = await runSyncHealthCheck(harness.db, harness.config, now);
    expect(cleaned.ok).toBe(true);
  });
});
