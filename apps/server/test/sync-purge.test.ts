import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';

import { authorOp } from '@tripatlas/sync';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { blobPath, blobRootForDataDir } from '../src/blob/store.js';
import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';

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
    'plan/title': '彻底清除测试计划',
    'plan/origin': '昆明',
    'plan/destinations': ['大理'],
    'plan/dates': { from: null, to: null },
    'plan/travelers': 2,
    'plan/budget': { minYuan: null, maxYuan: null },
    'plan/preferences': {},
    'plan/accommodationStandard': null,
    'plan/memberRoles': [],
    'plan/notes': null,
    'plan/lifecycle': { deleted: false, deletedAt: null },
    'plan/activeVersionId': null,
    [`member/${ownerMemberId}/profile`]: { displayName: '清除测试用户', seq: 0 },
    [`member/${ownerMemberId}/role`]: 'owner',
    [`member/${ownerMemberId}/lifecycle`]: { status: 'active' },
    'expense/exp_purge_1/revision': {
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
    'expense/exp_purge_1/lifecycle': { deleted: false, deletedAt: null },
    [`attachment/${attachmentId}/meta`]: {
      fileName: '清除票据.png',
      mimeType: 'image/png',
      createdAt: now,
      byteSize,
      sha256: attachmentSha256,
    },
    [`attachment/${attachmentId}/lifecycle`]: { deleted: false, deletedAt: null },
  };
}

