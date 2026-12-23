/**
 * 邮箱验证码（注册 / 自助重置密码）。
 *
 * 规则：
 * - 6 位数字、10 分钟有效、一次性；
 * - 同一验证码最多校验失败 5 次，达到后立即作废；
 * - 同一邮箱 60 秒重发冷却 + 每小时最多 10 次；
 * - 验证码绑定用途与规范化邮箱，改邮箱后旧码自然不可用；
 * - 库里只存 HMAC-SHA256(应用密钥, 用途 + 邮箱 + 验证码)，不存明文，不进日志 / 审计。
 */
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import type { Database, Row, Tx } from '../../db/driver/types.js';
import { AppError } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';

/** 验证码用途。 */
export type EmailCodePurpose = 'register' | 'password_reset';

/** 验证码有效期（10 分钟）。 */
export const EMAIL_CODE_TTL_MS = 10 * 60_000;
/** 同一邮箱重发冷却（60 秒）。 */
export const EMAIL_CODE_RESEND_COOLDOWN_MS = 60_000;
/** 同一验证码允许的最大错误次数。 */
export const EMAIL_CODE_MAX_ATTEMPTS = 5;
/** 同一邮箱每小时最多发送次数。 */
export const EMAIL_CODE_MAX_PER_EMAIL_PER_HOUR = 10;

interface EmailCodeRow extends Row {
  id: string;
  purpose: EmailCodePurpose;
  email: string;
  code_hash: string;
  expires_at: string;
  consumed_at: string | null;
  invalidated_at: string | null;
  attempts: number;
  created_ip: string | null;
  created_at: string;
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** 计算验证码 HMAC 哈希。 */
export function hashEmailCode(
  secretKey: string,
  purpose: EmailCodePurpose,
  email: string,
  code: string,
): string {
  return createHmac('sha256', secretKey)
    .update(`email-code\u0000${purpose}\u0000${normalizeEmail(email)}\u0000${code}`)
    .digest('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length > 0 && left.length === right.length && timingSafeEqual(left, right);
}

function invalidCodeError(
  reason: string,
  message: string,
  extra: Record<string, unknown> = {},
): AppError {
  return new AppError(400, 'VALIDATION_FAILED', { reason, ...extra }, message);
}

/**
 * 生成并落库一条新验证码（同时作废同用途同邮箱的旧码）。
 * 调用方负责把返回的明文 `code` 用于发信后立即丢弃，绝不写日志或审计。
 */
export async function issueEmailCode(
  deps: { db: Database; secretKey: string },
  input: { purpose: EmailCodePurpose; email: string; ip?: string | null; now?: Date },
): Promise<{ id: string; code: string; email: string }> {
  const email = normalizeEmail(input.email);
  const nowMs = input.now ? input.now.getTime() : Date.now();
  const nowIsoStr = new Date(nowMs).toISOString();

  const latest = await deps.db.query<{ created_at: string }>(
    'SELECT created_at FROM email_verification_codes WHERE email = ? ORDER BY created_at DESC, id DESC LIMIT 1',
    [email],
  );
  const lastCreatedAt = latest.rows[0]?.created_at;
  if (lastCreatedAt) {
    const elapsed = nowMs - Date.parse(lastCreatedAt);
    if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < EMAIL_CODE_RESEND_COOLDOWN_MS) {
      const retryAfter = Math.max(1, Math.ceil((EMAIL_CODE_RESEND_COOLDOWN_MS - elapsed) / 1000));
      throw new AppError(
        429,
        'RATE_LIMITED',
        { reason: 'code_cooldown', retry_after_seconds: retryAfter, scope: input.purpose },
        `验证码发送过于频繁，请 ${retryAfter} 秒后再试`,
      );
    }
  }

  const hourAgo = new Date(nowMs - 3_600_000).toISOString();
  const recent = await deps.db.query<{ total: number | string }>(
    'SELECT COUNT(*) AS total FROM email_verification_codes WHERE email = ? AND created_at > ?',
    [email, hourAgo],
  );
  if (Number(recent.rows[0]?.total ?? 0) >= EMAIL_CODE_MAX_PER_EMAIL_PER_HOUR) {
    throw new AppError(
      429,
      'RATE_LIMITED',
      { reason: 'email_rate_limited', retry_after_seconds: 3600, scope: input.purpose },
      '该邮箱获取验证码次数过多，请稍后再试',
    );
  }

  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const id = newId('evc');
  const codeHash = hashEmailCode(deps.secretKey, input.purpose, email, code);
  const expiresAt = new Date(nowMs + EMAIL_CODE_TTL_MS).toISOString();

  await deps.db.transaction(async (tx) => {
    await tx.exec(
      `UPDATE email_verification_codes
          SET invalidated_at = ?
        WHERE purpose = ? AND email = ? AND consumed_at IS NULL AND invalidated_at IS NULL`,
      [nowIsoStr, input.purpose, email],
    );
    await tx.exec(
      `INSERT INTO email_verification_codes
         (id, purpose, email, code_hash, expires_at, consumed_at, invalidated_at, attempts, created_ip, created_at)
       VALUES (?, ?, ?, ?, ?, NULL, NULL, 0, ?, ?)`,
      [id, input.purpose, email, codeHash, expiresAt, input.ip ?? null, nowIsoStr],
    );
  });
  return { id, code, email };
}

/** 校验收到的验证码（不消费）；错误时累加失败次数并在达到上限时作废。 */
export async function verifyEmailCode(
  deps: { db: Database; secretKey: string },
  input: { purpose: EmailCodePurpose; email: string; code: string; now?: Date },
): Promise<{ id: string; codeHash: string; email: string; purpose: EmailCodePurpose }> {
  const email = normalizeEmail(input.email);
  const code = input.code.trim();
  const nowMs = input.now ? input.now.getTime() : Date.now();
  const nowIsoStr = new Date(nowMs).toISOString();
  const { rows } = await deps.db.query<EmailCodeRow>(
    `SELECT * FROM email_verification_codes
      WHERE purpose = ? AND email = ?
      ORDER BY created_at DESC, id DESC
      LIMIT 1`,
    [input.purpose, email],
  );
  const row = rows[0];
  if (
    !row ||
    row.consumed_at ||
    row.invalidated_at ||
    Number(row.attempts) >= EMAIL_CODE_MAX_ATTEMPTS
  ) {
    throw invalidCodeError('verification_code_invalid', '验证码不正确或已失效');
  }
  const expiresMs = Date.parse(row.expires_at);
  if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
    throw invalidCodeError('verification_code_expired', '验证码已过期，请重新获取');
  }
  const expected = hashEmailCode(deps.secretKey, input.purpose, email, code);
  if (!safeEqualHex(expected, row.code_hash)) {
    await deps.db.exec(
      'UPDATE email_verification_codes SET attempts = attempts + 1 WHERE id = ? AND consumed_at IS NULL',
      [row.id],
    );
    const updated = await deps.db.query<{ attempts: number | string }>(
      'SELECT attempts FROM email_verification_codes WHERE id = ?',
      [row.id],
    );
    const attempts = Number(updated.rows[0]?.attempts ?? Number(row.attempts) + 1);
    const locked = attempts >= EMAIL_CODE_MAX_ATTEMPTS;
    if (locked) {
      await deps.db.exec(
        'UPDATE email_verification_codes SET invalidated_at = ? WHERE id = ? AND invalidated_at IS NULL',
        [nowIsoStr, row.id],
      );
    }
    const remaining = Math.max(0, EMAIL_CODE_MAX_ATTEMPTS - attempts);
    throw invalidCodeError(
      locked ? 'verification_code_locked' : 'verification_code_invalid',
      locked ? '验证码错误次数过多，请重新获取' : '验证码不正确',
      { remaining_attempts: remaining },
    );
  }
  return { id: row.id, codeHash: expected, email, purpose: input.purpose };
}

