/**
 * 平台邮件服务（SMTP）配置。
 *
 * - 单例表 `platform_mail_config` (id = 'singleton')；密码只写不读，落库为作用域密文；
 * - 「已验证」绑定配置指纹：任何发信相关字段变更或测试失败都会作废验证，
 *   并自动关闭注册邮箱验证开关（邮件服务未配通前不允许开启）；
 * - 审计只记录 host / port / secure / 验证状态等摘要，绝不记录密码或密文。
 */
import type { Database, Row, Tx } from '../../db/driver/types.js';
import { writeAudit } from '../../lib/audit.js';
import { decryptScopedSecret, encryptScopedSecret, sha256 } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { newId, nowIso } from '../../lib/ids.js';
import type { MailTransport, SmtpSecureMode, SmtpSettings } from './mailer.js';
import { getDefaultMailTransport } from './mailer.js';
import type { AccessActor } from './types.js';

/** SMTP 密码加密作用域。 */
export const MAIL_CONFIG_SCOPE = 'platform_mail_config';

/** 支持的加密方式。 */
export const SMTP_SECURE_MODES: readonly SmtpSecureMode[] = ['none', 'starttls', 'tls'];

interface MailConfigRow extends Row {
  id: string;
  host: string;
  port: number;
  secure: SmtpSecureMode;
  username: string;
  password_ciphertext: string;
  from_name: string;
  from_address: string;
  verified_at: string | null;
  verified_fingerprint: string | null;
  updated_at: string;
  updated_by: string | null;
}

/** 管理端邮件配置视图（不含密码、密文）。 */
export interface MailConfigView {
  host: string;
  port: number;
  secure: SmtpSecureMode;
  username: string;
  has_password: boolean;
  password_mask: string | null;
  from_name: string;
  from_address: string;
  configured: boolean;
  verified: boolean;
  verified_at: string | null;
  updated_at: string | null;
  updated_by: string | null;
}

/** 保存邮件配置入参。 */
export interface MailConfigInput {
  host: string;
  port: number;
  secure: SmtpSecureMode;
  username: string;
  password?: string;
  from_name: string;
  from_address: string;
}

function normalizeSecure(value: string): SmtpSecureMode {
  return value === 'none' || value === 'tls' ? value : 'starttls';
}

async function getMailConfigRow(executor: Database | Tx): Promise<MailConfigRow | undefined> {
  const { rows } = await executor.query<MailConfigRow>(
    "SELECT * FROM platform_mail_config WHERE id = 'singleton'",
  );
  return rows[0];
}

function fingerprint(row: {
  host: string;
  port: number;
  secure: string;
  username: string;
  password_ciphertext: string;
  from_name: string;
  from_address: string;
}): string {
  return sha256(
    JSON.stringify([
      row.host,
      row.port,
      row.secure,
      row.username,
      row.password_ciphertext,
      row.from_name,
      row.from_address,
    ]),
  );
}

function isRowConfigured(row: MailConfigRow | undefined): boolean {
  return Boolean(
    row &&
      row.host.trim() &&
      Number.isInteger(Number(row.port)) &&
      row.username.trim() &&
      row.password_ciphertext &&
      row.from_name.trim() &&
      row.from_address.trim(),
  );
}

function isRowVerified(row: MailConfigRow | undefined): boolean {
  if (!row || !isRowConfigured(row)) return false;
  if (!row.verified_at || !row.verified_fingerprint) return false;
  return row.verified_fingerprint === fingerprint(row);
}

function toView(row: MailConfigRow | undefined): MailConfigView {
  if (!row) {
    return {
      host: '',
      port: 587,
      secure: 'starttls',
      username: '',
      has_password: false,
      password_mask: null,
      from_name: '',
      from_address: '',
      configured: false,
      verified: false,
      verified_at: null,
      updated_at: null,
      updated_by: null,
    };
  }
  const hasPassword = Boolean(row.password_ciphertext);
  return {
    host: row.host,
    port: Number(row.port),
    secure: normalizeSecure(row.secure),
    username: row.username,
    has_password: hasPassword,
    password_mask: hasPassword ? '********' : null,
    from_name: row.from_name,
    from_address: row.from_address,
    configured: isRowConfigured(row),
    verified: isRowVerified(row),
    verified_at: isRowVerified(row) ? row.verified_at : null,
    updated_at: row.updated_at ?? null,
    updated_by: row.updated_by ?? null,
  };
}

/** 读取邮件配置视图（不含密码）。 */
export async function getMailConfigView(db: Database): Promise<MailConfigView> {
  return toView(await getMailConfigRow(db));
}

