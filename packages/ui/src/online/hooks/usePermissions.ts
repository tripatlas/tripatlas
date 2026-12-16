/**
 * 权限 hook（计划级 15 条能力 + 平台级超管）。
 * ---------------------------------------------------------------
 * 只做前端体验层判定（隐藏按钮 / 禁用操作）；每个 API 仍由服务端强制。
 * 平台级超管与计划级能力完全正交：超管在计划内没有角色时没有任何计划级能力。
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Expense, Member, MemberRole } from '@tripatlas/shared/types';
import {
  capabilitiesForRole,
  roleHasCapability,
  type CapabilityId,
} from '../lib/capabilities.js';
import { useSession } from '../session.js';
import { useOptionalOnlineServices, type OnlineServices } from '../services.js';

/** 权限上下文值。 */
export interface Permissions {
  role: MemberRole | null;
  isMember: boolean;
  isOwner: boolean;
  isAdmin: boolean;
  isParticipant: boolean;
  isSuperAdmin: boolean;
  capabilities: CapabilityId[];
  can: (id: CapabilityId) => boolean;
  canEditExpense: (expense: Expense) => boolean;
  canDeleteExpense: (expense: Expense) => boolean;
  members: Member[];
  myMemberId?: string;
  userId: string;
  loading: boolean;
  error: Error | null;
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
 * @param servicesOverride 宿主兼容包装可显式传入服务
 */
export function usePermissions(
  planId: string | null,
  ownerUserId?: string,
  servicesOverride?: OnlineServices,
): Permissions {
  const contextServices = useOptionalServicesForHook(servicesOverride);
  const services = servicesOverride ?? contextServices;
  if (!services) throw new Error('在线页面缺少应用服务，请先挂载 <OnlineServicesProvider>');
  const { session, isSuperAdmin } = useSession();
  return usePermissionsCore(
    planId,
    ownerUserId,
    session?.user.id ?? '',
    isSuperAdmin,
    services,
  );
}

/** 以显式会话与服务计算权限（宿主兼容包装用，避免绕过宿主会话桩）。 */
export function usePermissionsWithSession(
  planId: string | null,
  ownerUserId: string | undefined,
  currentUserId: string,
  isSuperAdmin: boolean,
  services: OnlineServices,
): Permissions {
  return usePermissionsCore(planId, ownerUserId, currentUserId, isSuperAdmin, services);
}

function usePermissionsCore(
  planId: string | null,
  ownerUserId: string | undefined,
  currentUserId: string,
  isSuperAdmin: boolean,
  services: OnlineServices,
): Permissions {
  const [members, setMembers] = useState<Member[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const refresh = useCallback(async (): Promise<void> => {
    if (!planId) {
      setMembers([]);
      setError(null);
      return;
    }
    setLoading(true);
    try {
      setMembers(await services.members.listMembers(planId));
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause : new Error(String(cause)));
    } finally {
      setLoading(false);
    }
  }, [planId, services]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const role = useMemo(
    () => resolveRole(members, ownerUserId, currentUserId),
    [members, ownerUserId, currentUserId],
  );

  const capabilities = useMemo(() => capabilitiesForRole(role), [role]);

  const can = useCallback((id: CapabilityId): boolean => roleHasCapability(role, id), [role]);

  const myMemberId = useMemo(() => {
    if (!currentUserId) return undefined;
    return members.find(
      (member) => member.user_id === currentUserId && member.status === 'active',
    )?.id;
  }, [members, currentUserId]);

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

/** 读取上下文中的可选服务；包装显式传入时不再要求上下文。 */
function useOptionalServicesForHook(override?: OnlineServices): OnlineServices | null {
  const context = useOptionalOnlineServices();
  return override ?? context;
}

/** 便捷 hook：当前会话是否为超管。 */
export function useSuperAdmin(): boolean {
  const { session } = useSession();
  return session?.user.platform_role === 'super_admin';
}
