/**
 * 成员域服务。
 *
 * 【超管不在成员列表里，平台级角色与计划级角色分表正交】成员列表**只**来自 `plan_members`；
 * 超级管理员治理他人计划走 `/api/admin/*` 专用路由，**不会**被写进任何计划的成员列表。
 *
 * 【公开花名册】每次成员增删改都会重写 `plans.public_roster_json`
 * —— 分享模块只读这一列，从而在数据访问层也保持与成员域的物理隔离。
 */
import { buildMemberDirectoryView, canViewMemberContact, normalizeMemberDisplayName } from '@tripatlas/core';
import { formatCents } from '@tripatlas/core/money';
import { escapePathSegment, derivePublicRosterJson } from '@tripatlas/sync';

import type { Database } from '../../db/driver/types.js';
import { runCore } from '../../lib/coreErrors.js';
import { writeAudit } from '../../lib/audit.js';
import { newShareToken, sha256 } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { newId, nowIso } from '../../lib/ids.js';
import { hasCapability, isRoleHigherThan, type PlanRole } from '../../lib/capabilities.js';
import type { Logger } from '../../logger.js';
import type { ExpenseRepository } from '../expenses/repository.js';
import { getMemberBalance, type MemberBalance } from '../expenses/service.js';
import type { PlanRepository } from '../plans/repository.js';
import { revokePrivateDrafts } from '../drafts/privateSync.js';
import { executeBoundCommand } from '../syncLibrary/commandRunner.js';
import { InvitationRepository, MemberRepository, type InvitationRow, type MemberRow } from './repository.js';

/** 成员域服务依赖。 */
export interface MemberServiceDeps {
  /** 数据库句柄。 */
  db: Database;
  /** 成员仓储。 */
  members: MemberRepository;
  /** 邀请仓储。 */
  invitations: InvitationRepository;
  /** 计划仓储（维护公开花名册）。 */
  plans: PlanRepository;
  /** 账单仓储（移除成员前复算未结清余额）。 */
  expenses: ExpenseRepository;
  /** 日志器。 */
  logger: Logger;
}

/** 成员写操作的审计上下文。 */
export interface MemberActor {
  userId: string;
  platformRole: string;
  ip: string;
  userAgent: string | null;
  requestId: string | null;
  /** 当前操作者在计划内的成员 id（同步命令层 actor）。 */
  actorMemberId?: string;
}

/** 计划是否已绑定同步库（已绑定计划走命令层写入）。 */
async function isBoundPlan(deps: Pick<MemberServiceDeps, 'db'>, planId: string): Promise<boolean> {
  const rows = await deps.db.query<{ bound: number }>(
    'SELECT 1 AS bound FROM plan_library_bindings WHERE plan_id = ?',
    [planId],
  );
  return rows.rows.length > 0;
}

/** 成员视图。 */
export interface MemberView {
  id: string;
  plan_id: string;
  display_name: string;
  role: PlanRole;
  avatar: string | null;
  contact: 'phone' | 'email' | 'none';
  contact_value: string | null;
  joined_at: string;
  status: string;
  seq: number;
  /** 当前请求者是否是本人（用于前端高亮）。 */
  is_me: boolean;
  /** 是否为无账号的匿名成员（user_id 为空）。 */
  is_anonymous: boolean;
}

/** 创建邀请的入参。 */
export interface CreateInvitationInput {
  role: 'admin' | 'participant';
  expires_in?: number;
  max_uses?: number;
  client_mutation_id?: string;
}

/** 创建邀请的结果。 */
export interface CreatedInvitation {
  id: string;
  /** 明文 token —— 仅返回一次。 */
  token: string;
  url: string;
  expires_at: string;
}

/** 行 → 视图。 */
function toView(row: MemberRow, selfMemberId: string | null, canSeeContact: boolean): MemberView {
  return buildMemberDirectoryView(
    {
      id: row.member_id,
      planId: row.plan_id,
      displayName: row.display_name,
      role: row.role,
      avatar: row.avatar_url,
      contact: row.contact_type,
      contactValue: row.contact_value,
      joinedAt: row.joined_at,
      status: row.status,
      seq: row.seq,
      userId: row.user_id,
    },
    selfMemberId,
    canSeeContact,
  );
}