/** 邮件服务是否已配置且通过发信测试（验证绑定当前配置指纹）。 */
export async function isMailVerified(db: Database): Promise<boolean> {
  return isRowVerified(await getMailConfigRow(db));
}

/** 读取可用于实际发信的 SMTP 设置（含解密后的密码）；未验证/不可解密返回 null。 */
export async function getResolvedMailSettings(
  db: Database,
  secretKey: string,
): Promise<SmtpSettings | null> {
  const row = await getMailConfigRow(db);
  if (!isRowVerified(row) || !row) return null;
  const password = decryptScopedSecret(row.password_ciphertext, secretKey, MAIL_CONFIG_SCOPE);
  if (password === null) return null;
  return {
    host: row.host,
    port: Number(row.port),
    secure: normalizeSecure(row.secure),
    username: row.username,
    password,
    fromName: row.from_name,
    fromAddress: row.from_address,
  };
}

function auditSnapshot(row: {
  host: string;
  port: number;
  secure: string;
  username: string;
  from_name: string;
  from_address: string;
  configured: boolean;
  verified: boolean;
}): Record<string, unknown> {
  return {
    host: row.host,
    port: row.port,
    secure: row.secure,
    username: row.username,
    from_name: row.from_name,
    from_address: row.from_address,
    configured: row.configured,
    verified: row.verified,
  };
}

async function disableEmailVerification(
  executor: Database | Tx,
  actor: AccessActor,
  at: string,
): Promise<boolean> {
  const changed = await executor.exec(
    `UPDATE platform_registration_policy
        SET email_verification_enabled = 0, updated_at = ?, updated_by = ?
      WHERE id = 'singleton' AND email_verification_enabled = 1`,
    [at, actor.userId],
  );
  return changed > 0;
}

/** 保存邮件配置：配置变更或首次保存作废验证状态，并自动关闭邮箱验证开关。 */
export async function saveMailConfig(
  db: Database,
  secretKey: string,
  actor: AccessActor,
  input: MailConfigInput,
): Promise<MailConfigView> {
  const beforeRow = await getMailConfigRow(db);
  const beforeView = toView(beforeRow);
  const host = input.host.trim();
  const username = input.username.trim();
  const fromName = input.from_name.trim();
  const fromAddress = input.from_address.trim();

  if (/[\r\n]/.test(host) || /\s/.test(host)) {
    throw AppError.validation({ host: 'SMTP 主机不能包含空白或换行' }, 'SMTP 主机格式不正确');
  }
  if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
    throw AppError.validation({ port: '端口必须在 1–65535 之间' }, 'SMTP 端口不合法');
  }
  if (input.password !== undefined && input.password.length > 500) {
    throw AppError.validation({ password: '密码过长' }, 'SMTP 密码过长');
  }
  const newPassword = input.password && input.password.length > 0 ? input.password : null;
  if (!newPassword && !beforeRow?.password_ciphertext) {
    throw AppError.validation({ password: '请输入 SMTP 密码' }, '请填写 SMTP 密码');
  }
  const passwordCiphertext = newPassword
    ? encryptScopedSecret(newPassword, secretKey, MAIL_CONFIG_SCOPE)
    : beforeRow!.password_ciphertext;

  const nextConfig = {
    host,
    port: input.port,
    secure: input.secure,
    username,
    password_ciphertext: passwordCiphertext,
    from_name: fromName,
    from_address: fromAddress,
  };
  const nextFingerprint = fingerprint(nextConfig);
  const configChanged = !beforeRow || fingerprint(beforeRow) !== nextFingerprint;
  const preserveVerified = Boolean(beforeRow && isRowVerified(beforeRow) && !configChanged);
  const verifiedAt = preserveVerified ? beforeRow!.verified_at : null;
  const verifiedFingerprint = preserveVerified ? beforeRow!.verified_fingerprint : null;
  const at = nowIso();

  let autoDisabled = false;
  await db.transaction(async (tx) => {
    await tx.exec(
      `INSERT INTO platform_mail_config
         (id, host, port, secure, username, password_ciphertext, from_name, from_address,
          verified_at, verified_fingerprint, updated_at, updated_by)
       VALUES ('singleton', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         host = excluded.host,
         port = excluded.port,
         secure = excluded.secure,
         username = excluded.username,
         password_ciphertext = excluded.password_ciphertext,
         from_name = excluded.from_name,
         from_address = excluded.from_address,
         verified_at = excluded.verified_at,
         verified_fingerprint = excluded.verified_fingerprint,
         updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`,
      [
        host,
        input.port,
        input.secure,
        username,
        passwordCiphertext,
        fromName,
        fromAddress,
        verifiedAt,
        verifiedFingerprint,
        at,
        actor.userId,
      ],
    );
    if (configChanged) {
      autoDisabled = await disableEmailVerification(tx, actor, at);
    }
    const afterView = toView({
      id: 'singleton',
      ...nextConfig,
      verified_at: verifiedAt,
      verified_fingerprint: verifiedFingerprint,
      updated_at: at,
      updated_by: actor.userId,
    });
    await writeAudit(tx, {
      actorUserId: actor.userId,
      actorRole: actor.platformRole,
      action: 'platform.mail_config.update',
      targetType: 'system',
      targetId: 'mail',
      result: 'success',
      beforeSnapshot: {
        ...auditSnapshot(beforeView),
        pwd_saved: beforeView.has_password,
      },
      afterSnapshot: {
        ...auditSnapshot(afterView),
        pwd_saved: true,
        pwd_changed: newPassword !== null,
        verification_auto_disabled: autoDisabled,
      },
      reason: null,
      ip: actor.ip,
      userAgent: actor.userAgent,
      requestId: actor.requestId,
    });
  });
  return getMailConfigView(db);
}

