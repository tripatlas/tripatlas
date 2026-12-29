import { describe, expect, it } from 'vitest';

import type { MemberView } from '../src/domain/types';
import {
  PLAN_OPERATOR_READ_ACTIONS,
  isPlanOperatorReadOnly,
  planOperatorCan,
  planOperatorCanActOnExpense,
  planOperatorCanSeeExpense,
  resolvePlanOperatorForBinding,
  type WorkspaceOperatorBinding,
} from '../src/services/operatorContext';

const BASE = {
  planId: 'p1',
  joinedAt: '2026-01-01T00:00:00.000Z',
  contactType: 'none' as const,
  status: 'active' as const,
};

function members(): MemberView[] {
  return [
    { ...BASE, id: 'm-owner', displayName: '我', role: 'owner', userId: 'local-owner', seq: 1 },
    { ...BASE, id: 'm-admin', displayName: '管理', role: 'admin', seq: 2 },
    { ...BASE, id: 'm-part', displayName: '参与', role: 'participant', seq: 3 },
  ];
}

const UNBOUND: WorkspaceOperatorBinding = { state: 'unbound', readOnly: false };

describe('操作者上下文解析（core）', () => {
  it('未绑定空间解析为本地 owner 成员，并返回完整本地操作', () => {
    const access = resolvePlanOperatorForBinding('p1', members(), UNBOUND);
    expect(access).toMatchObject({
      planId: 'p1',
      bindingState: 'unbound',
      source: 'local-owner',
      memberId: 'm-owner',
      role: 'owner',
      readOnly: false,
      canRead: true,
    });
    expect(access.accountId).toBeNull();
    expect(planOperatorCan(access, 'plan:transfer')).toBe(true);
    expect(planOperatorCan(access, 'share:manage')).toBe(true);
    expect(planOperatorCan(access, 'itinerary:delete')).toBe(true);
    expect(planOperatorCan(access, 'itinerary:write')).toBe(true);
    expect(planOperatorCan(access, 'member:manage')).toBe(true);
    expect(planOperatorCan(access, 'plan:delete')).toBe(true);
    expect(planOperatorCan(access, 'expense:create')).toBe(true);
    expect(isPlanOperatorReadOnly(access)).toBe(false);
  });

  it('未绑定只读时仅保留读操作', () => {
    const access = resolvePlanOperatorForBinding('p1', members(), { state: 'unbound', readOnly: true });
    expect(access.canRead).toBe(true);
    expect(access.readOnly).toBe(true);
    expect(isPlanOperatorReadOnly(access)).toBe(true);
    expect([...access.actions].sort()).toEqual([...PLAN_OPERATOR_READ_ACTIONS].sort());
  });

  it('已绑定空间按计划映射解析角色，禁用服务端独占与首版在线独占操作', () => {
    const participant = resolvePlanOperatorForBinding('p1', members(), {
      state: 'bound',
      accountId: 'acct-part',
      memberIdByPlan: { p1: 'm-part' },
    });
    expect(participant).toMatchObject({
      source: 'bound-account',
      memberId: 'm-part',
      role: 'participant',
      canRead: true,
    });
    expect(planOperatorCan(participant, 'expense:create')).toBe(true);
    expect(planOperatorCan(participant, 'attachment:add')).toBe(true);
    expect(planOperatorCan(participant, 'plan:update')).toBe(false);
    expect(planOperatorCan(participant, 'itinerary:write')).toBe(false);
    expect(planOperatorCan(participant, 'member:manage')).toBe(false);
    expect(planOperatorCan(participant, 'plan:transfer')).toBe(false);
    expect(planOperatorCan(participant, 'share:manage')).toBe(false);
    expect(planOperatorCan(participant, 'itinerary:delete')).toBe(false);

    const admin = resolvePlanOperatorForBinding('p1', members(), {
      state: 'bound',
      accountId: 'acct-admin',
      memberIdByPlan: { p1: 'm-admin' },
    });
    expect(admin.role).toBe('admin');
    expect(planOperatorCan(admin, 'itinerary:write')).toBe(true);
    expect(planOperatorCan(admin, 'member:manage')).toBe(true);
    expect(planOperatorCan(admin, 'plan:delete')).toBe(false);
    expect(planOperatorCan(admin, 'plan:transfer')).toBe(false);
    expect(planOperatorCan(admin, 'share:manage')).toBe(true);
    expect(planOperatorCan(admin, 'itinerary:delete')).toBe(false);

    const owner = resolvePlanOperatorForBinding('p1', members(), {
      state: 'bound',
      accountId: 'acct-owner',
      memberIdByPlan: { p1: 'm-owner' },
    });
    expect(owner.role).toBe('owner');
    expect(planOperatorCan(owner, 'plan:delete')).toBe(true);
    expect(planOperatorCan(owner, 'plan:restore')).toBe(true);
    expect(planOperatorCan(owner, 'itinerary:write')).toBe(true);
    expect(planOperatorCan(owner, 'member:manage')).toBe(true);
    expect(planOperatorCan(owner, 'plan:transfer')).toBe(false);
    expect(planOperatorCan(owner, 'share:manage')).toBe(true);
    expect(planOperatorCan(owner, 'itinerary:delete')).toBe(false);
  });

  it('已绑定只读时即使 owner 也只能读', () => {
    const access = resolvePlanOperatorForBinding('p1', members(), {
      state: 'bound',
      accountId: 'acct-owner',
      readOnly: true,
      memberIdByPlan: { p1: 'm-owner' },
    });
    expect(access.canRead).toBe(true);
    expect(access.readOnly).toBe(true);
    expect(access.actions).toEqual([...PLAN_OPERATOR_READ_ACTIONS]);
    expect(planOperatorCan(access, 'plan:update')).toBe(false);
    expect(isPlanOperatorReadOnly(access)).toBe(true);
  });

  it('已绑定空间未映射、映射到退出成员或缺少账号时不可读且无权限', () => {
    const missingAccount = resolvePlanOperatorForBinding('p1', members(), {
      state: 'bound',
      accountId: null,
      memberIdByPlan: { p1: 'm-owner' },
    });
    const unmapped = resolvePlanOperatorForBinding('p1', members(), {
      state: 'bound',
      accountId: 'acct',
      memberIdByPlan: { p2: 'm-owner' },
    });
    const left = resolvePlanOperatorForBinding(
      'p1',
      [...members().slice(0, 1), { ...members()[1]!, status: 'left' as const }],
      { state: 'bound', accountId: 'acct', memberIdByPlan: { p1: 'm-admin' } },
    );
    for (const access of [missingAccount, unmapped, left]) {
      expect(access.canRead).toBe(false);
      expect(access.source).toBe('none');
      expect(access.role).toBeNull();
      expect(access.memberId).toBeNull();
      expect(access.actions).toEqual([]);
      expect(isPlanOperatorReadOnly(access)).toBe(true);
    }
  });

  it('未绑定空间缺少有效 owner 成员时也不可读', () => {
    const access = resolvePlanOperatorForBinding('p1', members().slice(1), UNBOUND);
    expect(access.canRead).toBe(false);
    expect(access.source).toBe('none');
    expect(access.actions).toEqual([]);
  });

  it('participant 缺少本人 ID 时不可通过账单上的空 ID 匹配', () => {
    const participant = resolvePlanOperatorForBinding('p1', members(), {
      state: 'bound',
      accountId: 'acct-part',
      memberIdByPlan: { p1: 'm-part' },
    });
    for (const memberId of [null, '']) {
      expect(planOperatorCanSeeExpense({ ...participant, memberId }, {
        payer_id: '',
        participants: [''],
      })).toBe(false);
    }
  });

  it('self 作用域仅允许参与角色改删自己付款的账单，owner/admin 不受付款人限制', () => {
    const participant = resolvePlanOperatorForBinding('p1', members(), {
      state: 'bound',
      accountId: 'acct-part',
      memberIdByPlan: { p1: 'm-part' },
    });
    expect(planOperatorCanActOnExpense(participant, 'expense:update', 'm-part')).toBe(true);
    expect(planOperatorCanActOnExpense(participant, 'expense:delete', 'm-part')).toBe(true);
    expect(planOperatorCanActOnExpense(participant, 'attachment:remove', 'm-part')).toBe(true);
    expect(planOperatorCanActOnExpense(participant, 'expense:update', 'm-owner')).toBe(false);
    expect(planOperatorCanActOnExpense(participant, 'expense:delete', 'm-owner')).toBe(false);
    expect(planOperatorCanActOnExpense(participant, 'attachment:remove', 'm-owner')).toBe(false);
    expect(planOperatorCanActOnExpense(participant, 'attachment:remove', null)).toBe(false);

    const admin = resolvePlanOperatorForBinding('p1', members(), {
      state: 'bound',
      accountId: 'acct-admin',
      memberIdByPlan: { p1: 'm-admin' },
    });
    expect(planOperatorCanActOnExpense(admin, 'expense:update', 'm-part')).toBe(true);
    expect(planOperatorCanActOnExpense(admin, 'expense:delete', 'm-part')).toBe(true);
    expect(planOperatorCanActOnExpense(admin, 'attachment:remove', 'm-part')).toBe(true);

    const readOnlyOwner = resolvePlanOperatorForBinding('p1', members(), {
      state: 'bound',
      accountId: 'acct-owner',
      readOnly: true,
      memberIdByPlan: { p1: 'm-owner' },
    });
    expect(planOperatorCanActOnExpense(readOnlyOwner, 'expense:update', 'm-owner')).toBe(false);
  });
});
