/**
 * 注册邮箱验证码与自助密码重置业务。
 *
 * - 注册发码接口统一返回「验证码已发送」：已注册邮箱仍返回成功，但邮件内容改为
 *   「已有账号，请直接登录或重置密码」，不通过接口暴露邮箱是否已注册；
 * - 忘记密码发码对未注册邮箱同样返回成功而不发信；忘记密码不受注册策略限制，
 *   但要求邮件服务已验证；
 * - 验证前不创建用户、不发会话；验证码绑定用途与邮箱，消费与业务写入同事务；
 * - 重置密码成功后吊销该账号全部会话、设备凭证与 MCP 令牌。
 */
import type { Database } from '../../db/driver/types.js';
import { writeAudit } from '../../lib/audit.js';
import { hashPassword } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { nowIso } from '../../lib/ids.js';
import type { Logger } from '../../logger.js';
import type { UserRepository } from '../auth/repository.js';
import { revokeAllUserCredentials } from '../auth/revocation.js';
import {
  consumeEmailCodeTx,
  EMAIL_CODE_MAX_PER_EMAIL_PER_HOUR,
  EMAIL_CODE_RESEND_COOLDOWN_MS,
  EMAIL_CODE_TTL_MS,
  invalidateEmailCode,
  issueEmailCode,
  verifyEmailCode,
} from './emailCodes.js';
import { getResolvedMailSettings } from './mailConfig.js';
import type { MailMessage, MailTransport } from './mailer.js';
import { getDefaultMailTransport } from './mailer.js';
import { getRegistrationPolicy } from './registrationPolicy.js';
import type { AccessActor } from './types.js';

/** 验证码发送结果（不因邮箱是否已注册而变化）。 */
export interface EmailCodeSendResult {
  message: '验证码已发送';
  expires_in_seconds: number;
  cooldown_seconds: number;
}

/** 注册与找回密码服务依赖。 */
export interface AccessServiceDeps {
  db: Database;
  secretKey: string;
  users: UserRepository;
  logger: Logger;
  /** 测试可注入的邮件传输替身；缺省使用真实 SMTP 客户端。 */
  mailTransport?: MailTransport;
}

const CODE_SENT_MESSAGE = '验证码已发送' as const;

