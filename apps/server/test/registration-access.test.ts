/**
 * 注册策略 / 邮箱验证码 / 邀请注册链接 / 邮件服务配置 / 自助找回密码。
 */
import { afterEach, describe, expect, it } from 'vitest';

import type { SmtpSettings, MailMessage, MailTransport } from '../src/modules/access/mailer.js';
import { hashEmailCode } from '../src/modules/access/emailCodes.js';
import { sha256 } from '../src/lib/crypto.js';
import { createHarness, promoteToSuperAdmin, registerUser, type Harness } from './helpers/harness.js';

interface CapturedMail {
  settings: SmtpSettings;
  message: MailMessage;
}

interface FakeMailer {
  transport: MailTransport;
  sent: CapturedMail[];
  failNext(): void;
}

function createFakeMailer(): FakeMailer {
  const sent: CapturedMail[] = [];
  let shouldFail = false;
  return {
    sent,
    failNext: () => {
      shouldFail = true;
    },
    transport: {
      async send(settings, message) {
        if (shouldFail) {
          shouldFail = false;
          throw new Error('smtp down');
        }
        sent.push({ settings, message });
      },
    },
  };
}

const cleanups: Array<() => Promise<void>> = [];

async function setup(options: { mailer?: FakeMailer } = {}): Promise<{ harness: Harness; mailer: FakeMailer }> {
  const mailer = options.mailer ?? createFakeMailer();
  const harness = await createHarness({ mailTransport: mailer.transport });
  cleanups.push(harness.cleanup);
  return { harness, mailer };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

let seq = 0;
function nextEmail(prefix = 'user'): string {
  seq += 1;
  return `${prefix}${seq}@example.com`;
}

async function createAdmin(harness: Harness): Promise<string> {
  const email = nextEmail('admin');
  const { userId } = await registerUser(harness, email, 'password-123', '平台管理员');
  await promoteToSuperAdmin(harness, userId);
  return harness.login(email, 'password-123');
}

function mailConfigBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    host: 'smtp.example.com',
    port: 587,
    secure: 'starttls',
    username: 'mailer',
    password: 'smtp-secret-password',
    from_name: 'Tripatlas',
    from_address: 'no-reply@example.com',
    ...overrides,
  };
}

async function setupVerifiedMail(harness: Harness, adminToken: string): Promise<void> {
  const save = await harness
    .request()
    .put('/api/admin/mail-config')
    .set('Authorization', `Bearer ${adminToken}`)
    .send(mailConfigBody());
  expect(save.status).toBe(200);
  const test = await harness
    .request()
    .post('/api/admin/mail-config/test')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ to: 'ops@example.com' });
  expect(test.status).toBe(200);
  expect(test.body.verified).toBe(true);
  harnessMailer.get(harness)!.sent.length = 0;
}

async function savePolicy(
  harness: Harness,
  adminToken: string,
  policy: { mode: 'open' | 'invite_only' | 'closed'; email_verification_enabled: boolean },
): Promise<void> {
  const res = await harness
    .request()
    .put('/api/admin/registration-policy')
    .set('Authorization', `Bearer ${adminToken}`)
    .send(policy);
  expect(res.status).toBe(200);
}

async function createInvite(
  harness: Harness,
  adminToken: string,
  body: { note?: string; expires_in_days?: number; max_uses: number },
): Promise<{ token: string; linkId: string; body: Record<string, unknown> }> {
  const res = await harness
    .request()
    .post('/api/admin/invite-links')
    .set('Authorization', `Bearer ${adminToken}`)
    .send(body);
  expect(res.status).toBe(201);
  const payload = res.body as { token: string; path: string; link: { id: string } };
  return { token: payload.token, linkId: payload.link.id, body: res.body };
}

function extractCode(text: string): string {
  const match = /验证码是：(\d{6})/.exec(text);
  if (!match) throw new Error(`邮件中未找到验证码：${text}`);
  return match[1]!;
}

// 每个 harness 对应的邮件捕获器由 setup 注入；用 WeakMap 让辅助函数拿到它。
const harnessMailer = new WeakMap<Harness, FakeMailer>();
const originalSetup = setup;

async function setupWithMail(options: { mailer?: FakeMailer } = {}) {
  const mailer = options.mailer ?? createFakeMailer();
  const { harness } = await originalSetup({ mailer });
  harnessMailer.set(harness, mailer);
  return { harness, mailer };
}

