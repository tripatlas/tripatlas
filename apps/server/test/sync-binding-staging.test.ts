import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  createHarness,
  createPlan,
  registerUser,
  type Harness,
} from './helpers/harness.js';
import { exportPlanRegisters } from '../src/modules/syncLibrary/planRegisters.js';

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function buildLocalRegisters(
  ownerMemberId: string,
  attachmentId: string,
  attachmentSha256: string,
  byteSize: number,
): Record<string, unknown> {
  const now = '2026-01-01T00:00:00.000Z';
  return {
    'expense/exp_stage_1/revision': {
      occurredOn: '2026-01-01',
      phaseId: null,
      phaseAuto: true,
      category: '餐饮',
      paymentMethod: '现金',
      createdAt: now,
      payerId: ownerMemberId,
      amountCents: 12000,
      amountCnyCents: 12000,
      currency: 'CNY',
      fxRate: null,
      unitBasis: 'per_item',
      unitPriceCents: null,
      quantity: null,
      splitMode: 'equal',
      participants: [ownerMemberId],
      shares: { [ownerMemberId]: 12000 },
      attachmentIds: [attachmentId],
      note: null,
      relatedExpenseId: null,
      budgetItemId: null,
      nodeKey: null,
    },
    'expense/exp_stage_1/lifecycle': { deleted: false, deletedAt: null },
    [`attachment/${attachmentId}/meta`]: {
      fileName: '票据.png',
      mimeType: 'image/png',
      createdAt: now,
      byteSize,
      sha256: attachmentSha256,
    },
    [`attachment/${attachmentId}/lifecycle`]: { deleted: false, deletedAt: null },
  };
}

