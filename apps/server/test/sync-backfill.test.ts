/**
 * 历史回填与切换（TODO 6.6）：
 * - 符合资格的自有计划原子回填为基线操作、物化投影、迁移旧票据为 blob 并登记引用；
 * - 资格不满足的计划不建立绑定并记录原因；
 * - 已完成绑定重跑幂等，账号级批量回填支持多计划共享同一计划库状态；
 * - 缺失/损坏票据仅报告问题且省略附件，不阻断计划回填；
 * - 无法无损表达为同步寄存器的旧字段由投影等价校验拒绝并整体回滚。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  blobRootForDataDir,
  verifyBlob,
  writeBlobBytes,
} from '../src/blob/store.js';
import { AppError } from '../src/lib/errors.js';
import {
  assertBackfillCompleteBeforeBinding,
  backfillPlanForBinding,
  extractLegacyPlanRegisters,
  runBackfillForAccount,
  type BackfillPlanResult,
} from '../src/modules/syncLibrary/backfill.js';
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

function buildPayload(title: string): Record<string, unknown> {
  return {
    contract_version: '2.0',
    renderer_version: '1.5',
    title,
    subtitle: '',
    meta: {
      travelers: 2,
      origin: '杭州',
      destinations: ['云岭'],
      date_from: '2031-05-01',
      date_to: '2031-05-02',
      days: 2,
      nights: 1,
    },
    overview: { kpis: [], route: [], decisions: [] },
    stays: [],
    reminders: [],
    days: [],
    places: [],
    place_infos: {},
    ratings: {},
    meals: {},
    segments: {},
    transit_details: {},
    budget_items: [],
  };
}

async function createVersion(
  harness: Harness,
  token: string,
  planId: string,
  title = '回填版本',
): Promise<string> {
  const response = await harness
    .request()
    .post(`/api/plans/${planId}/itinerary/versions`)
    .set('Authorization', `Bearer ${token}`)
    .send({ payload: buildPayload(title), source: 'import' });
  expect(response.status).toBe(201);
  return String(response.body['id']);
}

async function createExpense(
  harness: Harness,
  token: string,
  planId: string,
  payerId: string,
  participants: string[],
  note = '账单备注',
): Promise<string> {
  const response = await harness
    .request()
    .post(`/api/plans/${planId}/expenses`)
    .set('Authorization', `Bearer ${token}`)
    .send({
      occurred_on: '2031-05-02',
      phase_auto: true,
      category: '餐饮',
      payment_method: '现金',
      payer_id: payerId,
      amount: 1500,
      currency: 'CNY',
      unit_basis: 'per_group',
      split_mode: 'equal',
      participants,
      note,
    });
  expect(response.status).toBe(201);
  return String(response.body['id']);
}

async function addAnonymousMember(harness: Harness, planId: string, memberId: string): Promise<void> {
  const now = new Date().toISOString();
  await harness.db.exec(
    `INSERT INTO plan_members (plan_id, member_id, role, display_name, avatar_url, joined_at, seq, status)
     VALUES (?, ?, 'participant', ?, NULL, ?, 2, 'active')`,
    [planId, memberId, '匿名成员', now],
  );
  await harness.db.exec(
    `INSERT INTO plan_member_accounts (plan_id, member_id, user_id, contact_type, contact_value)
     VALUES (?, ?, NULL, 'none', NULL)`,
    [planId, memberId],
  );
}

async function insertReceiptRow(
  harness: Harness,
  input: {
    id: string;
    planId: string;
    expenseId: string;
    storagePath: string;
    fileName: string;
    mime: string | null;
    sizeBytes: number | null;
    sha256: string | null;
    createdAt: string;
  },
): Promise<void> {
  await harness.db.exec(
    `INSERT INTO receipts
       (id, plan_id, expense_id, storage_path, file_name, mime, size_bytes, sha256, created_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    [
      input.id,
      input.planId,
      input.expenseId,
      input.storagePath,
      input.fileName,
      input.mime,
      input.sizeBytes,
      input.sha256,
      input.createdAt,
    ],
  );
}

interface ParsedOpRow extends Record<string, unknown> {
  library_seq: number;
  op_id: string;
  plan_id: string;
  op_type: string;
  actor_user_id: string;
  replica_id: string;
  replica_seq: number;
  lamport: number;
  device_id: string | null;
  payload_json: string;
}

function parseOpPayload(payloadJson: string): {
  opId: string;
  writes: Array<{ register: string; value: unknown }>;
} {
  return JSON.parse(payloadJson) as { opId: string; writes: Array<{ register: string; value: unknown }> };
}

async function expectIneligible(
  harness: Harness,
  ownerUserId: string,
  planId: string,
  expectedReason: string,
): Promise<void> {
  let caught: unknown;
  try {
    await backfillPlanForBinding({
      db: harness.db,
      dataDir: harness.dir,
      ownerUserId,
      planId,
    });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(AppError);
  const error = caught as AppError;
  expect(error.status).toBe(409);
  expect(error.code).toBe('CONFLICT');
  expect(error.details['reason']).toBe('PLAN_NOT_ELIGIBLE');
  const reasons = error.details['reasons'];
  expect(Array.isArray(reasons)).toBe(true);
  expect(reasons as string[]).toContain(expectedReason);

  const eligibility = await harness.db.query<{
    user_id: string;
    eligible: number;
    reasons_json: string;
  }>('SELECT user_id, eligible, reasons_json FROM plan_sync_eligibility WHERE plan_id = ?', [planId]);
  expect(eligibility.rows).toHaveLength(1);
  expect(Number(eligibility.rows[0]?.eligible)).toBe(0);
  expect(eligibility.rows[0]?.user_id).toBe(ownerUserId);
  const recordedReasons = JSON.parse(eligibility.rows[0]?.reasons_json ?? '[]') as string[];
  expect(recordedReasons).toContain(expectedReason);

  const bindings = await harness.db.query<{ count: number }>(
    'SELECT COUNT(*) AS count FROM plan_library_bindings WHERE plan_id = ?',
    [planId],
  );
  expect(Number(bindings.rows[0]?.count)).toBe(0);
}

describe('历史回填与切换', () => {
  it('原子回填自有单人计划：基线操作、投影、blob、审计、邀请作废与完成标记', async () => {
    const harness = await setup();
    const owner = await registerUser(harness, 'backfill-owner@example.com', 'password-123', '拥有者');
    const guest = await registerUser(harness, 'backfill-guest@example.com', 'password-123', '访客');
    const { planId, ownerMemberId } = await createPlan(harness, owner.token, '回填测试计划');
    const auth = { Authorization: `Bearer ${owner.token}` };

    const anonMemberId = 'mem_anon_backfill';
    await addAnonymousMember(harness, planId, anonMemberId);

    await harness.db.exec(
      `UPDATE plans
          SET name = ?, origin = ?, destinations_json = ?, headcount = ?, start_date = ?, end_date = ?,
              budget_low_cents = ?, budget_high_cents = ?, roles_json = ?, preferences_json = ?,
              accommodation_standard = ?, notes = ?
        WHERE id = ?`,
      [
        '回填测试计划',
        '杭州',
        JSON.stringify(['大理', '丽江']),
        3,
        '2031-05-01',
        '2031-05-03',
        100000,
        200000,
        JSON.stringify(['photos']),
        JSON.stringify({ style: 'slow' }),
        '舒适型',
        '秘密计划备注',
        planId,
      ],
    );

    const versionId = await createVersion(harness, owner.token, planId, '回填版本');
    const expenseId = await createExpense(harness, owner.token, planId, ownerMemberId, [
      ownerMemberId,
      anonMemberId,
    ]);

    const blobRoot = blobRootForDataDir(harness.dir);
    const receiptBytes = new Uint8Array(Buffer.from('backfill-receipt-png-bytes'));
    const blob = writeBlobBytes(blobRoot, receiptBytes);
    const receiptId = 'rcpt_backfill_ok';
    const receiptCreatedAt = '2031-05-02T01:02:03.000Z';
    await insertReceiptRow(harness, {
      id: receiptId,
      planId,
      expenseId,
      storagePath: blob.path,
      fileName: 'ticket-secret.png',
      mime: 'image/png',
      sizeBytes: receiptBytes.byteLength,
      sha256: blob.sha256,
      createdAt: receiptCreatedAt,
    });
    await harness.db.exec('UPDATE expenses SET receipts_json = ? WHERE id = ?', [
      JSON.stringify([receiptId]),
      expenseId,
    ]);

    // 绑定前已签发但已用尽的邀请（不属于未完成邀请）：回填应把仍在有效期的行过期。
    const invitation = await harness
      .request()
      .post(`/api/plans/${planId}/members/invitations`)
      .set(auth)
      .send({ role: 'participant', max_uses: 1 });
    expect(invitation.status).toBe(201);
    const inviteId = String(invitation.body['id']);
    const inviteToken = String(invitation.body['token']);
    await harness.db.exec('UPDATE invitations SET use_count = max_uses WHERE id = ?', [inviteId]);
    const inviteBefore = await harness.db.query<{ expires_at: string }>(
      'SELECT expires_at FROM invitations WHERE id = ?',
      [inviteId],
    );
    expect(new Date(inviteBefore.rows[0]?.expires_at ?? '').getTime()).toBeGreaterThan(Date.now());

    const result = await backfillPlanForBinding({
      db: harness.db,
      dataDir: harness.dir,
      ownerUserId: owner.userId,
      planId,
    });
    expect(result.planId).toBe(planId);
    expect(result.libraryId).toMatch(/^lib_/);
    expect(result.verified).toBe(true);
    expect(result.baselineOps).toBeGreaterThan(0);
    expect(result.librarySeq).toBe(result.baselineOps);
    expect(result.bindingSessionId.length).toBeGreaterThan(0);
    expect(result.issues).toEqual([]);
    expect(result.receipts).toEqual({ migrated: 1, missing: 0, corrupted: 0 });

    const libraryRows = await harness.db.query<{
      account_user_id: string;
      library_seq: number;
      epoch: number;
    }>('SELECT account_user_id, library_seq, epoch FROM plan_libraries WHERE id = ?', [result.libraryId]);
    expect(libraryRows.rows[0]?.account_user_id).toBe(owner.userId);
    expect(Number(libraryRows.rows[0]?.library_seq)).toBe(result.librarySeq);
    expect(Number(libraryRows.rows[0]?.epoch)).toBe(1);

    const bindingRows = await harness.db.query<{
      plan_id: string;
      library_id: string;
      owner_user_id: string;
      binding_session_id: string | null;
      baseline_seq: number;
      backfill_status: string;
      backfilled_at: string | null;
      bound_at: string;
    }>('SELECT * FROM plan_library_bindings WHERE plan_id = ?', [planId]);
    expect(bindingRows.rows).toHaveLength(1);
    expect(bindingRows.rows[0]).toMatchObject({
      plan_id: planId,
      library_id: result.libraryId,
      owner_user_id: owner.userId,
      binding_session_id: result.bindingSessionId,
      backfill_status: 'complete',
    });
    expect(Number(bindingRows.rows[0]?.baseline_seq)).toBe(result.librarySeq);
    expect(bindingRows.rows[0]?.backfilled_at).toBeTruthy();
    expect(bindingRows.rows[0]?.bound_at).toBeTruthy();
    await expect(assertBackfillCompleteBeforeBinding(harness.db, planId)).resolves.toBeUndefined();

    const eligibilityRows = await harness.db.query<{
      user_id: string;
      eligible: number;
      reasons_json: string;
    }>('SELECT user_id, eligible, reasons_json FROM plan_sync_eligibility WHERE plan_id = ?', [planId]);
    expect(eligibilityRows.rows[0]?.user_id).toBe(owner.userId);
    expect(Number(eligibilityRows.rows[0]?.eligible)).toBe(1);
    expect(JSON.parse(eligibilityRows.rows[0]?.reasons_json ?? '[]')).toEqual([]);

    const opsResult = await harness.db.query<ParsedOpRow>(
      'SELECT * FROM sync_ops WHERE library_id = ? AND plan_id = ? ORDER BY library_seq ASC',
      [result.libraryId, planId],
    );
    expect(opsResult.rows).toHaveLength(result.baselineOps);
    expect(opsResult.rows.map((row) => Number(row.library_seq))).toEqual(
      Array.from({ length: result.baselineOps }, (_, index) => index + 1),
    );
    for (const row of opsResult.rows) {
      expect(row.op_type).toBe('baseline');
      expect(row.actor_user_id).toBe(owner.userId);
      expect(row.device_id).toBeNull();
      expect(row.replica_id).toBe(`bind:${result.bindingSessionId}`);
      expect(Number(row.replica_seq)).toBeGreaterThanOrEqual(1);
      expect(Number(row.lamport)).toBe(Number(row.replica_seq));
      const payload = parseOpPayload(row.payload_json);
      expect(payload.writes).toHaveLength(1);
    }

    const stateRows = await harness.db.query<{ epoch: number; library_seq: number; state_json: string }>(
      'SELECT epoch, library_seq, state_json FROM sync_library_states WHERE library_id = ?',
      [result.libraryId],
    );
    expect(Number(stateRows.rows[0]?.library_seq)).toBe(result.librarySeq);
    expect(Number(stateRows.rows[0]?.epoch)).toBe(1);
    const state = JSON.parse(stateRows.rows[0]?.state_json ?? '{}') as {
      plans: Record<string, { registers: Record<string, Array<{ value: unknown }>> }>;
      appliedOps: Record<string, unknown>;
    };
    expect(state.plans[planId]).toBeDefined();
    expect(Object.keys(state.appliedOps)).toHaveLength(result.baselineOps);
    expect(state.plans[planId]?.registers['plan/title']?.[0]?.value).toBe('回填测试计划');

    const planRows = await harness.db.query<Record<string, unknown>>('SELECT * FROM plans WHERE id = ?', [
      planId,
    ]);
    const planRow = planRows.rows[0];
    expect(planRow?.['name']).toBe('回填测试计划');
    expect(planRow?.['origin']).toBe('杭州');
    expect(JSON.parse(String(planRow?.['destinations_json']))).toEqual(['大理', '丽江']);
    expect(Number(planRow?.['headcount'])).toBe(3);
    expect(planRow?.['start_date']).toBe('2031-05-01');
    expect(planRow?.['end_date']).toBe('2031-05-03');
    expect(Number(planRow?.['budget_low_cents'])).toBe(100000);
    expect(Number(planRow?.['budget_high_cents'])).toBe(200000);
    expect(JSON.parse(String(planRow?.['preferences_json']))).toEqual({ style: 'slow' });
    expect(planRow?.['accommodation_standard']).toBe('舒适型');
    expect(planRow?.['notes']).toBe('秘密计划备注');
    expect(planRow?.['status']).toBe('active');
    expect(planRow?.['deleted_at']).toBeNull();
    expect(planRow?.['active_version_id']).toBe(versionId);

    const anonLink = await harness.db.query<{ user_id: string | null }>(
      'SELECT user_id FROM plan_member_accounts WHERE plan_id = ? AND member_id = ?',
      [planId, anonMemberId],
    );
    expect(anonLink.rows[0]?.user_id).toBeNull();

    const parsedOps = opsResult.rows.map((row) => parseOpPayload(row.payload_json));
    const attachmentMetaOp = parsedOps.find(
      (payload) => payload.writes[0]?.register === `attachment/${receiptId}/meta`,
    );
    expect(attachmentMetaOp).toBeDefined();
    const attachmentMeta = attachmentMetaOp?.writes[0]?.value as Record<string, unknown>;
    expect(attachmentMeta).toMatchObject({
      fileName: 'ticket-secret.png',
      mimeType: 'image/png',
      createdAt: receiptCreatedAt,
      byteSize: receiptBytes.byteLength,
      sha256: blob.sha256,
    });
    expect(String(attachmentMeta['sha256'])).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyBlob(blobRoot, blob.sha256).valid).toBe(true);

    const blobRows = await harness.db.query<{
      sha256: string;
      byte_size: number;
      mime_type: string;
      created_by_user_id: string;
    }>('SELECT sha256, byte_size, mime_type, created_by_user_id FROM sync_blobs WHERE sha256 = ?', [
      blob.sha256,
    ]);
    expect(blobRows.rows[0]).toMatchObject({
      sha256: blob.sha256,
      mime_type: 'image/png',
      created_by_user_id: owner.userId,
    });
    expect(Number(blobRows.rows[0]?.byte_size)).toBe(receiptBytes.byteLength);

    const refRows = await harness.db.query<{
      sha256: string;
      library_id: string;
      plan_id: string;
      attachment_id: string;
      expense_id: string | null;
    }>(
      'SELECT sha256, library_id, plan_id, attachment_id, expense_id FROM sync_blob_refs WHERE library_id = ? AND plan_id = ?',
      [result.libraryId, planId],
    );
    expect(refRows.rows).toHaveLength(1);
    expect(refRows.rows[0]).toMatchObject({
      sha256: blob.sha256,
      library_id: result.libraryId,
      plan_id: planId,
      attachment_id: receiptId,
      expense_id: expenseId,
    });

    const auditRows = await harness.db.query<{
      actor_user_id: string;
      target_type: string;
      target_id: string;
      result: string;
      after_snapshot: string | null;
    }>(
      `SELECT actor_user_id, target_type, target_id, result, after_snapshot
         FROM audit_log
        WHERE action = 'plan.backfill.complete' AND target_id = ?`,
      [planId],
    );
    expect(auditRows.rows).toHaveLength(1);
    expect(auditRows.rows[0]).toMatchObject({
      actor_user_id: owner.userId,
      target_type: 'plan_library',
      target_id: planId,
      result: 'success',
    });
    const afterText = auditRows.rows[0]?.after_snapshot ?? '';
    expect(afterText.length).toBeGreaterThan(0);
    expect(afterText).not.toContain('回填测试计划');
    expect(afterText).not.toContain('秘密计划备注');
    expect(afterText).not.toContain('账单备注');
    expect(afterText).not.toContain('ticket-secret.png');
    expect(afterText).not.toContain('backfill-receipt-png-bytes');
    expect(afterText).not.toContain('payload_json');
    const afterSnapshot = JSON.parse(afterText) as {
      baseline_ops: number;
      verified: boolean;
      issues: unknown;
    };
    expect(afterSnapshot.baseline_ops).toBe(result.baselineOps);
    expect(afterSnapshot.verified).toBe(true);
    expect(Array.isArray(afterSnapshot.issues)).toBe(true);

    const invitationAfter = await harness.db.query<{ expires_at: string }>(
      'SELECT expires_at FROM invitations WHERE id = ?',
      [inviteId],
    );
    expect(new Date(invitationAfter.rows[0]?.expires_at ?? '').getTime()).toBeLessThanOrEqual(Date.now());
    const accept = await harness
      .request()
      .post(`/api/invitations/${inviteToken}/accept`)
      .set('Authorization', `Bearer ${guest.token}`)
      .send({});
    expect(accept.status).toBeGreaterThanOrEqual(400);
    expect(accept.status).toBeLessThan(500);
  });

  it('资格不符的计划不绑定并记录原因（其他账号成员、未完成邀请、公开分享）', async () => {
    const harness = await setup();
    const owner = await registerUser(harness, 'ineligible-owner@example.com', 'password-123', '拥有者');
    const guest = await registerUser(harness, 'ineligible-guest@example.com', 'password-123', '访客');
    const auth = { Authorization: `Bearer ${owner.token}` };

    // 其他账号成员
    const otherMemberPlan = await createPlan(harness, owner.token, '含其他账号成员');
    const inv1 = await harness
      .request()
      .post(`/api/plans/${otherMemberPlan.planId}/members/invitations`)
      .set(auth)
      .send({ role: 'participant', max_uses: 1 });
    expect(inv1.status).toBe(201);
    const accept = await harness
      .request()
      .post(`/api/invitations/${String(inv1.body['token'])}/accept`)
      .set('Authorization', `Bearer ${guest.token}`)
      .send({});
    expect(accept.status).toBe(200);
    await expectIneligible(harness, owner.userId, otherMemberPlan.planId, 'OTHER_ACCOUNT_MEMBER');

    // 未完成邀请
    const invitePlan = await createPlan(harness, owner.token, '含未完成邀请');
    const inv2 = await harness
      .request()
      .post(`/api/plans/${invitePlan.planId}/members/invitations`)
      .set(auth)
      .send({ role: 'participant' });
    expect(inv2.status).toBe(201);
    await expectIneligible(harness, owner.userId, invitePlan.planId, 'ACTIVE_INVITATION');

    // 未撤销公开分享链接
    const sharePlan = await createPlan(harness, owner.token, '含公开分享');
    const share = await harness
      .request()
      .post(`/api/plans/${sharePlan.planId}/share-links`)
      .set(auth)
      .send({ include_budget: true });
    expect(share.status).toBe(201);
    await expectIneligible(harness, owner.userId, sharePlan.planId, 'ACTIVE_SHARE_LINK');

    const libraries = await harness.db.query<{ count: number }>(
      'SELECT COUNT(*) AS count FROM plan_libraries WHERE account_user_id = ?',
      [owner.userId],
    );
    expect(Number(libraries.rows[0]?.count)).toBe(0);
    const ops = await harness.db.query<{ count: number }>('SELECT COUNT(*) AS count FROM sync_ops');
    expect(Number(ops.rows[0]?.count)).toBe(0);
  });

  it('账号级批量回填多计划共享同一计划库，重跑幂等且不重复操作/序号/审计', async () => {
    const harness = await setup();
    const owner = await registerUser(harness, 'batch-owner@example.com', 'password-123', '拥有者');
    const auth = { Authorization: `Bearer ${owner.token}` };

    const planA = await createPlan(harness, owner.token, '批量计划 A');
    const planB = await createPlan(harness, owner.token, '批量计划 B');
    const planC = await createPlan(harness, owner.token, '批量计划 C（不可同步）');
    await createVersion(harness, owner.token, planA.planId, 'A 版本');
    await createExpense(harness, owner.token, planA.planId, planA.ownerMemberId, [planA.ownerMemberId]);
    const inv = await harness
      .request()
      .post(`/api/plans/${planC.planId}/members/invitations`)
      .set(auth)
      .send({ role: 'participant' });
    expect(inv.status).toBe(201);

    const planIds = [planA.planId, planB.planId, planC.planId];
    const first = await runBackfillForAccount({
      db: harness.db,
      dataDir: harness.dir,
      ownerUserId: owner.userId,
      planIds,
    });
    expect(first.attempted).toBe(3);
    expect(first.failures).toEqual([]);
    expect(first.results).toHaveLength(2);
    expect(first.skipped).toHaveLength(1);
    expect(first.skipped[0]?.planId).toBe(planC.planId);
    expect(first.skipped[0]?.reasons).toContain('ACTIVE_INVITATION');

    const [resultA, resultB] = first.results;
    expect(resultA).toBeDefined();
    expect(resultB).toBeDefined();
    expect(resultA?.libraryId).toBe(resultB?.libraryId);
    const libraryId = String(resultA?.libraryId);
    const totalOps = Number(resultA?.baselineOps) + Number(resultB?.baselineOps);
    expect(resultA?.librarySeq).toBe(resultA?.baselineOps);
    expect(resultB?.librarySeq).toBe(totalOps);

    const opsBefore = await harness.db.query<ParsedOpRow>(
      'SELECT * FROM sync_ops WHERE library_id = ? ORDER BY library_seq ASC',
      [libraryId],
    );
    expect(opsBefore.rows).toHaveLength(totalOps);
    expect(opsBefore.rows.map((row) => Number(row.library_seq))).toEqual(
      Array.from({ length: totalOps }, (_, index) => index + 1),
    );

    const stateBefore = await harness.db.query<{ state_json: string; library_seq: number }>(
      'SELECT state_json, library_seq FROM sync_library_states WHERE library_id = ?',
      [libraryId],
    );
    expect(Number(stateBefore.rows[0]?.library_seq)).toBe(totalOps);
    const parsedState = JSON.parse(stateBefore.rows[0]?.state_json ?? '{}') as {
      plans: Record<string, unknown>;
      appliedOps: Record<string, unknown>;
    };
    expect(Object.keys(parsedState.plans).sort()).toEqual([planA.planId, planB.planId].sort());
    expect(Object.keys(parsedState.appliedOps)).toHaveLength(totalOps);

    const libraryBefore = await harness.db.query<{ library_seq: number }>(
      'SELECT library_seq FROM plan_libraries WHERE id = ?',
      [libraryId],
    );
    expect(Number(libraryBefore.rows[0]?.library_seq)).toBe(totalOps);
    const auditBefore = await harness.db.query<{ count: number }>(
      "SELECT COUNT(*) AS count FROM audit_log WHERE action = 'plan.backfill.complete'",
    );
    expect(Number(auditBefore.rows[0]?.count)).toBe(2);

    // 重跑：幂等返回相同摘要，不新增操作、不递增 library_seq、不重复审计。
    const second = await runBackfillForAccount({
      db: harness.db,
      dataDir: harness.dir,
      ownerUserId: owner.userId,
      planIds,
    });
    expect(second.attempted).toBe(3);
    expect(second.failures).toEqual([]);
    expect(second.results).toHaveLength(2);
    expect(second.skipped).toHaveLength(1);
    expect(second.skipped[0]?.reasons).toContain('ACTIVE_INVITATION');
    const byPlan = new Map<string, BackfillPlanResult>(
      first.results.map((item) => [item.planId, item]),
    );
    for (const rerun of second.results) {
      const original = byPlan.get(rerun.planId);
      expect(rerun.baselineOps).toBe(original?.baselineOps);
      expect(rerun.librarySeq).toBe(original?.librarySeq);
      expect(rerun.bindingSessionId).toBe(original?.bindingSessionId);
      expect(rerun.verified).toBe(true);
      expect(rerun.receipts).toEqual({ migrated: 0, missing: 0, corrupted: 0 });
    }

    const opsAfter = await harness.db.query<ParsedOpRow>(
      'SELECT * FROM sync_ops WHERE library_id = ? ORDER BY library_seq ASC',
      [libraryId],
    );
    expect(opsAfter.rows).toHaveLength(totalOps);
    const libraryAfter = await harness.db.query<{ library_seq: number }>(
      'SELECT library_seq FROM plan_libraries WHERE id = ?',
      [libraryId],
    );
    expect(Number(libraryAfter.rows[0]?.library_seq)).toBe(totalOps);
    const auditAfter = await harness.db.query<{ count: number }>(
      "SELECT COUNT(*) AS count FROM audit_log WHERE action = 'plan.backfill.complete'",
    );
    expect(Number(auditAfter.rows[0]?.count)).toBe(2);
    const stateAfter = await harness.db.query<{ state_json: string }>(
      'SELECT state_json FROM sync_library_states WHERE library_id = ?',
      [libraryId],
    );
    expect(stateAfter.rows[0]?.state_json).toBe(stateBefore.rows[0]?.state_json);

    const singleRerun = await backfillPlanForBinding({
      db: harness.db,
      dataDir: harness.dir,
      ownerUserId: owner.userId,
      planId: planA.planId,
    });
    expect(singleRerun.baselineOps).toBe(resultA?.baselineOps);
    expect(singleRerun.librarySeq).toBe(resultA?.librarySeq);
    expect(singleRerun.bindingSessionId).toBe(resultA?.bindingSessionId);
  });

  it('缺失与损坏的旧票据只报告问题并从附件与 attachmentIds 省略，计划仍成功回填', async () => {
    const harness = await setup();
    const owner = await registerUser(harness, 'receipt-issue-owner@example.com', 'password-123', '拥有者');
    const { planId, ownerMemberId } = await createPlan(harness, owner.token, '票据问题计划');
    const expenseId = await createExpense(harness, owner.token, planId, ownerMemberId, [ownerMemberId]);

    const blobRoot = blobRootForDataDir(harness.dir);
    const okBytes = new Uint8Array(Buffer.from('receipt-ok-bytes'));
    const okBlob = writeBlobBytes(blobRoot, okBytes);
    const okId = 'rcpt_ok';
    const missingId = 'rcpt_missing';
    const corruptId = 'rcpt_corrupt';

    await insertReceiptRow(harness, {
      id: okId,
      planId,
      expenseId,
      storagePath: okBlob.path,
      fileName: 'ok.png',
      mime: 'image/png',
      sizeBytes: okBytes.byteLength,
      sha256: okBlob.sha256,
      createdAt: '2031-05-02T00:00:00.000Z',
    });
    await insertReceiptRow(harness, {
      id: missingId,
      planId,
      expenseId,
      storagePath: join(harness.dir, 'uploads', 'missing.png'),
      fileName: 'missing.png',
      mime: 'image/png',
      sizeBytes: 3,
      sha256: null,
      createdAt: '2031-05-02T00:00:01.000Z',
    });
    const uploadsDir = join(harness.dir, 'uploads');
    mkdirSync(uploadsDir, { recursive: true });
    const corruptPath = join(uploadsDir, 'corrupt.png');
    const corruptBytes = Buffer.from('corrupt-bytes');
    writeFileSync(corruptPath, corruptBytes);
    await insertReceiptRow(harness, {
      id: corruptId,
      planId,
      expenseId,
      storagePath: corruptPath,
      fileName: 'corrupt.png',
      mime: 'image/png',
      sizeBytes: corruptBytes.byteLength,
      sha256: '0'.repeat(64),
      createdAt: '2031-05-02T00:00:02.000Z',
    });
    await harness.db.exec('UPDATE expenses SET receipts_json = ? WHERE id = ?', [
      JSON.stringify([okId, missingId, corruptId]),
      expenseId,
    ]);

    const result = await backfillPlanForBinding({
      db: harness.db,
      dataDir: harness.dir,
      ownerUserId: owner.userId,
      planId,
    });
    expect(result.verified).toBe(true);
    expect(result.receipts).toEqual({ migrated: 1, missing: 1, corrupted: 1 });
    const issueCodes = result.issues.map((issue) => issue.code);
    expect(issueCodes).toContain('RECEIPT_FILE_MISSING');
    expect(issueCodes).toContain('RECEIPT_HASH_MISMATCH');
    expect(issueCodes).not.toContain('RECEIPT_INVALID_MIME');

    const bindingRows = await harness.db.query<{ backfill_status: string }>(
      'SELECT backfill_status FROM plan_library_bindings WHERE plan_id = ?',
      [planId],
    );
    expect(bindingRows.rows[0]?.backfill_status).toBe('complete');

    const stateRows = await harness.db.query<{ state_json: string }>(
      'SELECT state_json FROM sync_library_states WHERE library_id = ?',
      [result.libraryId],
    );
    const state = JSON.parse(stateRows.rows[0]?.state_json ?? '{}') as {
      plans: Record<string, { registers: Record<string, Array<{ value: unknown }>> }>;
    };
    const revisionValue = state.plans[planId]?.registers[`expense/${expenseId}/revision`]?.[0]?.value as
      | { attachmentIds?: string[] }
      | undefined;
    expect(revisionValue?.attachmentIds).toEqual([okId]);
    expect(state.plans[planId]?.registers[`attachment/${okId}/meta`]).toBeDefined();
    expect(state.plans[planId]?.registers[`attachment/${missingId}/meta`]).toBeUndefined();
    expect(state.plans[planId]?.registers[`attachment/${corruptId}/meta`]).toBeUndefined();

    const expenseRow = await harness.db.query<{ receipts_json: string }>(
      'SELECT receipts_json FROM expenses WHERE id = ?',
      [expenseId],
    );
    expect(JSON.parse(expenseRow.rows[0]?.receipts_json ?? '[]')).toEqual([okId]);

    const blobCount = await harness.db.query<{ count: number }>(
      'SELECT COUNT(*) AS count FROM sync_blobs',
    );
    expect(Number(blobCount.rows[0]?.count)).toBe(1);
    const refRows = await harness.db.query<{ attachment_id: string; sha256: string }>(
      'SELECT attachment_id, sha256 FROM sync_blob_refs WHERE library_id = ? AND plan_id = ?',
      [result.libraryId, planId],
    );
    expect(refRows.rows).toHaveLength(1);
    expect(refRows.rows[0]).toMatchObject({ attachment_id: okId, sha256: okBlob.sha256 });

    const opsRows = await harness.db.query<ParsedOpRow>(
      'SELECT * FROM sync_ops WHERE library_id = ? AND plan_id = ?',
      [result.libraryId, planId],
    );
    const attachmentRegisters = opsRows.rows
      .flatMap((row) => parseOpPayload(row.payload_json).writes.map((write) => write.register))
      .filter((register) => register.startsWith('attachment/'));
    expect(attachmentRegisters).toContain(`attachment/${okId}/meta`);
    expect(attachmentRegisters).not.toContain(`attachment/${missingId}/meta`);
    expect(attachmentRegisters).not.toContain(`attachment/${corruptId}/meta`);
  });

  it('无法无损表达的旧预算字段由提取问题报告，回填等价校验失败并整体回滚', async () => {
    const harness = await setup();
    const owner = await registerUser(harness, 'verify-owner@example.com', 'password-123', '拥有者');
    const { planId } = await createPlan(harness, owner.token, '预算精度失败计划');
    await harness.db.exec('UPDATE plans SET budget_low_cents = 12345 WHERE id = ?', [planId]);

    const extracted = await extractLegacyPlanRegisters(harness.db, planId, {
      ownerUserId: owner.userId,
    });
    expect(extracted.issues.some((issue) => issue.code === 'BUDGET_NOT_DIVISIBLE_BY_100')).toBe(true);
    expect(extracted.registers['plan/budget']).toEqual({ minYuan: null, maxYuan: null });

    let caught: unknown;
    try {
      await backfillPlanForBinding({
        db: harness.db,
        dataDir: harness.dir,
        ownerUserId: owner.userId,
        planId,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AppError);
    const error = caught as AppError;
    expect(error.status).toBe(409);
    expect(error.code).toBe('CONFLICT');
    expect(error.details['reason']).toBe('BACKFILL_VERIFY_FAILED');
    expect(error.details['code']).toBe('BACKFILL_VERIFY_FAILED');
    const mismatches = error.details['mismatches'] as Array<{ field: string }>;
    expect(Array.isArray(mismatches)).toBe(true);
    expect(mismatches.some((item) => item.field === 'budget_low_cents')).toBe(true);

    const checks: Array<[string, string]> = [
      ['plan_libraries', 'SELECT COUNT(*) AS count FROM plan_libraries WHERE account_user_id = ?'],
      ['plan_library_bindings', 'SELECT COUNT(*) AS count FROM plan_library_bindings WHERE plan_id = ?'],
      ['sync_ops', 'SELECT COUNT(*) AS count FROM sync_ops WHERE plan_id = ?'],
      ['sync_library_states', 'SELECT COUNT(*) AS count FROM sync_library_states'],
      ['sync_blobs', 'SELECT COUNT(*) AS count FROM sync_blobs'],
      ['sync_blob_refs', 'SELECT COUNT(*) AS count FROM sync_blob_refs WHERE plan_id = ?'],
    ];
    for (const [label, sql] of checks) {
      const row = await harness.db.query<{ count: number }>(
        sql,
        label === 'sync_library_states' || label === 'sync_blobs' ? [] : [label === 'plan_libraries' ? owner.userId : planId],
      );
      expect(Number(row.rows[0]?.count), `${label} 应回滚为空`).toBe(0);
    }
    const audit = await harness.db.query<{ count: number }>(
      "SELECT COUNT(*) AS count FROM audit_log WHERE action = 'plan.backfill.complete' AND target_id = ?",
      [planId],
    );
    expect(Number(audit.rows[0]?.count)).toBe(0);
    const eligibility = await harness.db.query<{ count: number }>(
      'SELECT COUNT(*) AS count FROM plan_sync_eligibility WHERE plan_id = ?',
      [planId],
    );
    expect(Number(eligibility.rows[0]?.count)).toBe(0);
  });
});
