/**
 * 计划工作区四个分区的展示组件。
 * 数据、权限、行程外壳与操作均由父布局提供（直接传 context，或经路由 Outlet context 读取）；
 * 布局按「首次访问才挂载、之后隐藏保活」渲染这些分区，切回分区时通过 active 触发数据重新校验。
 */
import { useOutletContext } from 'react-router-dom';
import type { PlanWorkspaceContext } from '../lib/workspaceContext.js';
import { ItineraryTab } from './ItineraryTab.js';
import { ExpenseTab } from './ExpenseTab.js';
import { TeamTab } from './TeamTab.js';
import { DraftsTab } from './DraftsTab.js';

/** 分区公共属性：工作区上下文（省略时取路由 Outlet context）+ 当前是否可见。 */
export interface WorkspaceSectionProps {
  context?: PlanWorkspaceContext;
  active?: boolean;
}

function useWorkspaceContext(context?: PlanWorkspaceContext): PlanWorkspaceContext {
  const outlet = useOutletContext<PlanWorkspaceContext>();
  return context ?? outlet;
}

export function ItinerarySection({ context, active = true }: WorkspaceSectionProps): JSX.Element {
  const ctx = useWorkspaceContext(context);
  return (
    <ItineraryTab
      planId={ctx.planId}
      plan={ctx.plan}
      permissions={ctx.permissions}
      shell={ctx.shell}
      registerLeaveGuard={ctx.registerLeaveGuard}
      openArchives={ctx.openArchives}
      active={active}
    />
  );
}

export function ExpensesSection({ context, active = true }: WorkspaceSectionProps): JSX.Element {
  const ctx = useWorkspaceContext(context);
  return <ExpenseTab planId={ctx.planId} plan={ctx.plan} permissions={ctx.permissions} active={active} />;
}

export function TeamSection({ context, active = true }: WorkspaceSectionProps): JSX.Element {
  const ctx = useWorkspaceContext(context);
  return (
    <TeamTab
      planId={ctx.planId}
      permissions={ctx.permissions}
      syncBound={ctx.plan.sync_bound === true}
      active={active}
    />
  );
}

export function DraftsSection({ context, active = true }: WorkspaceSectionProps): JSX.Element {
  const ctx = useWorkspaceContext(context);
  return (
    <DraftsTab
      planId={ctx.planId}
      onPendingCountChange={ctx.reloadPendingDrafts}
      active={active}
    />
  );
}