/** 重写公开花名册冗余列（共享投影规则：仅 active 成员、seq 升序、memberId 次序稳定）。 */
async function refreshPublicRoster(deps: MemberServiceDeps, planId: string): Promise<void> {
  const rows = await deps.members.listByPlan(planId);
  await deps.plans.updatePublicRosterJson(
    planId,
    derivePublicRosterJson(
      rows.map((row) => ({
        memberId: row.member_id,
        displayName: row.display_name,
        seq: row.seq,
        role: row.role,
        status: row.status,
      })),
    ),
  );
}

/**
 * 列出成员—— participant 只见昵称与自己的角色。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param role 当前角色。
 * @param selfMemberId 当前成员 id。
 */
export async function listMembers(
  deps: MemberServiceDeps,
  planId: string,
  role: PlanRole,
  selfMemberId: string,
): Promise<MemberView[]> {
  const rows = await deps.members.listByPlan(planId);
  const canSeeContact = canViewMemberContact(role);
  return rows.map((row) => toView(row, selfMemberId, canSeeContact));
}

/**
 * 创建邀请。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param actorMemberId 创建者成员 id。
 * @param input 入参。
 */
export async function createInvitation(
  deps: MemberServiceDeps,
  planId: string,
  actorMemberId: string,
  input: CreateInvitationInput,
  actor: MemberActor,
): Promise<CreatedInvitation> {
  const token = newShareToken();
  const id = newId('inv');
  const createdAt = nowIso();
  const expiresAt = new Date(Date.now() + (input.expires_in ?? 86_400) * 1000).toISOString();
  const maxUses = input.max_uses ?? 10;

  await deps.db.transaction(async (tx) => {
    await deps.invitations.create({
      id,
      planId,
      role: input.role,
      tokenHash: sha256(token),
      createdBy: actorMemberId,
      expiresAt,
      maxUses,
      createdAt,
    });
    await writeAudit(tx, {
      actorUserId: actor.userId,
      actorRole: actor.platformRole,
      action: 'plan.member.invite',
      targetType: 'invitation',
      targetId: id,
      result: 'success',
      afterSnapshot: {
        plan_id: planId,
        role: input.role,
        max_uses: maxUses,
        expires_at: expiresAt,
        created_by_member_id: actorMemberId,
      },
      reason: null,
      ip: actor.ip,
      userAgent: actor.userAgent,
      requestId: actor.requestId,
    });
  });

  return { id, token, url: `/invite/${token}`, expires_at: expiresAt };
}

function maxInvitationUsesReached(): AppError {
  return AppError.conflict({ reason: 'max_uses_reached' }, '邀请链接使用次数已达上限');
}

function assertInvitationUsable(invitation: Pick<InvitationRow, 'expires_at' | 'use_count' | 'max_uses'>): void {
  if (new Date(invitation.expires_at).getTime() <= Date.now()) {
    throw new AppError(410, 'LINK_EXPIRED', {}, '邀请链接已过期');
  }
  if (invitation.use_count >= invitation.max_uses) {
    throw maxInvitationUsesReached();
  }
}

function alreadyPlanMember(): AppError {
  return AppError.conflict({ reason: 'already_member' }, '你已经是该旅行的成员');
}

/** 登录后只读查看邀请，不保留名额。 */
export async function previewInvitation(
  deps: Pick<MemberServiceDeps, 'invitations'>,
  token: string,
  userId: string,
): Promise<{ plan_title: string; role: 'admin' | 'participant' }> {
  const invitation = await deps.invitations.findPreviewByTokenHash(sha256(token), userId);
  if (!invitation || (invitation.role !== 'admin' && invitation.role !== 'participant')) {
    throw new AppError(410, 'LINK_EXPIRED', {}, '邀请链接不存在或已失效');
  }
  assertInvitationUsable(invitation);
  if (invitation.already_member) throw alreadyPlanMember();
  return { plan_title: invitation.plan_title, role: invitation.role };
}