describe('邮件服务配置', () => {
  it('默认未验证；未验证前不能开启邮箱验证；配置修改或测试失败会作废验证并关闭开关', async () => {
    const { harness, mailer } = await setupWithMail();
    const admin = await createAdmin(harness);

    const policy = await harness.request().get('/api/admin/registration-policy').set('Authorization', `Bearer ${admin}`);
    expect(policy.status).toBe(200);
    expect(policy.body).toMatchObject({
      mode: 'open',
      email_verification_enabled: false,
      mail_verified: false,
    });

    const rejected = await harness
      .request()
      .put('/api/admin/registration-policy')
      .set('Authorization', `Bearer ${admin}`)
      .send({ mode: 'open', email_verification_enabled: true });
    expect(rejected.status).toBe(409);
    expect(rejected.body.error.code).toBe('CONFLICT');
    expect(rejected.body.error.details.reason).toBe('mail_not_verified');

    const noPassword = await harness
      .request()
      .put('/api/admin/mail-config')
      .set('Authorization', `Bearer ${admin}`)
      .send({ ...mailConfigBody(), password: '' });
    expect(noPassword.status).toBe(400);

    const saved = await harness
      .request()
      .put('/api/admin/mail-config')
      .set('Authorization', `Bearer ${admin}`)
      .send(mailConfigBody());
    expect(saved.status).toBe(200);
    expect(saved.body.has_password).toBe(true);
    expect(saved.body.password_mask).toBe('********');
    expect(saved.body.configured).toBe(true);
    expect(saved.body.verified).toBe(false);
    expect(JSON.stringify(saved.body)).not.toContain('smtp-secret-password');
    const dbRow = await harness.db.query<{ password_ciphertext: string }>(
      "SELECT password_ciphertext FROM platform_mail_config WHERE id = 'singleton'",
    );
    expect(dbRow.rows[0]?.password_ciphertext).not.toContain('smtp-secret-password');

    // 测试失败不能标记已验证，且返回明确错误
    mailer.failNext();
    const failed = await harness
      .request()
      .post('/api/admin/mail-config/test')
      .set('Authorization', `Bearer ${admin}`)
      .send({ to: 'ops@example.com' });
    expect(failed.status).toBe(502);
    expect(failed.body.error.details.reason).toBe('mail_delivery_failed');

    const verified = await harness
      .request()
      .post('/api/admin/mail-config/test')
      .set('Authorization', `Bearer ${admin}`)
      .send({ to: 'ops@example.com' });
    expect(verified.status).toBe(200);
    expect(verified.body.verified).toBe(true);
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]?.settings.password).toBe('smtp-secret-password');
    expect(mailer.sent[0]?.message.to).toBe('ops@example.com');

    await savePolicy(harness, admin, { mode: 'open', email_verification_enabled: true });

    // 不带密码保存其他字段（保留旧密码）但配置发生变化 → 验证失效 + 开关自动关闭
    const changed = await harness
      .request()
      .put('/api/admin/mail-config')
      .set('Authorization', `Bearer ${admin}`)
      .send(mailConfigBody({ password: undefined, from_name: 'Tripatlas 客服' }));
    expect(changed.status).toBe(200);
    expect(changed.body.has_password).toBe(true);
    expect(changed.body.verified).toBe(false);
    expect(changed.body.from_name).toBe('Tripatlas 客服');
    const afterChange = await harness
      .request()
      .get('/api/admin/registration-policy')
      .set('Authorization', `Bearer ${admin}`);
    expect(afterChange.body.email_verification_enabled).toBe(false);
    expect(afterChange.body.mail_verified).toBe(false);

    // 重新测试成功并开启，再次验证后，测试失败也会作废验证并关闭开关
    const retest = await harness
      .request()
      .post('/api/admin/mail-config/test')
      .set('Authorization', `Bearer ${admin}`)
      .send({ to: 'ops@example.com' });
    expect(retest.status).toBe(200);
    await savePolicy(harness, admin, { mode: 'open', email_verification_enabled: true });
    mailer.failNext();
    const failedAgain = await harness
      .request()
      .post('/api/admin/mail-config/test')
      .set('Authorization', `Bearer ${admin}`)
      .send({ to: 'ops@example.com' });
    expect(failedAgain.status).toBe(502);
    const afterFailure = await harness
      .request()
      .get('/api/admin/registration-policy')
      .set('Authorization', `Bearer ${admin}`);
    expect(afterFailure.body.email_verification_enabled).toBe(false);
    expect(afterFailure.body.mail_verified).toBe(false);

    // 审计中不出现密码
    const audits = await harness.db.query<{ action: string; after_snapshot: string | null; before_snapshot: string | null }>(
      "SELECT action, after_snapshot, before_snapshot FROM audit_log WHERE action LIKE 'platform.mail_config.%'",
    );
    expect(audits.rows.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(audits.rows);
    expect(serialized).not.toContain('smtp-secret-password');
  });

  it('非超管不能访问管理接口', async () => {
    const { harness } = await setup();
    const { token } = await registerUser(harness, nextEmail(), 'password-123', '普通用户');
    for (const request of [
      harness.request().get('/api/admin/registration-policy').set('Authorization', `Bearer ${token}`),
      harness.request().get('/api/admin/mail-config').set('Authorization', `Bearer ${token}`),
      harness.request().get('/api/admin/invite-links').set('Authorization', `Bearer ${token}`),
    ]) {
      const res = await request;
      expect(res.status).toBe(403);
    }
  });
});