/** 在业务事务内一次性消费已验证的验证码（并发下只有一次能成功）。 */
export async function consumeEmailCodeTx(
  tx: Tx,
  input: { id: string; codeHash: string; purpose: EmailCodePurpose; email: string; now?: Date },
): Promise<void> {
  const nowMs = input.now ? input.now.getTime() : Date.now();
  const nowIsoStr = new Date(nowMs).toISOString();
  const changed = await tx.exec(
    `UPDATE email_verification_codes
        SET consumed_at = ?
      WHERE id = ? AND code_hash = ? AND purpose = ? AND email = ?
        AND consumed_at IS NULL AND invalidated_at IS NULL
        AND attempts < ? AND expires_at > ?`,
    [
      nowIsoStr,
      input.id,
      input.codeHash,
      input.purpose,
      normalizeEmail(input.email),
      EMAIL_CODE_MAX_ATTEMPTS,
      nowIsoStr,
    ],
  );
  if (changed !== 1) {
    throw invalidCodeError('verification_code_invalid', '验证码不正确或已失效');
  }
}

/** 作废一条验证码（发送失败时调用）。 */
export async function invalidateEmailCode(
  db: Database | Tx,
  id: string,
  now: Date = new Date(),
): Promise<void> {
  await db.exec(
    'UPDATE email_verification_codes SET invalidated_at = ? WHERE id = ? AND consumed_at IS NULL AND invalidated_at IS NULL',
    [now.toISOString(), id],
  );
}