/**
 * 接受邀请。
 *
 * 已绑定计划走命令层：在同一事务内校验邀请、写成员寄存器（profile/role/lifecycle）、
 * 建立账号链接、递增使用次数，并物化回成员表；未绑定计划走在线成员表写入。
 *
 * @param deps 依赖。
 * @param token 明文 token。
 * @param userId 当前用户。
 * @param displayName 加入时展示的昵称。
 * @param actor 审计上下文。
 */
export async function acceptInvitation(
  deps: MemberServiceDeps,
  token: string,
  userId: string,
  displayName: string,
  actor: Pick<MemberActor, 'platformRole' | 'ip' | 'userAgent' | 'requestId'>,
): Promise<MemberView> {
  const normalizedName = runCore(() => normalizeMemberDisplayName(displayName));
  const tokenHash = sha256(token);
  const memberId = newId('mem');
  const joinedAt = nowIso();

  const initial = await deps.invitations.findByTokenHash(tokenHash);
  if (!initial) throw AppError.notFound('邀请链接不存在或已失效');
  const planId = initial.plan_id;

  if (await isBoundPlan(deps, planId)) {
    await executeBoundCommand(
      { db: deps.db, logger: deps.logger },
      {
        planId,
        opType: 'member.accept',
        actor: {
          userId,
          actorMemberId: memberId,
          platformRole: actor.platformRole,
          ip: actor.ip,
          userAgent: actor.userAgent,
          requestId: actor.requestId,
          memberRole: 'participant',
        },
        baseline: { skip: true },
      },
      async (ctx) => {
        // 库行锁内复核计划状态；同时锁住计划行，与软删除串行。
        if (!(await deps.members.lockPlan(ctx.planId))) {
          throw AppError.notFound('邀请链接不存在或已失效');
        }
        const invitation = await deps.invitations.findByTokenHash(tokenHash);
        if (!invitation || invitation.plan_id !== ctx.planId) {
          throw AppError.notFound('邀请链接不存在或已失效');
        }
        assertInvitationUsable(invitation);
        const existing = await deps.members.findByPlanAndUser(invitation.plan_id, userId);
        if (existing) throw alreadyPlanMember();

        const seqRows = await ctx.tx.query<{ next_seq: number }>(
          'SELECT COALESCE(MAX(seq), -1) + 1 AS next_seq FROM plan_members WHERE plan_id = ?',
          [ctx.planId],
        );
        const seq = Number(seqRows.rows[0]?.next_seq ?? 0);
        const used = await ctx.tx.exec(
          'UPDATE invitations SET use_count = use_count + 1 WHERE id = ? AND use_count < max_uses',
          [invitation.id],
        );
        if (used === 0) throw maxInvitationUsesReached();
        const memberRole = invitation.role;
        await writeAudit(ctx.tx, {
          actorUserId: userId,
          actorRole: actor.platformRole,
          action: 'plan.member.accept',
          targetType: 'member',
          targetId: memberId,
          result: 'success',
          beforeSnapshot: { invitation_id: invitation.id, plan_role: memberRole },
          afterSnapshot: { role: memberRole, display_name: normalizedName, seq },
          reason: null,
          ip: actor.ip,
          userAgent: actor.userAgent,
          requestId: actor.requestId,
        });

        const prefix = `member/${escapePathSegment(memberId)}`;
        return {
          writes: [
            { register: `${prefix}/profile`, value: { displayName: normalizedName, seq } },
            { register: `${prefix}/role`, value: memberRole },
            { register: `${prefix}/lifecycle`, value: { status: 'active' } },
          ],
          result: { member_id: memberId, role: memberRole },
          auditBefore: { invitation_id: invitation.id, plan_role: memberRole },
          auditAfter: { member_id: memberId, member_role: memberRole },
          accountLinks: { [memberId]: userId },
        };
      },
    );

    await refreshPublicRoster(deps, planId);
    const row = await deps.members.findByPlanAndMember(planId, memberId);
    if (!row) throw AppError.notFound('成员创建失败');
    return toView(row, memberId, false);
  }

  // 未绑定计划：邀请校验、计划行锁、seq 分配、成员创建与次数递增必须在同一事务内完成：
  // 并发接受同一邀请时不会拿到相同 seq，也不会超发使用次数或重复加入。
  let joinedSeq = 0;
  await deps.db.transaction(async (tx) => {
    const locked = await deps.members.lockPlan(planId);
    if (!locked) throw AppError.notFound('邀请链接不存在或已失效');

    // 拿到计划行锁后重读邀请：use_count 以锁内最新值为准。
    const invitation = await deps.invitations.findByTokenHash(tokenHash);
    if (!invitation || invitation.plan_id !== planId) {
      throw AppError.notFound('邀请链接不存在或已失效');
    }
    assertInvitationUsable(invitation);

    const existing = await deps.members.findByPlanAndUser(invitation.plan_id, userId);
    if (existing) throw alreadyPlanMember();

    const seq = await deps.members.nextSeq(invitation.plan_id);
    joinedSeq = seq;
    await deps.members.create({
      planId: invitation.plan_id,
      memberId,
      userId,
      role: invitation.role as 'admin' | 'participant',
      displayName: normalizedName,
      contactType: 'none',
      contactValue: null,
      joinedAt,
      seq,
    });
    const used = await deps.invitations.incrementUse(invitation.id);
    if (used === 0) throw maxInvitationUsesReached();
    await tx.exec('UPDATE plans SET revision = revision + 1, updated_at = ? WHERE id = ?', [joinedAt, invitation.plan_id]);
    await writeAudit(tx, {
      actorUserId: userId,
      actorRole: actor.platformRole,
      action: 'plan.member.accept',
      targetType: 'member',
      targetId: memberId,
      result: 'success',
      beforeSnapshot: { invitation_id: invitation.id, plan_role: invitation.role },
      afterSnapshot: { role: invitation.role, display_name: normalizedName, seq: joinedSeq },
      reason: null,
      ip: actor.ip,
      userAgent: actor.userAgent,
      requestId: actor.requestId,
    });
  });

  await refreshPublicRoster(deps, planId);
  const row = await deps.members.findByPlanAndMember(planId, memberId);
  if (!row) throw AppError.notFound('成员创建失败');
  return toView(row, memberId, false);
}

