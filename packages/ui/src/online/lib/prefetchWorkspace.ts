/**
 * 进入计划工作区的意图预取。
 * ---------------------------------------------------------------
 * 计划列表卡片进入视口（或悬停、聚焦、触摸按下）时：
 *  - 提前拉取工作区布局 chunk，点击进入时壳可立即渲染；
 *  - 提前拉取该计划的行程摘要 + 生效版本正文，供 `useTripShell` 首次加载一次性交接，
 *    进入后不再先闪整屏骨架。
 * 预取失败不阻断导航：真正进入时 lazy 与 hook 会各自按正常路径重新加载。
 * 这里只做「一次性的在途交接」，不保存已取回的数据，因此不会产生过期缓存。
 */
import type { OnlineServices } from '../services.js';

const PRELOAD_TTL_MS = 15_000;

let workspaceChunk: Promise<unknown> | null = null;

export function prefetchPlanWorkspace(): void {
  if (workspaceChunk) return;
  workspaceChunk = import('../pages/PlanDetailPage.js').catch(() => {
    workspaceChunk = null;
  });
}

interface PreloadedBundle {
  planId: string;
  services: OnlineServices;
  promise: Promise<unknown>;
  at: number;
}

let preloadedBundle: PreloadedBundle | null = null;

/** 预取计划的行程摘要 + 生效版本正文（同一计划在有效期内只发一次请求）。 */
export function prefetchPlanWorkspaceData(planId: string, services: OnlineServices): void {
  const now = Date.now();
  if (
    preloadedBundle &&
    preloadedBundle.planId === planId &&
    preloadedBundle.services === services &&
    now - preloadedBundle.at < PRELOAD_TTL_MS
  ) {
    return;
  }
  const promise = services.itinerary.getItineraryBundle(planId);
  const entry: PreloadedBundle = { planId, services, promise, at: now };
  preloadedBundle = entry;
  promise.catch(() => {
    if (preloadedBundle === entry) preloadedBundle = null;
  });
}

/**
 * 取走预取结果（一次性）：只有同一计划、同一 services 且未过期才交接；
 * 命中后立即清空，避免后续刷新误用旧请求。
 */
export function takePrefetchedPlanBundle<T>(
  planId: string,
  services: OnlineServices,
): Promise<T> | null {
  const entry = preloadedBundle;
  if (!entry || entry.planId !== planId || entry.services !== services) return null;
  preloadedBundle = null;
  if (Date.now() - entry.at > PRELOAD_TTL_MS) return null;
  return entry.promise as Promise<T>;
}
