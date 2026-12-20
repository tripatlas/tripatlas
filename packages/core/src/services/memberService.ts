import { AppError } from '../errors.js';
import type { MemberRole, MemberView, Plan } from '../domain/types.js';
import type { Clock, IdGenerator } from '../ports/clock.js';
import type { WorkspaceStore } from '../ports/workspace.js';
import {
  normalizeMemberContact,
  normalizeMemberDisplayName,
} from './memberRules.js';
import { requireSafeInteger } from './validation.js';
import {
  planOperatorCan,
  resolvePlanOperator,
  type OperatorBindingProvider,
  type PlanOperatorAccess,
  type PlanOperatorAction,
} from './operatorContext.js';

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
  /** 成员展示顺序（正整数；绑定空间允许匿名成员调整）。 */
  seq?: number;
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
  operatorBinding?: OperatorBindingProvider;
}): MemberService {
  const { store, clock, ids } = deps;

  async function requireMember(planId: string, memberId: string): Promise<MemberView> {
    const member = await store.members.findById(planId, memberId);
    if (!member) throw new AppError('NOT_FOUND', '成员不存在');
    return member;
  }

  async function requireMemberAccess(
    planId: string,
    action: PlanOperatorAction,
    source: WorkspaceStore = store,
  ): Promise<{ plan: Plan; members: MemberView[]; access: PlanOperatorAccess }> {
    const plan = await source.plans.findById(planId);
    if (!plan) throw new AppError('NOT_FOUND', '计划不存在');
    const members = await source.members.listByPlan(planId);
    const access = await resolvePlanOperator(planId, members, source.operatorBinding ?? deps.operatorBinding);
    if (!access.canRead) {
      throw new AppError('FORBIDDEN', '当前账号没有访问该计划的权限', {
        reason: 'plan_not_visible',
        bindingState: access.bindingState,
      });
    }
    if (!planOperatorCan(access, action)) {
      throw new AppError('FORBIDDEN', '当前角色或只读状态不能执行该操作', {
        reason: 'operator_action_denied',
        action,
        role: access.role,
        bindingState: access.bindingState,
        readOnly: access.readOnly,
      });
    }
    return { plan, members, access };
  }

  return {
    async list(planId: string): Promise<MemberView[]> {
      const plan = await store.plans.findById(planId);
      if (!plan) return [];
      const members = await store.members.listByPlan(planId);
      const access = await resolvePlanOperator(planId, members, store.operatorBinding ?? deps.operatorBinding);
      if (!access.canRead) {
        throw new AppError('FORBIDDEN', '当前账号没有访问该计划的权限', {
          reason: 'plan_not_visible',
          bindingState: access.bindingState,
        });
      }
      return members.sort((a, b) => a.seq - b.seq);
    },

    async add(planId: string, input: AddMemberInput): Promise<MemberView> {
      const { plan, members, access } = await requireMemberAccess(planId, 'member:manage');
      if (plan.deleted_at) throw new AppError('CONFLICT', '已删除的计划不能添加成员');
      const bound = access.bindingState === 'bound';
      if (bound && ((input.contactType && input.contactType !== 'none') || (input.contactValue ?? '').trim() !== '')) {
        throw new AppError('FORBIDDEN', '绑定空间新增匿名成员不能填写账号联系方式', {
          reason: 'account_link_server_only',
        });
      }
      const displayName = normalizeMemberDisplayName(input.displayName);
      const role = input.role === 'admin' ? 'admin' : 'participant';
      const contact = bound
        ? normalizeMemberContact('none', undefined)
        : normalizeMemberContact(input.contactType ?? 'none', input.contactValue);
      const activeNames = members.filter((member) => member.status === 'active').map((member) => member.displayName);
      if (activeNames.includes(displayName)) throw new AppError('CONFLICT', '已存在同名成员');
      const seq = members.reduce((max, member) => Math.max(max, member.seq), 0) + 1;
      const member: MemberView = {
        id: ids.newId(),
        planId,
        displayName,
        role,
        ...contact,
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
      const { plan, members, access } = await requireMemberAccess(planId, 'member:manage');
      if (plan.deleted_at) throw new AppError('CONFLICT', '已删除的计划不能修改成员，请先恢复');
      const member = await requireMember(planId, memberId);
      if (access.bindingState === 'bound') {
        if (member.userId) {
          throw new AppError('FORBIDDEN', '绑定空间不能修改账号成员，账号成员由服务端维护', {
            reason: 'account_member_server_only',
            memberId: member.id,
          });
        }
        if (patch.contactType !== undefined || patch.contactValue !== undefined) {
          throw new AppError('FORBIDDEN', '绑定空间不能修改成员账号联系方式', {
            reason: 'account_link_server_only',
          });
        }
      }
      if (patch.role && patch.role !== member.role && member.role === 'owner') {
        throw new AppError('FORBIDDEN', '不能修改所有者角色，请先转让所有权');
      }
      if (patch.status === 'left' && member.role === 'owner') {
        throw new AppError('FORBIDDEN', '所有者不能退出计划');
      }
      const displayName =
        patch.displayName !== undefined
          ? normalizeMemberDisplayName(patch.displayName)
          : member.displayName;
      if (
        displayName !== member.displayName &&
        members.some((item) => item.id !== member.id && item.status === 'active' && item.displayName === displayName)
      ) {
        throw new AppError('CONFLICT', '已存在同名成员');
      }
      const contact: { contactType: MemberView['contactType']; contactValue?: string } =
        access.bindingState === 'bound'
          ? { contactType: 'none' }
          : normalizeMemberContact(
              patch.contactType ?? member.contactType,
              patch.contactValue !== undefined ? patch.contactValue : member.contactValue,
            );
      const seq =
        patch.seq !== undefined
          ? requireSafeInteger(patch.seq, '成员顺序必须为正整数', { min: 1 })
          : member.seq;
      const updated: MemberView = {
        ...member,
        displayName,
        role: patch.role ?? member.role,
        status: patch.status ?? member.status,
        seq,
        ...contact,
      };
      delete updated.contactValue;
      if (contact.contactValue) updated.contactValue = contact.contactValue;
      await store.members.update(updated);
      return updated;
    },

    async remove(planId: string, memberId: string): Promise<void> {
      const { plan, access } = await requireMemberAccess(planId, 'member:manage');
      if (plan.deleted_at) throw new AppError('CONFLICT', '已删除的计划不能移除成员，请先恢复');
      const member = await requireMember(planId, memberId);
      if (access.bindingState === 'bound' && member.userId) {
        throw new AppError('FORBIDDEN', '绑定空间不能移除账号成员，账号成员状态由服务端维护', {
          reason: 'account_member_server_only',
          memberId: member.id,
        });
      }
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
      const { members } = await requireMemberAccess(planId, 'plan:transfer');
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
