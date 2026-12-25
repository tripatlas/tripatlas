/**
 * 进入计划工作区的意图预取。
 * ---------------------------------------------------------------
 * 计划列表卡片被悬停、聚焦或触摸按下时提前拉取工作区布局 chunk；
 * 点击进入时壳可立即渲染，不再先闪一屏整页 loading。
 * 预取失败不阻断导航：真正进入时 lazy 会再次加载并走回退骨架。
 */
let workspaceChunk: Promise<unknown> | null = null;

export function prefetchPlanWorkspace(): void {
  if (workspaceChunk) return;
  workspaceChunk = import('../pages/PlanDetailPage.js').catch(() => {
    workspaceChunk = null;
  });
}
