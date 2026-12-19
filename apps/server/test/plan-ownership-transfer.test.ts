/**
 * 计划跨账号所有权转移。
 *
 * 覆盖未绑定计划的在线角色交换，以及已绑定计划的完整同步库迁移：
 * 基线日志、合并态、快照、投影、附件 blob 引用、配额、epoch 提升与审计，
 * 并在存在阻塞（匿名成员、同账号、未解决冲突、目标配额不足）时拒绝且不改动数据。
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';

import { authorOp, type CausalContext } from '@tripatlas/sync';
import { afterEach, describe, expect, it } from 'vitest';

import { blobPath, blobRootForDataDir } from '../src/blob/store.js';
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

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function auth(token: string): { Authorization: string } {
  return { Authorization: `Bearer ${token}` };
}

async function queryOne<T extends Record<string, unknown>>(
  harness: Harness,
  sql: string,
  params: unknown[] = [],
): Promise<T | undefined> {
  const result = await harness.db.query<T>(sql, params as never[]);
  return result.rows[0];
}

async function countRows(harness: Harness, sql: string, params: unknown[] = []): Promise<number> {
  const row = await queryOne<{ c: number }>(harness, sql, params);
  return Number(row?.c ?? 0);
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
): Promise<{
  deviceToken: string;
  libraryId: string;
  epoch: number;
  librarySeq: number;
  baselineOps: number;
  sha256: string;
  attachmentId: string;
}> {
  const bytes = Buffer.from(`transfer-attachment-bytes-${suffix}`);
  const sha256 = sha256Hex(bytes);
  const attachmentId = `att_transfer_${suffix}`;
  const manifestHash = `manifest-transfer-${suffix}`;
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
        [planId]: buildLocalRegisters(
          ownerMemberId,
          attachmentId,
          sha256,
          bytes.length,
          title,
          fileName,
        ),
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
    baselineOps: Number(confirm.body.baseline_ops),
    sha256,
    attachmentId,
  };
}

async function inviteAndAccept(
  harness: Harness,
  planId: string,
  inviterToken: string,
  inviteeToken: string,
  role: 'admin' | 'participant',
): Promise<string> {
  const api = harness.request();
  const invitation = await api
    .post(`/api/plans/${planId}/members/invitations`)
    .set(auth(inviterToken))
    .send({ role, max_uses: 1 });
  expect(invitation.status).toBe(201);
  const token = String(invitation.body.token);
  const accepted = await api
    .post(`/api/invitations/${token}/accept`)
    .set(auth(inviteeToken))
    .send({});
  expect(accepted.status).toBe(200);
  return String(accepted.body.id);
}

describe('计划跨账号所有权转移', () => {
  it('已绑定计划迁移日志/快照/投影/blob/配额/epoch 并写入审计', async () => {
    const harness = await setup();
    const owner = await registerUser(harness, 'transfer-owner@example.com', 'password-123', '迁移所有者');
    const target = await registerUser(harness, 'transfer-target@example.com', 'password-123', '迁移接收者');
    const title = '跨账号迁移计划';
    const fileName = '迁移票据.png';
    const { planId, ownerMemberId } = await createPlan(harness, owner.token, title);
    const bound = await bindWithAttachment(
      harness,
      owner.token,
      planId,
      ownerMemberId,
      'success',
      title,
      fileName,
    );
    const targetMemberId = await inviteAndAccept(harness, planId, owner.token, target.token, 'admin');
    const api = harness.request();

    // 预置一张源库命令回执，验证迁移后按计划清理。
    const now = new Date().toISOString();
    await harness.db.exec(
      `INSERT INTO sync_command_receipts
         (library_id, idempotency_key, plan_id, op_type, status, code, op_id, library_seq, response_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [bound.libraryId, 'transfer-source-receipt', planId, 'member.accept', 'applied', 'ok', 'op_receipt_1', 1, '{}', now],
    );

    const transferred = await api
      .post(`/api/plans/${planId}/transfer-ownership`)
      .set(auth(owner.token))
      .send({ to_member_id: targetMemberId });
    expect(transferred.status).toBe(200);
    expect(transferred.body.sync_bound).toBe(true);

    // 计划归属与成员角色。
    const planRow = await queryOne<{ owner_user_id: string }>(
      harness,
      'SELECT owner_user_id FROM plans WHERE id = ?',
      [planId],
    );
    expect(planRow?.owner_user_id).toBe(target.userId);
    const memberRows = await harness.db.query<{ member_id: string; role: string }>(
      'SELECT member_id, role FROM plan_members WHERE plan_id = ? ORDER BY seq',
      [planId],
    );
    expect(memberRows.rows.find((row) => row.member_id === ownerMemberId)?.role).toBe('admin');
    expect(memberRows.rows.find((row) => row.member_id === targetMemberId)?.role).toBe('owner');

    // 绑定迁移到目标账号新建的同步库。
    const binding = await queryOne<{
      library_id: string;
      owner_user_id: string;
      binding_session_id: string | null;
      baseline_seq: number;
      backfill_status: string;
    }>(
      harness,
      'SELECT library_id, owner_user_id, binding_session_id, baseline_seq, backfill_status FROM plan_library_bindings WHERE plan_id = ?',
      [planId],
    );
    expect(binding).toBeDefined();
    expect(binding!.library_id).not.toBe(bound.libraryId);
    expect(binding!.owner_user_id).toBe(target.userId);
    expect(binding!.binding_session_id).toMatch(/^bind/);
    expect(binding!.backfill_status).toBe('complete');
    const targetLibraryId = binding!.library_id;

    const sourceLibrary = await queryOne<{ account_user_id: string; epoch: number; library_seq: number }>(
      harness,
      'SELECT account_user_id, epoch, library_seq FROM plan_libraries WHERE id = ?',
      [bound.libraryId],
    );
    expect(sourceLibrary?.account_user_id).toBe(owner.userId);
    expect(Number(sourceLibrary?.epoch)).toBe(bound.epoch + 1);

    const targetLibrary = await queryOne<{ account_user_id: string; epoch: number; library_seq: number }>(
      harness,
      'SELECT account_user_id, epoch, library_seq FROM plan_libraries WHERE id = ?',
      [targetLibraryId],
    );
    expect(targetLibrary?.account_user_id).toBe(target.userId);
    expect(Number(targetLibrary?.epoch)).toBe(2);
    expect(Number(binding!.baseline_seq)).toBe(Number(targetLibrary?.library_seq));

    // 源库合并态移除计划并记录 purgedPlanIds；目标库合并态包含计划与角色变更。
    const sourceStateRow = await queryOne<{ state_json: string }>(
      harness,
      'SELECT state_json FROM sync_library_states WHERE library_id = ?',
      [bound.libraryId],
    );
    const sourceState = JSON.parse(String(sourceStateRow?.state_json)) as {
      plans: Record<string, unknown>;
      purgedPlanIds: string[];
    };
    expect(sourceState.plans[planId]).toBeUndefined();
    expect(sourceState.purgedPlanIds).toContain(planId);

    const targetStateRow = await queryOne<{ state_json: string }>(
      harness,
      'SELECT state_json FROM sync_library_states WHERE library_id = ?',
      [targetLibraryId],
    );
    const targetState = JSON.parse(String(targetStateRow?.state_json)) as {
      libraryId: string;
      plans: Record<string, { registers: Record<string, Array<{ value: unknown }>> }>;
    };
    expect(targetState.libraryId).toBe(targetLibraryId);
    const registers = targetState.plans[planId]?.registers;
    expect(registers).toBeDefined();
    expect(registers?.['plan/title']?.[0]?.value).toBe(title);
    expect(registers?.[`member/${ownerMemberId}/role`]?.[0]?.value).toBe('admin');
    expect(registers?.[`member/${targetMemberId}/role`]?.[0]?.value).toBe('owner');
    expect(registers?.[`attachment/${bound.attachmentId}/meta`]?.[0]?.value).toBeTruthy();

    // 源库日志、回执、冲突、资格记录清理；目标库生成基线日志并保留。
    expect(
      await countRows(harness, 'SELECT COUNT(*) AS c FROM sync_ops WHERE library_id = ? AND plan_id = ?', [
        bound.libraryId,
        planId,
      ]),
    ).toBe(0);
    expect(
      await countRows(harness, 'SELECT COUNT(*) AS c FROM sync_op_receipts WHERE library_id = ? AND plan_id = ?', [
        bound.libraryId,
        planId,
      ]),
    ).toBe(0);
    expect(
      await countRows(harness, 'SELECT COUNT(*) AS c FROM sync_command_receipts WHERE library_id = ? AND plan_id = ?', [
        bound.libraryId,
        planId,
      ]),
    ).toBe(0);
    expect(
      await countRows(harness, 'SELECT COUNT(*) AS c FROM sync_conflicts WHERE library_id = ? AND plan_id = ?', [
        bound.libraryId,
        planId,
      ]),
    ).toBe(0);
    expect(
      await countRows(harness, 'SELECT COUNT(*) AS c FROM plan_sync_eligibility WHERE plan_id = ?', [planId]),
    ).toBe(0);
    const targetBaselineOps = await countRows(
      harness,
      "SELECT COUNT(*) AS c FROM sync_ops WHERE library_id = ? AND plan_id = ? AND op_type = 'baseline'",
      [targetLibraryId, planId],
    );
    expect(targetBaselineOps).toBeGreaterThan(0);
    expect(targetBaselineOps).toBe(Number(targetLibrary?.library_seq));

    // 快照：源库新代次快照不再包含该计划，目标库快照包含该计划。
    const sourceSnapshotRow = await queryOne<{ snapshot_json: string; epoch: number }>(
      harness,
      'SELECT snapshot_json, epoch FROM sync_snapshots WHERE library_id = ? ORDER BY library_seq DESC, created_at DESC LIMIT 1',
      [bound.libraryId],
    );
    expect(Number(sourceSnapshotRow?.epoch)).toBe(bound.epoch + 1);
    const sourceSnapshot = JSON.parse(String(sourceSnapshotRow?.snapshot_json)) as {
      snapshot: { plans: Record<string, unknown>; purgedPlanIds: string[] };
    };
    expect(sourceSnapshot.snapshot.plans[planId]).toBeUndefined();
    expect(sourceSnapshot.snapshot.purgedPlanIds).toContain(planId);

    const targetSnapshotRow = await queryOne<{ snapshot_json: string; epoch: number }>(
      harness,
      'SELECT snapshot_json, epoch FROM sync_snapshots WHERE library_id = ? ORDER BY library_seq DESC, created_at DESC LIMIT 1',
      [targetLibraryId],
    );
    expect(Number(targetSnapshotRow?.epoch)).toBe(2);
    const targetSnapshot = JSON.parse(String(targetSnapshotRow?.snapshot_json)) as {
      snapshot: { plans: Record<string, unknown> };
    };
    expect(targetSnapshot.snapshot.plans[planId]).toBeTruthy();

    // blob 引用迁移，物理文件保留，配额按库统计。
    expect(
      await countRows(harness, 'SELECT COUNT(*) AS c FROM sync_blob_refs WHERE library_id = ? AND plan_id = ?', [
        bound.libraryId,
        planId,
      ]),
    ).toBe(0);
    expect(
      await countRows(harness, 'SELECT COUNT(*) AS c FROM sync_blob_refs WHERE library_id = ? AND plan_id = ?', [
        targetLibraryId,
        planId,
      ]),
    ).toBeGreaterThan(0);
    expect(existsSync(blobPath(blobRootForDataDir(harness.config.dataDir), bound.sha256))).toBe(true);

    const sourceQuota = await queryOne<{ blob_count: number; op_count: number }>(
      harness,
      'SELECT blob_count, op_count FROM sync_quota_usage WHERE library_id = ?',
      [bound.libraryId],
    );
    expect(Number(sourceQuota?.blob_count ?? -1)).toBe(0);
    expect(Number(sourceQuota?.op_count ?? -1)).toBe(0);
    const targetQuota = await queryOne<{ blob_count: number; op_count: number; storage_bytes: number }>(
      harness,
      'SELECT blob_count, op_count, storage_bytes FROM sync_quota_usage WHERE library_id = ?',
      [targetLibraryId],
    );
    expect(Number(targetQuota?.blob_count ?? -1)).toBe(1);
    expect(Number(targetQuota?.op_count ?? -1)).toBe(targetBaselineOps);
    expect(Number(targetQuota?.storage_bytes ?? 0)).toBeGreaterThan(0);

    // 旧 owner 设备读取源库快照：计划已清除，blob 不再可下载。
    const oldSnapshot = await api
      .get('/api/sync/v1/snapshot')
      .set(auth(bound.deviceToken));
    expect(oldSnapshot.status).toBe(200);
    expect(Number(oldSnapshot.body.epoch)).toBe(bound.epoch + 1);
    expect(oldSnapshot.body.snapshot.plans[planId]).toBeUndefined();
    expect(oldSnapshot.body.snapshot.purgedPlanIds).toContain(planId);
    const oldBlob = await api
      .get(`/api/sync/v1/blobs/${bound.sha256}`)
      .set(auth(bound.deviceToken));
    expect(oldBlob.status).toBe(404);

    // 新 owner 设备绑定自己的同步库后可读取目标快照与 blob。
    const targetDevice = await api
      .post('/api/auth/device-credentials')
      .set(auth(target.token))
      .send({ label: '接收者设备' });
    expect(targetDevice.status).toBe(201);
    const targetDeviceToken = String(targetDevice.body.token);
    const newSnapshot = await api
      .get('/api/sync/v1/snapshot')
      .set(auth(targetDeviceToken));
    expect(newSnapshot.status).toBe(200);
    expect(Number(newSnapshot.body.epoch)).toBe(2);
    expect(newSnapshot.body.snapshot.plans[planId]).toBeTruthy();
    const newBlob = await api
      .get(`/api/sync/v1/blobs/${bound.sha256}`)
      .set(auth(targetDeviceToken));
    expect(newBlob.status).toBe(200);

    // 审计只包含元数据，不含计划正文或附件名。
    const audits = await harness.db.query<{
      actor_user_id: string;
      before_snapshot: string;
      after_snapshot: string;
    }>(
      "SELECT actor_user_id, before_snapshot, after_snapshot FROM audit_log WHERE action = 'plan.ownership.transfer' ORDER BY id DESC",
    );
    expect(audits.rows).toHaveLength(1);
    const audit = audits.rows[0]!;
    expect(audit.actor_user_id).toBe(owner.userId);
    const beforeAudit = JSON.parse(audit.before_snapshot) as Record<string, unknown>;
    const afterAudit = JSON.parse(audit.after_snapshot) as Record<string, unknown>;
    expect(beforeAudit['library_id']).toBe(bound.libraryId);
    expect(afterAudit['source_library_id']).toBe(bound.libraryId);
    expect(afterAudit['target_library_id']).toBe(targetLibraryId);
    expect(Number(afterAudit['baseline_ops'])).toBe(targetBaselineOps);
    expect(Number(afterAudit['migrated_blobs'])).toBe(1);
    expect(audit.after_snapshot).not.toContain(title);
    expect(audit.after_snapshot).not.toContain(fileName);
    expect(audit.after_snapshot).not.toContain('迁移账单内容');

    // 新 owner 与旧 owner 的在线身份按成员角色生效。
    const oldOwnerView = await api.get(`/api/plans/${planId}`).set(auth(owner.token));
    expect(oldOwnerView.status).toBe(200);
    expect(oldOwnerView.body.my_role).toBe('admin');
    const newOwnerView = await api.get(`/api/plans/${planId}`).set(auth(target.token));
    expect(newOwnerView.status).toBe(200);
    expect(newOwnerView.body.my_role).toBe('owner');
  });

  it('未绑定计划保持在线角色交换并记录审计', async () => {
    const harness = await setup();
    const owner = await registerUser(harness, 'unbound-owner@example.com');
    const target = await registerUser(harness, 'unbound-target@example.com');
    const { planId } = await createPlan(harness, owner.token, '未绑定转移计划');
    const targetMemberId = await inviteAndAccept(harness, planId, owner.token, target.token, 'participant');

    const response = await harness
      .request()
      .post(`/api/plans/${planId}/transfer-ownership`)
      .set(auth(owner.token))
      .send({ to_member_id: targetMemberId });
    expect(response.status).toBe(200);

    const planRow = await queryOne<{ owner_user_id: string }>(
      harness,
      'SELECT owner_user_id FROM plans WHERE id = ?',
      [planId],
    );
    expect(planRow?.owner_user_id).toBe(target.userId);
    expect(
      await countRows(harness, 'SELECT COUNT(*) AS c FROM plan_library_bindings WHERE plan_id = ?', [planId]),
    ).toBe(0);

    const auditRow = await queryOne<{ after_snapshot: string }>(
      harness,
      "SELECT after_snapshot FROM audit_log WHERE action = 'plan.ownership.transfer' ORDER BY id DESC LIMIT 1",
    );
    const afterAudit = JSON.parse(String(auditRow?.after_snapshot)) as Record<string, unknown>;
    expect(afterAudit['owner_user_id']).toBe(target.userId);
    expect(afterAudit['library_id']).toBeUndefined();
    expect(afterAudit['target_library_id']).toBeUndefined();
  });

  it('拒绝匿名成员与同账号成员作为接收者', async () => {
    const harness = await setup();
    const owner = await registerUser(harness, 'block-owner@example.com');
    const { planId, ownerMemberId } = await createPlan(harness, owner.token, '阻塞转移计划');
    const api = harness.request();
    const now = new Date().toISOString();

    await harness.db.exec(
      `INSERT INTO plan_members (plan_id, member_id, role, display_name, avatar_url, joined_at, seq, status)
       VALUES (?, ?, 'participant', '匿名成员', NULL, ?, 1, 'active')`,
      [planId, 'mem_transfer_anon', now],
    );
    const anon = await api
      .post(`/api/plans/${planId}/transfer-ownership`)
      .set(auth(owner.token))
      .send({ to_member_id: 'mem_transfer_anon' });
    expect(anon.status).toBe(409);
    expect((anon.body.error as { details: { reason: string } }).details.reason).toBe('anonymous_member');

    await harness.db.exec(
      `INSERT INTO plan_members (plan_id, member_id, role, display_name, avatar_url, joined_at, seq, status)
       VALUES (?, ?, 'admin', '同账号成员', NULL, ?, 2, 'active')`,
      [planId, 'mem_transfer_same', now],
    );
    await harness.db.exec(
      `INSERT INTO plan_member_accounts (plan_id, member_id, user_id, contact_type, contact_value)
       VALUES (?, ?, ?, 'none', NULL)`,
      [planId, 'mem_transfer_same', owner.userId],
    );
    const same = await api
      .post(`/api/plans/${planId}/transfer-ownership`)
      .set(auth(owner.token))
      .send({ to_member_id: 'mem_transfer_same' });
    expect(same.status).toBe(409);
    expect((same.body.error as { details: { reason: string } }).details.reason).toBe('same_account');

    const planRow = await queryOne<{ owner_user_id: string }>(
      harness,
      'SELECT owner_user_id FROM plans WHERE id = ?',
      [planId],
    );
    expect(planRow?.owner_user_id).toBe(owner.userId);
    const ownerRole = await queryOne<{ role: string }>(
      harness,
      'SELECT role FROM plan_members WHERE plan_id = ? AND member_id = ?',
      [planId, ownerMemberId],
    );
    expect(ownerRole?.role).toBe('owner');
    expect(
      await countRows(harness, "SELECT COUNT(*) AS c FROM audit_log WHERE action = 'plan.ownership.transfer'"),
    ).toBe(0);
  });

  it('已绑定计划存在未解决冲突时拒绝转移且不改动绑定', async () => {
    const harness = await setup();
    const owner = await registerUser(harness, 'conflict-owner@example.com');
    const target = await registerUser(harness, 'conflict-target@example.com');
    const title = '冲突迁移计划';
    const { planId, ownerMemberId } = await createPlan(harness, owner.token, title);
    const bound = await bindWithAttachment(
      harness,
      owner.token,
      planId,
      ownerMemberId,
      'conflict',
      title,
      '冲突票据.png',
    );
    const targetMemberId = await inviteAndAccept(harness, planId, owner.token, target.token, 'admin');
    const api = harness.request();

    const snapshot = await api.get('/api/sync/v1/snapshot').set(auth(bound.deviceToken));
    expect(snapshot.status).toBe(200);
    const knowledge = snapshot.body.snapshot.knowledge as CausalContext;
    const maxLamport = Number(snapshot.body.snapshot.maxLamport);
    const opA = authorOp({
      protocolVersion: 1,
      mergeRulesVersion: 1,
      libraryId: bound.libraryId,
      planId,
      replicaId: 'transfer-conflict-a',
      replicaSeq: 1,
      actorMemberId: ownerMemberId,
      writes: [{ register: 'plan/notes', value: '冲突内容 A' }],
      knowledge,
      maxLamport,
    });
    const opB = authorOp({
      protocolVersion: 1,
      mergeRulesVersion: 1,
      libraryId: bound.libraryId,
      planId,
      replicaId: 'transfer-conflict-b',
      replicaSeq: 1,
      actorMemberId: ownerMemberId,
      writes: [{ register: 'plan/notes', value: '冲突内容 B' }],
      knowledge,
      maxLamport,
    });
    const pushA = await api.post('/api/sync/v1/push').set(auth(bound.deviceToken)).send({ ops: [opA] });
    expect(pushA.status).toBe(200);
    expect(pushA.body.results[0].status).toBe('accepted');
    const pushB = await api.post('/api/sync/v1/push').set(auth(bound.deviceToken)).send({ ops: [opB] });
    expect(pushB.status).toBe(200);
    expect(pushB.body.results[0].status).toBe('accepted');

    const conflictCount = await countRows(
      harness,
      "SELECT COUNT(*) AS c FROM sync_conflicts WHERE library_id = ? AND plan_id = ? AND status = 'open'",
      [bound.libraryId, planId],
    );
    expect(conflictCount).toBeGreaterThan(0);

    const response = await api
      .post(`/api/plans/${planId}/transfer-ownership`)
      .set(auth(owner.token))
      .send({ to_member_id: targetMemberId });
    expect(response.status).toBe(409);
    expect((response.body.error as { details: { reason: string } }).details.reason).toBe('sync_conflicts_open');

    const binding = await queryOne<{ library_id: string; owner_user_id: string }>(
      harness,
      'SELECT library_id, owner_user_id FROM plan_library_bindings WHERE plan_id = ?',
      [planId],
    );
    expect(binding?.library_id).toBe(bound.libraryId);
    expect(binding?.owner_user_id).toBe(owner.userId);
    const planRow = await queryOne<{ owner_user_id: string }>(
      harness,
      'SELECT owner_user_id FROM plans WHERE id = ?',
      [planId],
    );
    expect(planRow?.owner_user_id).toBe(owner.userId);
    const roles = await harness.db.query<{ member_id: string; role: string }>(
      'SELECT member_id, role FROM plan_members WHERE plan_id = ?',
      [planId],
    );
    expect(roles.rows.find((row) => row.member_id === ownerMemberId)?.role).toBe('owner');
    expect(roles.rows.find((row) => row.member_id === targetMemberId)?.role).toBe('admin');
    expect(
      await countRows(harness, "SELECT COUNT(*) AS c FROM audit_log WHERE action = 'plan.ownership.transfer'"),
    ).toBe(0);
    expect(
      await countRows(harness, 'SELECT COUNT(*) AS c FROM sync_ops WHERE library_id = ? AND plan_id = ?', [
        bound.libraryId,
        planId,
      ]),
    ).toBeGreaterThan(0);
  });

  it('目标账号同步库配额不足时拒绝转移并完整回滚', async () => {
    const harness = await setup();
    const owner = await registerUser(harness, 'quota-owner@example.com');
    const target = await registerUser(harness, 'quota-target@example.com');
    const title = '配额迁移计划';
    const { planId, ownerMemberId } = await createPlan(harness, owner.token, title);
    const bound = await bindWithAttachment(
      harness,
      owner.token,
      planId,
      ownerMemberId,
      'quota',
      title,
      '配额票据.png',
    );
    const targetMemberId = await inviteAndAccept(harness, planId, owner.token, target.token, 'admin');
    const api = harness.request();

    const targetLibraryId = 'lib_transfer_target_quota';
    const now = new Date().toISOString();
    await harness.db.exec(
      'INSERT INTO plan_libraries (id, account_user_id, created_at, updated_at) VALUES (?, ?, ?, ?)',
      [targetLibraryId, target.userId, now, now],
    );
    await harness.db.exec(
      `INSERT INTO sync_quota_limits
         (library_id, max_storage_bytes, max_ops, max_snapshot_bytes, max_blobs, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [targetLibraryId, 512 * 1024 * 1024, 200000, 64 * 1024 * 1024, 0, now],
    );

    const response = await api
      .post(`/api/plans/${planId}/transfer-ownership`)
      .set(auth(owner.token))
      .send({ to_member_id: targetMemberId });
    expect(response.status).toBe(413);
    const error = response.body.error as { code: string; details: { reason: string } };
    expect(error.code).toBe('SYNC_QUOTA_EXCEEDED');
    expect(error.details.reason).toBe('blobs_limit');

    const binding = await queryOne<{ library_id: string; owner_user_id: string }>(
      harness,
      'SELECT library_id, owner_user_id FROM plan_library_bindings WHERE plan_id = ?',
      [planId],
    );
    expect(binding?.library_id).toBe(bound.libraryId);
    expect(binding?.owner_user_id).toBe(owner.userId);
    const planRow = await queryOne<{ owner_user_id: string }>(
      harness,
      'SELECT owner_user_id FROM plans WHERE id = ?',
      [planId],
    );
    expect(planRow?.owner_user_id).toBe(owner.userId);
    const roles = await harness.db.query<{ member_id: string; role: string }>(
      'SELECT member_id, role FROM plan_members WHERE plan_id = ?',
      [planId],
    );
    expect(roles.rows.find((row) => row.member_id === ownerMemberId)?.role).toBe('owner');
    expect(roles.rows.find((row) => row.member_id === targetMemberId)?.role).toBe('admin');
    expect(
      await countRows(harness, 'SELECT COUNT(*) AS c FROM sync_ops WHERE library_id = ? AND plan_id = ?', [
        targetLibraryId,
        planId,
      ]),
    ).toBe(0);
    expect(
      await countRows(harness, 'SELECT COUNT(*) AS c FROM sync_library_states WHERE library_id = ?', [
        targetLibraryId,
      ]),
    ).toBe(0);
    expect(
      await countRows(harness, 'SELECT COUNT(*) AS c FROM sync_blob_refs WHERE library_id = ? AND plan_id = ?', [
        bound.libraryId,
        planId,
      ]),
    ).toBeGreaterThan(0);
    const sourceQuota = await queryOne<{ blob_count: number }>(
      harness,
      'SELECT blob_count FROM sync_quota_usage WHERE library_id = ?',
      [bound.libraryId],
    );
    expect(Number(sourceQuota?.blob_count ?? -1)).toBe(1);
    expect(
      await countRows(harness, "SELECT COUNT(*) AS c FROM audit_log WHERE action = 'plan.ownership.transfer'"),
    ).toBe(0);
  });
});