describe('首次绑定 blob 暂存与发布', () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await createHarness();
  });

  afterAll(async () => {
    await harness.cleanup();
  });

  async function setupBind(manifestHash: string, attachmentId: string, bytes: Buffer) {
    const user = await registerUser(harness, `${manifestHash}-${attachmentId}@example.com`);
    const { planId, ownerMemberId } = await createPlan(harness, user.token, '绑定暂存测试计划');
    const deviceRes = await harness
      .request()
      .post('/api/auth/device-credentials')
      .set('Authorization', `Bearer ${user.token}`)
      .send({ label: '暂存测试设备' });
    expect(deviceRes.status).toBe(201);
    const deviceToken = deviceRes.body.token as string;
    const sha256 = sha256Hex(bytes);
    const begin = await harness
      .request()
      .post('/api/sync/v1/bind/begin')
      .set('Authorization', `Bearer ${deviceToken}`)
      .send({ manifest_hash: manifestHash });
    expect(begin.status).toBe(201);
    const bindingSessionId = begin.body.binding_session_id as string;
    const previewToken = begin.body.preview_token as string;
    const exported = await exportPlanRegisters(harness.db, planId);
    const preview = await harness
      .request()
      .post('/api/sync/v1/bind/preview')
      .set('Authorization', `Bearer ${deviceToken}`)
      .send({
        binding_session_id: bindingSessionId,
        preview_token: previewToken,
        manifest_hash: manifestHash,
        local_plans: {
          [planId]: {
            ...exported.registers,
            ...buildLocalRegisters(ownerMemberId, attachmentId, sha256, bytes.length),
          },
        },
      });
    expect(preview.status).toBe(200);
    return {
      deviceToken,
      planId,
      bindingSessionId,
      previewToken,
      previewHash: preview.body.preview_hash as string,
      sha256,
      manifestHash,
    };
  }

  it('先暂存、缺暂存拒绝确认且不建绑定，上传后单事务发布并可下载', async () => {
    const bytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('staged-png-bytes-001'),
    ]);
    const setup = await setupBind('manifest-stage-1', 'att_stage_1', bytes);

    const badToken = await harness
      .request()
      .post(`/api/sync/v1/bind/${setup.bindingSessionId}/blobs`)
      .set('Authorization', `Bearer ${setup.deviceToken}`)
      .set('x-preview-token', 'wrong-token')
      .set('x-blob-sha256', setup.sha256)
      .set('x-blob-mime', 'image/png')
      .set('Content-Type', 'application/octet-stream')
      .send(bytes);
    expect(badToken.status).toBe(403);

    const badBytes = Buffer.from('not-a-png-staging-payload');
    const badSha = (await import('node:crypto')).createHash('sha256').update(badBytes).digest('hex');
    const mismatch = await harness
      .request()
      .post(`/api/sync/v1/bind/${setup.bindingSessionId}/blobs`)
      .set('Authorization', `Bearer ${setup.deviceToken}`)
      .set('x-preview-token', setup.previewToken)
      .set('x-blob-sha256', badSha)
      .set('x-blob-mime', 'image/png')
      .set('Content-Type', 'application/octet-stream')
      .send(badBytes);
    expect(mismatch.status).toBe(400);
    expect(mismatch.body['error']).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { reason: 'mime_content_mismatch', mime_type: 'image/png' },
    });
    const stagedMismatch = await harness.db.query<{ count: number }>(
      'SELECT COUNT(*) AS count FROM sync_binding_staged_blobs WHERE binding_session_id = ? AND sha256 = ?',
      [setup.bindingSessionId, badSha],
    );
    expect(Number(stagedMismatch.rows[0]?.count ?? 0)).toBe(0);

    const missingConfirm = await harness
      .request()
      .post('/api/sync/v1/bind/confirm')
      .set('Authorization', `Bearer ${setup.deviceToken}`)
      .send({
        binding_session_id: setup.bindingSessionId,
        preview_token: setup.previewToken,
        manifest_hash: setup.manifestHash,
        preview_hash: setup.previewHash,
      });
    expect(missingConfirm.status).toBe(409);
    expect(missingConfirm.body.error.code).toBe('CONFLICT');
    expect(missingConfirm.body.error.details.reason).toBe('staged_blob_missing');
    expect(missingConfirm.body.error.details.missing_hashes).toEqual([setup.sha256]);

    const beforeConfirm = await harness.db.query<{
      count: number | string;
      binding_session_id: string | null;
    }>(
      `SELECT COUNT(*) AS count,
              MAX(binding_session_id) AS binding_session_id
         FROM plan_library_bindings WHERE plan_id = ?`,
      [setup.planId],
    );
    expect(Number(beforeConfirm.rows[0]?.count ?? 0)).toBe(1);
    expect(beforeConfirm.rows[0]?.binding_session_id).toBeNull();

    const upload = await harness
      .request()
      .post(`/api/sync/v1/bind/${setup.bindingSessionId}/blobs`)
      .set('Authorization', `Bearer ${setup.deviceToken}`)
      .set('x-preview-token', setup.previewToken)
      .set('x-blob-sha256', setup.sha256)
      .set('x-blob-mime', 'image/png')
      .set('Content-Type', 'application/octet-stream')
      .send(bytes);
    expect(upload.status).toBe(201);
    expect(upload.body).toMatchObject({
      binding_session_id: setup.bindingSessionId,
      sha256: setup.sha256,
      byte_size: bytes.length,
      mime_type: 'image/png',
      staged: true,
    });

    const stagedRow = await harness.db.query<{ count: number }>(
      'SELECT COUNT(*) AS count FROM sync_binding_staged_blobs WHERE binding_session_id = ? AND sha256 = ?',
      [setup.bindingSessionId, setup.sha256],
    );
    expect(Number(stagedRow.rows[0]?.count ?? 0)).toBe(1);

    const confirm = await harness
      .request()
      .post('/api/sync/v1/bind/confirm')
      .set('Authorization', `Bearer ${setup.deviceToken}`)
      .send({
        binding_session_id: setup.bindingSessionId,
        preview_token: setup.previewToken,
        manifest_hash: setup.manifestHash,
        preview_hash: setup.previewHash,
      });
    expect(confirm.status).toBe(200);
    expect(confirm.body.bound_plan_ids).toContain(setup.planId);

    const download = await harness
      .request()
      .get(`/api/sync/v1/blobs/${setup.sha256}`)
      .set('Authorization', `Bearer ${setup.deviceToken}`);
    expect(download.status).toBe(200);
    expect(download.headers['content-type']).toContain('image/png');
    expect(download.headers['x-content-type-options']).toBe('nosniff');
    expect(Buffer.from(download.body).equals(bytes)).toBe(true);

    const blobRow = await harness.db.query<{ sha256: string }>(
      'SELECT sha256 FROM sync_blobs WHERE sha256 = ?',
      [setup.sha256],
    );
    expect(blobRow.rows.length).toBe(1);
    const refRow = await harness.db.query<{ ref_id: string }>(
      'SELECT ref_id FROM sync_blob_refs WHERE sha256 = ? AND plan_id = ?',
      [setup.sha256, setup.planId],
    );
    expect(refRow.rows.length).toBeGreaterThan(0);

    const stagedAfter = await harness.db.query<{ count: number }>(
      'SELECT COUNT(*) AS count FROM sync_binding_staged_blobs WHERE binding_session_id = ?',
      [setup.bindingSessionId],
    );
    expect(Number(stagedAfter.rows[0]?.count ?? 0)).toBe(0);
    expect(
      existsSync(join(harness.config.dataDir, 'sync-binding-staging', setup.bindingSessionId)),
    ).toBe(false);
  });

  it('取消绑定会话清理暂存，之后确认返回 PREVIEW_STALE', async () => {
    const bytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('staged-png-bytes-002'),
    ]);
    const setup = await setupBind('manifest-stage-cancel', 'att_stage_cancel', bytes);

    const upload = await harness
      .request()
      .post(`/api/sync/v1/bind/${setup.bindingSessionId}/blobs`)
      .set('Authorization', `Bearer ${setup.deviceToken}`)
      .set('x-preview-token', setup.previewToken)
      .set('x-blob-sha256', setup.sha256)
      .set('x-blob-mime', 'image/png')
      .set('Content-Type', 'application/octet-stream')
      .send(bytes);
    expect(upload.status).toBe(201);
    expect(
      existsSync(join(harness.config.dataDir, 'sync-binding-staging', setup.bindingSessionId)),
    ).toBe(true);

    const cancel = await harness
      .request()
      .post('/api/sync/v1/bind/cancel')
      .set('Authorization', `Bearer ${setup.deviceToken}`)
      .send({
        binding_session_id: setup.bindingSessionId,
        preview_token: setup.previewToken,
      });
    expect(cancel.status).toBe(200);
    expect(cancel.body.cancelled).toBe(true);

    const stagedAfter = await harness.db.query<{ count: number }>(
      'SELECT COUNT(*) AS count FROM sync_binding_staged_blobs WHERE binding_session_id = ?',
      [setup.bindingSessionId],
    );
    expect(Number(stagedAfter.rows[0]?.count ?? 0)).toBe(0);
    expect(
      existsSync(join(harness.config.dataDir, 'sync-binding-staging', setup.bindingSessionId)),
    ).toBe(false);

    const confirm = await harness
      .request()
      .post('/api/sync/v1/bind/confirm')
      .set('Authorization', `Bearer ${setup.deviceToken}`)
      .send({
        binding_session_id: setup.bindingSessionId,
        preview_token: setup.previewToken,
        manifest_hash: setup.manifestHash,
        preview_hash: setup.previewHash,
      });
    expect(confirm.status).toBe(409);
    expect(confirm.body.error.code).toBe('PREVIEW_STALE');
  });
});
