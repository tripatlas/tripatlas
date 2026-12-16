/** 行程外壳 hook Web 兼容包装：实现位于 `@tripatlas/ui/online`。 */
import {
  useOptionalOnlineServices,
  useTripShell as useSharedTripShell,
  type TripShell,
  type TripShellState,
} from '@tripatlas/ui/online';
import { webOnlineServices } from '../services/onlineServices';

export type { TripShell, TripShellState };

/** 行程外壳 hook（优先使用上下文服务，否则使用 Web 适配器）。 */
export function useTripShell(
  planId: string | null,
  requestedVersionId?: string | null,
): TripShell {
  const context = useOptionalOnlineServices();
  return useSharedTripShell(planId, requestedVersionId, context ?? webOnlineServices);
}
