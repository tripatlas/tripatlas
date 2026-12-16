/** 就地编辑 hook Web 兼容包装：实现位于 `@tripatlas/ui/online`。 */
import {
  useOptionalOnlineServices,
  useItineraryEditing as useSharedItineraryEditing,
} from '@tripatlas/ui/online';
import type { ItineraryEditing, UseItineraryEditingOptions } from '@tripatlas/ui/online';
import { webOnlineServices } from '../services/onlineServices';

export {
  DEFAULT_MERGE_WINDOW_MS,
  EDIT_SAVE_ERROR,
  EDIT_SAVE_NOTE,
  EDIT_UNDO_ERROR,
} from '@tripatlas/ui/online';
export type { EditTimers } from '@tripatlas/ui/online';

/** 行程就地编辑缓冲 hook（优先使用上下文服务，否则使用 Web 适配器）。 */
export function useItineraryEditing(options: UseItineraryEditingOptions): ItineraryEditing {
  const context = useOptionalOnlineServices();
  return useSharedItineraryEditing(options, context ?? webOnlineServices);
}
