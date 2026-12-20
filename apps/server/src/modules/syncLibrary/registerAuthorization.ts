/**
 * 同步寄存器写入授权：命令层、共享同步与冲突解决共用同一套能力与归属校验。
 *
 * 按寄存器路径映射到核心能力矩阵（plan/lifecycle 需要 plan:delete，成员管理需要
 * member:manage，行程版本需要 itinerary:write，账单与附件按创建/更新/删除与自付范围判定）。
 */
import { parseRegisterPath, type PlanProjection, type SyncOp } from '@tripatlas/sync';
import type { MemberRole } from '@tripatlas/core';
import { hasCapability, type Capability } from '@tripatlas/core/permissions';

import { AppError } from '../../lib/errors.js';

function resolvedValue(projection: PlanProjection, register: string): unknown {
  const item = projection.registers[register];
  return item?.status === 'resolved' ? item.value : undefined;
}

function requireCapability(planId: string, register: string, role: MemberRole, capability: Capability): void {
  if (!hasCapability(role, capability)) {
    throw AppError.forbidden(
      {
        reason: 'shared_sync_capability_denied',
        plan_id: planId,
        register,
        capability,
        role,
      },
      '当前角色无权写入该寄存器',
    );
  }
}

function denyRegister(planId: string, register: string, reason: string, extra: Record<string, unknown> = {}): never {
  throw AppError.forbidden(
    { reason, plan_id: planId, register, ...extra },
    reason === 'expense_not_own' ? '参与成员只能操作自己付款的账单' : '当前角色无权写入该寄存器',
  );
}

function expenseAttachmentOwner(
  projection: PlanProjection,
  writes: ReadonlyArray<{ register: string; value: unknown }>,
  attachmentId: string,
): { expenseId: string; payerId?: unknown } | null {
  for (const [register, projected] of Object.entries(projection.registers)) {
    if (projected.status !== 'resolved') continue;
    const match = /^expense\/([^/]+)\/revision$/.exec(register);
    if (!match) continue;
    const value = projected.value as { attachmentIds?: unknown; payerId?: unknown } | null;
    if (value && typeof value === 'object' && Array.isArray(value.attachmentIds) && value.attachmentIds.includes(attachmentId)) {
      return { expenseId: match[1]!, payerId: value.payerId };
    }
  }
  for (const write of writes) {
    let descriptor: ReturnType<typeof parseRegisterPath>;
    try {
      descriptor = parseRegisterPath(write.register);
    } catch {
      continue;
    }
    if (descriptor.kind !== 'expense' || descriptor.field !== 'revision') continue;
    const value = write.value as { attachmentIds?: unknown; payerId?: unknown } | null;
    if (value && typeof value === 'object' && Array.isArray(value.attachmentIds) && value.attachmentIds.includes(attachmentId)) {
      return { expenseId: descriptor.entityId, payerId: value.payerId };
    }
  }
  return null;
}

function attachmentOwner(
  projection: PlanProjection,
  writes: ReadonlyArray<{ register: string; value: unknown }>,
  attachmentId: string,
): { payerId?: unknown } | null {
  const owner = expenseAttachmentOwner(projection, writes, attachmentId);
  return owner ? { payerId: owner.payerId } : null;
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
  const descriptor = parseRegisterPath(register);
  switch (descriptor.kind) {
    case 'plan': {
      requireCapability(planId, register, role, descriptor.field === 'lifecycle' ? 'plan:delete' : 'itinerary:write');
      return;
    }
    case 'member': {
      const existingRole = resolvedValue(projectionBefore, `member/${descriptor.entityId}/role`);
      if (existingRole === 'owner') denyRegister(planId, register, 'owner_member_immutable');
      if (descriptor.field === 'role' && value === 'owner') denyRegister(planId, register, 'owner_role_forbidden');
      requireCapability(planId, register, role, 'member:manage');
      return;
    }
    case 'itineraryVersion': {
      requireCapability(planId, register, role, 'itinerary:write');
      return;
    }
    case 'attachment': {
      requireCapability(planId, register, role, 'expense:update');
      if (role === 'participant') {
        const owner = attachmentOwner(projectionBefore, writes, descriptor.entityId);
        if (owner && owner.payerId !== actorMemberId) {
          denyRegister(planId, register, 'expense_not_own', { attachment_id: descriptor.entityId });
        }
      }
      return;
    }
    case 'expense': {
      const existing = resolvedValue(projectionBefore, `expense/${descriptor.entityId}/revision`);
      const hasExisting = existing !== null && typeof existing === 'object';
      const capability: Capability = descriptor.field === 'lifecycle'
        ? 'expense:delete'
        : hasExisting ? 'expense:update' : 'expense:create';
      requireCapability(planId, register, role, capability);
      if (role === 'participant' && hasExisting) {
        const payerId = (existing as { payerId?: unknown }).payerId;
        if (payerId !== actorMemberId) {
          denyRegister(planId, register, 'expense_not_own', {
            expense_id: descriptor.entityId,
            payer_id: payerId ?? null,
          });
        }
      }
      return;
    }
  }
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

/** 按寄存器静态推导角色是否具备写入/解决冲突的最低能力（供冲突列表裁剪）。 */
export function roleCanWriteRegister(role: MemberRole, register: string): boolean {
  let descriptor: ReturnType<typeof parseRegisterPath>;
  try {
    descriptor = parseRegisterPath(register);
  } catch {
    return false;
  }
  switch (descriptor.kind) {
    case 'plan':
      return hasCapability(role, descriptor.field === 'lifecycle' ? 'plan:delete' : 'itinerary:write');
    case 'member':
      return hasCapability(role, 'member:manage');
    case 'itineraryVersion':
      return hasCapability(role, 'itinerary:write');
    case 'attachment':
      return hasCapability(role, 'expense:update');
    case 'expense':
      return descriptor.field === 'lifecycle'
        ? hasCapability(role, 'expense:delete')
        : hasCapability(role, 'expense:create') || hasCapability(role, 'expense:update');
  }
}