/**
 * 修改成员角色。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param role 当前角色。
 * @param memberId 目标成员 id。
 * @param newRole 新角色。
 * @param actor 审计上下文。
 */
export async function updateMemberRole(
  deps: MemberServiceDeps,
  planId: string,
  role: PlanRole,
  memberId: string,
  newRole: 'admin' | 'participant',
  actor: MemberActor,
): Promise<MemberView> {
  if (!hasCapability(role, 'member:manage')) {
    throw AppError.forbidden({ capability: 'member:manage', actual_role: role }, '当前角色不可管理成员');
  }

  if (await isBoundPlan(deps, planId)) {
    await executeBoundCommand(
      { db: deps.db, logger: deps.logger },
      {
        planId,
        opType: 'member.update',
        actor: {
          userId: actor.userId,
          actorMemberId: actor.actorMemberId ?? '',
          platformRole: actor.platformRole,
          ip: actor.ip,
          userAgent: actor.userAgent,
          requestId: actor.requestId,
          memberRole: role,
        },
        baseline: { skip: true },
      },
      async (ctx) => {
        const target = await deps.members.findByPlanAndMember(ctx.planId, memberId);
        if (!target) throw AppError.notFound('成员不存在');
        if (target.role === 'owner') {
          throw AppError.forbidden({ reason: 'cannot_change_owner' }, 'owner 的角色不可被直接修改');
        }
        if (!isRoleHigherThan(ctx.memberRole, target.role)) {
          throw AppError.forbidden({ reason: 'role_not_higher' }, '不能修改角色不低于自己的成员');
        }
        const before = { role: target.role };
        await writeAudit(ctx.tx, {
          actorUserId: actor.userId,
          actorRole: actor.platformRole,
          action: 'plan.member.role_change',
          targetType: 'member',
          targetId: memberId,
          result: 'success',
          beforeSnapshot: before,
          afterSnapshot: { role: newRole },
          reason: null,
          ip: actor.ip,
          userAgent: actor.userAgent,
          requestId: actor.requestId,
        });
        return {
          writes: [
            { register: `member/${escapePathSegment(memberId)}/role`, value: newRole },
          ],
          result: { member_id: memberId, role: newRole },
          auditBefore: before,
          auditAfter: { member_role: newRole },
        };
      },
    );

    const updated = await deps.members.findByPlanAndMember(planId, memberId);
    if (!updated) throw AppError.notFound('成员不存在');
    return toView(updated, null, role === 'owner');
  }

  const target = await deps.members.findByPlanAndMember(planId, memberId);
  if (!target) throw AppError.notFound('成员不存在');
  if (target.role === 'owner') {
    throw AppError.forbidden({ reason: 'cannot_change_owner' }, 'owner 的角色不可被直接修改');
  }
  if (!isRoleHigherThan(role, target.role)) {
    throw AppError.forbidden({ reason: 'role_not_higher' }, '不能修改角色不低于自己的成员');
  }

  const before = { role: target.role };
  await deps.db.transaction(async (tx) => {
    await deps.members.updateRole(planId, memberId, newRole);
    await tx.exec('UPDATE plans SET revision = revision + 1, updated_at = ? WHERE id = ?', [nowIso(), planId]);
    await writeAudit(tx, {
      actorUserId: actor.userId,
      actorRole: actor.platformRole,
      action: 'plan.member.role_change',
      targetType: 'member',
      targetId: memberId,
      result: 'success',
      beforeSnapshot: before,
      afterSnapshot: { role: newRole },
      reason: null,
      ip: actor.ip,
      userAgent: actor.userAgent,
      requestId: actor.requestId,
    });
  });

  const updated = await deps.members.findByPlanAndMember(planId, memberId);
  if (!updated) throw AppError.notFound('成员不存在');
  return toView(updated, null, role === 'owner');
}