describe('注册策略与邮箱验证码', () => {
  it('公开策略为开放注册时无需邮箱验证；开启邮箱验证后注册必须先验证邮箱', async () => {
    const { harness, mailer } = await setupWithMail();
    const admin = await createAdmin(harness);

    const initial = await harness.request().get('/api/auth/registration-policy');
    expect(initial.status).toBe(200);
    expect(initial.body).toEqual({
      mode: 'open',
      registration_enabled: true,
      invite_required: false,
      email_verification_required: false,
      password_reset_available: false,
    });

    await setupVerifiedMail(harness, admin);
    await savePolicy(harness, admin, { mode: 'open', email_verification_enabled: true });
    const publicPolicy = await harness.request().get('/api/auth/registration-policy');
    expect(publicPolicy.body.email_verification_required).toBe(true);

    const email = nextEmail('verify');
    const sent = await harness.request().post('/api/auth/register/email-code').send({ email });
    expect(sent.status).toBe(200);
    expect(sent.body.message).toBe('验证码已发送');
    expect(sent.body.expires_in_seconds).toBe(600);
    expect(sent.body.cooldown_seconds).toBe(60);
    expect(mailer.sent).toHaveLength(1);
    const code = extractCode(mailer.sent[0]!.message.text);
    expect(mailer.sent[0]!.message.to).toBe(email);

    // 验证码只存 HMAC 哈希，不存明文，也不出现在审计里
    const rows = await harness.db.query<{ code_hash: string; attempts: number }>(
      'SELECT code_hash, attempts FROM email_verification_codes WHERE email = ?',
      [email],
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]!.code_hash).toBe(
      hashEmailCode(harness.config.secretKey, 'register', email, code),
    );
    expect(rows.rows[0]!.code_hash).not.toContain(code);
    expect(rows.rows[0]!.code_hash).not.toBe(sha256(code));
    const auditText = JSON.stringify(
      (await harness.db.query('SELECT * FROM audit_log')).rows,
    );
    expect(auditText).not.toContain(code);

    // 未携带验证码：拒绝且不创建用户
    const noCode = await harness
      .request()
      .post('/api/auth/register')
      .send({ email, password: 'password-123', display_name: '新用户' });
    expect(noCode.status).toBe(400);
    expect(noCode.body.error.details.reason).toBe('verification_code_required');
    const countBefore = await harness.db.query<{ total: number }>('SELECT COUNT(*) AS total FROM users WHERE email = ?', [email]);
    expect(Number(countBefore.rows[0]?.total)).toBe(0);

    // 错误验证码累计 5 次作废
    for (let i = 1; i <= 5; i += 1) {
      const wrong = await harness
        .request()
        .post('/api/auth/register')
        .send({ email, password: 'password-123', display_name: '新用户', verification_code: '000000' });
      expect(wrong.status).toBe(400);
      if (i < 5) {
        expect(wrong.body.error.details.reason).toBe('verification_code_invalid');
        expect(wrong.body.error.details.remaining_attempts).toBe(5 - i);
      } else {
        expect(wrong.body.error.details.reason).toBe('verification_code_locked');
        expect(wrong.body.error.details.remaining_attempts).toBe(0);
      }
    }
    const invalidated = await harness.db.query<{ invalidated_at: string | null; attempts: number }>(
      'SELECT invalidated_at, attempts FROM email_verification_codes WHERE email = ?',
      [email],
    );
    expect(Number(invalidated.rows[0]?.attempts)).toBe(5);
    expect(invalidated.rows[0]?.invalidated_at).toBeTruthy();
    // 作废后即使提交正确验证码也注册失败
    const afterLocked = await harness
      .request()
      .post('/api/auth/register')
      .send({ email, password: 'password-123', display_name: '新用户', verification_code: code });
    expect(afterLocked.status).toBe(400);
    expect(afterLocked.body.error.details.reason).toBe('verification_code_invalid');

    // 新邮箱完整注册
    const email2 = nextEmail('verify-ok');
    const sent2 = await harness.request().post('/api/auth/register/email-code').send({ email: email2 });
    expect(sent2.status).toBe(200);
    const code2 = extractCode(mailer.sent[mailer.sent.length - 1]!.message.text);
    const registered = await harness
      .request()
      .post('/api/auth/register')
      .send({
        email: email2,
        password: 'password-123',
        display_name: '新用户',
        verification_code: code2,
      });
    expect(registered.status).toBe(201);
    expect(registered.body.token).toBeTruthy();
    expect(registered.body.user.email).toBe(email2);
    const consumed = await harness.db.query<{ consumed_at: string | null }>(
      'SELECT consumed_at FROM email_verification_codes WHERE email = ?',
      [email2],
    );
    expect(consumed.rows[0]?.consumed_at).toBeTruthy();
    const audit = await harness.db.query<{ action: string; after_snapshot: string | null }>(
      "SELECT action, after_snapshot FROM audit_log WHERE action = 'auth.register' AND target_id = ?",
      [registered.body.user.id],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]!.after_snapshot).toContain('mail_verification');
    expect(audit.rows[0]!.after_snapshot).not.toContain(code2);

    // 同一验证码不能重复使用；重复邮箱也不再提前暴露「已存在」，统一按验证码无效拒绝。
    const reuse = await harness
      .request()
      .post('/api/auth/register')
      .send({ email: email2, password: 'password-123', display_name: '重复', verification_code: code2 });
    expect(reuse.status).toBe(400);
    expect(reuse.body.error.details.reason).toBe('verification_code_invalid');
  });

  it('已注册邮箱发码统一返回成功但邮件内容不同；重发冷却 60 秒且新码作废旧码', async () => {
    const { harness, mailer } = await setupWithMail();
    const admin = await createAdmin(harness);
    await setupVerifiedMail(harness, admin);
    const existingEmail = nextEmail('exists');
    await registerUser(harness, existingEmail, 'password-123', '老用户');
    await savePolicy(harness, admin, { mode: 'open', email_verification_enabled: true });
    mailer.sent.length = 0;

    const existingRes = await harness.request().post('/api/auth/register/email-code').send({ email: existingEmail });
    expect(existingRes.status).toBe(200);
    expect(existingRes.body.message).toBe('验证码已发送');
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]!.message.text).toContain('已经注册');
    expect(mailer.sent[0]!.message.text).toContain('忘记密码');
    expect(mailer.sent[0]!.message.text).not.toMatch(/\b\d{6}\b/);

    // 60 秒冷却
    const freshEmail = nextEmail('cooldown');
    const first = await harness.request().post('/api/auth/register/email-code').send({ email: freshEmail });
    expect(first.status).toBe(200);
    const firstCode = extractCode(mailer.sent[mailer.sent.length - 1]!.message.text);
    const second = await harness.request().post('/api/auth/register/email-code').send({ email: freshEmail });
    expect(second.status).toBe(429);
    expect(second.body.error.code).toBe('RATE_LIMITED');
    expect(second.body.error.details.reason).toBe('code_cooldown');
    expect(second.body.error.details.retry_after_seconds).toBeGreaterThan(0);

    // 冷却后重发：旧码作废，新码可用
    const oldCreated = new Date(Date.now() - 2 * 60_000).toISOString();
    await harness.db.exec('UPDATE email_verification_codes SET created_at = ? WHERE email = ?', [oldCreated, freshEmail]);
    const third = await harness.request().post('/api/auth/register/email-code').send({ email: freshEmail });
    expect(third.status).toBe(200);
    const secondCode = extractCode(mailer.sent[mailer.sent.length - 1]!.message.text);
    expect(secondCode).not.toBe(firstCode);
    const oldCodeAttempt = await harness
      .request()
      .post('/api/auth/register')
      .send({ email: freshEmail, password: 'password-123', display_name: '用户', verification_code: firstCode });
    expect(oldCodeAttempt.status).toBe(400);
    // 旧码尝试失败发生在最新码上（因为旧码已作废，最新码仍是 secondCode），所以用新码注册仍成功
    const newCodeAttempt = await harness
      .request()
      .post('/api/auth/register')
      .send({ email: freshEmail, password: 'password-123', display_name: '用户', verification_code: secondCode });
    expect(newCodeAttempt.status).toBe(201);

    // 过期验证码被拒绝
    const expiryEmail = nextEmail('expired');
    const sentExpiry = await harness.request().post('/api/auth/register/email-code').send({ email: expiryEmail });
    expect(sentExpiry.status).toBe(200);
    const expiryCode = extractCode(mailer.sent[mailer.sent.length - 1]!.message.text);
    await harness.db.exec('UPDATE email_verification_codes SET expires_at = ? WHERE email = ?', [
      new Date(Date.now() - 1000).toISOString(),
      expiryEmail,
    ]);
    const expiredAttempt = await harness
      .request()
      .post('/api/auth/register')
      .send({ email: expiryEmail, password: 'password-123', display_name: '用户', verification_code: expiryCode });
    expect(expiredAttempt.status).toBe(400);
    expect(expiredAttempt.body.error.details.reason).toBe('verification_code_expired');
  });

  it('禁止注册时拒绝注册、不发注册验证码；恢复后回归正常', async () => {
    const { harness, mailer } = await setupWithMail();
    const admin = await createAdmin(harness);
    await setupVerifiedMail(harness, admin);
    await savePolicy(harness, admin, { mode: 'open', email_verification_enabled: true });
    await savePolicy(harness, admin, { mode: 'closed', email_verification_enabled: true });
    mailer.sent.length = 0;

    const pub = await harness.request().get('/api/auth/registration-policy');
    expect(pub.body.registration_enabled).toBe(false);
    expect(pub.body.mode).toBe('closed');
    expect(pub.body.email_verification_required).toBe(false);

    const sent = await harness.request().post('/api/auth/register/email-code').send({ email: nextEmail('closed') });
    expect(sent.status).toBe(403);
    expect(sent.body.error.details.reason).toBe('registration_closed');
    expect(mailer.sent).toHaveLength(0);
    const rows = await harness.db.query<{ total: number }>('SELECT COUNT(*) AS total FROM email_verification_codes');
    expect(Number(rows.rows[0]?.total)).toBe(0);

    const registered = await harness
      .request()
      .post('/api/auth/register')
      .send({ email: nextEmail('closed-reg'), password: 'password-123', display_name: '被拒' });
    expect(registered.status).toBe(403);
    expect(registered.body.error.details.reason).toBe('registration_closed');

    // 禁止注册时开关保留，管理端可见但仍为开启状态
    const adminPolicy = await harness
      .request()
      .get('/api/admin/registration-policy')
      .set('Authorization', `Bearer ${admin}`);
    expect(adminPolicy.body.email_verification_enabled).toBe(true);
    expect(adminPolicy.body.mode).toBe('closed');

    await savePolicy(harness, admin, { mode: 'open', email_verification_enabled: true });
  });
});

