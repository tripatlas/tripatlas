/**
 * 权限 hook（计划级能力 + 平台级超管）。
 * ---------------------------------------------------------------
 * - 只做前端体验层判定（隐藏按钮 / 禁用操作）；每个 API 仍由服务端强制；
 * - `ready` 按 `(planId, currentUserId)` 请求代次键控：首帧 false，切换计划/身份立即失效旧成员，
 *   晚到响应按代次丢弃；
 * - 403/401/FORBIDDEN 通过共享 `classifyPlanAccessError` 映射为 `forbidden`，不把旧成员或
 *   owner 兜底当成正常成员；平台超管与计划级角色完全正交。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Expense, Member, MemberRole } from '@tripatlas/core/types';
import {
  capabilitiesForRole,
  roleHasCapability,
  type CapabilityId,
} from '../lib/capabilities.js';
import { classifyPlanAccessError } from '../lib/planAccess.js';
import { useSession } from '../session.js';
import { useContextAppServices, type OnlineServices } from '../services.js';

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
  /** 当前请求已完成且可用（首帧/切换 key/网络错误期间为 false）。 */
  ready: boolean;
  loading: boolean;
  error: Error | null;
  /** 403/401/FORBIDDEN：当前用户不是该计划有效成员或无权访问。 */
  forbidden: boolean;
  refresh: () => Promise<void>;
}

/**
 * 解析当前用户在某计划内的角色。
 * 当前用户存在任何成员行（含 inactive/left）时必须以该行状态为准：
 * 只有完全没有成员行时才允许按 ownerUserId 兜底为 owner。
 */
export function resolveRole(
  members: readonly Member[],
  ownerUserId: string | undefined,
  currentUserId: string,
): MemberRole | null {
  if (!currentUserId) return null;
  const mine = members.find((member) => member.user_id === currentUserId);
  if (mine) return mine.status === 'active' ? mine.role : null;
  if (ownerUserId && ownerUserId === currentUserId) return 'owner';
  return null;
}

/**
 * 计划级权限 hook。
 *
 * @param planId 计划 id（null 表示不加载）
 * @param ownerUserId 计划拥有者的平台用户 id（仅无成员行时兜底 owner）
 * @param servicesOverride 测试或独立宿主可显式传入服务
 * @param initialMembers 进入前已预取的成员列表：作为首帧权限依据，跳过首次刷新（后续 refresh 行为不变）
 */
export function usePermissions(
  planId: string | null,
  ownerUserId?: string,
  servicesOverride?: OnlineServices,
  initialMembers?: readonly Member[],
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
    initialMembers,
  );
}

/** 以显式会话与服务计算权限（供测试或独立宿主直接传入会话）。 */
export function usePermissionsWithSession(
  planId: string | null,
  ownerUserId: string | undefined,
  currentUserId: string,
  isSuperAdmin: boolean,
  services: OnlineServices,
  initialMembers?: readonly Member[],
): Permissions {
  return usePermissionsCore(
    planId,
    ownerUserId,
    currentUserId,
    isSuperAdmin,
    services,
    initialMembers,
  );
}

interface PermissionRequestState {
  key: string;
  members: Member[];
  loading: boolean;
  ready: boolean;
  error: Error | null;
  forbidden: boolean;
}

function requestKeyOf(planId: string | null, currentUserId: string): string {
  return `${planId ?? ''}::${currentUserId}`;
}

function initialRequestState(key: string, hasPlan: boolean): PermissionRequestState {
  return {
    key,
    members: [],
    loading: hasPlan,
    ready: !hasPlan,
    error: null,
    forbidden: false,
  };
}

function usePermissionsCore(
  planId: string | null,
  ownerUserId: string | undefined,
  currentUserId: string,
  isSuperAdmin: boolean,
  services: OnlineServices,
  initialMembers?: readonly Member[],
): Permissions {
  const key = requestKeyOf(planId, currentUserId);
  const seeded = initialMembers !== undefined && planId !== null;
  const [state, setState] = useState<PermissionRequestState>(() =>
    seeded
      ? {
          key,
          members: [...(initialMembers ?? [])],
          loading: false,
          ready: true,
          error: null,
          forbidden: false,
        }
      : initialRequestState(key, planId !== null),
  );
  const seededKeyRef = useRef<string | null>(seeded ? key : null);
  const generationRef = useRef(0);
  const activeKeyRef = useRef(key);
  activeKeyRef.current = key;

  const load = useCallback(
    async (background: boolean): Promise<void> => {
      const requestKey = requestKeyOf(planId, currentUserId);
      const generation = generationRef.current + 1;
      generationRef.current = generation;
      if (!planId) {
        setState(initialRequestState(requestKey, false));
        return;
      }
      if (!background) {
        setState((prev) =>
          prev.key === requestKey
            ? { ...prev, loading: true, error: null, forbidden: false, ready: false }
            : {
                key: requestKey,
                members: [],
                loading: true,
                ready: false,
                error: null,
                forbidden: false,
              },
        );
      }
      try {
        const members = await services.members.listMembers(planId);
        if (generation !== generationRef.current || activeKeyRef.current !== requestKey) return;
        setState({
          key: requestKey,
          members,
          loading: false,
          ready: true,
          error: null,
          forbidden: false,
        });
      } catch (cause) {
        if (generation !== generationRef.current || activeKeyRef.current !== requestKey) return;
        const error = cause instanceof Error ? cause : new Error(String(cause));
        const kind = classifyPlanAccessError(cause);
        if (kind === 'forbidden') {
          setState({
            key: requestKey,
            members: [],
            loading: false,
            ready: true,
            error,
            forbidden: true,
          });
        } else if (background) {
          // 后台刷新遇到网络/服务暂时不可用：保留已预取并展示中的成员与角色，等待下次刷新；
          // 不把预取首帧打回骨架态，也不把暂时的网络错误升级成整页错误。
        } else {
          setState({
            key: requestKey,
            members: [],
            loading: false,
            ready: false,
            error,
            forbidden: false,
          });
        }
      }
    },
    [planId, currentUserId, services],
  );

  const refresh = useCallback((): Promise<void> => load(false), [load]);

  useEffect(() => {
    if (seededKeyRef.current === key) {
      // 预取成员只作为首帧渲染依据；随后仍安排一次静默后台刷新，拿到最新角色/权限。
      void load(true);
      return;
    }
    seededKeyRef.current = null;
    void load(false);
  }, [key, load]);

  const effective =
    state.key === key ? state : initialRequestState(key, planId !== null);
  const members = effective.members;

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
    ready: effective.ready,
    loading: effective.loading,
    error: effective.error,
    forbidden: effective.forbidden,
    refresh,
  };
}

/** 读取上下文中的可选服务；包装显式传入时不再要求上下文。 */
function useOptionalServicesForHook(override?: OnlineServices): OnlineServices | null {
  const context = useContextAppServices();
  return override ?? context;
}

/** 便捷 hook：当前会话是否为超管。 */
export function useSuperAdmin(): boolean {
  const { session } = useSession();
  return session?.user.platform_role === 'super_admin';
}
