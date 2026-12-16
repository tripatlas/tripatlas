import { AppError } from '../errors.js';
import type { MemberRole, MemberView } from '../domain/types.js';
import type { Clock, IdGenerator } from '../ports/clock.js';
import type { WorkspaceStore } from '../ports/workspace.js';
import { optionalTrimmed, requireNonEmpty } from './validation.js';

export interface AddMemberInput {
  displayName: string;
  role?: Exclude<MemberRole, 'owner'>;
  contactType?: MemberView['contactType'];
  contactValue?: string;
}

export interface UpdateMemberInput {
  displayName?: string;
  role?: Exclude<MemberRole, 'owner'>;
  contactType?: MemberView['contactType'];
  contactValue?: string;
  status?: 'active' | 'left';
}

export interface MemberService {
  list(planId: string): Promise<MemberView[]>;
  add(planId: string, input: AddMemberInput): Promise<MemberView>;
  update(planId: string, memberId: string, patch: UpdateMemberInput): Promise<MemberView>;
  remove(planId: string, memberId: string): Promise<void>;
  transferOwnership(planId: string, toMemberId: string): Promise<MemberView>;
}

export function createMemberService(deps: {
  store: WorkspaceStore;
  clock: Clock;
  ids: IdGenerator;
}): MemberService {
  const { store, clock, ids } = deps;

  async function requireMember(planId: string, memberId: string): Promise<MemberView> {
    const member = await store.members.findById(planId, memberId);
    if (!member) throw new AppError('NOT_FOUND', '成员不存在');
    return member;
  }

  return {
    async list(planId: string): Promise<MemberView[]> {
      const members = await store.members.listByPlan(planId);
      return members.sort((a, b) => a.seq - b.seq);
    },

    async add(planId: string, input: AddMemberInput): Promise<MemberView> {
      const plan = await store.plans.findById(planId);
      if (!plan) throw new AppError('NOT_FOUND', '计划不存在');
      if (plan.deleted_at) throw new AppError('CONFLICT', '已删除的计划不能添加成员');
      const displayName = requireNonEmpty(input.displayName, '成员称呼不能为空');
      if (displayName.length > 40) throw new AppError('VALIDATION', '成员称呼不能超过 40 字');
      const role = input.role === 'admin' ? 'admin' : 'participant';
      const contactType = input.contactType ?? 'none';
      const contactValue = optionalTrimmed(input.contactValue);
      const members = await store.members.listByPlan(planId);
      const activeNames = members.filter((member) => member.status === 'active').map((member) => member.displayName);
      if (activeNames.includes(displayName)) throw new AppError('CONFLICT', '已存在同名成员');
      const seq = members.reduce((max, member) => Math.max(max, member.seq), 0) + 1;
      const member: MemberView = {
        id: ids.newId(),
        planId,
        displayName,
        role,
        contactType,
        ...(contactValue && contactType !== 'none' ? { contactValue } : {}),
        joinedAt: clock.nowIso(),
        seq,
        status: 'active',
      };
      await store.transaction(async (tx) => {
        await tx.members.insert(member);
        const current = await tx.plans.findById(planId);
        if (current) {
          await tx.plans.update({
            ...current,
            updated_at: clock.nowIso(),
            revision: current.revision + 1,
          });
        }
      });
      return member;
    },

    async update(planId: string, memberId: string, patch: UpdateMemberInput): Promise<MemberView> {
      const member = await requireMember(planId, memberId);
      if (patch.role && patch.role !== member.role && member.role === 'owner') {
        throw new AppError('FORBIDDEN', '不能修改所有者角色，请先转让所有权');
      }
      if (patch.status === 'left' && member.role === 'owner') {
        throw new AppError('FORBIDDEN', '所有者不能退出计划');
      }
      const displayName =
        patch.displayName !== undefined
          ? requireNonEmpty(patch.displayName, '成员称呼不能为空')
          : member.displayName;
      const members = await store.members.listByPlan(planId);
      if (
        displayName !== member.displayName &&
        members.some((item) => item.id !== member.id && item.status === 'active' && item.displayName === displayName)
      ) {
        throw new AppError('CONFLICT', '已存在同名成员');
      }
      const contactType = patch.contactType ?? member.contactType;
      const contactValue =
        patch.contactValue !== undefined ? optionalTrimmed(patch.contactValue) : member.contactValue;
      const updated: MemberView = {
        ...member,
        displayName,
        role: patch.role ?? member.role,
        status: patch.status ?? member.status,
        contactType,
        ...(contactValue && contactType !== 'none' ? { contactValue } : {}),
      };
      if (!contactValue || contactType === 'none') delete updated.contactValue;
      await store.members.update(updated);
      return updated;
    },

    async remove(planId: string, memberId: string): Promise<void> {
      const member = await requireMember(planId, memberId);
      if (member.role === 'owner') throw new AppError('FORBIDDEN', '不能移除计划所有者');
      const expenses = await store.expenses.listByPlan(planId, false);
      const referenced = expenses.some(
        (expense) => expense.payer_id === memberId || Object.keys(expense.shares).includes(memberId),
      );
      if (referenced) {
        // 保留成员记录避免历史账单成为孤儿，仅标记退出；新账单不可再选用。
        await store.members.update({ ...member, status: 'left' });
        return;
      }
      await store.members.update({ ...member, status: 'left' });
    },

    async transferOwnership(planId: string, toMemberId: string): Promise<MemberView> {
      const members = await store.members.listByPlan(planId);
      const currentOwner = members.find((member) => member.role === 'owner' && member.status === 'active');
      const target = members.find((member) => member.id === toMemberId);
      if (!currentOwner) throw new AppError('CONFLICT', '当前计划没有有效所有者');
      if (!target) throw new AppError('NOT_FOUND', '目标成员不存在');
      if (target.status !== 'active') throw new AppError('VALIDATION', '只能转让给有效成员');
      if (target.id === currentOwner.id) return target;
      const now = clock.nowIso();
      const nextOwner: MemberView = { ...target, role: 'owner' };
      const previousOwner: MemberView = { ...currentOwner, role: 'admin' };
      await store.transaction(async (tx) => {
        await tx.members.update(previousOwner);
        await tx.members.update(nextOwner);
        const plan = await tx.plans.findById(planId);
        if (plan) {
          await tx.plans.update({
            ...plan,
            owner_user_id: nextOwner.userId ?? 'local-owner',
            updated_at: now,
            revision: plan.revision + 1,
          });
        }
      });
      return nextOwner;
    },
  };
}
