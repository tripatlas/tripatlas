/**
 * 跨实例离线迁移包与运营单计划迁移。
 *
 * 覆盖维护窗口要求、导出凭证撤销、导入 ID 冲突拒绝、附件/blob 落盘、分享令牌重建、
 * 同步库/实例 epoch 提升、包文件篡改拒绝，以及运营核验后的已绑定/未绑定单计划迁移。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { blobPath, blobRootForDataDir } from '../src/blob/store.js';
import { createLogger } from '../src/logger.js';
import { hashPassword } from '../src/lib/crypto.js';
import { readInstanceControl, readInstanceMirror } from '../src/instance/identity.js';
import {
  MIGRATION_PACKAGE_DATA,
  MIGRATION_PACKAGE_MANIFEST,
  exportAccountPackage,
  importAccountPackage,
} from '../src/modules/migration/accountPackage.js';
import { migratePlanForOperator } from '../src/modules/migration/operatorMigrate.js';
import { beginMaintenanceWindow, endMaintenanceWindow } from '../src/modules/syncLibrary/maintenanceWindow.js';
import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';

const harnesses: Harness[] = [];

async function setup(): Promise<Harness> {
  const harness = await createHarness();
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (harnesses.length > 0) {
    await harnesses.pop()!.cleanup();
  }
});

function auth(token: string): { Authorization: string } {
  return { Authorization: `Bearer ${token}` };
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function logger() {
  return createLogger({ level: 'error', format: 'json' });
}

async function queryOne<T extends Record<string, unknown>>(
  harness: Harness,
  sql: string,
  params: unknown[] = [],
): Promise<T | undefined> {
  const result = await harness.db.query<T>(sql, params as never[]);
  return result.rows[0];
}

function buildLocalRegisters(
  ownerMemberId: string,
  attachmentId: string,
  attachmentSha256: string,
  byteSize: number,
  title: string,
  fileName: string,
): Record<string, unknown> {
  const now = '2026-02-01T00:00:00.000Z';
  return {
    'plan/title': title,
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
    [`member/${ownerMemberId}/profile`]: { displayName: '迁移所有者', seq: 0 },
    [`member/${ownerMemberId}/role`]: 'owner',
    [`member/${ownerMemberId}/lifecycle`]: { status: 'active' },
    'expense/exp_transfer_1/revision': {
      occurredOn: '2026-02-01',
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
      note: '迁移账单内容',
      relatedExpenseId: null,
      budgetItemId: null,
      nodeKey: null,
    },
    'expense/exp_transfer_1/lifecycle': { deleted: false, deletedAt: null },
    [`attachment/${attachmentId}/meta`]: {
      fileName,
      mimeType: 'image/png',
      createdAt: now,
      byteSize,
      sha256: attachmentSha256,
    },
    [`attachment/${attachmentId}/lifecycle`]: { deleted: false, deletedAt: null },
  };
}

async function bindWithAttachment(
  harness: Harness,
  ownerToken: string,
  planId: string,
  ownerMemberId: string,
  suffix: string,
  title: string,
  fileName: string,
): Promise<{ deviceToken: string; libraryId: string; epoch: number; librarySeq: number; sha256: string; attachmentId: string }> {
  const bytes = Buffer.from(`migration-package-attachment-${suffix}`);
  const sha256 = sha256Hex(bytes);
  const attachmentId = `att_migrate_${suffix}`;
  const manifestHash = `manifest-migrate-${suffix}`;
  const api = harness.request();
  const issued = await api
    .post('/api/auth/device-credentials')
    .set(auth(ownerToken))
    .send({ label: `迁移测试设备 ${suffix}` });
  expect(issued.status).toBe(201);
  const deviceToken = String(issued.body.token);
  const begin = await api
    .post('/api/sync/v1/bind/begin')
    .set(auth(deviceToken))
    .send({ manifest_hash: manifestHash });
  expect(begin.status).toBe(201);
  const bindingSessionId = String(begin.body.binding_session_id);
  const previewToken = String(begin.body.preview_token);
  const preview = await api
    .post('/api/sync/v1/bind/preview')
    .set(auth(deviceToken))
    .send({
      binding_session_id: bindingSessionId,
      preview_token: previewToken,
      manifest_hash: manifestHash,
      local_plans: {
        [planId]: buildLocalRegisters(ownerMemberId, attachmentId, sha256, bytes.length, title, fileName),
      },
    });
  expect(preview.status).toBe(200);
  const previewHash = String(preview.body.preview_hash);
  const upload = await api
    .post(`/api/sync/v1/bind/${bindingSessionId}/blobs`)
    .set(auth(deviceToken))
    .set('x-preview-token', previewToken)
    .set('x-blob-sha256', sha256)
    .set('x-blob-mime', 'image/png')
    .set('Content-Type', 'application/octet-stream')
    .send(bytes);
  expect(upload.status).toBe(201);
  const confirm = await api
    .post('/api/sync/v1/bind/confirm')
    .set(auth(deviceToken))
    .send({
      binding_session_id: bindingSessionId,
      preview_token: previewToken,
      manifest_hash: manifestHash,
      preview_hash: previewHash,
    });
  expect(confirm.status).toBe(200);
  return {
    deviceToken,
    libraryId: String(confirm.body.library_id),
    epoch: Number(confirm.body.epoch),
    librarySeq: Number(confirm.body.library_seq),
    sha256,
    attachmentId,
  };
}

describe('跨实例离线迁移包', () => {
  it('导出/导入计划资源、blob、分享重建、epoch 与凭证撤销', async () => {
    const source = await setup();
    const target = await setup();
    const owner = await registerUser(source, 'migrate-owner@example.com', 'password-123', '迁移账号');
    await registerUser(target, 'existing-target@example.com', 'password-123', '已有目标用户');
    const title = '跨实例迁移计划';
    const fileName = '导出的票据.png';
    const { planId, ownerMemberId } = await createPlan(source, owner.token, title);
    const bound = await bindWithAttachment(source, owner.token, planId, ownerMemberId, 'roundtrip', title, fileName);

    // 更新计划备注并创建分享链接，验证正文与分享重建。
    await source.db.exec('UPDATE plans SET notes = ? WHERE id = ?', ['迁移计划正文备注', planId]);
    const share = await source
      .request()
      .post(`/api/plans/${planId}/share-links`)
      .set(auth(owner.token))
      .send({ include_notes: true });
    expect(share.status).toBe(201);
    const oldShareToken = String(share.body.token);
    expect((await source.request().get(`/api/public/plans/${oldShareToken}`)).status).toBe(200);

    const sourceLibraryBefore = await queryOne<{ epoch: number }>(
      source,
      'SELECT epoch FROM plan_libraries WHERE id = ?',
      [bound.libraryId],
    );
    expect(sourceLibraryBefore).toBeDefined();
    // 预置一份源库快照，验证导入后快照列与快照 JSON 内 epoch 同步提升。
    const seedEpoch = Number(sourceLibraryBefore!.epoch);
    await source.db.exec(
      `INSERT INTO sync_snapshots (id, library_id, epoch, library_seq, purge_watermark, snapshot_json, created_at)
       VALUES (?, ?, ?, ?, 0, ?, ?)`,
      [
        'snap_migration_seed',
        bound.libraryId,
        seedEpoch,
        bound.librarySeq,
        JSON.stringify({ library_id: bound.libraryId, epoch: seedEpoch, library_seq: bound.librarySeq }),
        new Date().toISOString(),
      ],
    );
    const packageDir = join(source.dir, 'account-migration-package');

    // 维护窗口未激活时拒绝导出。
    await expect(
      exportAccountPackage(
        { db: source.db, config: source.config, logger: logger() },
        { account: owner.userId, packageDir, reason: '运营核验导出' },
      ),
    ).rejects.toMatchObject({ code: 'MAINTENANCE_WINDOW_REQUIRED' });

    await beginMaintenanceWindow(source.db, { reason: '迁移导出', owner: 'ops' });
    const exported = await exportAccountPackage(
      { db: source.db, config: source.config, logger: logger() },
      { account: 'migrate-owner@example.com', packageDir, reason: '运营核验导出' },
    );
    expect(exported.primary_user_id).toBe(owner.userId);
    expect(exported.plans_count).toBe(1);
    expect(exported.libraries_count).toBe(1);
    expect(exported.blobs_count).toBe(1);
    expect(exported.attachments_count).toBeGreaterThanOrEqual(1);
    expect(exported.revoked_credentials.sessions).toBeGreaterThanOrEqual(1);
    expect(exported.revoked_credentials.deviceCredentials).toBeGreaterThanOrEqual(1);
    expect(existsSync(join(packageDir, MIGRATION_PACKAGE_MANIFEST))).toBe(true);
    expect(existsSync(join(packageDir, 'files', 'blobs', bound.sha256))).toBe(true);

    // 源实例旧会话与设备凭证已撤销。
    expect((await source.request().get('/api/me').set(auth(owner.token))).status).toBe(401);
    const deviceSnapshot = await source
      .request()
      .get('/api/sync/v1/snapshot')
      .set(auth(bound.deviceToken));
    expect([401, 403]).toContain(deviceSnapshot.status);

    // 导入也要求维护窗口。
    const importDeps = { db: target.db, config: target.config, logger: logger() };
    await expect(
      importAccountPackage(importDeps, { packageDir, reason: '运营核验导入' }),
    ).rejects.toMatchObject({ code: 'MAINTENANCE_WINDOW_REQUIRED' });

    await beginMaintenanceWindow(target.db, { reason: '迁移导入', owner: 'ops' });
    const imported = await importAccountPackage(importDeps, { packageDir, reason: '运营核验导入' });
    expect(imported.primary_user_id).toBe(owner.userId);
    expect(imported.plans_count).toBe(1);
    expect(imported.libraries_count).toBe(1);
    expect(imported.blobs_count).toBe(1);
    expect(imported.instance_epoch).toBeGreaterThanOrEqual(2);
    expect(imported.rebuilt_share_links).toHaveLength(1);
    expect(imported.rebuilt_share_links[0]!.url).not.toContain(oldShareToken);

    // 实例镜像与控制文件 epoch 同步提升。
    const mirror = await readInstanceMirror(target.db);
    const control = readInstanceControl(target.config.dataDir);
    expect(mirror?.epoch).toBe(imported.instance_epoch);
    expect(control?.epoch).toBe(imported.instance_epoch);
    expect(control?.instanceId).toBe(mirror?.instance_id);

    // 同步库 epoch 提升，状态与快照内 epoch 同步改写。
    const targetLibrary = await queryOne<{ id: string; epoch: number; account_user_id: string }>(
      target,
      'SELECT id, epoch, account_user_id FROM plan_libraries WHERE account_user_id = ?',
      [owner.userId],
    );
    expect(targetLibrary?.id).toBe(bound.libraryId);
    expect(Number(targetLibrary?.epoch)).toBe(Number(sourceLibraryBefore?.epoch) + 1);
    const stateRow = await queryOne<{ epoch: number }>(
      target,
      'SELECT epoch FROM sync_library_states WHERE library_id = ?',
      [bound.libraryId],
    );
    expect(Number(stateRow?.epoch)).toBe(Number(targetLibrary?.epoch));
    const snapshotRow = await queryOne<{ epoch: number; snapshot_json: string }>(
      target,
      'SELECT epoch, snapshot_json FROM sync_snapshots WHERE id = ?',
      ['snap_migration_seed'],
    );
    expect(snapshotRow).toBeDefined();
    expect(Number(snapshotRow?.epoch)).toBe(seedEpoch + 1);
    expect(JSON.parse(String(snapshotRow?.snapshot_json)).epoch).toBe(seedEpoch + 1);

    // 结束维护窗口后验证登录、计划与分享访问。
    await endMaintenanceWindow(target.db);
    // 导入用户口令被替换为不可用占位，不能直接用旧密码登录。
    const oldLogin = await target
      .request()
      .post('/api/auth/login')
      .send({ email: 'migrate-owner@example.com', password: 'password-123' });
    expect(oldLogin.status).toBe(401);
    // 运营重置口令后可登录并读取计划与分享。
    await target.db.exec('UPDATE users SET password_hash = ? WHERE id = ?', [
      await hashPassword('new-password-123'),
      owner.userId,
    ]);
    const newLogin = await target
      .request()
      .post('/api/auth/login')
      .send({ email: 'migrate-owner@example.com', password: 'new-password-123' });
    expect(newLogin.status).toBe(200);
    const importedToken = String(newLogin.body.token);
    const planRead = await target.request().get(`/api/plans/${planId}`).set(auth(importedToken));
    expect(planRead.status).toBe(200);
    expect(planRead.body.notes).toBe('迁移计划正文备注');
    const importedPlanOwner = await queryOne<{ owner_user_id: string }>(
      target,
      'SELECT owner_user_id FROM plans WHERE id = ?',
      [planId],
    );
    expect(importedPlanOwner?.owner_user_id).toBe(owner.userId);

    // 分享重建后旧 token 不可用，新 token 可公开访问。
    const newShareUrl = imported.rebuilt_share_links[0]!.url;
    const newShareToken = newShareUrl.split('/').pop()!;
    expect((await target.request().get(`/api/public/plans/${oldShareToken}`)).status).toBe(404);
    const publicRead = await target.request().get(`/api/public/plans/${newShareToken}`);
    expect(publicRead.status).toBe(200);

    // 附件文件已落盘且路径可读。
    const importedReceipt = await queryOne<{ storage_path: string; sha256: string; size_bytes: number }>(
      target,
      'SELECT storage_path, sha256, size_bytes FROM receipts WHERE plan_id = ? AND deleted_at IS NULL LIMIT 1',
      [planId],
    );
    expect(importedReceipt).toBeDefined();
    expect(existsSync(String(importedReceipt!.storage_path))).toBe(true);
    expect(readFileSync(String(importedReceipt!.storage_path)).byteLength).toBe(Number(importedReceipt!.size_bytes));
    expect(existsSync(blobPath(blobRootForDataDir(target.config.dataDir), bound.sha256))).toBe(true);

    // 同一包再次导入时 ID 冲突拒绝并写失败审计，数据保持不变。
    await beginMaintenanceWindow(target.db, { reason: '重复导入', owner: 'ops' });
    const conflict = await importAccountPackage(importDeps, { packageDir, reason: '重复导入' }).catch((error) => error);
    expect(conflict).toMatchObject({ status: 409, code: 'CONFLICT' });
    expect(conflict.details.reason).toBe('id_conflict');
    const failedAudit = await queryOne<{ action: string; result: string; reason: string }>(
      target,
      "SELECT action, result, reason FROM audit_log WHERE action = 'instance.migration.import' AND result = 'failed' ORDER BY created_at DESC LIMIT 1",
    );
    expect(failedAudit).toMatchObject({ action: 'instance.migration.import', result: 'failed', reason: 'id_conflict' });
    const planCount = await queryOne<{ c: number }>(target, 'SELECT COUNT(*) AS c FROM plans WHERE id = ?', [planId]);
    expect(Number(planCount?.c)).toBe(1);

    // 成功导出/导入审计存在且不包含正文内容与分享 token。
    const audits = await target.db.query<{ action: string; after_snapshot: string | null; reason: string | null }>(
      "SELECT action, after_snapshot, reason FROM audit_log WHERE action = 'instance.migration.import' AND result = 'success'",
    );
    expect(audits.rows).toHaveLength(1);
    expect(String(audits.rows[0]!.after_snapshot)).not.toContain('迁移计划正文备注');
    expect(String(audits.rows[0]!.after_snapshot)).not.toContain(newShareToken);
    const sourceExportAudit = await queryOne<{ after_snapshot: string | null }>(
      source,
      "SELECT after_snapshot FROM audit_log WHERE action = 'instance.migration.export' AND result = 'success' LIMIT 1",
    );
    expect(String(sourceExportAudit?.after_snapshot)).not.toContain('迁移计划正文备注');
    expect(String(sourceExportAudit?.after_snapshot)).not.toContain(oldShareToken);
  });

  it('拒绝被篡改或缺失文件的迁移包', async () => {
    const source = await setup();
    const target = await setup();
    const owner = await registerUser(source, 'tamper-owner@example.com', 'password-123', '篡改测试');
    await createPlan(source, owner.token, '篡改校验计划');
    await beginMaintenanceWindow(source.db, { reason: '导出', owner: 'ops' });
    const packageDir = join(source.dir, 'tamper-package');
    await exportAccountPackage(
      { db: source.db, config: source.config, logger: logger() },
      { account: owner.userId, packageDir, reason: '导出校验' },
    );

    // 修改 data.json 内容后哈希不再匹配。
    const dataPath = join(packageDir, MIGRATION_PACKAGE_DATA);
    writeFileSync(dataPath, `${readFileSync(dataPath, 'utf8')} `);

    await beginMaintenanceWindow(target.db, { reason: '导入', owner: 'ops' });
    const tampered = await importAccountPackage(
      { db: target.db, config: target.config, logger: logger() },
      { packageDir, reason: '导入校验' },
    ).catch((error) => error);
    expect(tampered).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(tampered.details.reason).toBe('migration_package_invalid');
    const planCount = await queryOne<{ c: number }>(target, 'SELECT COUNT(*) AS c FROM plans');
    expect(Number(planCount?.c)).toBe(0);
  });
});

describe('运营核验后的单计划迁移', () => {
  it('未绑定计划迁移到未加入的目标账号并写审计', async () => {
    const harness = await setup();
    const from = await registerUser(harness, 'ops-from@example.com', 'password-123', '原所有者');
    const to = await registerUser(harness, 'ops-to@example.com', 'password-123', '目标所有者');
    const { planId, ownerMemberId } = await createPlan(harness, from.token, '运营迁移未绑定计划');
    await harness.db.exec("UPDATE plans SET notes = '不应写入审计的正文' WHERE id = ?", [planId]);

    await expect(
      migratePlanForOperator(
        { db: harness.db, logger: logger() },
        {
          planId,
          fromAccount: from.userId,
          toAccount: 'ops-to@example.com',
          confirmPlanId: 'wrong-plan-id',
          reason: '运营核验',
        },
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    const report = await migratePlanForOperator(
      { db: harness.db, logger: logger() },
      {
        planId,
        fromAccount: 'ops-from@example.com',
        toAccount: 'ops-to@example.com',
        confirmPlanId: planId,
        reason: '工单核验迁移',
      },
    );
    expect(report.bound).toBe(false);
    expect(report.target_member_created).toBe(true);
    expect(report.from_user_id).toBe(from.userId);
    expect(report.to_user_id).toBe(to.userId);

    const plan = await queryOne<{ owner_user_id: string }>(harness, 'SELECT owner_user_id FROM plans WHERE id = ?', [planId]);
    expect(plan?.owner_user_id).toBe(to.userId);
    const members = await harness.db.query<{ member_id: string; role: string; user_id: string | null }>(
      `SELECT m.member_id, m.role, a.user_id
         FROM plan_members m LEFT JOIN plan_member_accounts a
           ON a.plan_id = m.plan_id AND a.member_id = m.member_id
        WHERE m.plan_id = ? ORDER BY m.seq`,
      [planId],
    );
    expect(members.rows.find((row) => row.member_id === ownerMemberId)).toMatchObject({ role: 'admin', user_id: from.userId });
    expect(members.rows.find((row) => row.member_id === report.to_member_id)).toMatchObject({
      role: 'owner',
      user_id: to.userId,
    });
    const audit = await queryOne<{ actor_user_id: string; result: string; reason: string; before_snapshot: string; after_snapshot: string }>(
      harness,
      "SELECT actor_user_id, result, reason, before_snapshot, after_snapshot FROM audit_log WHERE action = 'operator.plan.migrate'",
    );
    expect(audit?.actor_user_id).toBe('system:operator_migration');
    expect(audit?.result).toBe('success');
    expect(audit?.reason).toBe('工单核验迁移');
    expect(audit?.after_snapshot).not.toContain('不应写入审计的正文');

    // 来源账号已不是所有者，重复迁移会拒绝。
    await expect(
      migratePlanForOperator(
        { db: harness.db, logger: logger() },
        {
          planId,
          fromAccount: from.userId,
          toAccount: to.userId,
          confirmPlanId: planId,
          reason: '重复迁移',
        },
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('已绑定计划迁移并为未加入的目标账号创建 owner 成员与目标库', async () => {
    const harness = await setup();
    const from = await registerUser(harness, 'ops-bound-from@example.com', 'password-123', '原所有者');
    const to = await registerUser(harness, 'ops-bound-to@example.com', 'password-123', '目标账号');
    const { planId, ownerMemberId } = await createPlan(harness, from.token, '运营迁移已绑定计划');
    const bound = await bindWithAttachment(
      harness,
      from.token,
      planId,
      ownerMemberId,
      'operator',
      '运营迁移已绑定计划',
      '运营票据.png',
    );

    const report = await migratePlanForOperator(
      { db: harness.db, logger: logger() },
      {
        planId,
        fromAccount: from.userId,
        toAccount: to.userId,
        confirmPlanId: planId,
        reason: '跨账号运营核验',
      },
    );
    expect(report.bound).toBe(true);
    expect(report.target_member_created).toBe(true);
    expect(report.source_library_id).toBe(bound.libraryId);
    expect(report.target_library_id).not.toBe(bound.libraryId);
    expect(report.source_epoch).toBe(Number(bound.epoch) + 1);
    expect(report.target_epoch).toBe(2);
    expect(report.baseline_ops).toBeGreaterThan(0);
    expect(report.migrated_blobs).toBe(1);

    const binding = await queryOne<{ library_id: string; owner_user_id: string }>(
      harness,
      'SELECT library_id, owner_user_id FROM plan_library_bindings WHERE plan_id = ?',
      [planId],
    );
    expect(binding).toMatchObject({ library_id: report.target_library_id, owner_user_id: to.userId });
    const newOwner = await queryOne<{ role: string; user_id: string }>(
      harness,
      `SELECT m.role, a.user_id FROM plan_members m
         JOIN plan_member_accounts a ON a.plan_id = m.plan_id AND a.member_id = m.member_id
        WHERE m.plan_id = ? AND m.member_id = ?`,
      [planId, report.to_member_id],
    );
    expect(newOwner).toMatchObject({ role: 'owner', user_id: to.userId });
    const oldOwner = await queryOne<{ role: string }>(
      harness,
      'SELECT role FROM plan_members WHERE plan_id = ? AND member_id = ?',
      [planId, ownerMemberId],
    );
    expect(oldOwner?.role).toBe('admin');
    const sourceState = await queryOne<{ state_json: string }>(
      harness,
      'SELECT state_json FROM sync_library_states WHERE library_id = ?',
      [bound.libraryId],
    );
    const sourceStatePayload = JSON.parse(String(sourceState?.state_json)) as {
      plans: Record<string, unknown>;
      purgedPlanIds: string[];
    };
    expect(sourceStatePayload.plans[planId]).toBeUndefined();
    expect(sourceStatePayload.purgedPlanIds).toContain(planId);
    const targetState = await queryOne<{ state_json: string }>(
      harness,
      'SELECT state_json FROM sync_library_states WHERE library_id = ?',
      [report.target_library_id],
    );
    expect(String(targetState?.state_json)).toContain(planId);
    const targetRef = await queryOne<{ library_id: string }>(
      harness,
      'SELECT library_id FROM sync_blob_refs WHERE plan_id = ? AND sha256 = ?',
      [planId, bound.sha256],
    );
    expect(targetRef?.library_id).toBe(report.target_library_id);
    const audit = await queryOne<{ after_snapshot: string }>(
      harness,
      "SELECT after_snapshot FROM audit_log WHERE action = 'operator.plan.migrate' AND target_id = ?",
      [planId],
    );
    expect(audit?.after_snapshot).toContain(report.target_library_id);
    expect(audit?.after_snapshot).not.toContain('运营迁移已绑定计划');
  });
});