describe('注册邀请链接', () => {
  it('创建只返回一次 token；仅限邀请模式下必须携带有效邀请；可查看注册账号；写入审计', async () => {
    const { harness, mailer } = await setupWithMail();
    const admin = await createAdmin(harness);

    const created = await createInvite(harness, admin, { note: '给朋友', expires_in_days: 3, max_uses: 2 });
    expect(created.token).toMatch(/^tinv_/);
    expect(created.body.path).toBe(`/join/${created.token}`);
    expect(created.body.link).toMatchObject({
      status: 'valid',
      note: '给朋友',
      max_uses: 2,
      used_count: 0,
      created_by_display_name: '平台管理员',
    });
    const stored = await harness.db.query<{ token_hash: string; token_hint: string }>(
      'SELECT token_hash, token_hint FROM platform_invite_links WHERE id = ?',
      [created.linkId],
    );
    expect(stored.rows[0]!.token_hash).toBe(sha256(created.token));
    expect(stored.rows[0]!.token_hash).not.toContain(created.token);

    const list = await harness
      .request()
      .get('/api/admin/invite-links')
      .set('Authorization', `Bearer ${admin}`);
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(1);
    expect(JSON.stringify(list.body)).not.toContain(created.token);

    const publicInfo = await harness.request().get(`/api/auth/invite-links/${created.token}`);
    expect(publicInfo.status).toBe(200);
    expect(publicInfo.body).toEqual({ valid: true, status: 'valid', expires_at: expect.any(String), remaining_uses: 2 });
    expect(JSON.stringify(publicInfo.body)).not.toContain('给朋友');
    const unknownInfo = await harness.request().get('/api/auth/invite-links/not-a-real-token');
    expect(unknownInfo.body).toMatchObject({ valid: false, status: 'not_found' });

    await savePolicy(harness, admin, { mode: 'invite_only', email_verification_enabled: false });
    const missing = await harness
      .request()
      .post('/api/auth/register')
      .send({ email: nextEmail(), password: 'password-123', display_name: '无邀请' });
    expect(missing.status).toBe(403);
    expect(missing.body.error.details.reason).toBe('invite_required');
    const invalid = await harness
      .request()
      .post('/api/auth/register')
      .send({ email: nextEmail(), password: 'password-123', display_name: '假邀请', invite_token: 'tinv_fake' });
    expect(invalid.status).toBe(403);
    expect(invalid.body.error.details.reason).toBe('invite_invalid');

    const inviteeEmail = nextEmail('invitee');
    const ok = await harness
      .request()
      .post('/api/auth/register')
      .send({
        email: inviteeEmail,
        password: 'password-123',
        display_name: '受邀用户',
        invite_token: created.token,
      });
    expect(ok.status).toBe(201);
    const userId = ok.body.user.id as string;

    const after = await harness
      .request()
      .get('/api/admin/invite-links')
      .set('Authorization', `Bearer ${admin}`);
    expect(after.body.items[0]).toMatchObject({ status: 'valid', used_count: 1, max_uses: 2 });

    const users = await harness
      .request()
      .get(`/api/admin/invite-links/${created.linkId}/users`)
      .set('Authorization', `Bearer ${admin}`);
    expect(users.status).toBe(200);
    expect(users.body.total).toBe(1);
    expect(users.body.items[0]).toMatchObject({
      user_id: userId,
      display_name: '受邀用户',
      email_masked: expect.stringContaining('***@example.com'),
    });
    expect(JSON.stringify(users.body)).not.toContain(inviteeEmail);

    // 审计包含创建与注册事件，不含 token 明文
    const audits = await harness.db.query<{ action: string; after_snapshot: string | null }>(
      "SELECT action, after_snapshot FROM audit_log WHERE action IN ('platform.invite_link.create', 'auth.register')",
    );
    expect(audits.rows.map((r) => r.action)).toEqual(
      expect.arrayContaining(['platform.invite_link.create', 'auth.register']),
    );
    expect(JSON.stringify(audits.rows)).not.toContain(created.token);
    expect(JSON.stringify(audits.rows)).not.toContain(inviteeEmail);
    void mailer;
  });

  it('禁止注册时链接暂停而不销毁，恢复后继续可用', async () => {
    const { harness } = await setupWithMail();
    const admin = await createAdmin(harness);
    const created = await createInvite(harness, admin, { max_uses: 1 });

    await savePolicy(harness, admin, { mode: 'closed', email_verification_enabled: false });
    const publicClosed = await harness.request().get(`/api/auth/invite-links/${created.token}`);
    expect(publicClosed.body).toMatchObject({ valid: false, status: 'paused', remaining_uses: 1 });
    const listClosed = await harness
      .request()
      .get('/api/admin/invite-links')
      .set('Authorization', `Bearer ${admin}`);
    expect(listClosed.body.items[0]).toMatchObject({ status: 'paused', used_count: 0 });
    const revoked = await harness.db.query<{ revoked_at: string | null }>(
      'SELECT revoked_at FROM platform_invite_links WHERE id = ?',
      [created.linkId],
    );
    expect(revoked.rows[0]?.revoked_at).toBeNull();

    await savePolicy(harness, admin, { mode: 'invite_only', email_verification_enabled: false });
    const publicAgain = await harness.request().get(`/api/auth/invite-links/${created.token}`);
    expect(publicAgain.body).toMatchObject({ valid: true, status: 'valid' });
    const ok = await harness
      .request()
      .post('/api/auth/register')
      .send({
        email: nextEmail('resumed'),
        password: 'password-123',
        display_name: '恢复后注册',
        invite_token: created.token,
      });
    expect(ok.status).toBe(201);
  });

  it('名额上限并发不超卖；验证码失败不扣名额；注销不退名额', async () => {
    const { harness, mailer } = await setupWithMail();
    const admin = await createAdmin(harness);
    const created = await createInvite(harness, admin, { max_uses: 1 });
    await savePolicy(harness, admin, { mode: 'invite_only', email_verification_enabled: false });

    // 并发注册：仅一个成功
    const [a, b] = await Promise.all([
      harness
        .request()
        .post('/api/auth/register')
        .send({ email: nextEmail('race-a'), password: 'password-123', display_name: 'A', invite_token: created.token }),
      harness
        .request()
        .post('/api/auth/register')
        .send({ email: nextEmail('race-b'), password: 'password-123', display_name: 'B', invite_token: created.token }),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([201, 403]);
    const one = (await harness.db.query<{ used_count: number }>(
      'SELECT used_count FROM platform_invite_links WHERE id = ?',
      [created.linkId],
    )).rows[0]!;
    expect(Number(one.used_count)).toBe(1);
    const registered = await harness.db.query<{ total: number }>(
      'SELECT COUNT(*) AS total FROM platform_invite_registrations WHERE invite_link_id = ?',
      [created.linkId],
    );
    expect(Number(registered.rows[0]?.total)).toBe(1);

    // 名额已用完：公开状态 used_up，管理端状态 used_up
    const info = await harness.request().get(`/api/auth/invite-links/${created.token}`);
    expect(info.body).toMatchObject({ valid: false, status: 'used_up', remaining_uses: 0 });
    const again = await harness
      .request()
      .post('/api/auth/register')
      .send({ email: nextEmail('over'), password: 'password-123', display_name: '超额', invite_token: created.token });
    expect(again.status).toBe(403);
    expect(again.body.error.details.reason).toBe('invite_used_up');

    // 注销（模拟软删）不退名额
    const usedBy = await harness.db.query<{ user_id: string }>(
      'SELECT user_id FROM platform_invite_registrations WHERE invite_link_id = ?',
      [created.linkId],
    );
    await harness.db.exec('UPDATE users SET deleted_at = ? WHERE id = ?', [
      new Date().toISOString(),
      usedBy.rows[0]!.user_id,
    ]);
    const afterDelete = await harness.db.query<{ used_count: number }>(
      'SELECT used_count FROM platform_invite_links WHERE id = ?',
      [created.linkId],
    );
    expect(Number(afterDelete.rows[0]?.used_count)).toBe(1);

    // 邮箱验证：验证码错误不扣邀请名额
    await setupVerifiedMail(harness, admin);
    await savePolicy(harness, admin, { mode: 'invite_only', email_verification_enabled: true });
    const second = await createInvite(harness, admin, { max_uses: 1 });
    const codeEmail = nextEmail('code-invite');
    const codeRes = await harness.request().post('/api/auth/register/email-code').send({ email: codeEmail });
    expect(codeRes.status).toBe(200);
    expect(mailer.sent.length).toBeGreaterThan(0);

    const wrong = await harness
      .request()
      .post('/api/auth/register')
      .send({
        email: codeEmail,
        password: 'password-123',
        display_name: '验证码错',
        invite_token: second.token,
        verification_code: '000000',
      });
    expect(wrong.status).toBe(400);
    const stillZero = await harness.db.query<{ used_count: number }>(
      'SELECT used_count FROM platform_invite_links WHERE id = ?',
      [second.linkId],
    );
    // 错误码尝试会累加到最新验证码上；这里重新取新验证码前先重置冷却与作废旧码
    expect(Number(stillZero.rows[0]?.used_count)).toBe(0);
    expect(mailer.sent.length).toBeGreaterThan(0);

    // 重新发码并成功注册
    await harness.db.exec(
      'UPDATE email_verification_codes SET created_at = ? WHERE email = ?',
      [new Date(Date.now() - 2 * 60_000).toISOString(), codeEmail],
    );
    const resend = await harness.request().post('/api/auth/register/email-code').send({ email: codeEmail });
    expect(resend.status).toBe(200);
    const freshCode = extractCode(mailer.sent[mailer.sent.length - 1]!.message.text);
    const success = await harness
      .request()
      .post('/api/auth/register')
      .send({
        email: codeEmail,
        password: 'password-123',
        display_name: '验证通过',
        invite_token: second.token,
        verification_code: freshCode,
      });
    expect(success.status).toBe(201);
    const used = await harness.db.query<{ used_count: number }>(
      'SELECT used_count FROM platform_invite_links WHERE id = ?',
      [second.linkId],
    );
    expect(Number(used.rows[0]?.used_count)).toBe(1);
  });

  it('吊销 / 过期 / 开放注册下的无效邀请处理', async () => {
    const { harness } = await setupWithMail();
    const admin = await createAdmin(harness);
    const revoked = await createInvite(harness, admin, { max_uses: 2 });
    const revokeRes = await harness
      .request()
      .post(`/api/admin/invite-links/${revoked.linkId}/revoke`)
      .set('Authorization', `Bearer ${admin}`);
    expect(revokeRes.status).toBe(200);
    expect(revokeRes.body.status).toBe('revoked');

    await savePolicy(harness, admin, { mode: 'invite_only', email_verification_enabled: false });
    const withRevoked = await harness
      .request()
      .post('/api/auth/register')
      .send({ email: nextEmail(), password: 'password-123', display_name: '吊销', invite_token: revoked.token });
    expect(withRevoked.status).toBe(403);
    expect(withRevoked.body.error.details.reason).toBe('invite_revoked');

    // 过期
    const expiring = await createInvite(harness, admin, { max_uses: 2, expires_in_days: 1 });
    await harness.db.exec('UPDATE platform_invite_links SET expires_at = ? WHERE id = ?', [
      new Date(Date.now() - 1000).toISOString(),
      expiring.linkId,
    ]);
    const info = await harness.request().get(`/api/auth/invite-links/${expiring.token}`);
    expect(info.body).toMatchObject({ valid: false, status: 'expired' });
    const withExpired = await harness
      .request()
      .post('/api/auth/register')
      .send({ email: nextEmail(), password: 'password-123', display_name: '过期', invite_token: expiring.token });
    expect(withExpired.status).toBe(403);
    expect(withExpired.body.error.details.reason).toBe('invite_expired');

    // 开放注册：无效 / 已吊销的邀请被忽略，注册仍成功且不记录来源
    await savePolicy(harness, admin, { mode: 'open', email_verification_enabled: false });
    const openReg = await harness
      .request()
      .post('/api/auth/register')
      .send({ email: nextEmail('open'), password: 'password-123', display_name: '开放注册', invite_token: revoked.token });
    expect(openReg.status).toBe(201);
    const regs = await harness.db.query<{ total: number }>(
      'SELECT COUNT(*) AS total FROM platform_invite_registrations',
    );
    expect(Number(regs.rows[0]?.total)).toBe(0);

    // 开放注册：有效邀请会记录来源并扣名额
    const openInvite = await createInvite(harness, admin, { max_uses: 2 });
    const openInvited = await harness
      .request()
      .post('/api/auth/register')
      .send({
        email: nextEmail('open-invited'),
        password: 'password-123',
        display_name: '开放带邀请',
        invite_token: openInvite.token,
      });
    expect(openInvited.status).toBe(201);
    const after = await harness.db.query<{ used_count: number }>(
      'SELECT used_count FROM platform_invite_links WHERE id = ?',
      [openInvite.linkId],
    );
    expect(Number(after.rows[0]?.used_count)).toBe(1);

    // 撤销后再次调用幂等
    const again = await harness
      .request()
      .post(`/api/admin/invite-links/${revoked.linkId}/revoke`)
      .set('Authorization', `Bearer ${admin}`);
    expect(again.status).toBe(200);
    expect(again.body.status).toBe('revoked');
    const missing = await harness
      .request()
      .post('/api/admin/invite-links/invite_missing/revoke')
      .set('Authorization', `Bearer ${admin}`);
    expect(missing.status).toBe(404);
  });

  it('创建参数校验：默认 7 天、人数与备注边界', async () => {
    const { harness } = await setupWithMail();
    const admin = await createAdmin(harness);
    const res = await harness
      .request()
      .post('/api/admin/invite-links')
      .set('Authorization', `Bearer ${admin}`)
      .send({ max_uses: 3 });
    expect(res.status).toBe(201);
    const created = Date.parse(res.body.link.created_at);
    const expires = Date.parse(res.body.link.expires_at);
    expect(Math.round((expires - created) / 86_400_000)).toBe(7);
    const badDays = await harness
      .request()
      .post('/api/admin/invite-links')
      .set('Authorization', `Bearer ${admin}`)
      .send({ max_uses: 3, expires_in_days: 0 });
    expect(badDays.status).toBe(400);
    const badUses = await harness
      .request()
      .post('/api/admin/invite-links')
      .set('Authorization', `Bearer ${admin}`)
      .send({ max_uses: 0 });
    expect(badUses.status).toBe(400);
  });
});

describe('忘记密码（邮箱验证码重置）', () => {
  it('邮件服务未验证不可用；未注册邮箱统一成功但不发信；重置后旧会话设备凭证失效', async () => {
    const { harness, mailer } = await setupWithMail();
    const admin = await createAdmin(harness);

    const email = nextEmail('reset');
    const password = 'old-password-123';
    const { userId } = await registerUser(harness, email, password, '忘记密码用户');
    const oldToken = await harness.login(email, password);
    const oldLogin = await harness.request().post('/api/auth/login').send({ email, password });
    expect(oldLogin.status).toBe(200);
    const extraSessionToken = oldLogin.body.token as string;
    // 插入一条设备凭证明文哈希用于验证吊销
    const deviceHash = sha256('device-secret-token');
    await harness.db.exec(
      `INSERT INTO device_credentials (id, user_id, label, token_hash, token_hint, created_at, last_used_at, revoked_at, revoked_reason, rotated_from_id)
       VALUES ('dev_test_1', ?, 'phone', ?, 'oken', ?, NULL, NULL, NULL, NULL)`,
      [userId, deviceHash, new Date().toISOString()],
    );

    const noMail = await harness.request().post('/api/auth/password-reset/request').send({ email });
    expect(noMail.status).toBe(409);
    expect(noMail.body.error.details.reason).toBe('mail_not_verified');
    const publicBefore = await harness.request().get('/api/auth/registration-policy');
    expect(publicBefore.body.password_reset_available).toBe(false);

    await setupVerifiedMail(harness, admin);
    const publicAfter = await harness.request().get('/api/auth/registration-policy');
    expect(publicAfter.body.password_reset_available).toBe(true);
    // 即使注册策略为 closed 且邮箱验证开关关闭，忘记密码仍可用（邮件已验证即可）
    await savePolicy(harness, admin, { mode: 'closed', email_verification_enabled: false });
    mailer.sent.length = 0;

    const reqUnknown = await harness
      .request()
      .post('/api/auth/password-reset/request')
      .send({ email: nextEmail('nobody') });
    expect(reqUnknown.status).toBe(200);
    expect(reqUnknown.body.message).toBe('验证码已发送');
    expect(mailer.sent).toHaveLength(0);

    const reqKnown = await harness.request().post('/api/auth/password-reset/request').send({ email });
    expect(reqKnown.status).toBe(200);
    expect(reqKnown.body).toEqual(reqUnknown.body);
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]!.message.to).toBe(email);
    const code = extractCode(mailer.sent[0]!.message.text);

    // 注册验证码校验不受影响（用途不匹配）
    const dbRows = await harness.db.query<{ purpose: string; email: string; code_hash: string }>(
      'SELECT purpose, email, code_hash FROM email_verification_codes WHERE email = ?',
      [email],
    );
    expect(dbRows.rows[0]!.purpose).toBe('password_reset');
    expect(dbRows.rows[0]!.code_hash).toBe(hashEmailCode(harness.config.secretKey, 'password_reset', email, code));

    // 错误验证码不修改密码
    const wrong = await harness
      .request()
      .post('/api/auth/password-reset/confirm')
      .send({ email, code: '000000', new_password: 'new-password-456' });
    expect(wrong.status).toBe(400);
    const stillOld = await harness.request().post('/api/auth/login').send({ email, password });
    expect(stillOld.status).toBe(200);

    const newPassword = 'new-password-456';
    const confirmed = await harness
      .request()
      .post('/api/auth/password-reset/confirm')
      .send({ email, code, new_password: newPassword });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.message).toContain('密码已重置');

    // 旧密码失效，新密码可登录
    const oldAttempt = await harness.request().post('/api/auth/login').send({ email, password });
    expect(oldAttempt.status).toBe(401);
    const newLogin = await harness.request().post('/api/auth/login').send({ email, password: newPassword });
    expect(newLogin.status).toBe(200);
    expect(newLogin.body.user.id).toBe(userId);

    // 旧会话与设备凭证被吊销
    for (const token of [oldToken, extraSessionToken]) {
      const me = await harness.request().get('/api/me').set('Authorization', `Bearer ${token}`);
      expect(me.status).toBe(401);
    }
    const device = await harness.db.query<{ revoked_at: string | null; revoked_reason: string | null }>(
      "SELECT revoked_at, revoked_reason FROM device_credentials WHERE id = 'dev_test_1'",
    );
    expect(device.rows[0]?.revoked_at).toBeTruthy();
    expect(device.rows[0]?.revoked_reason).toBe('password_reset');

    // 验证码一次性
    const replay = await harness
      .request()
      .post('/api/auth/password-reset/confirm')
      .send({ email, code, new_password: 'another-password-789' });
    expect(replay.status).toBe(400);
    expect(replay.body.error.details.reason).toBe('verification_code_invalid');

    // 审计事件存在且不含验证码 / 新密码
    const audits = await harness.db.query<{ action: string; after_snapshot: string | null }>(
      "SELECT action, after_snapshot FROM audit_log WHERE action LIKE 'auth.password_reset.%'",
    );
    expect(audits.rows.map((r) => r.action)).toEqual(
      expect.arrayContaining(['auth.password_reset.request', 'auth.password_reset.confirm']),
    );
    const serialized = JSON.stringify(audits.rows);
    expect(serialized).not.toContain(code);
    expect(serialized).not.toContain(newPassword);
    const auditActions = audits.rows.map((r) => r.action);
    expect(auditActions).toContain('auth.password_reset.confirm');
  });

  it('验证码错误 5 次作废；过期验证码不可重置密码', async () => {
    const { harness, mailer } = await setupWithMail();
    const admin = await createAdmin(harness);
    await setupVerifiedMail(harness, admin);
    const email = nextEmail('reset-lock');
    await registerUser(harness, email, 'password-123', '锁定测试');
    mailer.sent.length = 0;

    const req = await harness.request().post('/api/auth/password-reset/request').send({ email });
    expect(req.status).toBe(200);
    const code = extractCode(mailer.sent[0]!.message.text);
    for (let i = 0; i < 5; i += 1) {
      const res = await harness
        .request()
        .post('/api/auth/password-reset/confirm')
        .send({ email, code: '000000', new_password: 'new-password-456' });
      expect(res.status).toBe(400);
    }
    const locked = await harness
      .request()
      .post('/api/auth/password-reset/confirm')
      .send({ email, code, new_password: 'new-password-456' });
    expect(locked.status).toBe(400);
    expect(locked.body.error.details.reason).toBe('verification_code_invalid');

    // 过期
    const email2 = nextEmail('reset-expired');
    await registerUser(harness, email2, 'password-123', '过期测试');
    const req2 = await harness.request().post('/api/auth/password-reset/request').send({ email: email2 });
    expect(req2.status).toBe(200);
    const code2 = extractCode(mailer.sent[mailer.sent.length - 1]!.message.text);
    await harness.db.exec('UPDATE email_verification_codes SET expires_at = ? WHERE email = ?', [
      new Date(Date.now() - 1000).toISOString(),
      email2,
    ]);
    const expired = await harness
      .request()
      .post('/api/auth/password-reset/confirm')
      .send({ email: email2, code: code2, new_password: 'new-password-456' });
    expect(expired.status).toBe(400);
    expect(expired.body.error.details.reason).toBe('verification_code_expired');
    const login = await harness.request().post('/api/auth/login').send({ email: email2, password: 'password-123' });
    expect(login.status).toBe(200);
  });
});
