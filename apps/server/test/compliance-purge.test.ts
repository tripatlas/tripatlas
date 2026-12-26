import { createHash } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { authorOp } from '@tripatlas/sync';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { blobPath, blobRootForDataDir } from '../src/blob/store.js';
import { createLogger } from '../src/logger.js';
import { purgeSingleEntity } from '../src/modules/compliance/purgeSingle.js';
import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function logger() {
  return createLogger({ level: 'error', format: 'json' });
}

async function insertVersion(
  harness: Harness,
  input: {
    id: string;
    planId: string;
    versionNo: number;
    deletedAt?: string | null;
    derivedFrom?: string | null;
    note?: string;
  },
): Promise<void> {
  await harness.db.exec(
    `INSERT INTO itinerary_versions
       (id, plan_id, version_no, display_order, data_json, phases_json, fingerprint,
        contract_version, renderer_version, source, import_level, derived_from_version_id, note, deleted_at, created_at)
     VALUES (?, ?, ?, ?, ?, '[]', ?, '1', '1', 'manual', 'L0', ?, ?, ?, ?)`,
    [
      input.id,
      input.planId,
      input.versionNo,
      input.versionNo,
      JSON.stringify({ title: '敏感行程正文' }),
      `fp-${input.id}`,
      input.derivedFrom ?? null,
      input.note ?? '敏感版本备注',
      input.deletedAt ?? null,
      '2026-01-01T00:00:00.000Z',
    ],
  );
}

async function insertExpense(
  harness: Harness,
  input: {
    id: string;
    planId: string;
    payerId: string;
    receipts?: string[];
    relatedExpenseId?: string | null;
    deletedAt?: string | null;
    note?: string;
  },
): Promise<void> {
  await harness.db.exec(
    `INSERT INTO expenses
       (id, plan_id, occurred_on, category, payment_method, payer_id, amount, amount_cny,
        currency, unit_basis, split_mode, participants_json, shares_json, note, receipts_json,
        related_expense_id, revision, deleted_at, created_at, updated_at)
     VALUES (?, ?, '2026-01-01', '餐饮', '现金', ?, 12000, 12000, 'CNY', 'per_item', 'equal', '[]', '{}', ?, ?, ?, 1, ?, ?, ?)`,
    [
      input.id,
      input.planId,
      input.payerId,
      input.note ?? '敏感账单备注',
      JSON.stringify(input.receipts ?? []),
      input.relatedExpenseId ?? null,
      input.deletedAt ?? null,
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    ],
  );
}

async function insertReceipt(
  harness: Harness,
  input: {
    id: string;
    planId: string;
    expenseId: string | null;
    storagePath: string;
    fileName: string;
    sha256?: string | null;
    deletedAt?: string | null;
  },
): Promise<void> {
  await harness.db.exec(
    `INSERT INTO receipts
       (id, plan_id, expense_id, storage_path, file_name, mime, size_bytes, sha256, created_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, 'image/png', 10, ?, ?, ?)`,
    [
      input.id,
      input.planId,
      input.expenseId,
      input.storagePath,
      input.fileName,
      input.sha256 ?? null,
      '2026-01-01T00:00:00.000Z',
      input.deletedAt ?? null,
    ],
  );
}

function buildBoundRegisters(
  ownerMemberId: string,
  attachmentId: string,
  attachmentSha256: string,
  byteSize: number,
): Record<string, unknown> {
  const now = '2026-01-01T00:00:00.000Z';
  return {
    'plan/title': '合规清除绑定计划',
    'plan/origin': '昆明',
    'plan/destinations': ['大理'],
    'plan/dates': { from: null, to: null },
    'plan/travelers': 2,
    'plan/budget': { minYuan: null, maxYuan: null },
    'plan/preferences': {},
    'plan/accommodationStandard': null,
    'plan/memberRoles': [],
    'plan/notes': '计划正文不应出现在审计',
    'plan/lifecycle': { deleted: false, deletedAt: null },
    'plan/activeVersionId': null,
    [`member/${ownerMemberId}/profile`]: { displayName: '合规测试用户', seq: 0 },
    [`member/${ownerMemberId}/role`]: 'owner',
    [`member/${ownerMemberId}/lifecycle`]: { status: 'active' },
    'expense/exp_compliance_1/revision': {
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
      note: '绑定账单敏感正文',
      relatedExpenseId: null,
      budgetItemId: null,
      nodeKey: null,
    },
    'expense/exp_compliance_1/lifecycle': { deleted: false, deletedAt: null },
    [`attachment/${attachmentId}/meta`]: {
      fileName: '敏感票据文件名.png',
      mimeType: 'image/png',
      createdAt: now,
      byteSize,
      sha256: attachmentSha256,
    },
    [`attachment/${attachmentId}/lifecycle`]: { deleted: false, deletedAt: null },
  };
}

