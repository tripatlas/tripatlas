/**
 * 权限 hook（计划级 15 条能力 + 平台级超管）。
 * ---------------------------------------------------------------
 * 【职责边界】
 * - 本 hook 只做**前端体验层**的判定（隐藏按钮 / 禁用操作）；
 * **每一个 API 仍由服务端强制**（路由守卫只负责体验）。
 * - 平台级超管能力（平台管理入口）与计划级能力**完全正交**：
 * 超管在普通用户界面里看到的旅行页面与普通用户**完全一致**，
 * 不出现任何超管专属按钮。
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Expense, Member, MemberRole } from '@tripatlas/shared/types';
import {
  capabilitiesForRole,
  roleHasCapability,
  type CapabilityId,
} from '../lib/capabilities';
import { listMembers } from '../data/repository';
import { useSession } from './useSession';

/** 权限上下文值。 */
export interface Permissions {
  /** 当前用户在该计划内的角色（非成员为 null）。 */
  role: MemberRole | null;
  /** 是否是计划成员。 */
  isMember: boolean;
  /** 是否为拥有者。 */
  isOwner: boolean;
  /** 是否为管理。 */
  isAdmin: boolean;
  /** 是否为参与角色。 */
  isParticipant: boolean;
  /** 是否为平台级超级管理员（**与计划角色无关**）。 */
  isSuperAdmin: boolean;
  /** 已拥有的能力码列表。 */
  capabilities: CapabilityId[];
  /** 是否拥有某能力。 */
  can: (id: CapabilityId) => boolean;
  /** 是否可以编辑某笔账单（参与角色仅限自己付款的）。 */
  canEditExpense: (expense: Expense) => boolean;
  /** 是否可以删除某笔账单（参与角色仅限自己付款的）。 */
  canDeleteExpense: (expense: Expense) => boolean;
  /** 成员列表（用于团队 Tab）。 */
  members: Member[];
  /** 当前用户在该计划内的成员 id（非成员为 undefined）。 */
  myMemberId?: string;
  /** 当前会话的**平台用户 id**（空串 = 未登录/未就绪）。 */
  userId: string;
  /** 权限数据加载中。 */
  loading: boolean;
  /** 成员/权限读取错误（非 null 时页面应提示并允许重试，**不要**静默清空后让按钮消失）。 */
  error: Error | null;
  /** 重新拉取成员（权限变更的实时感知）。 */
  refresh: () => Promise<void>;
}

/**
 * 解析当前用户在某计划内的角色。
 *
 * @param members 成员列表
 * @param ownerUserId 计划拥有者的平台用户 id
 * @param currentUserId 当前登录用户 id
 * @returns 角色（非成员为 null）
 */
export function resolveRole(
  members: readonly Member[],
  ownerUserId: string | undefined,
  currentUserId: string,
): MemberRole | null {
  if (!currentUserId) return null;
  const mine = members.find(
    (member) => member.user_id === currentUserId && member.status === 'active',
  );
  if (mine) return mine.role;
  if (ownerUserId && ownerUserId === currentUserId) return 'owner';
  return null;
}

/**
 * 计划级权限 hook。
 *
 * @param planId 计划 id（null 表示不加载）
 * @param ownerUserId 计划拥有者的平台用户 id（用于兜底判定 owner）
 */
export function usePermissions(planId: string | null, ownerUserId?: string): Permissions {
  const { session, isSuperAdmin } = useSession();
  const [members, setMembers] = useState<Member[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  /** 当前登录用户的平台 id（与计划内角色无关，仅用于「是不是我」的判定）。 */
  const currentUserId = session?.user.id ?? '';

  /**
   * 拉取成员列表。
   *
   * 【失败不静默】读取失败时置 `error`（页面显示可重试的警告），
   * 而不是把成员清空 —— 清空会让所有按钮凭空消失，用户以为「权限没了」。
   */
  const refresh = useCallback(async (): Promise<void> => {
    if (!planId) {
      setMembers([]);
      setError(null);
      return;
    }
    setLoading(true);
    try {
      setMembers(await listMembers(planId));
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause : new Error(String(cause)));
    } finally {
      setLoading(false);
    }
  }, [planId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const role = useMemo(
    () => resolveRole(members, ownerUserId, currentUserId),
    [members, ownerUserId, currentUserId],
  );

  const capabilities = useMemo(() => capabilitiesForRole(role), [role]);

  const can = useCallback((id: CapabilityId): boolean => roleHasCapability(role, id), [role]);

  /** 我在这个计划里的成员 id（**注意与平台用户 id 是两套不同的 id 空间**）。 */
  const myMemberId = useMemo(() => {
    if (!currentUserId) return undefined;
    return members.find(
      (member) => member.user_id === currentUserId && member.status === 'active',
    )?.id;
  }, [members, currentUserId]);

  /**
   * 参与角色只能改**自己付款**的账单。
   *
   * 【关键】`expense.payer_id` 存的是**成员 id**，而不是平台用户 id ——
   * 两者是不同的 id 空间，拿平台用户 id 去比会永远判不相等，
   * 导致参与角色既改不了也删不了自己付的账单。
   */
  const ownsExpense = useCallback(
    (expense: Expense): boolean => {
      if (role === 'owner' || role === 'admin') return true;
      if (role === 'participant') {
        return Boolean(myMemberId) && expense.payer_id === myMemberId;
      }
      return false;
    },
    [role, myMemberId],
  );

  const canEditExpense = useCallback(
    (expense: Expense): boolean => can('expense:update') && ownsExpense(expense),
    [can, ownsExpense],
  );

  const canDeleteExpense = useCallback(
    (expense: Expense): boolean => can('expense:delete') && ownsExpense(expense),
    [can, ownsExpense],
  );

  return {
    role,
    isMember: role !== null,
    isOwner: role === 'owner',
    isAdmin: role === 'admin',
    isParticipant: role === 'participant',
    isSuperAdmin,
    capabilities,
    can,
    canEditExpense,
    canDeleteExpense,
    members,
    ...(myMemberId ? { myMemberId } : {}),
    userId: currentUserId,
    loading,
    error,
    refresh,
  };
}

/** 便捷 hook：当前会话是否为超管。 */
export function useSuperAdmin(): boolean {
  const { session } = useSession();
  return session?.user.platform_role === 'super_admin';
}
