/**
 * 统一返回与历史写入模型。
 * ---------------------------------------------------------------
 * - 进入子页/任务页带单值 `returnTo` + `returnKey`（来源 location.key，缺省为路径）；
 * - 共享层用纯内存路由条目栈确认「紧邻上一条目就是来源」后才回退（navigate(-1)），
 *   否则 replace 到来源/兜底，避免产生相邻重复条目；
 * - 完成动作通过 `completeTo` 一次回退多层（宿主 go(-N)）或 replace，不留下旧条目；
 * - 所有导航写入都封装在这里，页面不直接拼 returnTo/returnKey，也不直接碰 window.history。
 */
import type { NavigateFunction } from 'react-router-dom';
import { getHostPort } from '../host.js';
import {
  consumeReturnIntentDeferred,
  deleteReturnIntent,
  findRouteEntryByPathPrefix,
  getCurrentRouteEntry,
  getPreviousRouteEntry,
  getRouteEntries,
  peekReturnIntent,
  setReturnIntent,
  type ReturnIntent,
  type ReopenAiTarget,
} from './planUiStore.js';
import { bypassNextNavigationOnce } from './navigationGuard.js';

/** 路由 state 中携带的旧来源路径栈（仅兼容旧调用；新代码使用 returnTo/returnKey）。 */
export interface OriginState {
  origin?: string[];
  reopenArchives?: boolean;
  archivesShowAuto?: boolean;
}

/** 返回目标的可选附加标记（随路由 state 交给来源页消费）。 */
export interface BackTargetOptions {
  reopenArchives?: boolean;
  archivesShowAuto?: boolean;
  reopenAi?: ReopenAiTarget;
  undoPlanId?: string;
}

/** 任意 location 形状（只关心路径、查询串、hash、state 与 key）。 */
export interface OriginLocation {
  pathname: string;
  search?: string;
  hash?: string;
  state?: unknown;
  key?: string;
}

export interface ReturnNavigationOptions {
  fallback: string;
  intent?: Omit<ReturnIntent, 'targetKey'>;
  /** 额外随导航写入的 route state（如 itineraryNotice）。 */
  extraState?: Record<string, unknown>;
}

export interface CompleteToOptions {
  intent?: Omit<ReturnIntent, 'targetKey'>;
  /** 额外写入的 route state（仅 replace 分支可携带）。 */
  extraState?: Record<string, unknown>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** 当前完整内部路径（pathname + search + hash）。 */
export function currentRoutePath(location: OriginLocation): string {
  return `${location.pathname}${location.search ?? ''}${location.hash ?? ''}`;
}

/** 当前条目的稳定 key（React Router 初始 'default' 退化为路径）。 */
export function locationEntryKey(location: OriginLocation): string {
  const key = typeof location.key === 'string' && location.key.length > 0 && location.key !== 'default'
    ? location.key
    : currentRoutePath(location);
  return key;
}

/** 校验可用的站内 returnTo（只接受以单斜杠开头的站内路径）。 */
export function sanitizeReturnTo(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.startsWith('/\\')) return null;
  return trimmed;
}

function readReturnTo(state: unknown): string | null {
  const record = asRecord(state);
  return record ? sanitizeReturnTo(record.returnTo) : null;
}

function readReturnKey(state: unknown): string | null {
  const record = asRecord(state);
  return record && typeof record.returnKey === 'string' && record.returnKey.length > 0
    ? record.returnKey
    : null;
}

function normalizePathForCompare(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, '') : path;
}

