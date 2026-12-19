/**
 * 平台管理计划正文 break-glass（二次确认、原因必填、限时授权、完整审计）。
 *
 * 默认计划详情仅元数据；正文读取必须持有当前超管本人针对该计划的未撤销、
 * 未过期授权；授权与查看/撤销全部写审计，治理动作不修改同步寄存器。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, createPlan, promoteToSuperAdmin, registerUser, type Harness } from './helpers/harness.js';

function buildPayload(title: string): Record<string, unknown> {
  return {
    contract_version: '2.0',
    renderer_version: '1.5',
    title,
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

async function auditRows(
  harness: Harness,
  actionLike: string,
): Promise<{ action: string; result: string; reason: string | null; after_snapshot: string | null }[]> {
  const { rows } = await harness.db.query<{
    action: string;
    result: string;
    reason: string | null;
    after_snapshot: string | null;
  }>(
    'SELECT action, result, reason, after_snapshot FROM audit_log WHERE action LIKE ? ORDER BY created_at ASC, id ASC',
    [`${actionLike}%`],
  );
  return rows;
}

function errorReason(body: unknown): string | undefined {
  const error = (body as { error?: { details?: { reason?: string } } }).error;
  return error?.details?.reason;
}

function errorCode(body: unknown): string | undefined {
  return (body as { error?: { code?: string } }).error?.code;
}

describe('平台计划正文 break-glass', () => {
  let harness: Harness;
  let adminToken: string;
  let otherAdminToken: string;
  let userToken: string;
  let planId: string;
  let versionId: string;
  const SENSITIVE_NOTES = '敏感备注：成员护照号 E12345678';
  const SENSITIVE_EXPENSE_NOTE = '敏感账单备注：私下包车费用';

  beforeAll(async () => {
    harness = await createHarness({ config: { adminBreakGlassTtlMinutes: 15 } });
    const admin = await registerUser(harness, 'admin@example.com', 'password-123', '平台管理员');
    adminToken = admin.token;
    await promoteToSuperAdmin(harness, admin.userId);

    const otherAdmin = await registerUser(harness, 'admin2@example.com', 'password-123', '第二管理员');
    otherAdminToken = otherAdmin.token;
    await promoteToSuperAdmin(harness, otherAdmin.userId);

    const owner = await registerUser(harness, 'owner@example.com', 'password-123', '计划所有者');
    userToken = owner.token;
    const plan = await createPlan(harness, userToken, '敏感计划');
    planId = plan.planId;
    const ownerMemberId = plan.ownerMemberId;

    await harness.db.exec(
      'UPDATE plans SET notes = ?, special_needs = ?, preferences_json = ? WHERE id = ?',
      [SENSITIVE_NOTES, '需要无障碍通道', JSON.stringify({ hotel: '安静' }), planId],
    );

    const version = await harness
      .request()
      .post(`/api/plans/${planId}/itinerary/versions`)
      .set('Authorization', `Bearer ${userToken}`)
      .send({ payload: buildPayload('敏感行程正文'), source: 'import', import_level: 'L0', note: '正式版本' });
    expect(version.status).toBe(201);
    versionId = String(version.body['id']);

    const expense = await harness
      .request()
      .post(`/api/plans/${planId}/expenses`)
      .set('Authorization', `Bearer ${userToken}`)
      .send({
        occurred_on: '2031-05-01',
        category: '住宿',
        payment_method: '微信',
        payer_id: ownerMemberId,
        amount: 120000,
        note: SENSITIVE_EXPENSE_NOTE,
        unit_basis: 'per_group',
        split_mode: 'equal',
        participants: [ownerMemberId],
      });
    expect(expense.status).toBe(201);
    const expenseId = String(expense.body['id']);

    await harness.db.exec(
      `INSERT INTO receipts (id, plan_id, expense_id, storage_path, file_name, mime, size_bytes, sha256, created_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      ['rcpt_break_glass_1', planId, expenseId, 'legacy/receipts/secret.png', '护照扫描.png', 'image/png', 321, 'a'.repeat(64), new Date().toISOString()],
    );
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  it('默认仅元数据可见，非超管与未授权正文读取被拒绝并写审计', async () => {
    const nonAdmin = await harness
      .request()
      .get(`/api/admin/plans/${planId}`)
      .set('Authorization', `Bearer ${userToken}`);
    expect(nonAdmin.status).toBe(403);

    const detail = await harness
      .request()
      .get(`/api/admin/plans/${planId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(detail.status).toBe(200);
    expect(detail.body['notes']).toBeNull();
    expect(detail.body['itinerary_versions']).toBeUndefined();
    expect(detail.body['expenses']).toBeUndefined();
    expect(detail.body['attachments']).toBeUndefined();
    expect(JSON.stringify(detail.body)).not.toContain(SENSITIVE_NOTES);
    expect(JSON.stringify(detail.body)).not.toContain('敏感行程正文');

    const noGrant = await harness
      .request()
      .get(`/api/admin/plans/${planId}/content`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(noGrant.status).toBe(403);
    expect(errorReason(noGrant.body)).toBe('break_glass_required');
    const denied = await auditRows(harness, 'platform.plan.content.view');
    expect(denied.some((row) => row.action === 'platform.plan.content.view_denied' && row.reason === 'grant_required')).toBe(true);

    const noConfirm = await harness
      .request()
      .post(`/api/admin/plans/${planId}/break-glass`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: '合规核验', confirm: false });
    expect(noConfirm.status).toBe(403);
    expect(errorReason(noConfirm.body)).toBe('break_glass_confirmation_required');
    const deniedGrant = await auditRows(harness, 'platform.plan.break_glass.grant');
    expect(deniedGrant.some((row) => row.action === 'platform.plan.break_glass.grant_denied' && row.reason === 'confirmation_required')).toBe(true);

    const noReason = await harness
      .request()
      .post(`/api/admin/plans/${planId}/break-glass`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: '', confirm: true });
    expect(noReason.status).toBe(400);

    const badTtl = await harness
      .request()
      .post(`/api/admin/plans/${planId}/break-glass`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: '合规核验', confirm: true, ttl_minutes: 121 });
    expect(badTtl.status).toBe(400);
  });

  it('二次确认后授予限时正文授权，读取完整正文且审计仅记录元数据', async () => {
    const granted = await harness
      .request()
      .post(`/api/admin/plans/${planId}/break-glass`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: '合规核验', confirm: true });
    expect(granted.status).toBe(201);
    const grantId = String(granted.body['grant_id']);
    expect(grantId.startsWith('abg_')).toBe(true);
    expect(granted.body['plan_id']).toBe(planId);
    expect(granted.body['ttl_minutes']).toBe(15);
    expect(Date.parse(String(granted.body['expires_at'])) - Date.parse(String(granted.body['granted_at']))).toBe(
      15 * 60 * 1000,
    );

    const grantAudit = await auditRows(harness, 'platform.plan.break_glass.grant');
    expect(grantAudit.some((row) => row.action === 'platform.plan.break_glass.grant' && row.result === 'success')).toBe(true);

    const content = await harness
      .request()
      .get(`/api/admin/plans/${planId}/content?grant_id=${grantId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(content.status).toBe(200);
    expect(content.body['plan']['notes']).toBe(SENSITIVE_NOTES);
    expect(content.body['plan']['special_needs']).toBe('需要无障碍通道');
    expect(content.body['plan']['preferences']).toEqual({ hotel: '安静' });
    expect(content.body['grant']['id']).toBe(grantId);
    expect(content.body['grant']['reason']).toBe('合规核验');
    const versions = content.body['itinerary_versions'] as Array<Record<string, unknown>>;
    expect(versions).toHaveLength(1);
    const version = versions[0] as Record<string, unknown>;
    expect(version['id']).toBe(versionId);
    expect((version['data'] as Record<string, unknown>)['title']).toBe('敏感行程正文');
    const expenses = content.body['expenses'] as Array<Record<string, unknown>>;
    expect(expenses).toHaveLength(1);
    expect((expenses[0] as Record<string, unknown>)['note']).toBe(SENSITIVE_EXPENSE_NOTE);
    const attachments = content.body['attachments'] as Array<Record<string, unknown>>;
    expect(attachments).toHaveLength(1);
    const attachment = attachments[0] as Record<string, unknown>;
    expect(attachment['file_name']).toBe('护照扫描.png');
    expect(attachment['storage_path']).toBeUndefined();
    expect(JSON.stringify(attachments)).not.toContain('legacy/receipts');

    const viewAudit = (await auditRows(harness, 'platform.plan.content.view')).filter(
      (row) => row.action === 'platform.plan.content.view' && row.result === 'success',
    );
    expect(viewAudit.length).toBeGreaterThanOrEqual(1);
    const last = viewAudit[viewAudit.length - 1]!;
    const snapshot = String(last.after_snapshot ?? '');
    expect(snapshot).toContain(grantId);
    expect(snapshot).not.toContain(SENSITIVE_NOTES);
    expect(snapshot).not.toContain(SENSITIVE_EXPENSE_NOTE);
    expect(snapshot).not.toContain('护照扫描.png');
    expect(snapshot).not.toContain('敏感行程正文');

    const otherRevoke = await harness
      .request()
      .delete(`/api/admin/break-glass/${grantId}`)
      .set('Authorization', `Bearer ${otherAdminToken}`);
    expect(otherRevoke.status).toBe(403);
    const revokeDenied = await auditRows(harness, 'platform.plan.break_glass.revoke');
    expect(revokeDenied.some((row) => row.action === 'platform.plan.break_glass.revoke_denied' && row.reason === 'grant_owner_mismatch')).toBe(true);

    const revoked = await harness
      .request()
      .delete(`/api/admin/break-glass/${grantId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(revoked.status).toBe(200);
    expect(revoked.body['revoked']).toBe(true);
    const revokeAgain = await harness
      .request()
      .delete(`/api/admin/break-glass/${grantId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(revokeAgain.status).toBe(200);
    expect(revokeAgain.body['revoked']).toBe(false);

    const afterRevoke = await harness
      .request()
      .get(`/api/admin/plans/${planId}/content?grant_id=${grantId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(afterRevoke.status).toBe(403);
    expect(errorReason(afterRevoke.body)).toBe('break_glass_grant_revoked');
  });

  it('他人的授权与已过期授权不可读取正文，拒绝访问写审计', async () => {
    const ownGrant = await harness
      .request()
      .post(`/api/admin/plans/${planId}/break-glass`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: '合规核验 A', confirm: true });
    expect(ownGrant.status).toBe(201);
    const ownGrantId = String(ownGrant.body['grant_id']);

    const foreign = await harness
      .request()
      .get(`/api/admin/plans/${planId}/content?grant_id=${ownGrantId}`)
      .set('Authorization', `Bearer ${otherAdminToken}`);
    expect(foreign.status).toBe(403);
    expect(errorReason(foreign.body)).toBe('break_glass_grant_forbidden');

    const bogus = await harness
      .request()
      .get(`/api/admin/plans/${planId}/content?grant_id=abg_missing`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(bogus.status).toBe(403);
    expect(errorReason(bogus.body)).toBe('break_glass_grant_invalid');

    await harness.db.exec(
      "UPDATE admin_break_glass_grants SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?",
      [ownGrantId],
    );
    const expired = await harness
      .request()
      .get(`/api/admin/plans/${planId}/content?grant_id=${ownGrantId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(expired.status).toBe(403);
    expect(errorReason(expired.body)).toBe('break_glass_grant_expired');
    expect(errorCode(expired.body)).toBe('FORBIDDEN');

    const viewDenied = (await auditRows(harness, 'platform.plan.content.view')).filter(
      (row) => row.action === 'platform.plan.content.view_denied',
    );
    expect(viewDenied.some((row) => row.reason === 'grant_forbidden')).toBe(true);
    expect(viewDenied.some((row) => row.reason === 'grant_invalid')).toBe(true);
    expect(viewDenied.some((row) => row.reason === 'grant_expired')).toBe(true);
  });

  it('治理标记与 break-glass 操作不修改同步寄存器表', async () => {
    const syncTables = [
      'sync_library_states',
      'sync_ops',
      'sync_conflicts',
      'sync_command_receipts',
      'sync_snapshots',
    ];
    const counts = async (): Promise<Record<string, number>> => {
      const out: Record<string, number> = {};
      for (const table of syncTables) {
        const { rows } = await harness.db.query<{ count: string | number }>(`SELECT COUNT(*) AS count FROM ${table}`);
        out[table] = Number(rows[0]?.count ?? 0);
      }
      return out;
    };
    const before = await counts();
    const flag = await harness
      .request()
      .post(`/api/admin/plans/${planId}/flags`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ flag: 'watch', reason: '观察' });
    expect(flag.status).toBe(200);
    const grant = await harness
      .request()
      .post(`/api/admin/plans/${planId}/break-glass`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: '合规核验 B', confirm: true });
    expect(grant.status).toBe(201);
    const content = await harness
      .request()
      .get(`/api/admin/plans/${planId}/content?grant_id=${String(grant.body['grant_id'])}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(content.status).toBe(200);
    const revoke = await harness
      .request()
      .delete(`/api/admin/break-glass/${String(grant.body['grant_id'])}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(revoke.status).toBe(200);
    expect(await counts()).toEqual(before);
    expect(before['sync_ops']).toBe(0);
    expect(before['sync_library_states']).toBe(0);
  });
});
