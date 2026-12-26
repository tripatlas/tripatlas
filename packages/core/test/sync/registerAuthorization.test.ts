import { describe, expect, it } from 'vitest';
import { authorizeRegisterWriteForRole, canResolveRegisterAsRole, parseCoreRegisterPath, roleCanWriteRegister, unresolvableReasonText } from '../../src/sync/index.js';

const projection = (registers: Record<string, { status: string; value?: unknown; candidates?: Array<{ value?: unknown }> }>) => ({ registers });

describe('register authorization pure rules', () => {
  it('parses valid register paths and decodes JSON pointer escapes', () => {
    expect(parseCoreRegisterPath('plan/title')).toEqual({ kind: 'plan', entityId: null, field: 'title' });
    expect(parseCoreRegisterPath('member/m~1a/role')).toEqual({ kind: 'member', entityId: 'm/a', field: 'role' });
    expect(parseCoreRegisterPath('expense/e1/revision')).toEqual({ kind: 'expense', entityId: 'e1', field: 'revision' });
    expect(parseCoreRegisterPath('attachment/a1/meta')).toEqual({ kind: 'attachment', entityId: 'a1', field: 'meta' });
    expect(parseCoreRegisterPath('plan/unknown')).toBeNull();
    expect(parseCoreRegisterPath('unknown/x/y')).toBeNull();
    expect(parseCoreRegisterPath('')).toBeNull();
  });

  it('maps each register kind to role capabilities consistently', () => {
    const cases: Array<[string, boolean, boolean, boolean]> = [
      ['plan/title', true, true, false],
      ['plan/lifecycle', true, false, false],
      ['member/m1/profile', true, true, false],
      ['itineraryVersion/v1/content', true, true, false],
      ['expense/e1/revision', true, true, true],
      ['expense/e1/lifecycle', true, true, true],
      ['attachment/a1/meta', true, true, true],
    ];
    for (const [register, owner, admin, participant] of cases) {
      expect(roleCanWriteRegister('owner', register)).toBe(owner);
      expect(roleCanWriteRegister('admin', register)).toBe(admin);
      expect(roleCanWriteRegister('participant', register)).toBe(participant);
    }
    expect(roleCanWriteRegister(null, 'plan/title')).toBe(false);
    expect(roleCanWriteRegister('owner', 'plan/nope')).toBe(false);
  });

  it('authorizes plan and itinerary writes by capability and rejects invalid registers', () => {
    const actorMemberId = 'm-owner';
    expect(authorizeRegisterWriteForRole({ role: 'owner', actorMemberId, register: 'plan/title' })).toMatchObject({ allowed: true, capability: 'itinerary:write' });
    expect(authorizeRegisterWriteForRole({ role: 'admin', actorMemberId, register: 'plan/title' })).toMatchObject({ allowed: true });
    expect(authorizeRegisterWriteForRole({ role: 'participant', actorMemberId, register: 'plan/title' })).toMatchObject({ allowed: false, reason: 'capability_denied' });
    expect(authorizeRegisterWriteForRole({ role: 'admin', actorMemberId, register: 'plan/lifecycle' })).toMatchObject({ allowed: false, reason: 'capability_denied', capability: 'plan:delete' });
    expect(authorizeRegisterWriteForRole({ role: null, actorMemberId, register: 'plan/title' })).toMatchObject({ allowed: false, reason: 'capability_denied' });
    expect(authorizeRegisterWriteForRole({ role: 'owner', actorMemberId, register: 'plan/missing' })).toMatchObject({ allowed: false, reason: 'invalid_register' });
    expect(authorizeRegisterWriteForRole({ role: 'participant', actorMemberId, register: 'itineraryVersion/v1/content' })).toMatchObject({ allowed: false, reason: 'capability_denied' });
    expect(authorizeRegisterWriteForRole({ role: 'admin', actorMemberId, register: 'itineraryVersion/v1/content' })).toMatchObject({ allowed: true });
  });

  it('protects owner members and owner role assignment on member registers', () => {
    const actorMemberId = 'm-owner';
    const ownerProjection = projection({ 'member/m-owner/role': { status: 'resolved', value: 'owner' } });
    expect(authorizeRegisterWriteForRole({ role: 'owner', actorMemberId, register: 'member/m-owner/profile', projection: ownerProjection })).toMatchObject({ allowed: false, reason: 'owner_member_immutable' });
    expect(authorizeRegisterWriteForRole({ role: 'admin', actorMemberId, register: 'member/m2/role', value: 'owner' })).toMatchObject({ allowed: false, reason: 'owner_role_forbidden' });
    expect(authorizeRegisterWriteForRole({ role: 'admin', actorMemberId, register: 'member/m2/role', value: 'admin' })).toMatchObject({ allowed: true });
    expect(authorizeRegisterWriteForRole({ role: 'participant', actorMemberId, register: 'member/m2/profile' })).toMatchObject({ allowed: false, reason: 'capability_denied' });
  });

  it('rejects member management at or above the actor role and allows only strict higher roles', () => {
    const actorMemberId = 'm-actor';
    const adminTarget = projection({ 'member/m-peer/role': { status: 'resolved', value: 'admin' } });
    const participantTarget = projection({ 'member/m-part/role': { status: 'resolved', value: 'participant' } });
    const ownerTarget = projection({ 'member/m-owner/role': { status: 'resolved', value: 'owner' } });

    for (const register of ['member/m-peer/profile', 'member/m-peer/role', 'member/m-peer/lifecycle']) {
      expect(
        authorizeRegisterWriteForRole({ role: 'admin', actorMemberId, register, value: 'participant', projection: adminTarget }),
      ).toMatchObject({ allowed: false, reason: 'role_not_higher', capability: 'member:manage' });
      expect(
        authorizeRegisterWriteForRole({ role: 'owner', actorMemberId, register, value: 'participant', projection: adminTarget }),
      ).toMatchObject({ allowed: true });
    }
    expect(
      authorizeRegisterWriteForRole({ role: 'admin', actorMemberId, register: 'member/m-admin/role', value: 'participant', projection: projection({ 'member/m-admin/role': { status: 'resolved', value: 'admin' } }) }),
    ).toMatchObject({ allowed: false, reason: 'role_not_higher' });
    expect(
      authorizeRegisterWriteForRole({ role: 'admin', actorMemberId, register: 'member/m-part/profile', value: { displayName: '新名字', seq: 2 }, projection: participantTarget }),
    ).toMatchObject({ allowed: true });
    expect(
      authorizeRegisterWriteForRole({ role: 'admin', actorMemberId, register: 'member/m-part/role', value: 'admin', projection: participantTarget }),
    ).toMatchObject({ allowed: true });
    expect(
      authorizeRegisterWriteForRole({ role: 'admin', actorMemberId, register: 'member/m-owner/profile', projection: ownerTarget }),
    ).toMatchObject({ allowed: false, reason: 'owner_member_immutable' });
    expect(
      authorizeRegisterWriteForRole({ role: 'owner', actorMemberId, register: 'member/m-owner/profile', projection: ownerTarget }),
    ).toMatchObject({ allowed: false, reason: 'owner_member_immutable' });
    expect(
      authorizeRegisterWriteForRole({ role: 'participant', actorMemberId, register: 'member/m-peer/profile', projection: adminTarget }),
    ).toMatchObject({ allowed: false, reason: 'capability_denied' });
  });

  it('resolves member role conflicts conservatively for non-owners and lets owner choose via role write rules', () => {
    const actorMemberId = 'm-actor';
    const mixedConflict = projection({
      'member/m-peer/role': {
        status: 'conflict',
        candidates: [{ value: 'admin' }, { value: 'participant' }],
      },
    });
    const lowerConflict = projection({
      'member/m-peer/role': {
        status: 'conflict',
        candidates: [{ value: 'participant' }, { value: 'participant' }],
      },
    });
    const ownerConflict = projection({
      'member/m-owner/role': {
        status: 'conflict',
        candidates: [{ value: 'owner' }, { value: 'participant' }],
      },
    });
    const emptyConflict = projection({ 'member/m-peer/role': { status: 'conflict', candidates: [] } });

    expect(canResolveRegisterAsRole({ role: 'admin', actorMemberId, register: 'member/m-peer/role', projection: mixedConflict })).toMatchObject({ allowed: false, reason: 'role_not_higher' });
    expect(canResolveRegisterAsRole({ role: 'admin', actorMemberId, register: 'member/m-peer/role', projection: lowerConflict })).toMatchObject({ allowed: true });
    expect(canResolveRegisterAsRole({ role: 'admin', actorMemberId, register: 'member/m-peer/role', projection: emptyConflict })).toMatchObject({ allowed: false, reason: 'role_not_higher' });
    expect(canResolveRegisterAsRole({ role: 'admin', actorMemberId, register: 'member/m-peer/role', projection: projection({ 'member/m-peer/role': { status: 'conflict' } }) })).toMatchObject({ allowed: false, reason: 'role_not_higher' });
    expect(canResolveRegisterAsRole({ role: 'admin', actorMemberId, register: 'member/m-peer/role', projection: projection({ 'member/m-peer/role': { status: 'absent' } }) })).toMatchObject({ allowed: true });
    expect(canResolveRegisterAsRole({ role: 'admin', actorMemberId, register: 'member/m-peer/role', projection: projection({ 'member/m-peer/role': { status: 'pending' } }) })).toMatchObject({ allowed: false, reason: 'role_not_higher' });
    expect(authorizeRegisterWriteForRole({ role: 'admin', actorMemberId, register: 'member/m-peer/role', value: 'participant', projection: mixedConflict })).toMatchObject({ allowed: false, reason: 'role_not_higher' });
    expect(canResolveRegisterAsRole({ role: 'owner', actorMemberId, register: 'member/m-owner/lifecycle', projection: ownerConflict })).toMatchObject({ allowed: true });
    expect(authorizeRegisterWriteForRole({ role: 'owner', actorMemberId, register: 'member/m-owner/role', value: 'owner', projection: ownerConflict })).toMatchObject({ allowed: false, reason: 'owner_role_forbidden' });
    expect(authorizeRegisterWriteForRole({ role: 'owner', actorMemberId, register: 'member/m-owner/role', value: 'participant', projection: ownerConflict })).toMatchObject({ allowed: true });
  });

  it('enforces participant ownership for existing expenses and their attachments', () => {
    const actorMemberId = 'm-participant';
    const ownRecord = { payerId: 'm-participant', attachmentIds: ['a1'] };
    const otherRecord = { payerId: 'm-other', attachmentIds: ['a2'] };
    expect(authorizeRegisterWriteForRole({ role: 'participant', actorMemberId, register: 'expense/e1/revision', value: { payerId: 'm-participant' } })).toMatchObject({ allowed: true, capability: 'expense:create' });
    expect(authorizeRegisterWriteForRole({ role: 'participant', actorMemberId, register: 'expense/e1/revision', projection: projection({ 'expense/e1/revision': { status: 'resolved', value: ownRecord } }) })).toMatchObject({ allowed: true, capability: 'expense:update' });
    expect(authorizeRegisterWriteForRole({ role: 'participant', actorMemberId, register: 'expense/e1/revision', projection: projection({ 'expense/e1/revision': { status: 'resolved', value: otherRecord } }) })).toMatchObject({ allowed: false, reason: 'expense_not_own' });
    expect(authorizeRegisterWriteForRole({ role: 'admin', actorMemberId, register: 'expense/e1/revision', projection: projection({ 'expense/e1/revision': { status: 'resolved', value: otherRecord } }) })).toMatchObject({ allowed: true });
    expect(authorizeRegisterWriteForRole({ role: 'participant', actorMemberId, register: 'attachment/a1/meta', projection: projection({ 'expense/e1/revision': { status: 'resolved', value: ownRecord } }) })).toMatchObject({ allowed: true });
    expect(authorizeRegisterWriteForRole({ role: 'participant', actorMemberId, register: 'attachment/a2/meta', projection: projection({ 'expense/e1/revision': { status: 'resolved', value: otherRecord } }) })).toMatchObject({ allowed: false, reason: 'expense_not_own' });
  });

  it('checks all conflict candidates for participant expense resolution', () => {
    const actorMemberId = 'm-participant';
    const conflictOther = projection({
      'expense/e1/revision': {
        status: 'conflict',
        candidates: [{ value: { payerId: 'm-other' } }, { value: { payerId: 'm-admin' } }],
      },
    });
    const conflictMixed = projection({
      'expense/e1/revision': {
        status: 'conflict',
        candidates: [{ value: { payerId: 'm-other' } }, { value: { payerId: 'm-participant' } }],
      },
    });
    expect(canResolveRegisterAsRole({ role: 'participant', actorMemberId, register: 'expense/e1/revision', projection: conflictOther })).toMatchObject({ allowed: false, reason: 'expense_not_own' });
    expect(canResolveRegisterAsRole({ role: 'participant', actorMemberId, register: 'expense/e1/revision', projection: conflictMixed })).toMatchObject({ allowed: true });
    expect(canResolveRegisterAsRole({ role: 'admin', actorMemberId, register: 'expense/e1/revision', projection: conflictOther })).toMatchObject({ allowed: true });
    expect(canResolveRegisterAsRole({ role: 'admin', actorMemberId, register: 'plan/lifecycle' })).toMatchObject({ allowed: false, reason: 'capability_denied' });
  });

  it('covers lifecycle and attachment conflicts using the full expense revision projection', () => {
    const actorMemberId = 'm-participant';
    const ownExpense = { payerId: actorMemberId, attachmentIds: ['a1'] };
    const otherExpense = { payerId: 'm-other', attachmentIds: ['a1', 'a2'] };

    const resolvedOther = projection({
      'expense/e1/revision': { status: 'resolved', value: otherExpense },
    });
    expect(
      canResolveRegisterAsRole({ role: 'participant', actorMemberId, register: 'expense/e1/lifecycle', projection: resolvedOther }),
    ).toMatchObject({ allowed: false, reason: 'expense_not_own', capability: 'expense:delete' });
    expect(
      canResolveRegisterAsRole({ role: 'participant', actorMemberId, register: 'attachment/a1/meta', projection: resolvedOther }),
    ).toMatchObject({ allowed: false, reason: 'expense_not_own', capability: 'expense:update' });
    expect(
      canResolveRegisterAsRole({ role: 'owner', actorMemberId, register: 'expense/e1/lifecycle', projection: resolvedOther }),
    ).toMatchObject({ allowed: true });

    const resolvedOwn = projection({
      'expense/e1/revision': { status: 'resolved', value: ownExpense },
    });
    expect(
      canResolveRegisterAsRole({ role: 'participant', actorMemberId, register: 'expense/e1/lifecycle', projection: resolvedOwn }),
    ).toMatchObject({ allowed: true });
    expect(
      canResolveRegisterAsRole({ role: 'participant', actorMemberId, register: 'attachment/a1/meta', projection: resolvedOwn }),
    ).toMatchObject({ allowed: true });

    const conflictAllOther = projection({
      'expense/e1/revision': {
        status: 'conflict',
        candidates: [
          { value: { payerId: 'm-other', attachmentIds: ['a1'] } },
          { value: { payerId: 'm-admin', attachmentIds: ['a1'] } },
        ],
      },
    });
    expect(
      canResolveRegisterAsRole({ role: 'participant', actorMemberId, register: 'expense/e1/lifecycle', projection: conflictAllOther }),
    ).toMatchObject({ allowed: false, reason: 'expense_not_own' });
    expect(
      canResolveRegisterAsRole({ role: 'participant', actorMemberId, register: 'attachment/a1/meta', projection: conflictAllOther }),
    ).toMatchObject({ allowed: false, reason: 'expense_not_own' });

    const conflictMixed = projection({
      'expense/e1/revision': {
        status: 'conflict',
        candidates: [
          { value: { payerId: 'm-other', attachmentIds: ['a1'] } },
          { value: { payerId: actorMemberId, attachmentIds: ['a1'] } },
        ],
      },
    });
    expect(
      canResolveRegisterAsRole({ role: 'participant', actorMemberId, register: 'expense/e1/lifecycle', projection: conflictMixed }),
    ).toMatchObject({ allowed: true });
    // 附件同时可能属于他人付款的候选时保守拒绝，避免参与者改写他人账单的附件。
    expect(
      canResolveRegisterAsRole({ role: 'participant', actorMemberId, register: 'attachment/a1/meta', projection: conflictMixed }),
    ).toMatchObject({ allowed: false, reason: 'expense_not_own' });

    const conflictOwn = projection({
      'expense/e1/revision': {
        status: 'conflict',
        candidates: [
          { value: { payerId: actorMemberId, attachmentIds: ['a1'] } },
          { value: { payerId: actorMemberId, attachmentIds: ['a1'] } },
        ],
      },
    });
    expect(
      canResolveRegisterAsRole({ role: 'participant', actorMemberId, register: 'attachment/a1/meta', projection: conflictOwn }),
    ).toMatchObject({ allowed: true });

    // 冲突解决写入值同样受参与者归属约束；附件写入本身不携带账单信息，依赖投影中的付款人。
    expect(
      authorizeRegisterWriteForRole({
        role: 'participant',
        actorMemberId,
        register: 'attachment/a1/meta',
        value: { fileName: 'a.jpg' },
        projection: resolvedOther,
      }),
    ).toMatchObject({ allowed: false, reason: 'expense_not_own' });
  });

  it('produces readable reasons for unresolvable conflicts', () => {
    expect(unresolvableReasonText('expense_not_own')).toContain('付款');
    expect(unresolvableReasonText('capability_denied')).toContain('无权');
    expect(unresolvableReasonText('owner_member_immutable')).toContain('拥有者');
    expect(unresolvableReasonText('role_not_higher')).toContain('同级或更高');
    expect(unresolvableReasonText('invalid_register')).toContain('无法识别');
    expect(unresolvableReasonText(undefined)).toContain('无权');
  });
});