function confirmMemberDeparture(
  target: MemberRow,
  balance: MemberBalance | null,
  confirm: boolean,
  action: '移除' | '退出',
) {
  const identity = { member_id: target.member_id, display_name: target.display_name };
  const beforeSnapshot = { role: target.role, display_name: target.display_name };
  if (balance && (!balance.complete || !balance.balanced)) {
    const status = {
      balanced: balance.balanced,
      complete: balance.complete,
      reason: !balance.complete ? 'settlement_incomplete' : 'settlement_unbalanced',
    };
    const issue = !balance.complete ? '存在隔离账单，结算数据不完整' : '账单金额未对平';
    if (!confirm) {
      throw new AppError(
        409, 'MEMBER_UNSETTLED_BALANCE', { ...identity, ...status },
        `${issue}，无法确认余额；${action}后账目仍保留，请二次确认`,
      );
    }
    return {
      beforeSnapshot: { ...beforeSnapshot, settlement: status },
      reason: `${issue}，无法确认余额，已二次确认${action}`,
      auditAfter: { untrusted_settlement_confirmed: true },
    };
  }
  if (balance && balance.net !== 0) {
    const { net, to_pay, to_receive } = balance;
    if (!confirm) {
      const amountText = to_pay > 0 ? `应付 ${formatCents(to_pay)}` : `应收 ${formatCents(to_receive)}`;
      const subject = action === '退出' ? '你' : `成员「${target.display_name}」`;
      throw new AppError(
        409, 'MEMBER_UNSETTLED_BALANCE', { ...identity, net, to_pay, to_receive },
        `${subject}尚有未结清余额（${amountText}），${action}后账目仍保留，请二次确认`,
      );
    }
    return {
      beforeSnapshot: { ...beforeSnapshot, balance: { net, to_pay, to_receive } },
      reason: `成员尚有未结清余额，已二次确认${action}`,
      auditAfter: { unsettled_balance_confirmed: true },
    };
  }
  return { beforeSnapshot, reason: null, auditAfter: {} };
}

/**
 * 移除成员。
 *
 * 目标成员有未结清余额或结算不可信时必须带 `confirm`（`?confirm=true`）二次确认；
 * 未确认直接抛 409 `MEMBER_UNSETTLED_BALANCE`，不改变成员状态。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param role 当前角色。
 * @param memberId 目标成员 id。
 * @param actor 审计上下文。
 * @param confirm 是否已确认在当前账务状态下仍要移除。
 */
