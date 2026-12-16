/** 权限 hook Web 兼容包装：实现位于 `@tripatlas/ui/online`。 */
import {
  useOptionalOnlineServices,
  usePermissionsWithSession,
  useSuperAdmin,
  resolveRole,
  type Permissions,
} from '@tripatlas/ui/online';
import { useSession } from './useSession';
import { webOnlineServices } from '../services/onlineServices';

export { useSuperAdmin, resolveRole };
export type { Permissions };

/** 计划级权限 hook（优先使用上下文服务，否则使用 Web 适配器）。 */
export function usePermissions(planId: string | null, ownerUserId?: string): Permissions {
  const context = useOptionalOnlineServices();
  const { session, isSuperAdmin } = useSession();
  return usePermissionsWithSession(
    planId,
    ownerUserId,
    session?.user.id ?? '',
    isSuperAdmin,
    context ?? webOnlineServices,
  );
}