function pathOnly(path: string): string {
  return normalizePathForCompare(path.split(/[?#]/)[0] ?? path);
}

/** 把一次性意图字段转为 route state（不含 targetKey）。 */
export function intentToRouteState(
  intent: Partial<Omit<ReturnIntent, 'targetKey'>> | undefined,
  extraState?: Record<string, unknown>,
): Record<string, unknown> | null {
  const state: Record<string, unknown> = {};
  if (intent) {
    if (intent.reopenArchives) state['reopenArchives'] = true;
    if (intent.archivesShowAuto !== undefined) state['archivesShowAuto'] = intent.archivesShowAuto === true;
    if (intent.undoPlanId) state['undoPlanId'] = intent.undoPlanId;
    if (intent.reopenAi) state['reopenAi'] = intent.reopenAi;
  }
  if (extraState) Object.assign(state, extraState);
  return Object.keys(state).length > 0 ? state : null;
}

export function routeStateHasIntent(state: unknown): boolean {
  const record = asRecord(state);
  if (!record) return false;
  return Boolean(
    record['reopenArchives'] ||
      record['archivesShowAuto'] ||
      record['undoPlanId'] ||
      record['reopenAi'] ||
      record['itineraryNotice'],
  );
}

/** 读取当前路由 key 对应的一次性意图（优先 intent store，其次 route state 的共用字段）。 */
export function readPendingReturnIntent(
  location: OriginLocation,
): { targetKey: string; intent: Omit<ReturnIntent, 'targetKey'>; fromStore: boolean } | null {
  const key = locationEntryKey(location);
  const stored = peekReturnIntent(key);
  if (stored) {
    const { targetKey: _targetKey, ...rest } = stored;
    return { targetKey: key, intent: rest, fromStore: true };
  }
  const record = asRecord(location.state);
  if (record && routeStateHasIntent(record)) {
    const intent: Omit<ReturnIntent, 'targetKey'> = {};
    if (record['reopenArchives'] === true) intent.reopenArchives = true;
    if (typeof record['archivesShowAuto'] === 'boolean') intent.archivesShowAuto = record['archivesShowAuto'];
    if (typeof record['undoPlanId'] === 'string') intent.undoPlanId = record['undoPlanId'];
    if (
      record['reopenAi'] === 'drawer' ||
      record['reopenAi'] === 'mcp' ||
      record['reopenAi'] === 'config'
    ) {
      intent.reopenAi = record['reopenAi'];
    }
    return { targetKey: key, intent, fromStore: false };
  }
  return null;
}

/**
 * 读取并消费当前路由 key 对应的一次性返回意图：来自 intent store 的条目在消费后延迟删除，
 * 避免长期会话中 store 条目持续累积；来自 route state 的意图由页面清理 route state。
 */
export function consumePendingReturnIntent(
  location: OriginLocation,
): { targetKey: string; intent: Omit<ReturnIntent, 'targetKey'>; fromStore: boolean } | null {
  const pending = readPendingReturnIntent(location);
  if (pending?.fromStore) consumeReturnIntentDeferred(pending.targetKey);
  return pending;
}

/** 读取并清理当前路由的一次性意图（保留 itineraryNotice 等页面自有提示）。 */
export function clearPendingReturnIntentKey(state: unknown, keys: readonly string[]): unknown {
  let next: unknown = state;
  for (const key of keys) next = omitRouteStateKey(next, key);
  return next;
}

function hostHistoryIdx(): number {
  const port = getHostPort();
  return port.backHandler?.historyIdx() ?? 0;
}

function hostGo(delta: number): boolean {
  const port = getHostPort();
  if (port.backHandler) {
    port.backHandler.go(delta);
    return true;
  }
  return false;
}

/** 进入子页/任务页：push 并携带 returnTo + returnKey。 */
export function navigateWithReturn(
  navigate: NavigateFunction,
  location: OriginLocation,
  to: string,
  options: { returnTo?: string; returnKey?: string; extraState?: Record<string, unknown> } = {},
): void {
  const returnTo = options.returnTo ?? currentRoutePath(location);
  const returnKey = options.returnKey ?? locationEntryKey(location);
  const state: Record<string, unknown> = { returnTo, returnKey, ...(options.extraState ?? {}) };
  void navigate(to, { state });
}

/** 替换当前条目并继承已有 returnTo/returnKey（如 d1 → d2）。 */
export function navigateReplaceKeepingReturn(
  navigate: NavigateFunction,
  location: OriginLocation,
  to: string,
  options: { returnTo?: string; returnKey?: string; extraState?: Record<string, unknown> } = {},
): void {
  const existing = asRecord(location.state);
  const inheritedReturnTo = sanitizeReturnTo(existing?.['returnTo']);
  const inheritedReturnKey =
    typeof existing?.['returnKey'] === 'string' && existing['returnKey'].length > 0
      ? existing['returnKey']
      : null;
  const returnTo = options.returnTo ?? inheritedReturnTo;
  const returnKey = options.returnKey ?? inheritedReturnKey;
  const state: Record<string, unknown> = {};
  if (returnTo) state['returnTo'] = returnTo;
  if (returnKey) state['returnKey'] = returnKey;
  if (existing) {
    for (const key of ['reopenArchives', 'archivesShowAuto', 'undoPlanId', 'reopenAi', 'itineraryNotice'] as const) {
      if (existing[key] !== undefined) state[key] = existing[key];
    }
  }
  if (options.extraState) Object.assign(state, options.extraState);
  void navigate(to, { replace: true, state: Object.keys(state).length > 0 ? state : null });
}

/** 从任务页路由 state 提取一次性返回意图（reopenAi/reopenArchives/undoPlanId 等）。 */
export function returnIntentFromState(state: unknown): Omit<ReturnIntent, 'targetKey'> {
  const record = asRecord(state);
  if (!record) return {};
  const intent: Omit<ReturnIntent, 'targetKey'> = {};
  if (record['reopenArchives'] === true) intent.reopenArchives = true;
  if (typeof record['archivesShowAuto'] === 'boolean') intent.archivesShowAuto = record['archivesShowAuto'];
  if (typeof record['undoPlanId'] === 'string') intent.undoPlanId = record['undoPlanId'];
  if (
    record['reopenAi'] === 'drawer' ||
    record['reopenAi'] === 'mcp' ||
    record['reopenAi'] === 'config'
  ) {
    intent.reopenAi = record['reopenAi'];
  }
  return intent;
}

/** 返回来源的中文标签（任务条/资料页返回按钮共用，指向真实来源而非盲退）。 */
export function returnSourceLabel(returnTo: string): string {
  const path = returnTo.split(/[?#]/)[0] ?? returnTo;
  if (/^\/plans\/[^/]+\/drafts\/[^/]+\/?$/.test(path)) return '草稿工作台';
  if (/^\/plans\/[^/]+\/drafts\/?$/.test(path)) return '草稿';
  if (/^\/plans\/[^/]+\/itinerary\/?$/.test(path)) return '行程';
  if (/^\/plans\/[^/]+\/expenses\/?$/.test(path)) return '记账';
  if (/^\/plans\/[^/]+\/team\/?$/.test(path)) return '团队';
  if (/^\/plans\/[^/]+\/profile\/?$/.test(path)) return '计划资料';
  if (/^\/plans\/[^/]+\/conflicts\/?$/.test(path)) return '同步冲突';
  if (/^\/plans\/[^/]+\/?$/.test(path)) return '计划';
  if (path === '/templates') return '生成行程';
  if (/^\/plans\/new\/?$/.test(path)) return '新建计划';
  if (path === '/plans') return '我的计划';
  if (path === '/account') return '个人管理';
  if (path === '/settings') return '设置';
  if (path === '/admin') return '平台管理';
  return '上一页';
}

/** 构造进入子页/任务页 Link 的 state（单值 returnTo + returnKey）。 */
export function buildReturnState(
  location: OriginLocation,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    returnTo: currentRoutePath(location),
    returnKey: locationEntryKey(location),
    ...extra,
  };
}

/** 让当前条目 replace 到新路径，同时保留已有 state（分区切换等场景）。 */
export function replaceKeepingState(
  to: string,
  location: OriginLocation,
): { pathname?: string; search?: string; hash?: string; replace: true; state: unknown } {
  const parsed = splitToPath(to);
  return {
    ...parsed,
    replace: true,
    state: location.state ?? null,
  };
}

/**
 * 纯决策 + 执行：可见返回与 Android 硬件返回共用。
 * 1) 有合法 returnTo、historyIdx>0 且紧邻上一条目匹配 returnKey/路径 → 写一次性意图后 navigate(-1)；
 * 2) 其余情况 → replace 到 returnTo/兜底并携带共用意图 state。
 */
export function navigateBackSafe(
  navigate: NavigateFunction,
  location: OriginLocation,
  options: ReturnNavigationOptions,
): void {
  const state = asRecord(location.state);
  const returnTo = readReturnTo(state);
  const returnKey = readReturnKey(state);
  const idx = hostHistoryIdx();
  const previous = getPreviousRouteEntry();
  const previousMatches =
    previous !== null &&
    (returnKey !== null
      ? previous.key === returnKey
      : returnTo !== null &&
        normalizePathForCompare(previous.path) === normalizePathForCompare(returnTo));

  bypassNextNavigationOnce();
  if (returnTo && idx > 0 && previous && previousMatches) {
    setReturnIntent({ targetKey: previous.key, ...(options.intent ?? {}) });
    void navigate(-1);
    return;
  }
  const target = returnTo ?? options.fallback;
  const nextState = intentToRouteState(options.intent, options.extraState);
  void navigate(target, {
    replace: true,
    ...(nextState ? { state: nextState } : {}),
  });
}

/** 返回一个已解析目标（不执行导航），供需要显式 to/state 的 Link/测试使用。 */
export function resolveBackTarget(
  location: OriginLocation,
  fallback: string,
  options: BackTargetOptions = {},
): { to: string; state: OriginState } {
  const state = asRecord(location.state);
  const returnTo = readReturnTo(state) ?? fallback;
  const extra: OriginState = {
    ...(options.reopenArchives ? { reopenArchives: true } : {}),
    ...(options.archivesShowAuto ? { archivesShowAuto: true } : {}),
    ...(options.reopenAi ? { reopenAi: options.reopenAi } : {}),
    ...(options.undoPlanId ? { undoPlanId: options.undoPlanId } : {}),
  };
  return { to: returnTo, state: extra };
}

/**
 * 完成动作跳转：目标/来源父级条目仍在内存栈中时一次回退（go(-N)）并写一次性意图；
 * 否则 replace 到目标，不留下旧工作区/子页条目。
 */
export function completeTo(
  navigate: NavigateFunction,
  location: OriginLocation,
  target: string,
  options: CompleteToOptions = {},
): 'popped' | 'replaced' {
  const entries = getRouteEntries();
  const currentIndex = entries.length - 1;
  if (currentIndex > 0) {
    const targetPath = pathOnly(target);
    for (let i = currentIndex - 1; i >= 0; i -= 1) {
      const candidate = entries[i];
      if (!candidate) continue;
      if (pathOnly(candidate.path) === targetPath) {
        const delta = i - currentIndex;
        bypassNextNavigationOnce();
        setReturnIntent({ targetKey: candidate.key, ...(options.intent ?? {}) });
        if (!hostGo(delta)) void navigate(delta);
        return 'popped';
      }
    }
  }
  bypassNextNavigationOnce();
  const nextState = intentToRouteState(options.intent, options.extraState);
  void navigate(target, {
    replace: true,
    ...(nextState ? { state: nextState } : {}),
  });
  return 'replaced';
}

/** 计划删除成功后回 /plans 并带 undoPlanId 意图（栈中有 /plans 则回退，否则 replace）。 */
export function completePlanDeletion(
  navigate: NavigateFunction,
  location: OriginLocation,
  planId: string,
): 'popped' | 'replaced' {
  return completeTo(navigate, location, '/plans', { intent: { undoPlanId: planId } });
}

/** 安全回退到指定目标：紧邻上一条目就是目标则回退，否则 replace（不产生重复条目）。 */
export function navigateBackToTarget(
  navigate: NavigateFunction,
  location: OriginLocation,
  target: string,
  options: { intent?: Omit<ReturnIntent, 'targetKey'>; extraState?: Record<string, unknown>; bypassGuard?: boolean } = {},
): void {
  const idx = hostHistoryIdx();
  const previous = getPreviousRouteEntry();
  const previousPath = previous?.path;
  const matches =
    previous !== null &&
    previousPath !== undefined &&
    (normalizePathForCompare(previousPath) === normalizePathForCompare(target) ||
      pathOnly(previousPath) === pathOnly(target));
  if (options.bypassGuard !== false) bypassNextNavigationOnce();
  if (idx > 0 && previous && matches) {
    setReturnIntent({ targetKey: previous.key, ...(options.intent ?? {}) });
    void navigate(-1);
    return;
  }
  const nextState = intentToRouteState(options.intent, options.extraState);
  void navigate(target, {
    replace: true,
    ...(nextState ? { state: nextState } : {}),
  });
}

/**
 * 回到指定目标；若紧邻上一条目不是目标但宿主历史栈可回退（例如从其他应用内页面进入），
 * 则按历史回退而非丢弃来源页面。无历史可退时 replace 到目标。
 */
export function navigateBackToTargetOrHistory(
  navigate: NavigateFunction,
  location: OriginLocation,
  target: string,
  options: { intent?: Omit<ReturnIntent, 'targetKey'>; extraState?: Record<string, unknown>; bypassGuard?: boolean } = {},
): void {
  const idx = hostHistoryIdx();
  const previous = getPreviousRouteEntry();
  const previousPath = previous?.path;
  const matches =
    previous !== null &&
    previousPath !== undefined &&
    (normalizePathForCompare(previousPath) === normalizePathForCompare(target) ||
      pathOnly(previousPath) === pathOnly(target));
  if (matches) {
    navigateBackToTarget(navigate, location, target, options);
    return;
  }
  if (idx > 0) {
    if (options.bypassGuard !== false) bypassNextNavigationOnce();
    void navigate(-1);
    return;
  }
  navigateBackToTarget(navigate, location, target, options);
}

/**
 * 全局任务条/多步任务返回：来源条目仍在内存栈中则回退到该条目（go(-N)），
 * 否则 replace 到 returnTo/兜底。与 completeTo 的 target 查找类似，但按精确路径匹配。
 */
export function returnToSourceEntry(
  navigate: NavigateFunction,
  location: OriginLocation,
  options: ReturnNavigationOptions,
): void {
  const state = asRecord(location.state);
  const returnTo = readReturnTo(state);
  if (!returnTo) {
    navigateBackSafe(navigate, location, options);
    return;
  }
  const targetPath = pathOnly(returnTo);
  const exact = pathOnly(currentRoutePath(location)) === targetPath;
  if (!exact) {
    const found = findRouteEntryByPathPrefix(returnTo);
    const entries = getRouteEntries();
    const currentIndex = entries.length - 1;
    if (found && found.index < currentIndex) {
      const delta = found.index - currentIndex;
      bypassNextNavigationOnce();
      setReturnIntent({ targetKey: found.entry.key, ...(options.intent ?? {}) });
      if (!hostGo(delta)) void navigate(delta);
      return;
    }
  }
  navigateBackSafe(navigate, location, options);
}

/** 旧来源栈兼容工具：读取 state.origin。 */
export function originStackOf(state: unknown): string[] {
  const record = asRecord(state);
  const origin = record?.['origin'];
  if (!Array.isArray(origin)) return [];
  return origin.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

/** 旧来源栈兼容工具：把当前路径压入 origin 并合并其他 state（含 hash）。 */
export function buildOriginState(location: OriginLocation): Record<string, unknown> {
  const here = currentRoutePath(location);
  const stack = originStackOf(location.state);
  const existing = asRecord(location.state) ?? {};
  return { ...existing, origin: [...stack, here] };
}

/** 旧来源栈兼容返回：存在 returnTo 时走统一安全回退，否则兼容 origin 栈或兜底。 */
export function navigateBack(
  location: OriginLocation,
  navigate: NavigateFunction,
  fallback: string,
): void {
  const record = asRecord(location.state);
  if (readReturnTo(record)) {
    navigateBackSafe(navigate, location, { fallback });
    return;
  }
  if (originStackOf(location.state).length > 0) {
    bypassNextNavigationOnce();
    void navigate(-1);
    return;
  }
  bypassNextNavigationOnce();
  void navigate(fallback, { replace: true });
}

/** 去掉路由 state 中的一个一次性标记；其余字段原样保留。 */
export function omitRouteStateKey(state: unknown, key: string): Record<string, unknown> | null {
  const record = asRecord(state);
  if (!record) return null;
  const rest: Record<string, unknown> = { ...record };
  delete rest[key];
  return Object.keys(rest).length > 0 ? rest : null;
}

/** 清理当前路由的一次性意图 store（在消费后调用）。 */
export function clearStoredIntentForLocation(location: OriginLocation): void {
  deleteReturnIntent(locationEntryKey(location));
}

function splitToPath(to: string): { pathname?: string; search?: string; hash?: string } {
  const match = /^([^?#]*)(\?[^#]*)?(#.*)?$/.exec(to);
  if (!match) return { pathname: to };
  const pathname = match[1];
  const search = match[2];
  const hash = match[3];
  const out: { pathname?: string; search?: string; hash?: string } = {};
  if (pathname) out.pathname = pathname;
  if (search) out.search = search;
  if (hash) out.hash = hash;
  return out;
}

/** 构造当前条目对象（供 RouteStackRecorder 使用）。 */
export function routeEntryOf(location: OriginLocation): { key: string; path: string } {
  return { key: locationEntryKey(location), path: currentRoutePath(location) };
}

/** 供测试/调试读取当前内存栈。 */
export function getRouteStackSnapshot(): {
  entries: readonly { key: string; path: string }[];
  current: { key: string; path: string } | null;
  previous: { key: string; path: string } | null;
} {
  return {
    entries: getRouteEntries(),
    current: getCurrentRouteEntry(),
    previous: getPreviousRouteEntry(),
  };
}

/** 滚动某个滚动容器内的元素到顶部（用于草稿页「改动 / 完整行程」Tab 切换）。 */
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
