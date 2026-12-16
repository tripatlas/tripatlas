/** 记一笔 hook Web 兼容包装：实现位于 `@tripatlas/ui/online`。 */
import {
  useOptionalOnlineServices,
  useLiveRecord as useSharedLiveRecord,
} from '@tripatlas/ui/online';
import type { LiveRecord, UseLiveRecordOptions } from '@tripatlas/ui/online';
import { webOnlineServices } from '../services/onlineServices';

export {
  EXPENSE_CATEGORIES,
  ZERO_SPEND,
  buildBillIndex,
  buildSpendIndex,
  liveBoardStorageKey,
  readLiveBoardState,
  writeLiveBoardState,
} from '@tripatlas/ui/online';
export type {
  LiveBillIndex,
  LiveBoardState,
  LiveRecordInput,
  LiveRecordResult,
  LiveSpendIndex,
  Spend,
} from '@tripatlas/ui/online';

/** 「记一笔」状态 hook（优先使用上下文服务，否则使用 Web 适配器）。 */
export function useLiveRecord(options: UseLiveRecordOptions): LiveRecord {
  const context = useOptionalOnlineServices();
  return useSharedLiveRecord(options, context ?? webOnlineServices);
}
