/**
 * “仅本人可同步计划”资格判定（客户端与服务端共用的纯函数）。
 *
 * 只有同时满足下列条件的计划才进入账号计划库；任一条件不满足时计划保持在线专用或不可同步：
 * - 未删除（不在回收站）；
 * - `owner_user_id` 为当前账号；
 * - 存在且仅存在一个 active owner 成员，并且该成员绑定当前账号；
 * - 不存在其他 `user_id` 非空的成员行（包括已 left 的历史账号成员）；
 * - 不存在未完成邀请（未过期且未用尽）；
 * - 不存在未撤销的公开分享链接；
 * - 匿名成员（`user_id` 为空）不受限制。
 *
 * 判定输入是数据库无关的投影；调用方负责按当前数据加载这些字段。
 */

export const PLAN_SYNC_INELIGIBILITY_REASONS = [
  'PLAN_DELETED',
  'NOT_OWNER',
  'OWNER_MEMBER_MISSING',
  'MULTIPLE_OWNER_MEMBERS',
  'OWNER_MEMBER_NOT_BOUND',
  'OTHER_ACCOUNT_MEMBER',
  'ACTIVE_INVITATION',
  'ACTIVE_SHARE_LINK',
] as const;

export type PlanSyncIneligibilityReason = (typeof PLAN_SYNC_INELIGIBILITY_REASONS)[number];

export interface SyncEligibilityMember {
  memberId: string;
  userId: string | null;
  role: 'owner' | 'admin' | 'participant';
  status: 'active' | 'left';
}

export interface SyncEligibilityInvitation {
  /** ISO 8601 时间；无法解析时按未过期处理（失败关闭）。 */
  expiresAt: string;
  /** null 表示不限次数。 */
  maxUses: number | null;
  useCount: number;
}

export interface SyncEligibilityShareLink {
  revoked: boolean;
}

export interface PlanSyncEligibilityInput {
  deletedAt: string | null;
  ownerUserId: string | null;
  currentUserId: string;
  members: readonly SyncEligibilityMember[];
  invitations: readonly SyncEligibilityInvitation[];
  shareLinks: readonly SyncEligibilityShareLink[];
  /** 判定时刻（ISO 8601）。 */
  now: string;
}

export interface PlanSyncEligibilityResult {
  eligible: boolean;
  /** 全部不满足的原因，按固定顺序排列；空数组表示符合资格。 */
  reasons: PlanSyncIneligibilityReason[];
}

function isOpenInvitation(invitation: SyncEligibilityInvitation, nowMs: number): boolean {
  const hasUsesLeft = invitation.maxUses === null || invitation.useCount < invitation.maxUses;
  if (!hasUsesLeft) return false;
  const expiresMs = Date.parse(invitation.expiresAt);
  // 时间无法解析时按未过期 / 未完成处理（失败关闭），避免误判为已结束。
  if (Number.isNaN(expiresMs) || Number.isNaN(nowMs)) return true;
  return expiresMs > nowMs;
}

/** 判定一个计划是否满足“仅本人可同步计划”。 */
export function evaluatePlanSyncEligibility(input: PlanSyncEligibilityInput): PlanSyncEligibilityResult {
  const reasons: PlanSyncIneligibilityReason[] = [];

  if (input.deletedAt !== null) reasons.push('PLAN_DELETED');
  if (input.currentUserId.length === 0 || input.ownerUserId !== input.currentUserId) reasons.push('NOT_OWNER');

  const activeOwners = input.members.filter((member) => member.role === 'owner' && member.status === 'active');
  const boundOwners = activeOwners.filter((member) => member.userId === input.currentUserId);
  if (activeOwners.length > 1) {
    reasons.push('MULTIPLE_OWNER_MEMBERS');
  } else if (activeOwners.length === 0) {
    reasons.push('OWNER_MEMBER_MISSING');
  } else if (boundOwners.length !== 1) {
    reasons.push('OWNER_MEMBER_NOT_BOUND');
  }

  const boundOwnerId = activeOwners.length === 1 && boundOwners.length === 1 ? activeOwners[0]?.memberId : null;
  const hasOtherAccountMember = input.members.some(
    (member) => member.userId !== null && member.userId !== '' && member.memberId !== boundOwnerId,
  );
  if (hasOtherAccountMember) reasons.push('OTHER_ACCOUNT_MEMBER');

  const nowMs = Date.parse(input.now);
  if (input.invitations.some((invitation) => isOpenInvitation(invitation, nowMs))) {
    reasons.push('ACTIVE_INVITATION');
  }

  if (input.shareLinks.some((link) => !link.revoked)) reasons.push('ACTIVE_SHARE_LINK');

  return { eligible: reasons.length === 0, reasons };
}