export async function removeMember(
  deps: MemberServiceDeps,
  planId: string,
  role: PlanRole,
  memberId: string,
  actor: MemberActor,
  confirm = false,
): Promise<void> {
  if (!hasCapability(role, 'member:manage')) {
    throw AppError.forbidden({ capability: 'member:manage', actual_role: role }, '当前角色不可移除成员');
  }
  const target = await deps.members.findByPlanAndMember(planId, memberId);
  if (!target) return; // 幂等
  if (target.role === 'owner') {
    throw AppError.forbidden({ reason: 'cannot_remove_owner' }, 'owner 不可被移除');
  }
  if (!isRoleHigherThan(role, target.role)) {
    throw AppError.forbidden({ reason: 'role_not_higher' }, '不能移除角色不低于自己的成员');
  }

  const activeTarget = target.status === 'active';
  const balance = activeTarget ? await getMemberBalance(deps, planId, memberId) : null;
  const { beforeSnapshot, reason, auditAfter } = confirmMemberDeparture(target, balance, confirm, '移除');

  // 被移除成员在该计划下的私有草稿随移除转为撤回墓碑，仅该成员的设备可拉取到。
  const removedAccount = await deps.db.query<{ user_id: string | null }>(
    'SELECT user_id FROM plan_member_accounts WHERE plan_id = ? AND member_id = ?',
    [planId, memberId],
  );
  const removedUserId = removedAccount.rows[0]?.user_id ?? null;

  if (await isBoundPlan(deps, planId)) {
    await executeBoundCommand(
      { db: deps.db, logger: deps.logger },
      {
        planId,
        opType: 'member.remove',
        actor: {
          userId: actor.userId,
          actorMemberId: actor.actorMemberId ?? '',
          platformRole: actor.platformRole,
          ip: actor.ip,
          userAgent: actor.userAgent,
          requestId: actor.requestId,
          memberRole: role,
        },
        baseline: { skip: true },
      },
      async (ctx) => {
        const fresh = await deps.members.findByPlanAndMember(ctx.planId, memberId);
        if (!fresh) {
          return { replay: true, result: { member_id: memberId } };
        }
        if (fresh.role === 'owner') {
          throw AppError.forbidden({ reason: 'cannot_remove_owner' }, 'owner 不可被移除');
        }
        if (!isRoleHigherThan(ctx.memberRole, fresh.role)) {
          throw AppError.forbidden({ reason: 'role_not_higher' }, '不能移除角色不低于自己的成员');
        }
        await writeAudit(ctx.tx, {
          actorUserId: actor.userId,
          actorRole: actor.platformRole,
          action: 'plan.member.remove',
          targetType: 'member',
          targetId: memberId,
          result: 'success',
          beforeSnapshot,
          afterSnapshot: { status: 'left', ...auditAfter },
          reason,
          ip: actor.ip,
          userAgent: actor.userAgent,
          requestId: actor.requestId,
        });
        return {
          writes: [
            { register: `member/${escapePathSegment(memberId)}/lifecycle`, value: { status: 'left' } },
          ],
          result: { member_id: memberId },
          auditBefore: beforeSnapshot,
          auditAfter: { status: 'left', ...auditAfter },
          accountLinks: { [memberId]: null },
        };
      },
    );
    if (removedUserId) {
      await revokePrivateDrafts(deps.db, {
        planId,
        userId: removedUserId,
        reason: 'member_removed',
        at: nowIso(),
      });
    }
    await refreshPublicRoster(deps, planId);
    return;
  }

  await deps.db.transaction(async (tx) => {
    await deps.members.markLeft(planId, memberId);
    await deps.members.unlinkAccount(planId, memberId);
    if (removedUserId) {
      await revokePrivateDrafts(tx, {
        planId,
        userId: removedUserId,
        reason: 'member_removed',
        at: nowIso(),
      });
    }
    await tx.exec('UPDATE plans SET revision = revision + 1, updated_at = ? WHERE id = ?', [nowIso(), planId]);
    await writeAudit(tx, {
      actorUserId: actor.userId,
      actorRole: actor.platformRole,
      action: 'plan.member.remove',
      targetType: 'member',
      targetId: memberId,
      result: 'success',
      beforeSnapshot,
      afterSnapshot: { status: 'left', ...auditAfter },
      reason,
      ip: actor.ip,
      userAgent: actor.userAgent,
      requestId: actor.requestId,
    });
  });

  await refreshPublicRoster(deps, planId);
}

