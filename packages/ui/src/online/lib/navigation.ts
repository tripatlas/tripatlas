/**
 * 深层页面（导入、草稿确认、草稿评审、同步冲突）的来源栈与返回行为。
 * ---------------------------------------------------------------
 * - 进入深层页面时把当前路径压入 `location.state.origin`；
 * - 带来源栈返回时直接回退一条历史（不再压入新条目），避免两个页面的返回按钮互相跳转；
 * - 直接打开 / 刷新没有来源栈时回到兜底路径；
 * - 不改变 URL 结构，只通过路由 state 传递。
 */
import type { NavigateFunction } from 'react-router-dom';

/** 路由 state 中携带的来源路径栈。 */
export interface OriginState {
  origin?: string[];
  /** 从存档预览返回时请求来源页重新打开存档面板。 */
  reopenArchives?: boolean;
  /** 重新打开存档面板时恢复「自动存档」分组的展开状态。 */
  archivesShowAuto?: boolean;
}

/** 返回目标的可选附加标记（随路由 state 交给来源页消费）。 */
export interface BackTargetOptions {
  reopenArchives?: boolean;
  archivesShowAuto?: boolean;
}

/**
 * 去掉路由 state 中的一个一次性标记；其余字段（如 origin 来源栈）原样保留。
 * 全部清空时返回 `null`，便于 `navigate(..., { replace: true, state })` 清理。
 */
export function omitRouteStateKey(state: unknown, key: string): Record<string, unknown> | null {
  if (!state || typeof state !== 'object') return null;
  const rest: Record<string, unknown> = { ...(state as Record<string, unknown>) };
  delete rest[key];
  return Object.keys(rest).length > 0 ? rest : null;
}

/** 任意 location 形状（只关心路径、查询串与 state）。 */
export interface OriginLocation {
  pathname: string;
  search?: string;
  state?: unknown;
}

/** 读取 state 里的来源栈（无效值按空栈处理）。 */
export function originStackOf(state: unknown): string[] {
  if (!state || typeof state !== 'object') return [];
  const origin = (state as OriginState).origin;
  if (!Array.isArray(origin)) return [];
  return origin.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

/** 进入下一层前，把当前路径压入来源栈。 */
export function buildOriginState(location: OriginLocation): { origin: string[] } {
  const here = `${location.pathname}${location.search ?? ''}`;
  const stack = originStackOf(location.state);
  return { origin: [...stack, here] };
}

/**
 * 按来源返回上一层：带 origin 栈时直接回退一条历史（不入栈），
 * 避免两个页面的返回按钮互相压栈导致反复跳转；直接打开 / 刷新时回到兜底路径。
 */
export function navigateBack(
  location: OriginLocation,
  navigate: NavigateFunction,
  fallback: string,
): void {
  if (originStackOf(location.state).length > 0) {
    void navigate(-1);
    return;
  }
  void navigate(fallback);
}

/** 解析「返回」目标：有来源栈则弹出一层，否则回到兜底路径（供需要显式目标路径的场景使用）。 */
export function resolveBackTarget(
  location: OriginLocation,
  fallback: string,
  options: BackTargetOptions = {},
): { to: string; state: OriginState } {
  const stack = originStackOf(location.state);
  const extra: OriginState = {
    ...(options.reopenArchives ? { reopenArchives: true } : {}),
    ...(options.archivesShowAuto ? { archivesShowAuto: true } : {}),
  };
  if (stack.length === 0) return { to: fallback, state: { origin: [], ...extra } };
  const last = stack[stack.length - 1] ?? fallback;
  return {
    to: last,
    state: { origin: stack.slice(0, -1), ...extra },
  };
}

/**
 * 滚动某个滚动容器内的元素到顶部（用于草稿页「改动 / 完整行程」Tab 切换）。
 * 只滚动一次，不参与按天定位的滚动，避免双跳。
 */
export function scrollElementToTop(
  container: HTMLElement | null,
  target: HTMLElement | null,
  offset = 8,
): void {
  if (!container || !target) return;
  const top =
    target.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop - offset;
  if (typeof container.scrollTo === 'function') {
    container.scrollTo({ top: Math.max(0, top), behavior: 'auto' });
  } else {
    container.scrollTop = Math.max(0, top);
  }
}
