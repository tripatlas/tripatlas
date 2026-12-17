/**
 * 深层页面（导入、草稿确认、草稿评审）的来源栈与返回行为。
 * ---------------------------------------------------------------
 * - 进入深层页面时把当前路径压入 `location.state.origin`；
 * - 返回只弹出最近一层，不依赖浏览器历史，刷新 / 直接打开时使用兜底路径；
 * - 不改变 URL 结构，只通过路由 state 传递。
 */

/** 路由 state 中携带的来源路径栈。 */
export interface OriginState {
  origin?: string[];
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

/** 解析「返回」目标：有来源栈则弹出一层，否则回到兜底路径。 */
export function resolveBackTarget(
  location: OriginLocation,
  fallback: string,
): { to: string; state: { origin: string[] } } {
  const stack = originStackOf(location.state);
  if (stack.length === 0) return { to: fallback, state: { origin: [] } };
  const last = stack[stack.length - 1] ?? fallback;
  return {
    to: last,
    state: { origin: stack.slice(0, -1) },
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