/**
 * 账号成员主动退出计划。
 *
 * - owner 需先转移所有权，不能直接退出；
 * - 有未结清余额或结算不可信时必须带 `confirm`（否则 409 `MEMBER_UNSETTLED_BALANCE`）；
 * - 退出后成员状态置为 left 并解除账号链接，已绑定计划经 `member.leave` 命令物化。
 */
export async function leavePlan(
  deps: MemberServiceDeps,
  planId: string,
  actor: MemberActor,
  confirm = false,
): Promise<void> {
  const target = await deps.members.findByPlanAndUser(planId, actor.userId);
  if (!target) {
    throw AppError.forbidden({ reason: 'not_a_member', plan_id: planId }, '你不是该计划的有效成员');
  }
  if (target.role === 'owner') {
    throw AppError.conflict(
      { reason: 'owner_must_transfer', plan_id: planId },
      '所有者不能直接退出计划，请先转移所有权',
    );
  }

  const balance = await getMemberBalance(deps, planId, target.member_id);
  const { beforeSnapshot, reason, auditAfter } = confirmMemberDeparture(target, balance, confirm, '退出');

  if (await isBoundPlan(deps, planId)) {
    await executeBoundCommand(
      { db: deps.db, logger: deps.logger },
      {
        planId,
        opType: 'member.leave',
        actor: {
          userId: actor.userId,
          actorMemberId: target.member_id,
          platformRole: actor.platformRole,
          ip: actor.ip,
          userAgent: actor.userAgent,
          requestId: actor.requestId,
          memberRole: target.role,
        },
        baseline: { skip: true },
      },
      async (ctx) => {
        const fresh = await deps.members.findByPlanAndMember(ctx.planId, target.member_id);
        if (!fresh || fresh.status !== 'active') {
          return { replay: true, result: { member_id: target.member_id, status: 'left' } };
        }
        await writeAudit(ctx.tx, {
          actorUserId: actor.userId,
          actorRole: actor.platformRole,
          action: 'plan.member.leave',
          targetType: 'member',
          targetId: target.member_id,
          result: 'success',
          beforeSnapshot,
          afterSnapshot: { status: 'left', account_linked: false, ...auditAfter },
          reason,
          ip: actor.ip,
          userAgent: actor.userAgent,
          requestId: actor.requestId,
        });
        return {
          writes: [
            {
              register: `member/${escapePathSegment(target.member_id)}/lifecycle`,
              value: { status: 'left' },
            },
          ],
          result: { member_id: target.member_id, status: 'left' },
          auditBefore: beforeSnapshot,
          auditAfter: { status: 'left', ...auditAfter },
          accountLinks: { [target.member_id]: null },
        };
      },
    );
    await revokePrivateDrafts(deps.db, {
      planId,
      userId: actor.userId,
      reason: 'member_left',
      at: nowIso(),
    });
    await refreshPublicRoster(deps, planId);
    return;
  }

  await deps.db.transaction(async (tx) => {
    await deps.members.markLeft(planId, target.member_id);
    await deps.members.unlinkAccount(planId, target.member_id);
    await revokePrivateDrafts(tx, {
      planId,
      userId: actor.userId,
      reason: 'member_left',
      at: nowIso(),
    });
    await tx.exec('UPDATE plans SET revision = revision + 1, updated_at = ? WHERE id = ?', [nowIso(), planId]);
    await writeAudit(tx, {
      actorUserId: actor.userId,
      actorRole: actor.platformRole,
      action: 'plan.member.leave',
      targetType: 'member',
      targetId: target.member_id,
      result: 'success',
      beforeSnapshot,
      afterSnapshot: { status: 'left', account_linked: false, ...auditAfter },
      reason,
      ip: actor.ip,
      userAgent: actor.userAgent,
      requestId: actor.requestId,
    });
  });

  await refreshPublicRoster(deps, planId);
}

/**
 * 解绑成员的账号链接：保留成员档案、角色与账目引用，转为匿名成员。
 *
 * 仅 owner/admin 可操作，owner 成员不可解绑（需先转移所有权）。
 * 已绑定计划经 `member.unlink` 命令物化并解除 `plan_member_accounts` 链接。
 */
