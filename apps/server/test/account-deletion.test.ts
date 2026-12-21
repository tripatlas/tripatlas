import { afterEach, describe, expect, it } from 'vitest';

import {
  ACCOUNT_DELETION_SYSTEM_ACTOR_ID,
  sweepDueAccountDeletions,
} from '../src/modules/auth/accountDeletion.js';
import { startAccountDeletionScheduler } from '../src/modules/auth/accountDeletionScheduler.js';
import { createHarness, createPlan, promoteToSuperAdmin, registerUser, type Harness } from './helpers/harness.js';

let harness: Harness | undefined;

afterEach(async () => {
  await harness?.cleanup();
  harness = undefined;
});

async function setup(): Promise<Harness> {
  harness = await createHarness();
  return harness;
}

function testLogger(): {
  debug: () => void;
  info: () => void;
  warn: () => void;
  error: () => void;
  child: () => ReturnType<typeof testLogger>;
} {
  const logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    child: () => logger,
  };
  return logger;
}

describe('账号自助注销（申请 + 7 天冷静期 + 到期执行）', () => {
  it('名下有计划的账号申请被阻止并提示，处理后进入冷静期且可撤销', async () => {
    const h = await setup();
    const owner = await registerUser(h, 'owner-del@example.com', 'password-123', '待注销用户');
    const { planId } = await createPlan(h, owner.token, '云南计划');
    const other = await registerUser(h, 'other-del@example.com', 'password-123', '接收者');

    const initial = await h
      .request()
      .get('/api/account/deletion')
      .set('Authorization', `Bearer ${owner.token}`);
    expect(initial.status).toBe(200);
    expect(initial.body.status).toBe('none');
    expect(initial.body.cooling_off_days).toBe(7);
    expect(initial.body.blockers).toEqual([
      expect.objectContaining({
        code: 'owns_plans',
        count: 1,
        plans: [expect.objectContaining({ id: planId, name: '云南计划' })],
      }),
    ]);

    const blocked = await h
      .request()
      .post('/api/account/deletion/request')
      .set('Authorization', `Bearer ${owner.token}`);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('CONFLICT');
    expect(blocked.body.error.details.reason).toBe('account_deletion_blocked');
    expect(blocked.body.error.details.blockers[0].code).toBe('owns_plans');
    expect(blocked.body.error.message).toContain('云南计划');
    expect(blocked.body.error.message).toContain('转移所有权');

    const failedAudit = await h.db.query<{ action: string; result: string; reason: string; after_snapshot: string }>(
      "SELECT action, result, reason, after_snapshot FROM audit_log WHERE action = 'account.deletion.request' ORDER BY created_at DESC",
    );
    expect(failedAudit.rows[0]).toMatchObject({
      action: 'account.deletion.request',
      result: 'failed',
      reason: 'preconditions_unresolved',
    });
    expect(failedAudit.rows[0]?.after_snapshot).not.toContain('password');

    // 计划转给其他账号后可通过前置检查（即使计划仍在回收站也视为未处理）。
    await h.db.exec('UPDATE plans SET owner_user_id = ? WHERE id = ?', [other.userId, planId]);
    const applied = await h
      .request()
      .post('/api/account/deletion/request')
      .set('Authorization', `Bearer ${owner.token}`);
    expect(applied.status).toBe(200);
    expect(applied.body.status).toBe('pending');
    expect(applied.body.blockers).toEqual([]);
    expect(applied.body.requested_at).toBeTruthy();
    const requestedAt = Date.parse(applied.body.requested_at);
    const scheduledAt = Date.parse(applied.body.scheduled_at);
    expect(Math.round((scheduledAt - requestedAt) / 86_400_000)).toBe(7);

    const me = await h
      .request()
      .get('/api/me')
      .set('Authorization', `Bearer ${owner.token}`);
    expect(me.status).toBe(200);
    expect(me.body.user.deletion_requested_at).toBe(applied.body.requested_at);
    expect(me.body.user.deletion_scheduled_at).toBe(applied.body.scheduled_at);

    // 冷静期内仍可正常登录。
    const login = await h
      .request()
      .post('/api/auth/login')
      .send({ email: 'owner-del@example.com', password: 'password-123' });
    expect(login.status).toBe(200);

    const cancelled = await h
      .request()
      .post('/api/account/deletion/cancel')
      .set('Authorization', `Bearer ${owner.token}`);
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.status).toBe('none');
    expect(cancelled.body.requested_at).toBeNull();
    expect(cancelled.body.scheduled_at).toBeNull();
    const statusAfter = await h
      .request()
      .get('/api/account/deletion')
      .set('Authorization', `Bearer ${owner.token}`);
    expect(statusAfter.body.status).toBe('none');
    const cancelAudit = await h.db.query<{ result: string }>(
      "SELECT result FROM audit_log WHERE action = 'account.deletion.cancel'",
    );
    expect(cancelAudit.rows).toHaveLength(1);
    expect(cancelAudit.rows[0]?.result).toBe('success');
  });

  it('超级管理员必须先回收超管身份才能申请注销，冷静期天数可配置', async () => {
    harness = await createHarness({ config: { accountDeletionCoolingOffDays: 3 } });
    const h = harness;
    const admin = await registerUser(h, 'super-del@example.com');
    await promoteToSuperAdmin(h, admin.userId);

    const blocked = await h
      .request()
      .post('/api/account/deletion/request')
      .set('Authorization', `Bearer ${admin.token}`);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.details.blockers[0].code).toBe('super_admin');
    expect(blocked.body.error.message).toContain('超级管理员');

    await h.db.exec("UPDATE users SET platform_role = 'user' WHERE id = ?", [admin.userId]);
    const ok = await h
      .request()
      .post('/api/account/deletion/request')
      .set('Authorization', `Bearer ${admin.token}`);
    expect(ok.status).toBe(200);
    expect(ok.body.cooling_off_days).toBe(3);
    const delta = Date.parse(ok.body.scheduled_at) - Date.parse(ok.body.requested_at);
    expect(Math.round(delta / 86_400_000)).toBe(3);
  });

  it('冷静期到期后清扫执行匿名化、吊销凭证与解绑成员链接，并保留最小审计', async () => {
    const h = await setup();
    const user = await registerUser(h, 'finalize-me@example.com', 'password-123', '原昵称');
    const other = await registerUser(h, 'keeper@example.com', 'password-123', '保留者');
    const { planId, ownerMemberId } = await createPlan(h, other.token, '保留计划');
    const firstPlan = await createPlan(h, user.token, '待转移计划');
    await h.db.exec('UPDATE plans SET owner_user_id = ? WHERE id = ?', [other.userId, firstPlan.planId]);

    // 作为其他计划成员并带账号链接、设备凭证、MCP 令牌、AI 配置与密码重置记录。
    const memberId = 'mem-del-1';
    await h.db.exec(
      `INSERT INTO plan_members (plan_id, member_id, role, display_name, avatar_url, joined_at, seq, status)
       VALUES (?, ?, 'participant', '原昵称', NULL, ?, ?, 'active')`,
      [planId, memberId, new Date().toISOString(), 2],
    );
    await h.db.exec(
      `INSERT INTO plan_member_accounts (plan_id, member_id, user_id, contact_type, contact_value)
       VALUES (?, ?, ?, 'email', 'finalize-me@example.com')`,
      [planId, memberId, user.userId],
    );
    await h.db.exec(
      `INSERT INTO device_credentials (id, user_id, label, token_hash, token_hint, created_at)
       VALUES (?, ?, 'phone', ?, 'ttd_…abcd', ?)`,
      ['dev-del-1', user.userId, `hash-${user.userId}`, new Date().toISOString()],
    );
    await h.db.exec(
      `INSERT INTO user_mcp_tokens (id, user_id, token_hash, token_ciphertext, token_hint, created_at)
       VALUES (?, ?, ?, 'cipher', 'tmcp_…', ?)`,
      ['mcp-del-1', user.userId, `mcp-hash-${user.userId}`, new Date().toISOString()],
    );
    await h.db.exec(
      `INSERT INTO user_ai_configs (id, user_id, name, enabled, protocol, base_url, model, api_key_ciphertext, key_hint, created_at, updated_at)
       VALUES ('aiconf-del-1', ?, '默认配置', 1, 'openai_chat', 'https://ai.example.test/v1', 'model', 'cipher', '****1234', ?, ?)`,
      [user.userId, new Date().toISOString(), new Date().toISOString()],
    );
    await h.db.exec(
      `INSERT INTO password_resets (id, user_id, token_hash, expires_at, created_by, created_at)
       VALUES ('pr-del-1', ?, 'reset-hash', ?, 'admin', ?)`,
      [user.userId, new Date().toISOString(), new Date().toISOString()],
    );

    const applied = await h
      .request()
      .post('/api/account/deletion/request')
      .set('Authorization', `Bearer ${user.token}`);
    expect(applied.status).toBe(200);
    const scheduled = String(applied.body.scheduled_at);
    const due = new Date(Date.parse(scheduled) + 60_000).toISOString();

    const before = await sweepDueAccountDeletions(
      { db: h.db, config: h.config, logger: testLogger() },
      { now: new Date(Date.parse(scheduled) - 60_000).toISOString() },
    );
    expect(before.scanned).toBe(0);
    expect(before.finalized).toBe(0);

    const dry = await sweepDueAccountDeletions(
      { db: h.db, config: h.config, logger: testLogger() },
      { now: due, dryRun: true },
    );
    expect(dry.would_finalize).toBe(1);
    expect(dry.finalized).toBe(0);
    const stillThere = await h.db.query<{ id: string }>('SELECT id FROM users WHERE id = ? AND deleted_at IS NULL', [user.userId]);
    expect(stillThere.rows).toHaveLength(1);
    const noAuditYet = await h.db.query<{ id: string }>(
      "SELECT id FROM audit_log WHERE action = 'account.deletion.finalize'",
    );
    expect(noAuditYet.rows).toHaveLength(0);

    const report = await sweepDueAccountDeletions(
      { db: h.db, config: h.config, logger: testLogger() },
      { now: due },
    );
    expect(report.scanned).toBe(1);
    expect(report.finalized).toBe(1);
    expect(report.accounts[0]).toMatchObject({ user_id: user.userId, outcome: 'finalized', memberships_unlinked: 2 });

    const userRow = await h.db.query<{
      email: string;
      phone: string | null;
      password_hash: string;
      display_name: string;
      platform_role: string;
      status: string;
      deleted_at: string | null;
      deletion_requested_at: string | null;
      deletion_scheduled_at: string | null;
    }>('SELECT email, phone, password_hash, display_name, platform_role, status, deleted_at, deletion_requested_at, deletion_scheduled_at FROM users WHERE id = ?', [user.userId]);
    expect(userRow.rows[0]).toMatchObject({
      email: `deleted+${user.userId}@deleted.invalid`,
      phone: null,
      password_hash: 'deleted$account',
      display_name: '已注销用户',
      platform_role: 'user',
      status: 'active',
      deletion_requested_at: null,
      deletion_scheduled_at: null,
    });
    expect(userRow.rows[0]?.deleted_at).toBeTruthy();

    const sessions = await h.db.query<{ token_hash: string }>('SELECT token_hash FROM sessions WHERE user_id = ?', [user.userId]);
    expect(sessions.rows).toHaveLength(0);
    const device = await h.db.query<{ revoked_at: string | null; revoked_reason: string | null }>(
      'SELECT revoked_at, revoked_reason FROM device_credentials WHERE id = ?',
      ['dev-del-1'],
    );
    expect(device.rows[0]?.revoked_at).toBeTruthy();
    expect(device.rows[0]?.revoked_reason).toBe('account_deleted');
    const mcp = await h.db.query<{ revoked_at: string | null }>('SELECT revoked_at FROM user_mcp_tokens WHERE id = ?', ['mcp-del-1']);
    expect(mcp.rows[0]?.revoked_at).toBeTruthy();
    const links = await h.db.query<{ user_id: string }>('SELECT user_id FROM plan_member_accounts WHERE plan_id = ? AND member_id = ?', [planId, memberId]);
    expect(links.rows).toHaveLength(0);
    const member = await h.db.query<{ status: string; display_name: string }>(
      'SELECT status, display_name FROM plan_members WHERE plan_id = ? AND member_id = ?',
      [planId, memberId],
    );
    expect(member.rows[0]).toEqual({ status: 'left', display_name: '已注销成员' });
    // 其他计划成员不受影响。
    const keeperMember = await h.db.query<{ status: string }>(
      'SELECT status FROM plan_members WHERE plan_id = ? AND member_id = ?',
      [planId, ownerMemberId],
    );
    expect(keeperMember.rows[0]?.status).toBe('active');
    expect((await h.db.query('SELECT user_id FROM user_ai_configs WHERE user_id = ?', [user.userId])).rows).toHaveLength(0);
    expect((await h.db.query('SELECT id FROM password_resets WHERE user_id = ?', [user.userId])).rows).toHaveLength(0);

    const oldToken = await h
      .request()
      .get('/api/me')
      .set('Authorization', `Bearer ${user.token}`);
    expect(oldToken.status).toBe(401);
    const oldLogin = await h
      .request()
      .post('/api/auth/login')
      .send({ email: 'finalize-me@example.com', password: 'password-123' });
    expect(oldLogin.status).toBe(401);

    const audit = await h.db.query<{
      actor_user_id: string;
      action: string;
      target_type: string;
      target_id: string;
      result: string;
      reason: string;
      after_snapshot: string;
    }>("SELECT actor_user_id, action, target_type, target_id, result, reason, after_snapshot FROM audit_log WHERE action = 'account.deletion.finalize'");
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({
      actor_user_id: ACCOUNT_DELETION_SYSTEM_ACTOR_ID,
      action: 'account.deletion.finalize',
      target_type: 'user',
      target_id: user.userId,
      result: 'success',
      reason: 'cooling_off_elapsed',
    });
    const snapshot = String(audit.rows[0]?.after_snapshot);
    expect(snapshot).not.toContain('finalize-me@example.com');
    expect(snapshot).not.toContain('原昵称');
    expect(snapshot).not.toContain('password');

    // 释放原邮箱，允许重新注册。
    const reRegister = await h
      .request()
      .post('/api/auth/register')
      .send({ email: 'finalize-me@example.com', password: 'password-456', display_name: '新用户' });
    expect(reRegister.status).toBe(201);
  });

  it('到期前重新成为计划所有者时跳过并写一次失败审计，解除后继续执行', async () => {
    const h = await setup();
    const user = await registerUser(h, 'skip-del@example.com');
    const other = await registerUser(h, 'other-skip@example.com');
    const created = await createPlan(h, user.token, '先转移');
    await h.db.exec('UPDATE plans SET owner_user_id = ? WHERE id = ?', [other.userId, created.planId]);
    const applied = await h
      .request()
      .post('/api/account/deletion/request')
      .set('Authorization', `Bearer ${user.token}`);
    expect(applied.status).toBe(200);
    const due = new Date(Date.parse(String(applied.body.scheduled_at)) + 60_000).toISOString();

    // 冷静期内重新获得计划所有权。
    await h.db.exec('UPDATE plans SET owner_user_id = ? WHERE id = ?', [user.userId, created.planId]);
    const logger = testLogger();
    const first = await sweepDueAccountDeletions({ db: h.db, config: h.config, logger }, { now: due });
    expect(first.skipped).toBe(1);
    expect(first.finalized).toBe(0);
    expect(first.accounts[0]?.blockers?.[0]?.code).toBe('owns_plans');
    const second = await sweepDueAccountDeletions({ db: h.db, config: h.config, logger }, { now: due });
    expect(second.skipped).toBe(1);
    const failedAudits = await h.db.query<{ reason: string }>(
      "SELECT reason FROM audit_log WHERE action = 'account.deletion.finalize' AND result = 'failed'",
    );
    expect(failedAudits.rows).toHaveLength(1);
    expect(failedAudits.rows[0]?.reason).toBe('preconditions_unresolved');
    const pending = await h.db.query<{ deleted_at: string | null; deletion_scheduled_at: string | null }>(
      'SELECT deleted_at, deletion_scheduled_at FROM users WHERE id = ?',
      [user.userId],
    );
    expect(pending.rows[0]?.deleted_at).toBeNull();
    expect(pending.rows[0]?.deletion_scheduled_at).toBe(applied.body.scheduled_at);

    await h.db.exec('UPDATE plans SET owner_user_id = ? WHERE id = ?', [other.userId, created.planId]);
    const resolved = await sweepDueAccountDeletions({ db: h.db, config: h.config, logger }, { now: due });
    expect(resolved.finalized).toBe(1);
  });

  it('定时清扫在间隔为 0 时不启动定时器，可手动 runOnce 并 stop', async () => {
    const h = await setup();
    const logger = testLogger();
    const scheduler = startAccountDeletionScheduler(
      { db: h.db, config: { ...h.config, accountDeletionSweepIntervalMs: 0 }, logger },
      { runOnStart: true },
    );
    const report = await scheduler.runOnce();
    expect(report?.scanned).toBe(0);
    scheduler.stop();
    expect(await scheduler.runOnce()).toBeNull();
  });
});
