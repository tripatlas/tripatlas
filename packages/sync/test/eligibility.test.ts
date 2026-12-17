import { describe, expect, it } from 'vitest';

import {
  evaluatePlanSyncEligibility,
  type PlanSyncEligibilityInput,
  type SyncEligibilityMember,
} from '../src/index';

const NOW = '2026-06-01T00:00:00.000Z';
const OWNER_ID = 'acc-owner';
const OTHER_ID = 'acc-other';

const ownerMember: SyncEligibilityMember = {
  memberId: 'mem-owner',
  userId: OWNER_ID,
  role: 'owner',
  status: 'active',
};

function input(overrides: Partial<PlanSyncEligibilityInput> = {}): PlanSyncEligibilityInput {
  return {
    deletedAt: null,
    ownerUserId: OWNER_ID,
    currentUserId: OWNER_ID,
    members: [
      ownerMember,
      { memberId: 'mem-anon', userId: null, role: 'participant', status: 'active' },
    ],
    invitations: [],
    shareLinks: [],
    now: NOW,
    ...overrides,
  };
}

describe('仅本人可同步计划资格判定', () => {
  it('账号自有、唯一 active owner 绑定、仅有匿名成员时符合资格', () => {
    expect(evaluatePlanSyncEligibility(input())).toEqual({ eligible: true, reasons: [] });
    // 匿名成员即使已离开或拥有管理角色也不影响资格
    expect(
      evaluatePlanSyncEligibility(
        input({
          members: [
            ownerMember,
            { memberId: 'mem-anon-admin', userId: null, role: 'admin', status: 'active' },
            { memberId: 'mem-anon-left', userId: null, role: 'participant', status: 'left' },
          ],
        }),
      ),
    ).toEqual({ eligible: true, reasons: [] });
  });

  it('已删除、非当前账号所有、缺少或错绑 owner 成员均不符合资格', () => {
    expect(evaluatePlanSyncEligibility(input({ deletedAt: '2026-05-01T00:00:00.000Z' })).reasons).toEqual([
      'PLAN_DELETED',
    ]);
    expect(evaluatePlanSyncEligibility(input({ ownerUserId: OTHER_ID })).reasons).toEqual(['NOT_OWNER']);
    expect(evaluatePlanSyncEligibility(input({ ownerUserId: null })).reasons).toEqual(['NOT_OWNER']);
    expect(evaluatePlanSyncEligibility(input({ currentUserId: '' })).reasons).toContain('NOT_OWNER');

    expect(evaluatePlanSyncEligibility(input({ members: [] })).reasons).toEqual([
      'OWNER_MEMBER_MISSING',
    ]);
    expect(
      evaluatePlanSyncEligibility(
        input({
          members: [{ ...ownerMember, status: 'left' }],
        }),
      ).reasons,
    ).toContain('OWNER_MEMBER_MISSING');
    expect(
      evaluatePlanSyncEligibility(
        input({
          members: [{ ...ownerMember, userId: null }],
        }),
      ).reasons,
    ).toEqual(['OWNER_MEMBER_NOT_BOUND']);
    expect(
      evaluatePlanSyncEligibility(
        input({
          members: [{ ...ownerMember, userId: OTHER_ID }],
        }),
      ).reasons,
    ).toEqual(['OWNER_MEMBER_NOT_BOUND', 'OTHER_ACCOUNT_MEMBER']);
  });

  it('多个 active owner 成员被拒绝', () => {
    const result = evaluatePlanSyncEligibility(
      input({
        members: [
          ownerMember,
          { memberId: 'mem-owner-2', userId: null, role: 'owner', status: 'active' },
        ],
      }),
    );
    expect(result.eligible).toBe(false);
    expect(result.reasons).toContain('MULTIPLE_OWNER_MEMBERS');
  });

  it('其他带 user_id 的成员行（含 left 历史账号成员）导致不符合资格', () => {
    for (const status of ['active', 'left'] as const) {
      const result = evaluatePlanSyncEligibility(
        input({
          members: [
            ownerMember,
            { memberId: 'mem-other', userId: OTHER_ID, role: 'participant', status },
          ],
        }),
      );
      expect(result.eligible).toBe(false);
      expect(result.reasons).toEqual(['OTHER_ACCOUNT_MEMBER']);
    }
    // 同名账号 ID 但另一成员行也不行：账号只允许绑定唯一 owner 成员
    const duplicateOwnerAccount = evaluatePlanSyncEligibility(
      input({
        members: [ownerMember, { ...ownerMember, memberId: 'mem-owner-left', status: 'left' }],
      }),
    );
    expect(duplicateOwnerAccount.reasons).toEqual(['OTHER_ACCOUNT_MEMBER']);
  });

  it('未完成邀请（未过期且未用尽）导致不符合资格', () => {
    const open = { expiresAt: '2026-06-02T00:00:00.000Z', maxUses: 3, useCount: 1 };
    expect(evaluatePlanSyncEligibility(input({ invitations: [open] })).reasons).toEqual([
      'ACTIVE_INVITATION',
    ]);

    const expired = { expiresAt: NOW, maxUses: 3, useCount: 0 };
    expect(evaluatePlanSyncEligibility(input({ invitations: [expired] })).eligible).toBe(true);

    const exhausted = { expiresAt: '2026-07-01T00:00:00.000Z', maxUses: 3, useCount: 3 };
    expect(evaluatePlanSyncEligibility(input({ invitations: [exhausted] })).eligible).toBe(true);

    const unlimited = { expiresAt: '2026-07-01T00:00:00.000Z', maxUses: null, useCount: 999 };
    expect(evaluatePlanSyncEligibility(input({ invitations: [unlimited] })).reasons).toEqual([
      'ACTIVE_INVITATION',
    ]);

    // 过期时间无法解析时失败关闭，视为仍未完成
    const unknownExpiry = { expiresAt: 'not-a-date', maxUses: 1, useCount: 0 };
    expect(evaluatePlanSyncEligibility(input({ invitations: [unknownExpiry] })).reasons).toEqual([
      'ACTIVE_INVITATION',
    ]);
  });

  it('未撤销的公开分享链接导致不符合资格，已撤销的链接允许', () => {
    expect(evaluatePlanSyncEligibility(input({ shareLinks: [{ revoked: false }] })).reasons).toEqual([
      'ACTIVE_SHARE_LINK',
    ]);
    expect(
      evaluatePlanSyncEligibility(input({ shareLinks: [{ revoked: true }, { revoked: true }] })).eligible,
    ).toBe(true);
  });

  it('同时不满足多项条件时按固定顺序返回全部原因', () => {
    const result = evaluatePlanSyncEligibility({
      deletedAt: '2026-05-01T00:00:00.000Z',
      ownerUserId: OTHER_ID,
      currentUserId: OWNER_ID,
      members: [],
      invitations: [{ expiresAt: '2026-07-01T00:00:00.000Z', maxUses: 1, useCount: 0 }],
      shareLinks: [{ revoked: false }],
      now: NOW,
    });
    expect(result).toEqual({
      eligible: false,
      reasons: ['PLAN_DELETED', 'NOT_OWNER', 'OWNER_MEMBER_MISSING', 'ACTIVE_INVITATION', 'ACTIVE_SHARE_LINK'],
    });
  });
});