describe('后台合规单条数据物理清除', () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await createHarness();
  });

  afterAll(async () => {
    await harness.cleanup();
  });

  it('未绑定计划：清除已墓碑账单并级联票据文件，拒绝未墓碑实体且保留最小审计', async () => {
    const { token, userId } = await registerUser(harness, 'compliance-unbound@example.com');
    const { planId, ownerMemberId } = await createPlan(harness, token, '未绑定合规计划');
    await insertVersion(harness, {
      id: 'ver_active',
      planId,
      versionNo: 1,
      deletedAt: '2026-01-02T00:00:00.000Z',
    });
    await insertVersion(harness, { id: 'ver_tomb', planId, versionNo: 2, deletedAt: '2026-01-02T00:00:00.000Z' });

    const receiptFile = join(harness.dir, 'legacy-receipt.png');
    writeFileSync(receiptFile, 'legacy-receipt-content');
    const receiptFile2 = join(harness.dir, 'legacy-receipt-2.png');
    writeFileSync(receiptFile2, 'legacy-receipt-content-2');
    await insertReceipt(harness, {
      id: 'att_keep',
      planId,
      expenseId: 'exp_active',
      storagePath: receiptFile2,
      fileName: '保留票据.png',
    });
    await insertExpense(harness, {
      id: 'exp_active',
      planId,
      payerId: ownerMemberId,
      receipts: ['att_keep'],
      note: '保留账单备注',
    });
    await insertReceipt(harness, {
      id: 'att_tomb',
      planId,
      expenseId: 'exp_tomb',
      storagePath: receiptFile,
      fileName: '敏感文件名.png',
      deletedAt: '2026-01-02T00:00:00.000Z',
    });
    await insertExpense(harness, {
      id: 'exp_tomb',
      planId,
      payerId: ownerMemberId,
      receipts: ['att_tomb'],
      deletedAt: '2026-01-02T00:00:00.000Z',
      note: '极敏感账单备注',
    });

    const activeAttempt = await purgeSingleEntity(
      { db: harness.db, config: harness.config, logger: logger() },
      { planId, kind: 'expense', entityId: 'exp_active', reason: 'gdpr-request' },
    );
    expect(activeAttempt.status).toBe('blocked');
    expect(activeAttempt.blockers).toEqual([{ code: 'entity_not_tombstoned', count: 1 }]);
    expect(activeAttempt.deleted_projection_rows).toBe(0);

    const dryRun = await purgeSingleEntity(
      { db: harness.db, config: harness.config, logger: logger() },
      { planId, kind: 'expense', entityId: 'exp_tomb', reason: 'gdpr-request', dryRun: true },
    );
    expect(dryRun.status).toBe('would_purge');
    expect(existsSync(receiptFile)).toBe(true);

    const purged = await purgeSingleEntity(
      { db: harness.db, config: harness.config, logger: logger() },
      { planId, kind: 'expense', entityId: 'exp_tomb', reason: 'gdpr-request' },
    );
    expect(purged.status).toBe('purged');
    expect(purged.library_id).toBeNull();
    expect(purged.deleted_projection_rows).toBe(1);
    expect(purged.deleted_receipts).toBe(1);
    expect(purged.deleted_attachment_count).toBe(1);
    expect(purged.released_receipt_files).toBe(1);
    expect(existsSync(receiptFile)).toBe(false);
    expect(existsSync(receiptFile2)).toBe(true);

    const expenseCount = await harness.db.query<{ c: number }>(
      'SELECT COUNT(*) AS c FROM expenses WHERE plan_id = ? AND id = ?',
      [planId, 'exp_tomb'],
    );
    expect(Number(expenseCount.rows[0]?.c)).toBe(0);
    const receiptCount = await harness.db.query<{ c: number }>(
      'SELECT COUNT(*) AS c FROM receipts WHERE plan_id = ? AND id = ?',
      [planId, 'att_tomb'],
    );
    expect(Number(receiptCount.rows[0]?.c)).toBe(0);
    expect(userId).not.toBe(ownerMemberId);

    const audit = await harness.db.query<{
      actor_user_id: string;
      actor_role: string;
      action: string;
      target_type: string;
      target_id: string;
      result: string;
      reason: string;
      after_snapshot: string;
      before_snapshot: string | null;
      payload_summary: string;
    }>(
      `SELECT actor_user_id, actor_role, action, target_type, target_id, result, reason,
              after_snapshot, before_snapshot, payload_summary
         FROM audit_log
        WHERE action = 'compliance.data.purge' AND target_id IN ('exp_active', 'exp_tomb')
        ORDER BY created_at ASC, id ASC`,
    );
    expect(audit.rows).toHaveLength(2);
    const failed = audit.rows[0];
    expect(failed?.result).toBe('failed');
    expect(failed?.reason).toBe('entity_not_tombstoned');
    const success = audit.rows[1];
    expect(success?.actor_user_id).toBe('system:compliance');
    expect(success?.actor_role).toBe('system');
    expect(success?.target_type).toBe('expense');
    expect(success?.result).toBe('success');
    expect(success?.reason).toBe('gdpr-request');
    expect(success?.before_snapshot).toBeNull();
    const serializedAudit = JSON.stringify(audit.rows);
    expect(serializedAudit).not.toContain('极敏感账单备注');
    expect(serializedAudit).not.toContain('敏感文件名');
    expect(serializedAudit).not.toContain('敏感行程');
    expect(success?.after_snapshot).toContain('deleted_receipts');
  });

  it('行程版本引用检查：生效指针、派生版本、草稿基线/采纳与冻结分享阻塞清除', async () => {
    const { token } = await registerUser(harness, 'compliance-version@example.com');
    const { planId, ownerMemberId } = await createPlan(harness, token, '版本引用计划');
    await insertVersion(harness, { id: 'ver_target', planId, versionNo: 1, deletedAt: '2026-01-02T00:00:00.000Z' });
    await insertVersion(harness, {
      id: 'ver_derived',
      planId,
      versionNo: 2,
      derivedFrom: 'ver_target',
    });
    await harness.db.exec('UPDATE plans SET active_version_id = ? WHERE id = ?', ['ver_target', planId]);
    await harness.db.exec(
      `INSERT INTO drafts
         (id, plan_id, version_no, base_version_id, payload, source_channel, status, created_at, expires_at,
          updated_at, writer_id)
       VALUES ('draft_ref', ?, 1, ?, '{}', 'manual', 'pending', '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z',
               '2026-01-01T00:00:00.000Z', 'server')`,
      [planId, 'ver_target'],
    );
    await harness.db.exec(
      `INSERT INTO share_links
         (id, plan_id, token_hash, created_by, mode, frozen_version_id, revoked, created_at)
       VALUES ('share_ref', ?, 'hash-ref', ?, 'frozen', ?, 0, '2026-01-01T00:00:00.000Z')`,
      [planId, ownerMemberId, 'ver_target'],
    );

    const blocked = await purgeSingleEntity(
      { db: harness.db, config: harness.config, logger: logger() },
      { planId, kind: 'itinerary_version', entityId: 'ver_target', reason: 'compliance' },
    );
    expect(blocked.status).toBe('blocked');
    expect(blocked.blockers).toEqual(
      expect.arrayContaining([
        { code: 'active_version_pointer', count: 1 },
        { code: 'derived_version_reference', count: 1 },
        { code: 'draft_version_reference', count: 1 },
        { code: 'frozen_share_reference', count: 1 },
      ]),
    );

    await harness.db.exec("UPDATE plans SET active_version_id = NULL WHERE id = ?", [planId]);
    await harness.db.exec("UPDATE itinerary_versions SET derived_from_version_id = NULL WHERE id = 'ver_derived'");
    await harness.db.exec("DELETE FROM drafts WHERE id = 'draft_ref'");
    await harness.db.exec("UPDATE share_links SET revoked = 1 WHERE id = 'share_ref'");

    const purged = await purgeSingleEntity(
      { db: harness.db, config: harness.config, logger: logger() },
      { planId, kind: 'itinerary_version', entityId: 'ver_target', reason: 'compliance' },
    );
    expect(purged.status).toBe('purged');
    expect(purged.deleted_projection_rows).toBe(1);
    const remaining = await harness.db.query<{ c: number }>(
      'SELECT COUNT(*) AS c FROM itinerary_versions WHERE id = ?',
      ['ver_target'],
    );
    expect(Number(remaining.rows[0]?.c)).toBe(0);
    const kept = await harness.db.query<{ c: number }>(
      'SELECT COUNT(*) AS c FROM itinerary_versions WHERE id = ?',
      ['ver_derived'],
    );
    expect(Number(kept.rows[0]?.c)).toBe(1);
  });

  it('票据引用检查：被其他账单引用时阻止，解除后可变墓碑清除', async () => {
    const { token } = await registerUser(harness, 'compliance-attachment@example.com');
    const { planId, ownerMemberId } = await createPlan(harness, token, '票据引用计划');
    const file = join(harness.dir, 'shared-attachment.png');
    writeFileSync(file, 'shared-attachment');
    await insertReceipt(harness, {
      id: 'att_direct',
      planId,
      expenseId: null,
      storagePath: file,
      fileName: '共享票据.png',
      deletedAt: '2026-01-02T00:00:00.000Z',
    });
    await insertExpense(harness, {
      id: 'exp_ref',
      planId,
      payerId: ownerMemberId,
      receipts: ['att_direct'],
    });

    const blocked = await purgeSingleEntity(
      { db: harness.db, config: harness.config, logger: logger() },
      { planId, kind: 'attachment', entityId: 'att_direct', reason: 'compliance' },
    );
    expect(blocked.status).toBe('blocked');
    expect(blocked.blockers).toEqual([{ code: 'attachment_expense_reference', count: 1 }]);

    await harness.db.exec("UPDATE expenses SET receipts_json = '[]' WHERE id = 'exp_ref'");
    const purged = await purgeSingleEntity(
      { db: harness.db, config: harness.config, logger: logger() },
      { planId, kind: 'attachment', entityId: 'att_direct', reason: 'compliance' },
    );
    expect(purged.status).toBe('purged');
    expect(purged.deleted_receipts).toBe(1);
    expect(purged.released_receipt_files).toBe(1);
    expect(existsSync(file)).toBe(false);
  });

  it('已绑定计划：移除寄存器与历史内容、提升 epoch 压缩日志并回收 blob/回执', async () => {
    const bytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('compliance-bound-attachment-bytes'),
    ]);
    const sha256 = sha256Hex(bytes);
    const attachmentId = 'att_compliance_1';
    const manifestHash = `manifest-compliance-${Date.now()}`;

    const { token: ownerToken } = await registerUser(harness, 'compliance-bound@example.com');
    const { planId, ownerMemberId } = await createPlan(harness, ownerToken, '合规清除绑定计划');
    const issued = await harness
      .request()
      .post('/api/auth/device-credentials')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ label: '合规测试设备' });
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
          [planId]: buildBoundRegisters(ownerMemberId, attachmentId, sha256, bytes.length),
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

    const snapshotBefore = await harness
      .request()
      .get('/api/sync/v1/snapshot')
      .set('Authorization', `Bearer ${deviceToken}`);
    expect(snapshotBefore.status).toBe(200);
    const maxLamport = Number(snapshotBefore.body.snapshot.maxLamport);
    const baselineKnowledge = snapshotBefore.body.snapshot.knowledge;

    const deleteOp = authorOp({
      protocolVersion: 1,
      mergeRulesVersion: 1,
      libraryId,
      planId,
      replicaId: 'compliance-device',
      replicaSeq: 1,
      actorMemberId: ownerMemberId,
      writes: [
        { register: 'expense/exp_compliance_1/lifecycle', value: { deleted: true, deletedAt: '2026-01-02T00:00:00.000Z' } },
        { register: `attachment/${attachmentId}/lifecycle`, value: { deleted: true, deletedAt: '2026-01-02T00:00:00.000Z' } },
      ],
      knowledge: baselineKnowledge,
      maxLamport,
    });
    const push = await harness
      .request()
      .post('/api/sync/v1/push')
      .set('Authorization', `Bearer ${deviceToken}`)
      .send({ ops: [deleteOp] });
    expect(push.status).toBe(200);
    expect(push.body.results[0].status).toBe('accepted');

    const tombstoneCheck = await harness.db.query<{ deleted_at: string | null }>(
      'SELECT deleted_at FROM expenses WHERE plan_id = ? AND id = ?',
      [planId, 'exp_compliance_1'],
    );
    expect(tombstoneCheck.rows[0]?.deleted_at).not.toBeNull();

    await harness.db.exec(
      `INSERT INTO sync_command_receipts
         (library_id, idempotency_key, plan_id, op_type, status, code, op_id, library_seq, response_json, created_at)
       VALUES (?, 'cmd-key-1', ?, 'expense.update', 'applied', NULL, NULL, NULL, ?, ?)`,
      [
        libraryId,
        planId,
        JSON.stringify({ expense_id: 'exp_compliance_1', note: '绑定账单敏感正文', file_name: '敏感票据文件名.png' }),
        '2026-01-02T00:00:00.000Z',
      ],
    );
    await harness.db.exec(
      `INSERT INTO online_write_receipts
         (idempotency_key, owner_id, plan_id, operation, result_id, created_at)
       VALUES ('compliance-online-receipt', ?, ?, 'expense.create', 'exp_compliance_1', ?)`,
      [ownerMemberId, planId, '2026-01-02T00:00:00.000Z'],
    );

    const blobRoot = blobRootForDataDir(harness.config.dataDir);
    expect(existsSync(blobPath(blobRoot, sha256))).toBe(true);

    const report = await purgeSingleEntity(
      { db: harness.db, config: harness.config, logger: logger() },
      {
        planId,
        kind: 'expense',
        entityId: 'exp_compliance_1',
        reason: 'compliance-erasure-ticket-42',
      },
    );
    expect(report.status).toBe('purged');
    expect(report.library_id).toBe(libraryId);
    expect(report.epoch).toBe(oldEpoch + 1);
    expect(report.deleted_projection_rows).toBe(1);
    expect(report.deleted_receipts).toBe(1);
    expect(report.deleted_attachment_count).toBe(1);
    expect(report.compacted_ops).toBeGreaterThan(0);
    expect(report.redacted_command_receipts).toBe(1);
    expect(report.released_blobs).toBe(1);
    expect(report.blockers).toEqual([]);

    const count = async (sql: string, params: unknown[]): Promise<number> => {
      const result = await harness.db.query<{ c: number }>(sql, params as never[]);
      return Number(result.rows[0]?.c ?? 0);
    };
    expect(await count('SELECT COUNT(*) AS c FROM expenses WHERE plan_id = ? AND id = ?', [planId, 'exp_compliance_1'])).toBe(0);
    expect(await count('SELECT COUNT(*) AS c FROM receipts WHERE plan_id = ? AND id = ?', [planId, attachmentId])).toBe(0);
    expect(await count('SELECT COUNT(*) AS c FROM sync_blob_refs WHERE library_id = ? AND plan_id = ?', [libraryId, planId])).toBe(0);
    expect(await count('SELECT COUNT(*) AS c FROM sync_blobs WHERE sha256 = ?', [sha256])).toBe(0);
    expect(await count('SELECT COUNT(*) AS c FROM sync_ops WHERE library_id = ?', [libraryId])).toBe(0);
    expect(await count('SELECT COUNT(*) AS c FROM online_write_receipts WHERE plan_id = ?', [planId])).toBe(0);
    expect(existsSync(blobPath(blobRoot, sha256))).toBe(false);

    const stateRow = await harness.db.query<{ state_json: string; epoch: number }>(
      'SELECT state_json, epoch FROM sync_library_states WHERE library_id = ?',
      [libraryId],
    );
    expect(Number(stateRow.rows[0]?.epoch)).toBe(oldEpoch + 1);
    const stateJson = String(stateRow.rows[0]?.state_json ?? '');
    expect(stateJson).not.toContain('expense/exp_compliance_1');
    expect(stateJson).not.toContain(`attachment/${attachmentId}`);
    expect(stateJson).not.toContain('绑定账单敏感正文');
    expect(stateJson).not.toContain('敏感票据文件名');

    const snapshotRows = await harness.db.query<{ snapshot_json: string; epoch: number }>(
      'SELECT snapshot_json, epoch FROM sync_snapshots WHERE library_id = ?',
      [libraryId],
    );
    expect(snapshotRows.rows).toHaveLength(1);
    expect(Number(snapshotRows.rows[0]?.epoch)).toBe(oldEpoch + 1);
    const snapshotJson = String(snapshotRows.rows[0]?.snapshot_json ?? '');
    expect(snapshotJson).not.toContain('expense/exp_compliance_1');
    expect(snapshotJson).not.toContain(`attachment/${attachmentId}`);
    expect(snapshotJson).not.toContain('绑定账单敏感正文');
    expect(snapshotJson).not.toContain('敏感票据文件名');

    const receiptRow = await harness.db.query<{ response_json: string }>(
      "SELECT response_json FROM sync_command_receipts WHERE library_id = ? AND idempotency_key = 'cmd-key-1'",
      [libraryId],
    );
    expect(receiptRow.rows).toHaveLength(1);
    expect(String(receiptRow.rows[0]?.response_json)).toContain('"purged":true');
    expect(String(receiptRow.rows[0]?.response_json)).not.toContain('绑定账单敏感正文');

    const quota = await harness.db.query<{ blob_count: number }>(
      'SELECT blob_count FROM sync_quota_usage WHERE library_id = ?',
      [libraryId],
    );
    expect(Number(quota.rows[0]?.blob_count)).toBe(0);

    const snapshotAfter = await harness
      .request()
      .get('/api/sync/v1/snapshot')
      .set('Authorization', `Bearer ${deviceToken}`);
    expect(snapshotAfter.status).toBe(200);
    expect(Number(snapshotAfter.body.epoch)).toBe(oldEpoch + 1);
    const snapshotRegisters = snapshotAfter.body.snapshot.plans[planId].registers as Record<string, unknown>;
    expect(Object.keys(snapshotRegisters).some((register) => register.startsWith('expense/exp_compliance_1/'))).toBe(false);
    expect(Object.keys(snapshotRegisters).some((register) => register.startsWith(`attachment/${attachmentId}/`))).toBe(false);

    const blobAfter = await harness
      .request()
      .get(`/api/sync/v1/blobs/${sha256}`)
      .set('Authorization', `Bearer ${deviceToken}`);
    expect(blobAfter.status).toBe(404);

    const audit = await harness.db.query<{
      actor_user_id: string;
      action: string;
      target_type: string;
      target_id: string;
      result: string;
      reason: string;
      after_snapshot: string;
    }>(
      `SELECT actor_user_id, action, target_type, target_id, result, reason, after_snapshot
         FROM audit_log
        WHERE action = 'compliance.data.purge' AND target_id = 'exp_compliance_1'`,
    );
    expect(audit.rows).toHaveLength(1);
    const auditRow = audit.rows[0];
    expect(auditRow?.actor_user_id).toBe('system:compliance');
    expect(auditRow?.target_type).toBe('expense');
    expect(auditRow?.result).toBe('success');
    expect(auditRow?.reason).toBe('compliance-erasure-ticket-42');
    expect(String(auditRow?.after_snapshot)).toContain(libraryId);
    expect(JSON.stringify(auditRow)).not.toContain('绑定账单敏感正文');
    expect(JSON.stringify(auditRow)).not.toContain('敏感票据文件名');
    expect(JSON.stringify(auditRow)).not.toContain('计划正文不应出现在审计');

    // 重复清除：目标投影已不存在时返回未找到，不重复写审计。
    await expect(
      purgeSingleEntity(
        { db: harness.db, config: harness.config, logger: logger() },
        { planId, kind: 'expense', entityId: 'exp_compliance_1', reason: 'again' },
      ),
    ).rejects.toThrow();
  });
});
