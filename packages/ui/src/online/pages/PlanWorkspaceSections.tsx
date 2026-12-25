/**
 * 计划工作区四个分区的路由组件。
 * 数据、权限、行程外壳与操作均由父布局经 Outlet context 提供，切分区只替换本层内容。
 */
import { useOutletContext } from 'react-router-dom';
import type { PlanWorkspaceContext } from '../lib/workspaceContext.js';
import { ItineraryTab } from './ItineraryTab.js';
import { ExpenseTab } from './ExpenseTab.js';
import { TeamTab } from './TeamTab.js';
import { DraftsTab } from './DraftsTab.js';

function useWorkspaceContext(): PlanWorkspaceContext {
  return useOutletContext<PlanWorkspaceContext>();
}

export function ItinerarySection(): JSX.Element {
  const ctx = useWorkspaceContext();
  return (
    <ItineraryTab
      planId={ctx.planId}
      plan={ctx.plan}
      permissions={ctx.permissions}
      shell={ctx.shell}
      registerLeaveGuard={ctx.registerLeaveGuard}
      openArchives={ctx.openArchives}
    />
  );
}

export function ExpensesSection(): JSX.Element {
  const ctx = useWorkspaceContext();
  return <ExpenseTab planId={ctx.planId} plan={ctx.plan} permissions={ctx.permissions} />;
}

export function TeamSection(): JSX.Element {
  const ctx = useWorkspaceContext();
  return (
    <TeamTab
      planId={ctx.planId}
      permissions={ctx.permissions}
      syncBound={ctx.plan.sync_bound === true}
    />
  );
}

export function DraftsSection(): JSX.Element {
  const ctx = useWorkspaceContext();
  return <DraftsTab planId={ctx.planId} onPendingCountChange={ctx.reloadPendingDrafts} />;
}
