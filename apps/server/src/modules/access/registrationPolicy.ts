/**
 * 平台注册策略（单例）：开放注册 / 仅限邀请 / 禁止注册 + 注册邮箱验证开关。
 *
 * - 无记录或 mode 未识别时默认 `invite_only` 且邮箱验证关闭（需管理员显式开放或发放邀请）；
 * - 表 `platform_registration_policy.mode` 的列默认值与代码默认值一致为 `invite_only`；
 * - 邮箱验证开关仅约束注册流程；开启的前提是邮件服务已配置并通过测试；
 * - 禁止注册时邀请链接不销毁，只表现为「已暂停」，恢复后继续有效。
 */
import type { Database, Row } from '../../db/driver/types.js';
import { writeAudit } from '../../lib/audit.js';
import { AppError } from '../../lib/errors.js';
import { nowIso } from '../../lib/ids.js';
import { isMailVerified } from './mailConfig.js';
import type { AccessActor } from './types.js';

/** 注册策略模式。 */
export type RegistrationMode = 'open' | 'invite_only' | 'closed';

/** 支持的注册模式。 */
export const REGISTRATION_MODES: readonly RegistrationMode[] = ['open', 'invite_only', 'closed'];

interface RegistrationPolicyRow extends Row {
  id: string;
  mode: RegistrationMode;
  email_verification_enabled: number;
  updated_at: string | null;
  updated_by: string | null;
}

/** 管理端注册策略视图。 */
export interface RegistrationPolicyView {
  mode: RegistrationMode;
  email_verification_enabled: boolean;
  mail_verified: boolean;
  updated_at: string | null;
  updated_by: string | null;
}

/** 公开注册策略（登录 / 注册页据此渲染）。 */
export interface PublicRegistrationPolicy {
  mode: RegistrationMode;
  registration_enabled: boolean;
  invite_required: boolean;
  email_verification_required: boolean;
  /** 邮件服务已验证，可提供「忘记密码」邮箱验证码入口（不受注册模式限制）。 */
  password_reset_available: boolean;
}

/** 保存注册策略入参。 */
export interface RegistrationPolicyInput {
  mode: RegistrationMode;
  email_verification_enabled: boolean;
}

/** 未保存策略时的默认注册模式：默认收紧为仅限邀请。 */
export const DEFAULT_REGISTRATION_MODE: RegistrationMode = 'invite_only';

function normalizeMode(value: string | null | undefined): RegistrationMode {
  return value === 'open' || value === 'invite_only' || value === 'closed' ? value : DEFAULT_REGISTRATION_MODE;
}

/** 读取管理端注册策略视图。 */
export async function getRegistrationPolicy(db: Database): Promise<RegistrationPolicyView> {
  const { rows } = await db.query<RegistrationPolicyRow>(
    "SELECT * FROM platform_registration_policy WHERE id = 'singleton'",
  );
  const row = rows[0];
  const mailVerified = await isMailVerified(db);
  const storedEnabled = Number(row?.email_verification_enabled ?? 0) === 1;
  return {
    mode: normalizeMode(row?.mode),
    // 防御性：邮件服务未通过验证时，开关不生效。
    email_verification_enabled: storedEnabled && mailVerified,
    mail_verified: mailVerified,
    updated_at: row?.updated_at ?? null,
    updated_by: row?.updated_by ?? null,
  };
}

/** 读取公开注册策略。 */
export async function getPublicRegistrationPolicy(db: Database): Promise<PublicRegistrationPolicy> {
  const policy = await getRegistrationPolicy(db);
  return {
    mode: policy.mode,
    registration_enabled: policy.mode !== 'closed',
    invite_required: policy.mode === 'invite_only',
    email_verification_required: policy.mode !== 'closed' && policy.email_verification_enabled,
    // 未配置或未验证邮件服务时不暴露「忘记密码」入口（服务端仍会拒绝发码请求）。
    password_reset_available: policy.mail_verified,
  };
}

/** 保存注册策略并写审计；开启邮箱验证前要求邮件服务已验证。 */
export async function saveRegistrationPolicy(
  db: Database,
  actor: AccessActor,
  input: RegistrationPolicyInput,
): Promise<RegistrationPolicyView> {
  if (!REGISTRATION_MODES.includes(input.mode)) {
    throw AppError.validation({ mode: '不支持的注册模式' }, '注册模式不合法');
  }
  const before = await getRegistrationPolicy(db);
  if (input.email_verification_enabled && !before.mail_verified) {
    throw new AppError(
      409,
      'CONFLICT',
      { reason: 'mail_not_verified' },
      '请先配置邮件服务并发送测试邮件，验证通过后才能开启邮箱验证',
    );
  }
  const at = nowIso();
  await db.transaction(async (tx) => {
    await tx.exec(
      `INSERT INTO platform_registration_policy (id, mode, email_verification_enabled, updated_at, updated_by)
       VALUES ('singleton', ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         mode = excluded.mode,
         email_verification_enabled = excluded.email_verification_enabled,
         updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`,
      [input.mode, input.email_verification_enabled ? 1 : 0, at, actor.userId],
    );
    await writeAudit(tx, {
      actorUserId: actor.userId,
      actorRole: actor.platformRole,
      action: 'platform.registration_policy.update',
      targetType: 'system',
      targetId: 'registration',
      result: 'success',
      beforeSnapshot: {
        mode: before.mode,
        verification_enabled: before.email_verification_enabled,
        mail_verified: before.mail_verified,
      },
      afterSnapshot: {
        mode: input.mode,
        verification_enabled: input.email_verification_enabled,
        mail_verified: before.mail_verified,
      },
      reason: null,
      ip: actor.ip,
      userAgent: actor.userAgent,
      requestId: actor.requestId,
    });
  });
  return getRegistrationPolicy(db);
}