function sentResult(): EmailCodeSendResult {
  return {
    message: CODE_SENT_MESSAGE,
    expires_in_seconds: Math.round(EMAIL_CODE_TTL_MS / 1000),
    cooldown_seconds: Math.round(EMAIL_CODE_RESEND_COOLDOWN_MS / 1000),
  };
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** 正在发码中的邮箱集合：并发请求直接按冷却处理，避免同邮箱并发绕过重发间隔。 */
const inflightEmailSends = new Set<string>();

async function withEmailSendLock<T>(email: string, fn: () => Promise<T>): Promise<T> {
  if (inflightEmailSends.has(email)) {
    throw new AppError(
      429,
      'RATE_LIMITED',
      { reason: 'code_cooldown', retry_after_seconds: 1 },
      '验证码发送过于频繁，请稍后再试',
    );
  }
  inflightEmailSends.add(email);
  try {
    return await fn();
  } finally {
    inflightEmailSends.delete(email);
  }
}

function mailSender(deps: AccessServiceDeps): MailTransport {
  return deps.mailTransport ?? getDefaultMailTransport();
}

function mailDeliveryError(): AppError {
  return new AppError(502, 'INTERNAL_ERROR', { reason: 'mail_delivery_failed' }, '验证码发送失败，请稍后重试');
}

/** 发送注册邮箱验证码（禁止注册 / 未开启邮箱验证时拒绝，且不生成验证码）。 */
export async function sendRegistrationEmailCode(
  deps: AccessServiceDeps,
  input: { email: string },
  actor: AccessActor,
): Promise<EmailCodeSendResult> {
  const email = normalizeEmail(input.email);
  const policy = await getRegistrationPolicy(deps.db);
  if (policy.mode === 'closed') {
    throw new AppError(403, 'FORBIDDEN', { reason: 'registration_closed' }, '当前已暂停注册');
  }
  if (!policy.email_verification_enabled) {
    throw new AppError(
      409,
      'CONFLICT',
      { reason: 'email_verification_disabled' },
      '当前注册不需要邮箱验证',
    );
  }
  const settings = await getResolvedMailSettings(deps.db, deps.secretKey);
  if (!settings) {
    throw new AppError(
      409,
      'CONFLICT',
      { reason: 'mail_not_verified' },
      '邮件服务尚未配置或未通过验证，暂时无法发送验证码',
    );
  }

  await withEmailSendLock(email, async () => {
    const issued = await issueEmailCode(
      { db: deps.db, secretKey: deps.secretKey },
      { purpose: 'register', email, ip: actor.ip },
    );
    const existing = await deps.db.query<{ id: string }>(
      'SELECT id FROM users WHERE email = ? AND deleted_at IS NULL',
      [email],
    );
    const message: MailMessage =
      existing.rows.length > 0
        ? {
            to: email,
            subject: '您的 Tripatlas 账号已存在',
            text: [
              '该邮箱已经注册过 Tripatlas 账号，无需重复注册。',
              '',
              '请直接登录；如果忘记密码，可以在登录页使用「忘记密码」重置密码。',
              '',
              '如果这不是您本人的操作，请忽略本邮件。',
            ].join('\n'),
          }
        : {
            to: email,
            subject: 'Tripatlas 注册验证码',
            text: [
              `您的注册验证码是：${issued.code}`,
              '',
              '验证码 10 分钟内有效，仅用于本次注册，请勿泄露给他人。',
              '',
              '如果这不是您本人的操作，请忽略本邮件。',
            ].join('\n'),
          };
    try {
      await mailSender(deps).send(settings, message);
    } catch {
      await invalidateEmailCode(deps.db, issued.id);
      deps.logger.warn('auth.register.email_code_failed', { requestId: actor.requestId });
      throw mailDeliveryError();
    }
  });
  return sentResult();
}

/** 发送忘记密码验证码（未注册邮箱同样返回成功但不发信）。 */
export async function sendPasswordResetCode(
  deps: AccessServiceDeps,
  input: { email: string },
  actor: AccessActor,
): Promise<EmailCodeSendResult> {
  const email = normalizeEmail(input.email);
  const settings = await getResolvedMailSettings(deps.db, deps.secretKey);
  if (!settings) {
    throw new AppError(
      409,
      'CONFLICT',
      { reason: 'mail_not_verified' },
      '邮件服务尚未配置或未通过验证，暂时无法通过邮箱重置密码',
    );
  }

  await withEmailSendLock(email, async () => {
    const issued = await issueEmailCode(
      { db: deps.db, secretKey: deps.secretKey },
      { purpose: 'password_reset', email, ip: actor.ip },
    );
    const userResult = await deps.db.query<{ id: string; platform_role: string }>(
      'SELECT id, platform_role FROM users WHERE email = ? AND deleted_at IS NULL',
      [email],
    );
    const user = userResult.rows[0];
    if (!user) {
      await writeAudit(deps.db, {
        actorUserId: 'anonymous',
        actorRole: 'anonymous',
        action: 'auth.password_reset.request',
        targetType: 'user',
        targetId: null,
        result: 'success',
        afterSnapshot: { account_found: false, delivered: false },
        reason: null,
        ip: actor.ip,
        userAgent: actor.userAgent,
        requestId: actor.requestId,
      });
      return;
    }
    try {
      await mailSender(deps).send(settings, {
        to: email,
        subject: 'Tripatlas 重置密码验证码',
        text: [
          `您的重置密码验证码是：${issued.code}`,
          '',
          '验证码 10 分钟内有效，仅用于重置密码，请勿泄露给他人。',
          '',
          '如果这不是您本人的操作，请忽略本邮件，您的密码不会被修改。',
        ].join('\n'),
      });
    } catch {
      await invalidateEmailCode(deps.db, issued.id);
      await writeAudit(deps.db, {
        actorUserId: user.id,
        actorRole: user.platform_role,
        action: 'auth.password_reset.request',
        targetType: 'user',
        targetId: user.id,
        result: 'failed',
        afterSnapshot: { account_found: true, delivered: false },
        reason: 'mail_delivery_failed',
        ip: actor.ip,
        userAgent: actor.userAgent,
        requestId: actor.requestId,
      });
      deps.logger.warn('auth.password_reset.email_failed', {
        requestId: actor.requestId,
        userId: user.id,
      });
      throw mailDeliveryError();
    }
    await writeAudit(deps.db, {
      actorUserId: user.id,
      actorRole: user.platform_role,
      action: 'auth.password_reset.request',
      targetType: 'user',
      targetId: user.id,
      result: 'success',
      afterSnapshot: { account_found: true, delivered: true, code_ttl_minutes: 10 },
      reason: null,
      ip: actor.ip,
      userAgent: actor.userAgent,
      requestId: actor.requestId,
    });
  });
  return sentResult();
}

/** 使用邮箱验证码重置密码。 */
export async function confirmPasswordReset(
  deps: Pick<AccessServiceDeps, 'db' | 'secretKey'>,
  input: { email: string; code: string; new_password: string },
  actor: AccessActor,
): Promise<{ message: string }> {
  const email = normalizeEmail(input.email);
  const verified = await verifyEmailCode(
    { db: deps.db, secretKey: deps.secretKey },
    { purpose: 'password_reset', email, code: input.code },
  );
  const userResult = await deps.db.query<{ id: string; platform_role: string }>(
    'SELECT id, platform_role FROM users WHERE email = ? AND deleted_at IS NULL',
    [email],
  );
  const user = userResult.rows[0];
  if (!user) {
    throw new AppError(400, 'VALIDATION_FAILED', { reason: 'verification_code_invalid' }, '验证码不正确或已失效');
  }
  const passwordHash = await hashPassword(input.new_password);
  const at = nowIso();
  await deps.db.transaction(async (tx) => {
    await consumeEmailCodeTx(tx, {
      id: verified.id,
      codeHash: verified.codeHash,
      purpose: 'password_reset',
      email,
    });
    const changed = await tx.exec(
      'UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL',
      [passwordHash, at, user.id],
    );
    if (changed !== 1) {
      throw new AppError(400, 'VALIDATION_FAILED', { reason: 'verification_code_invalid' }, '验证码不正确或已失效');
    }
    const revoked = await revokeAllUserCredentials(tx, user.id, at, 'password_reset');
    await writeAudit(tx, {
      actorUserId: user.id,
      actorRole: user.platform_role,
      action: 'auth.password_reset.confirm',
      targetType: 'user',
      targetId: user.id,
      result: 'success',
      afterSnapshot: {
        reset: true,
        sessions_revoked: revoked.sessions,
        devices_revoked: revoked.deviceCredentials,
        mcp_revoked: revoked.mcpTokens,
      },
      reason: null,
      ip: actor.ip,
      userAgent: actor.userAgent,
      requestId: actor.requestId,
    });
  });
  return { message: '密码已重置，请使用新密码登录' };
}

/** 暴露给测试/诊断的小时上限常量。 */
export const PASSWORD_RESET_HOURLY_LIMIT = EMAIL_CODE_MAX_PER_EMAIL_PER_HOUR;