describe('已绑定计划彻底清除屏障', () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await createHarness();
  });

  afterAll(async () => {
    await harness.cleanup();
  });

  it('owner 二次确认清除计划、提升 epoch 并 GC 无引用 blob，清除后操作不复活', async () => {
    const bytes = Buffer.from('purge-test-attachment-bytes');
    const sha256 = sha256Hex(bytes);
    const manifestHash = 'manifest-purge-v1';
    const attachmentId = 'att_purge_1';

    const { token: ownerToken, userId: ownerUserId } = await registerUser(
      harness,
      'purge-owner@example.com',
    );
    const { planId, ownerMemberId } = await createPlan(harness, ownerToken, '彻底清除测试计划');

    const issued = await harness
      .request()
      .post('/api/auth/device-credentials')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ label: '清除测试设备' });
    expect(issued.status).toBe(201);
    const deviceToken = issued.body.token as string;

    const begin = await harness
      .request()
      .post('/api/sync/v1/bind/begin')
      .set('Authorization', `Bearer ${deviceToken}`)
      .send({ manifest_hash: manifestHash });
    expect(begin.status).toBe(201);
    const bindingSessionId = begin.body.binding_session_id as string;
    const previewToken = begin.body.preview_token as string;

    const preview = await harness
      .request()
      .post('/api/sync/v1/bind/preview')
      .set('Authorization', `Bearer ${deviceToken}`)
      .send({
        binding_session_id: bindingSessionId,
        preview_token: previewToken,
        manifest_hash: manifestHash,
        local_plans: {
          [planId]: buildLocalRegisters(ownerMemberId, attachmentId, sha256, bytes.length),
        },
      });
    expect(preview.status).toBe(200);
    const previewHash = preview.body.preview_hash as string;

    const upload = await harness
      .request()
      .post(`/api/sync/v1/bind/${bindingSessionId}/blobs`)
      .set('Authorization', `Bearer ${deviceToken}`)
      .set('x-preview-token', previewToken)
      .set('x-blob-sha256', sha256)
      .set('x-blob-mime', 'image/png')
      .set('Content-Type', 'application/octet-stream')
      .send(bytes);
    expect(upload.status).toBe(201);

    const confirm = await harness
      .request()
      .post('/api/sync/v1/bind/confirm')
      .set('Authorization', `Bearer ${deviceToken}`)
      .send({
        binding_session_id: bindingSessionId,
        preview_token: previewToken,
        manifest_hash: manifestHash,
        preview_hash: previewHash,
      });
    expect(confirm.status).toBe(200);
    const libraryId = confirm.body.library_id as string;
    const oldEpoch = Number(confirm.body.epoch);
    const oldSeq = Number(confirm.body.library_seq);
    const baselineOps = Number(confirm.body.baseline_ops);
    expect(confirm.body.bound_plan_ids).toContain(planId);
    expect(baselineOps).toBeGreaterThan(0);

    const blobRoot = blobRootForDataDir(harness.config.dataDir);
    expect(existsSync(blobPath(blobRoot, sha256))).toBe(true);

    const snapshotBefore = await harness
      .request()
      .get('/api/sync/v1/snapshot')
      .set('Authorization', `Bearer ${deviceToken}`);
    expect(snapshotBefore.status).toBe(200);
    const maxLamportBefore = Number(snapshotBefore.body.snapshot.maxLamport);

    const preOp = authorOp({
      protocolVersion: 1,
      mergeRulesVersion: 1,
      libraryId,
      planId,
      replicaId: 'purge-before',
      replicaSeq: 1,
      actorMemberId: ownerMemberId,
      writes: [{ register: 'plan/notes', value: '清除前备注内容' }],
      knowledge: { frontier: {}, sparse: [] },
      maxLamport: maxLamportBefore,
    });
    const pushBefore = await harness
      .request()
      .post('/api/sync/v1/push')
      .set('Authorization', `Bearer ${deviceToken}`)
      .send({ ops: [preOp] });
    expect(pushBefore.status).toBe(200);
    expect(pushBefore.body.results[0].status).toBe('accepted');

    // 非 owner 在清除前被拒绝
    const { token: otherToken, userId: otherUserId } = await registerUser(
      harness,
      'purge-other@example.com',
    );
    const unauthorized = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands/purge`)
      .send({ confirm: true, confirm_plan_id: planId });
    expect(unauthorized.status).toBe(401);

    const forbidden = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands/purge`)
      .set('Authorization', `Bearer ${otherToken}`)
      .send({ confirm: true, confirm_plan_id: planId });
    expect(forbidden.status).toBe(403);

    const mismatch = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands/purge`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ confirm: true, confirm_plan_id: 'plan_other' });
    expect(mismatch.status).toBe(400);

    await harness.db.exec(
      `INSERT INTO online_write_receipts
         (idempotency_key, owner_id, plan_id, operation, result_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      ['purge-online-receipt-1', ownerUserId, planId, 'draft.create', 'draft_purge_1', '2026-01-01T00:00:00.000Z'],
    );

    const purge = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands/purge`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ confirm: true, confirm_plan_id: planId });
    expect(purge.status).toBe(200);
    expect(purge.body.purged).toBe(true);
    expect(purge.body.idempotent).toBe(false);
    const newEpoch = Number(purge.body.epoch);
    const newPurgeWatermark = Number(purge.body.purge_watermark);
    expect(newEpoch).toBe(oldEpoch + 1);
    expect(newPurgeWatermark).toBeGreaterThanOrEqual(1);
    expect(Number(purge.body.released_blobs)).toBe(1);
    expect(Number(purge.body.deleted_ops)).toBe(baselineOps + 1);

    const count = async (sql: string, params: unknown[]): Promise<number> => {
      const result = await harness.db.query<{ c: number }>(sql, params as never[]);
      return Number(result.rows[0]?.c ?? 0);
    };

    expect(await count('SELECT COUNT(*) AS c FROM plans WHERE id = ?', [planId])).toBe(0);
    expect(
      await count('SELECT COUNT(*) AS c FROM online_write_receipts WHERE plan_id = ?', [planId]),
    ).toBe(0);
    expect(
      await count('SELECT COUNT(*) AS c FROM plan_library_bindings WHERE plan_id = ?', [planId]),
    ).toBe(0);
    expect(
      await count('SELECT COUNT(*) AS c FROM sync_ops WHERE library_id = ? AND plan_id = ?', [
        libraryId,
        planId,
      ]),
    ).toBe(0);
    expect(
      await count(
        'SELECT COUNT(*) AS c FROM sync_op_receipts WHERE library_id = ? AND plan_id = ?',
        [libraryId, planId],
      ),
    ).toBe(0);
    expect(
      await count(
        'SELECT COUNT(*) AS c FROM sync_command_receipts WHERE library_id = ? AND plan_id = ?',
        [libraryId, planId],
      ),
    ).toBe(0);
    expect(
      await count('SELECT COUNT(*) AS c FROM sync_conflicts WHERE library_id = ? AND plan_id = ?', [
        libraryId,
        planId,
      ]),
    ).toBe(0);
    expect(
      await count('SELECT COUNT(*) AS c FROM sync_blob_refs WHERE library_id = ? AND plan_id = ?', [
        libraryId,
        planId,
      ]),
    ).toBe(0);
    expect(await count('SELECT COUNT(*) AS c FROM sync_blobs WHERE sha256 = ?', [sha256])).toBe(0);
    expect(existsSync(blobPath(blobRoot, sha256))).toBe(false);

    const quota = await harness.db.query<{ storage_bytes: number; blob_count: number }>(
      'SELECT storage_bytes, blob_count FROM sync_quota_usage WHERE library_id = ?',
      [libraryId],
    );
    expect(Number(quota.rows[0]?.storage_bytes ?? -1)).toBe(0);
    expect(Number(quota.rows[0]?.blob_count ?? -1)).toBe(0);

    const tombstone = await harness.db.query<{
      library_epoch: number;
      purge_seq: number;
      reason: string;
      purged_by_user_id: string;
      metadata_json: string;
    }>(
      'SELECT library_epoch, purge_seq, reason, purged_by_user_id, metadata_json FROM plan_purge_tombstones WHERE plan_id = ?',
      [planId],
    );
    expect(tombstone.rows).toHaveLength(1);
    expect(Number(tombstone.rows[0]?.library_epoch)).toBe(newEpoch);
    expect(Number(tombstone.rows[0]?.purge_seq)).toBe(newPurgeWatermark);
    expect(tombstone.rows[0]?.reason).toBe('owner_purge');
    expect(tombstone.rows[0]?.purged_by_user_id).toBe(ownerUserId);
    expect(tombstone.rows[0]?.metadata_json).toBe('{}');

    const audit = await harness.db.query<{ after_snapshot: string }>(
      "SELECT after_snapshot FROM audit_log WHERE action = 'plan.purge' ORDER BY id DESC LIMIT 1",
    );
    expect(audit.rows).toHaveLength(1);
    const auditSnapshot = String(audit.rows[0]?.after_snapshot ?? '');
    expect(auditSnapshot).toContain(libraryId);
    expect(auditSnapshot).not.toContain('清除前备注内容');
    expect(auditSnapshot).not.toContain('彻底清除测试计划');

    // 重复清除同 owner 幂等
    const replay = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands/purge`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ confirm: true, confirm_plan_id: planId });
    expect(replay.status).toBe(200);
    expect(replay.body.idempotent).toBe(true);
    expect(Number(replay.body.epoch)).toBe(newEpoch);
    expect(Number(replay.body.purge_watermark)).toBe(newPurgeWatermark);

    // 其他账号不能借幂等路径探测或重放
    const otherAfter = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands/purge`)
      .set('Authorization', `Bearer ${otherToken}`)
      .send({ confirm: true, confirm_plan_id: planId });
    expect(otherAfter.status).toBe(404);
    expect(otherUserId).not.toBe(ownerUserId);

    // 快照 epoch/purge 水位已提升且包含 purgedPlanIds
    const snapshotAfter = await harness
      .request()
      .get('/api/sync/v1/snapshot')
      .set('Authorization', `Bearer ${deviceToken}`);
    expect(snapshotAfter.status).toBe(200);
    expect(Number(snapshotAfter.body.epoch)).toBe(newEpoch);
    expect(Number(snapshotAfter.body.purge_watermark)).toBe(newPurgeWatermark);
    expect(snapshotAfter.body.snapshot.purgedPlanIds).toContain(planId);
    expect(snapshotAfter.body.snapshot.plans[planId]).toBeUndefined();
    expect(Number(snapshotAfter.body.library_seq)).toBeGreaterThanOrEqual(oldSeq);

    // 新操作针对已清除计划被拒绝为 ORPHANED_BY_PURGE
    const afterOp = authorOp({
      protocolVersion: 1,
      mergeRulesVersion: 1,
      libraryId,
      planId,
      replicaId: 'purge-after',
      replicaSeq: 1,
      actorMemberId: ownerMemberId,
      writes: [{ register: 'plan/notes', value: '复活尝试' }],
      knowledge: { frontier: {}, sparse: [] },
      maxLamport: Number(snapshotAfter.body.snapshot.maxLamport),
    });
    const pushAfter = await harness
      .request()
      .post('/api/sync/v1/push')
      .set('Authorization', `Bearer ${deviceToken}`)
      .send({ ops: [afterOp] });
    expect(pushAfter.status).toBe(200);
    expect(pushAfter.body.results[0].status).toBe('rejected_permanent');
    expect(pushAfter.body.results[0].code).toBe('ORPHANED_BY_PURGE');

    // 精确重放已应用操作仍先按幂等返回 duplicate
    const replayOp = await harness
      .request()
      .post('/api/sync/v1/push')
      .set('Authorization', `Bearer ${deviceToken}`)
      .send({ ops: [preOp] });
    expect(replayOp.status).toBe(200);
    expect(replayOp.body.results[0].status).toBe('duplicate');

    // blob 已不可下载
    const blobAfter = await harness
      .request()
      .get(`/api/sync/v1/blobs/${sha256}`)
      .set('Authorization', `Bearer ${deviceToken}`);
    expect(blobAfter.status).toBe(404);

    // 旧在线写路由找不到被清除计划
    const patchAfter = await harness
      .request()
      .patch(`/api/plans/${planId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: '不应存在' });
    expect([403, 404, 410]).toContain(patchAfter.status);
  });
});
