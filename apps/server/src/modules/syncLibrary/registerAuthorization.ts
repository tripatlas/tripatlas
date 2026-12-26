/**
 * 同步寄存器写入授权：命令层、共享同步与冲突解决共用同一套能力与归属校验。
 *
 * 规则本体位于 `@tripatlas/core/sync` 的纯函数 `authorizeRegisterWriteForRole` /
 * `roleCanWriteRegister`；本文件只负责把拒绝结果映射为服务端 AppError 并保留
 * 既有错误详情字段，避免服务端与 UI 维护两份权限矩阵。
 */
import { parseRegisterPath, type PlanProjection, type SyncOp } from '@tripatlas/sync';
import type { MemberRole } from '@tripatlas/core';
import { authorizeRegisterWriteForRole } from '@tripatlas/core/sync';

import { AppError } from '../../lib/errors.js';

export { roleCanWriteRegister } from '@tripatlas/core/sync';

function registerEntityId(register: string): string | null {
  try {
    const descriptor = parseRegisterPath(register);
    return descriptor.kind === 'plan' ? null : descriptor.entityId;
  } catch {
    return null;
  }
}

/** 校验单个寄存器写入是否具备与普通写入一致的能力与归属权限。 */
export function authorizeRegisterWrite(
  planId: string,
  role: MemberRole,
  actorMemberId: string,
  projectionBefore: PlanProjection,
  writes: ReadonlyArray<{ register: string; value: unknown }>,
  register: string,
  value: unknown,
): void {
  const result = authorizeRegisterWriteForRole({
    role,
    actorMemberId,
    register,
    value,
    projection: projectionBefore,
    writes,
  });
  if (result.allowed) return;
  if (result.reason === 'expense_not_own') {
    const entityId = registerEntityId(register);
    const existing = projectionBefore.registers[`expense/${entityId ?? ''}/revision`];
    const existingValue =
      existing?.status === 'resolved' && existing.value !== null && typeof existing.value === 'object'
        ? (existing.value as { payerId?: unknown })
        : null;
    throw AppError.forbidden(
      {
        reason: 'expense_not_own',
        plan_id: planId,
        register,
        ...(existingValue ? { expense_id: entityId, payer_id: existingValue.payerId ?? null } : {}),
      },
      '参与成员只能操作自己付款的账单',
    );
  }
  if (result.reason === 'owner_member_immutable' || result.reason === 'owner_role_forbidden') {
    throw AppError.forbidden(
      { reason: result.reason, plan_id: planId, register },
      '当前角色无权写入该寄存器',
    );
  }
  if (result.reason === 'role_not_higher') {
    throw AppError.forbidden(
      { reason: 'role_not_higher', plan_id: planId, register },
      '当前角色不能操作同级或更高角色的成员',
    );
  }
  throw AppError.forbidden(
    {
      reason: result.reason === 'invalid_register' ? 'invalid_register' : 'shared_sync_capability_denied',
      plan_id: planId,
      register,
      ...(result.capability ? { capability: result.capability } : {}),
      role,
    },
    '当前角色无权写入该寄存器',
  );
}

/** 校验一条共享同步操作的全部写入与冲突解决声明。 */
export function authorizeSharedOp(
  planId: string,
  role: MemberRole,
  actorMemberId: string,
  projectionBefore: PlanProjection,
  op: SyncOp,
): void {
  const writes = Array.isArray(op.writes) ? op.writes : [];
  const seen = new Set<string>();
  for (const write of writes) {
    const register = String(write.register);
    seen.add(register);
    authorizeRegisterWrite(planId, role, actorMemberId, projectionBefore, writes, register, write.value);
  }
  if (op.resolution) {
    const register = op.resolution.register;
    if (!seen.has(register)) {
      const chosen = 'value' in op.resolution.chosen ? op.resolution.chosen.value : undefined;
      authorizeRegisterWrite(planId, role, actorMemberId, projectionBefore, writes, register, chosen);
    }
  }
}
