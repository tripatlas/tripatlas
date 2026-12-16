/**
 * 超级管理员的「默认禁止项」守卫（超管的默认禁止项）。
 *
 * | 禁止行为 | 错误码 |
 * |---|---|---|
 * | 1 | 不得修改他人账单的金额（amount / amount_cny / unit_price / shares） | `SUPER_ADMIN_FORBIDDEN_AMOUNT_MUTATION` |
 * | 2 | 不得代替用户发起支付或结算 | `SUPER_ADMIN_FORBIDDEN_PAYMENT_ACT` |
 * | 3 | 不得删除他人已创建的公开分享链接（可撤销，不可删记录） | `SUPER_ADMIN_FORBIDDEN_SHARE_DELETE` |
 * | 4 | 不得自助提权 | `SELF_ELEVATION_FORBIDDEN` |
 *
 * 【被拒绝的尝试本身也要写审计】本模块在被拒绝时**先写审计**（`action` 带 `_denied` 后缀），
 * 再抛 403 —— 绝不允许「拒绝了但没留痕」。
 */
import type { Database } from '../db/driver/types.js';
import { writeDeniedAudit, type AuditTargetType } from './audit.js';
import { AppError, type ErrorCode } from './errors.js';

/** 禁止项类别。 */
export type SuperAdminPolicyKind =
  | 'amount_mutation'
  | 'payment_act'
  | 'share_delete'
  | 'self_elevation'
  | 'none';

/** 守卫入参。 */
export interface SuperAdminPolicyInput {
  /** 禁止项类别。 */
  kind: SuperAdminPolicyKind;
  /** 待检查的载荷。 */
  payload: Record<string, unknown>;
  /** 操作者（超管）用户 id。 */
  actorUserId: string;
  /** 目标用户 id（提权 / 封禁类操作）。 */
  targetUserId?: string | null;
}

/** 判定结论。 */
export interface SuperAdminPolicyVerdict {
  /** 是否被禁止。 */
  forbidden: boolean;
  /** 被禁止时的错误码。 */
  code?: ErrorCode;
  /** 被禁止时的理由（写进审计）。 */
  reason?: string;
}

/** 金额类敏感字段（超管的默认禁止项 禁止项 1）。 */
const AMOUNT_FIELDS = ['amount', 'amount_cny', 'unit_price', 'shares'] as const;

/**
 * 判定某个超管动作是否触碰禁止项。
 *
 * @param input 入参。
 * @returns 判定结论。
 */
export function evaluateSuperAdminPolicy(input: SuperAdminPolicyInput): SuperAdminPolicyVerdict {
  switch (input.kind) {
    case 'amount_mutation': {
      const touched = AMOUNT_FIELDS.filter((field) => input.payload[field] !== undefined);
      if (touched.length > 0) {
        return {
          forbidden: true,
          code: 'SUPER_ADMIN_FORBIDDEN_AMOUNT_MUTATION',
          reason: `超管不得修改他人账单的金额类字段（${touched.join(', ')}）`,
        };
      }
      return { forbidden: false };
    }
    case 'payment_act': {
      const payerId = input.payload['payer_id'];
      if (payerId !== undefined && payerId !== null && payerId !== input.actorUserId) {
        return {
          forbidden: true,
          code: 'SUPER_ADMIN_FORBIDDEN_PAYMENT_ACT',
          reason: '超管不得代替用户发起支付或结算',
        };
      }
      return { forbidden: false };
    }
    case 'share_delete': {
      return {
        forbidden: true,
        code: 'SUPER_ADMIN_FORBIDDEN_SHARE_DELETE',
        reason: '超管不得删除他人已创建的分享链接（可撤销）',
      };
    }
    case 'self_elevation': {
      if (input.targetUserId && input.targetUserId === input.actorUserId) {
        return {
          forbidden: true,
          code: 'SELF_ELEVATION_FORBIDDEN',
          reason: '超管不得自助提权',
        };
      }
      return { forbidden: false };
    }
    case 'none':
    default:
      return { forbidden: false };
  }
}

/** 强制执行守卫的入参。 */
export interface EnforceSuperAdminPolicyParams {
  /** 数据库句柄。 */
  db: Database;
  /** 禁止项类别。 */
  kind: SuperAdminPolicyKind;
  /** 审计动作名（如 `admin.expense.update`）。 */
  action: string;
  /** 待检查载荷。 */
  payload?: Record<string, unknown>;
  /** 操作者 id。 */
  actorUserId: string;
  /** 操作者角色快照。 */
  actorRole: string;
  /** 审计对象类型。 */
  targetType: AuditTargetType;
  /** 审计对象 id。 */
  targetId?: string | null;
  /** 来源 IP。 */
  ip: string;
  /** User-Agent。 */
  userAgent?: string | null;
  /** 请求 id。 */
  requestId?: string | null;
}

/**
 * 强制执行超管禁止项。
 *
 * 被禁止时：**先写审计**（`result = 'denied'`，`action` 带 `_denied` 后缀），再抛 403。
 *
 * @param params 入参。
 * @throws {AppError} 403 + 具体禁止项错误码。
 */
export async function enforceSuperAdminPolicy(params: EnforceSuperAdminPolicyParams): Promise<void> {
  const verdict = evaluateSuperAdminPolicy({
    kind: params.kind,
    payload: params.payload ?? {},
    actorUserId: params.actorUserId,
    targetUserId: params.targetId ?? null,
  });
  if (!verdict.forbidden) return;

  await writeDeniedAudit(params.db, {
    actorUserId: params.actorUserId,
    actorRole: params.actorRole,
    action: params.action,
    targetType: params.targetType,
    targetId: params.targetId ?? null,
    afterSnapshot: params.payload ?? {},
    reason: verdict.reason ?? '命中超管默认禁止项',
    ip: params.ip,
    userAgent: params.userAgent ?? null,
    requestId: params.requestId ?? null,
  });

  throw AppError.forbidden(
    {
      capability: 'platform:admin',
      required_role: 'super_admin',
      forbidden_code: verdict.code,
      reason: verdict.reason,
    },
    verdict.reason ?? '该操作被超管默认禁止项拒绝',
  );
}