/** 发送测试邮件；成功才把当前配置标记为已验证，失败会清除验证并关闭邮箱验证开关。 */
export async function testMailConfig(
  db: Database,
  secretKey: string,
  actor: AccessActor,
  to: string,
  transport: MailTransport = getDefaultMailTransport(),
): Promise<MailConfigView> {
  const row = await getMailConfigRow(db);
  if (!row || !isRowConfigured(row)) {
    throw new AppError(409, 'CONFLICT', { reason: 'mail_not_configured' }, '请先保存邮件服务配置');
  }
  const password = decryptScopedSecret(row.password_ciphertext, secretKey, MAIL_CONFIG_SCOPE);
  if (password === null) {
    throw new AppError(
      409,
      'CONFLICT',
      { reason: 'mail_password_unreadable' },
      '邮件服务密码无法解密，请重新填写密码并保存',
    );
  }
  const settings: SmtpSettings = {
    host: row.host,
    port: Number(row.port),
    secure: normalizeSecure(row.secure),
    username: row.username,
    password,
    fromName: row.from_name,
    fromAddress: row.from_address,
  };
  const recipient = to.trim();
  const at = nowIso();
  try {
    await transport.send(settings, {
      to: recipient,
      subject: 'Tripatlas 邮件服务测试',
      text: [
        '这是一封来自 Tripatlas 的测试邮件。',
        '',
        '收到这封邮件说明平台的邮件服务配置可以正常发信。',
        '',
        `发信时间：${at}`,
      ].join('\n'),
    });
  } catch {
    let autoDisabled = false;
    await db.transaction(async (tx) => {
      await tx.exec(
        "UPDATE platform_mail_config SET verified_at = NULL, verified_fingerprint = NULL WHERE id = 'singleton'",
      );
      autoDisabled = await disableEmailVerification(tx, actor, at);
      await writeAudit(tx, {
        actorUserId: actor.userId,
        actorRole: actor.platformRole,
        action: 'platform.mail_config.test',
        targetType: 'system',
        targetId: 'mail',
        result: 'failed',
        beforeSnapshot: { host: row.host, port: Number(row.port), secure: normalizeSecure(row.secure) },
        afterSnapshot: { verified: false, verification_auto_disabled: autoDisabled },
        reason: 'mail_delivery_failed',
        ip: actor.ip,
        userAgent: actor.userAgent,
        requestId: actor.requestId,
      });
    });
    throw new AppError(
      502,
      'INTERNAL_ERROR',
      { reason: 'mail_delivery_failed' },
      '测试邮件发送失败，请检查 SMTP 配置后重试',
    );
  }

  const verifiedFingerprint = fingerprint(row);
  await db.transaction(async (tx) => {
    await tx.exec(
      "UPDATE platform_mail_config SET verified_at = ?, verified_fingerprint = ? WHERE id = 'singleton'",
      [at, verifiedFingerprint],
    );
    await writeAudit(tx, {
      actorUserId: actor.userId,
      actorRole: actor.platformRole,
      action: 'platform.mail_config.test',
      targetType: 'system',
      targetId: 'mail',
      result: 'success',
      beforeSnapshot: { host: row.host, port: Number(row.port), secure: normalizeSecure(row.secure), verified: false },
      afterSnapshot: { verified: true, verification_auto_disabled: false },
      reason: null,
      ip: actor.ip,
      userAgent: actor.userAgent,
      requestId: actor.requestId,
    });
  });
  return getMailConfigView(db);
}

/** 生成邮件配置行 id（仅用于测试或将来多配置扩展；当前固定单例）。 */
export function newMailConfigId(): string {
  return newId('mailcfg');
}
