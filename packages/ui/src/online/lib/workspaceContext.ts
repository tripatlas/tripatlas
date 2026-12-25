import type { Plan } from '../types/domain.js';
import type { Permissions } from '../hooks/usePermissions.js';
import type { TripShell } from '../hooks/useTripShell.js';

export type WorkspaceTab = 'itinerary' | 'expenses' | 'team' | 'drafts';

/** 工作区当前分区向上登记的离开保护能力（行程编辑等）。 */
export interface WorkspaceLeaveGuard {
  hasUnsaved: () => boolean;
  hasConflict: () => boolean;
  flush: () => Promise<boolean>;
  keepLocal?: () => Promise<void>;
  useRemote?: () => void;
}

/** 计划工作区持久布局通过 Outlet context 共享给四个分区。 */
export interface PlanWorkspaceContext {
  planId: string;
  plan: Plan;
  permissions: Permissions;
  shell: TripShell;
  tab: WorkspaceTab;
  registerLeaveGuard: (guard: WorkspaceLeaveGuard | null) => void;
  openArchives: (showAuto?: boolean) => void;
  reloadPendingDrafts: () => void;
}