export async function unlinkAccountMember(
  deps: MemberServiceDeps,
  planId: string,
  role: PlanRole,
  memberId: string,
  actor: MemberActor,
): Promise<MemberView> {
  if (!hasCapability(role, 'member:manage')) {
    throw AppError.forbidden({ capability: 'member:manage', actual_role: role }, '当前角色不可管理成员');
  }
  const target = await deps.members.findByPlanAndMember(planId, memberId);
  if (!target) throw AppError.notFound('成员不存在');
  if (target.role === 'owner') {
    throw AppError.forbidden({ reason: 'cannot_unlink_owner' }, '所有者成员不能解绑账号，请先转移所有权');
  }
  if (!isRoleHigherThan(role, target.role)) {
    throw AppError.forbidden({ reason: 'role_not_higher' }, '不能解绑角色不低于自己的成员');
  }
  if (target.user_id === null) {
    return toView(target, actor.actorMemberId ?? null, role === 'owner');
  }

  const beforeSnapshot = { role: target.role, account_linked: true };
  if (await isBoundPlan(deps, planId)) {
    await executeBoundCommand(
      { db: deps.db, logger: deps.logger },
      {
        planId,
        opType: 'member.unlink',
        actor: {
          userId: actor.userId,
          actorMemberId: actor.actorMemberId ?? '',
          platformRole: actor.platformRole,
          ip: actor.ip,
          userAgent: actor.userAgent,
          requestId: actor.requestId,
          memberRole: role,
        },
        baseline: { skip: true },
      },
      async (ctx) => {
        const fresh = await deps.members.findByPlanAndMember(ctx.planId, memberId);
        if (!fresh) throw AppError.notFound('成员不存在');
        if (fresh.role === 'owner') {
          throw AppError.forbidden({ reason: 'cannot_unlink_owner' }, '所有者成员不能解绑账号，请先转移所有权');
        }
        if (fresh.user_id === null) {
          return { replay: true, result: { member_id: memberId, linked: false } };
        }
        await writeAudit(ctx.tx, {
          actorUserId: actor.userId,
          actorRole: actor.platformRole,
          action: 'plan.member.unlink',
          targetType: 'member',
          targetId: memberId,
          result: 'success',
          beforeSnapshot,
          afterSnapshot: { member_id: memberId, account_linked: false },
          reason: null,
          ip: actor.ip,
          userAgent: actor.userAgent,
          requestId: actor.requestId,
        });
        const prefix = `member/${escapePathSegment(memberId)}`;
        const projectedProfile = ctx.projection.registers[`${prefix}/profile`];
        const profile =
          projectedProfile?.status === 'resolved'
            ? projectedProfile.value
            : { displayName: fresh.display_name, seq: fresh.seq };
        return {
          writes: [{ register: `${prefix}/profile`, value: profile }],
          result: { member_id: memberId, linked: false },
          auditBefore: beforeSnapshot,
          auditAfter: { member_id: memberId, account_linked: false },
          accountLinks: { [memberId]: null },
        };
      },
    );

    const updated = await deps.members.findByPlanAndMember(planId, memberId);
    if (!updated) throw AppError.notFound('成员不存在');
    return toView(updated, actor.actorMemberId ?? null, role === 'owner');
  }

  await deps.db.transaction(async (tx) => {
    await deps.members.unlinkAccount(planId, memberId);
    await tx.exec('UPDATE plans SET revision = revision + 1, updated_at = ? WHERE id = ?', [nowIso(), planId]);
    await writeAudit(tx, {
      actorUserId: actor.userId,
      actorRole: actor.platformRole,
      action: 'plan.member.unlink',
      targetType: 'member',
      targetId: memberId,
      result: 'success',
      beforeSnapshot,
      afterSnapshot: { member_id: memberId, account_linked: false },
      reason: null,
      ip: actor.ip,
      userAgent: actor.userAgent,
      requestId: actor.requestId,
    });
  });

  await refreshPublicRoster(deps, planId);
  const updated = await deps.members.findByPlanAndMember(planId, memberId);
  if (!updated) throw AppError.notFound('成员不存在');
  return toView(updated, actor.actorMemberId ?? null, role === 'owner');
}
