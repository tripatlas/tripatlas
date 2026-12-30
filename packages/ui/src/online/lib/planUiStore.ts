/**
 * 计划工作区路由外内存 store（不写入任何浏览器存储）。
 * ---------------------------------------------------------------
 * - 作用域键固定为 `(sessionUserId ?? 'local-owner', planId)` 或身份级生成表单；
 * - 通过 `useSyncExternalStore` 订阅，不依赖 React Router context；
 * - 路由页面卸载后仍保留视图、筛选和表单，
 *   但用户身份变化时必须同步清空计划状态、一次性意图并重置路由条目栈；
 * - 同时维护纯内存路由条目栈与一次性返回意图，供返回决策与完成跳转 helper 共用。
 */
import { useSyncExternalStore } from 'react';
import { useSessionUserId } from '../session.js';

export type ReopenAiTarget = 'drawer' | 'mcp' | 'config';

/** 跨页面传递的一次性返回意图（navigate(-1)/go(-N) 分支与 replace state 共用）。 */
export interface ReturnIntent {
  targetKey: string;
  reopenArchives?: boolean;
  archivesShowAuto?: boolean;
  undoPlanId?: string;
  reopenAi?: ReopenAiTarget;
}

export interface PlanUiState {
  /** 渲染器日期筛选（0 表示全部）。 */
  rendererDay?: number;
  /** 渲染器视图 tab（如 day/budget/overview）。 */
  rendererView?: string;
  /** 行程编辑模式跨分区保留（离开后不默认开启）。 */
  itineraryEditMode?: boolean;
}

export interface TemplateFormUiState {
  mode?: string;
  planId?: string;
  extra?: string;
  focus?: string;
  daysInput?: string;
  source?: string;
}

export interface PlatformAiFormUiState {
  planId?: string;
  extra?: string;
  daysInput?: string;
  source?: string;
}

export interface WorkspaceNotice {
  id: string;
  tone: 'success' | 'info' | 'warn' | 'danger';
  text: string;
  /** 0 表示常驻直到手动关闭。 */
  autoHideMs?: number;
  /** 可选中展示的 URL（复制失败等场景）。 */
  selectableUrl?: string;
  /** 重试动作标识。 */
  retry?: 'share' | 'sync';
  /** 同一计划只保留最近一次有效版本变更的快捷撤销。 */
  versionChange?: 'apply' | 'restore' | 'unchanged' | 'undone';
  undoAutoArchiveId?: string | null;
  /** 显示「立即同步 / 查看冲突」动作（分享门禁）。 */
  syncGate?: boolean;
  /** 显示「查看冲突」动作。 */
  conflictLink?: boolean;
  /** 渲染测试钩子（沿用既有通知测试 id）。 */
  testId?: string;
  closeTestId?: string;
}

export interface RouteEntry {
  key: string;
  path: string;
}

interface InternalState {
  identity: string;
  planUi: Record<string, PlanUiState>;
  templateForm: TemplateFormUiState;
  platformAiForm: PlatformAiFormUiState;
  intents: Record<string, ReturnIntent>;
  notices: Record<string, WorkspaceNotice[]>;
  routeStack: {
    baseIdx: number | null;
    lastIdx: number | null;
    entries: RouteEntry[];
  };
  revision: number;
}

export interface PlanUiSnapshot {
  readonly identity: string;
  readonly planUi: Readonly<Record<string, PlanUiState>>;
  readonly templateForm: Readonly<TemplateFormUiState>;
  readonly platformAiForm: Readonly<PlatformAiFormUiState>;
  readonly intents: Readonly<Record<string, ReturnIntent>>;
  readonly notices: Readonly<Record<string, readonly WorkspaceNotice[]>>;
  readonly routeEntries: readonly RouteEntry[];
  readonly routeBaseIdx: number | null;
}

const INITIAL_IDENTITY = 'local-owner';

const internal: InternalState = {
  identity: INITIAL_IDENTITY,
  planUi: {},
  templateForm: {},
  platformAiForm: {},
  intents: {},
  notices: {},
  routeStack: { baseIdx: null, lastIdx: null, entries: [] },
  revision: 0,
};

let snapshot: PlanUiSnapshot = buildSnapshot();
const listeners = new Set<() => void>();
const dirtyFlushers = new Set<() => Promise<boolean>>();

function buildSnapshot(): PlanUiSnapshot {
  return {
    identity: internal.identity,
    planUi: internal.planUi,
    templateForm: internal.templateForm,
    platformAiForm: internal.platformAiForm,
    intents: internal.intents,
    notices: internal.notices,
    routeEntries: internal.routeStack.entries,
    routeBaseIdx: internal.routeStack.baseIdx,
  };
}

function emit(): void {
  internal.revision += 1;
  snapshot = buildSnapshot();
  for (const listener of [...listeners]) listener();
}

function resetIdentityState(identity: string): void {
  internal.identity = identity;
  internal.planUi = {};
  internal.templateForm = {};
  internal.platformAiForm = {};
  internal.intents = {};
  internal.notices = {};
  internal.routeStack = { baseIdx: null, lastIdx: null, entries: [] };
  notifyEntriesReset();
}

/** 切换身份时清空全部计划级状态（同步、幂等）。 */
export function ensureUiIdentity(identity: string | null | undefined): void {
  const next = typeof identity === 'string' && identity.length > 0 ? identity : INITIAL_IDENTITY;
  if (internal.identity === next) return;
  resetIdentityState(next);
  emit();
}

/** 本地空间共享 local-owner；切换成功即清空，不能依赖宿主一定能重载。 */
export function resetUiForSpaceChange(): void {
  resetIdentityState(internal.identity);
  emit();
}

function notifyEntriesReset(): void {
  for (const listener of entryResetListeners) listener();
}

const entryResetListeners = new Set<() => void>();
export function subscribeRouteEntriesReset(listener: () => void): () => void {
  entryResetListeners.add(listener);
  return () => entryResetListeners.delete(listener);
}

export function subscribePlanUiStore(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getPlanUiSnapshot(): PlanUiSnapshot {
  return snapshot;
}

export function getPlanUiSnapshotFor(identity: string | null | undefined): PlanUiSnapshot {
  ensureUiIdentity(identity);
  return snapshot;
}

/** 测试隔离：清空所有内存状态与脏编辑器登记。 */
export function resetPlanUiStoreForTests(): void {
  internal.identity = INITIAL_IDENTITY;
  internal.planUi = {};
  internal.templateForm = {};
  internal.platformAiForm = {};
  internal.intents = {};
  internal.notices = {};
  internal.routeStack = { baseIdx: null, lastIdx: null, entries: [] };
  dirtyFlushers.clear();
  notifyEntriesReset();
  emit();
}

export function usePlanUiStore(): PlanUiSnapshot {
  const identity = useSessionUserId();
  return useSyncExternalStore(
    subscribePlanUiStore,
    () => getPlanUiSnapshotFor(identity),
    () => getPlanUiSnapshotFor(identity),
  );
}

function planKey(identity: string, planId: string): string {
  return `${identity}::${planId}`;
}

export function getPlanUiState(identity: string, planId: string): PlanUiState {
  ensureUiIdentity(identity);
  return internal.planUi[planKey(internal.identity, planId)] ?? {};
}

export function patchPlanUiState(identity: string, planId: string, patch: Partial<PlanUiState>): void {
  ensureUiIdentity(identity);
  const key = planKey(internal.identity, planId);
  const prev = internal.planUi[key] ?? {};
  const next = { ...prev, ...patch };
  for (const k of Object.keys(next) as Array<keyof PlanUiState>) {
    if (next[k] === undefined) delete next[k];
  }
  internal.planUi = { ...internal.planUi, [key]: next };
  emit();
}

export function usePlanUiState(planId: string | null): PlanUiState {
  const store = usePlanUiStore();
  if (!planId) return {};
  return store.planUi[`${store.identity}::${planId}`] ?? {};
}

/** 模板页生成表单状态（身份级，切账号清空）。 */
export function getTemplateFormState(identity: string): TemplateFormUiState {
  ensureUiIdentity(identity);
  return internal.templateForm;
}

export function patchTemplateFormState(identity: string, patch: Partial<TemplateFormUiState>): void {
  ensureUiIdentity(identity);
  const next: TemplateFormUiState = { ...internal.templateForm };
  for (const [key, value] of Object.entries(patch) as Array<[keyof TemplateFormUiState, string | undefined]>) {
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  internal.templateForm = next;
  emit();
}

export function useTemplateFormState(): {
  state: Readonly<TemplateFormUiState>;
  identity: string;
  update: (patch: Partial<TemplateFormUiState>) => void;
} {
  const store = usePlanUiStore();
  return {
    state: store.templateForm,
    identity: store.identity,
    update: (patch) => patchTemplateFormState(store.identity, patch),
  };
}

/** 模板页平台 AI 面板的表单状态（planId/extra/daysInput/source，跨返回保留）。 */
export function usePlatformAiFormState(): {
  state: Readonly<PlatformAiFormUiState>;
  identity: string;
  update: (patch: Partial<PlatformAiFormUiState>) => void;
} {
  const store = usePlanUiStore();
  return {
    state: store.platformAiForm,
    identity: store.identity,
    update: (patch) => patchPlatformAiFormState(store.identity, patch),
  };
}

export function getPlatformAiFormState(identity: string): PlatformAiFormUiState {
  ensureUiIdentity(identity);
  return internal.platformAiForm;
}

export function patchPlatformAiFormState(identity: string, patch: Partial<PlatformAiFormUiState>): void {
  ensureUiIdentity(identity);
  const next: PlatformAiFormUiState = { ...internal.platformAiForm };
  for (const [key, value] of Object.entries(patch) as Array<[keyof PlatformAiFormUiState, string | undefined]>) {
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  internal.platformAiForm = next;
  emit();
}

/* ── 一次性返回意图 ─────────────────────────────────────── */

export function setReturnIntent(payload: ReturnIntent): void {
  internal.intents = { ...internal.intents, [payload.targetKey]: payload };
  emit();
}

export function peekReturnIntent(targetKey: string | null | undefined): ReturnIntent | null {
  if (!targetKey) return null;
  return internal.intents[targetKey] ?? null;
}

export function deleteReturnIntent(targetKey: string | null | undefined): void {
  if (!targetKey || !(targetKey in internal.intents)) return;
  const next = { ...internal.intents };
  delete next[targetKey];
  internal.intents = next;
  emit();
}

/** 读取并延迟删除当前路由 key 对应的一次性意图（StrictMode 下 effect 双跑仍只读到同一份）。 */
export function consumeReturnIntentDeferred(targetKey: string | null | undefined): ReturnIntent | null {
  const intent = peekReturnIntent(targetKey);
  if (intent && targetKey) {
    queueMicrotask(() => {
      // 仅删除仍是同一份对象的条目：消费后若立刻为同一路由 key 写入了新意图，不能误删。
      if (internal.intents[targetKey] === intent) deleteReturnIntent(targetKey);
    });
  }
  return intent;
}

/* ── 工作区提示 ─────────────────────────────────────────── */

export function pushPlanNotice(identity: string, planId: string, notice: WorkspaceNotice): void {
  ensureUiIdentity(identity);
  const key = planKey(internal.identity, planId);
  const existing = internal.notices[key] ?? [];
  // 覆盖层会暂停工作区提示的计时。新版本结果发布时一并淘汰过期的「无需更新」，
  // 但无变化的结果不能替换上次有效变更的撤销入口。
  const retained = existing.filter((item) =>
    item.id !== notice.id && !(notice.versionChange && item.versionChange === 'unchanged'),
  );
  internal.notices = { ...internal.notices, [key]: [...retained, notice] };
  emit();
}

export function dismissPlanNotice(identity: string, planId: string, noticeId: string): void {
  ensureUiIdentity(identity);
  const key = planKey(internal.identity, planId);
  const existing = internal.notices[key];
  if (!existing) return;
  const next = existing.filter((item) => item.id !== noticeId);
  internal.notices = { ...internal.notices, [key]: next };
  emit();
}

export function updatePlanNotice(
  identity: string,
  planId: string,
  noticeId: string,
  patch: Partial<WorkspaceNotice>,
): void {
  ensureUiIdentity(identity);
  const key = planKey(internal.identity, planId);
  const existing = internal.notices[key];
  if (!existing) return;
  internal.notices = {
    ...internal.notices,
    [key]: existing.map((item) => (item.id === noticeId ? { ...item, ...patch } : item)),
  };
  emit();
}

/* ── 路由条目栈 ─────────────────────────────────────────── */

export function getRouteEntries(): readonly RouteEntry[] {
  return internal.routeStack.entries;
}

export function resetRouteStack(idx: number, entry: RouteEntry): void {
  internal.routeStack = { baseIdx: idx, lastIdx: idx, entries: [entry] };
  emit();
}

/**
 * 按宿主历史游标与 React Router location 差分维护内存条目栈。
 * MemoryRouter / 无宿主 idx 时视为 0，只做 replace 更新。
 */
export function syncRouteStackEntry(
  idx: number,
  entry: RouteEntry,
  forceReset = false,
): { previous: RouteEntry | null; pushed: boolean } {
  const stack = internal.routeStack;
  const sameTop =
    stack.entries.length > 0 &&
    stack.entries[stack.entries.length - 1]?.key === entry.key &&
    stack.entries[stack.entries.length - 1]?.path === entry.path;
  if (stack.baseIdx === null || stack.lastIdx === null || forceReset) {
    internal.routeStack = { baseIdx: idx, lastIdx: idx, entries: [entry] };
    emit();
    return { previous: null, pushed: false };
  }
  const previous = stack.entries.length >= 2 ? stack.entries[stack.entries.length - 2] ?? null : null;
  const lastIdx = stack.lastIdx;
  if (idx === lastIdx) {
    if (sameTop) return { previous, pushed: false };
    const next = [...stack.entries];
    if (next.length === 0) next.push(entry);
    else next[next.length - 1] = entry;
    internal.routeStack = { ...stack, entries: next };
    emit();
    return { previous, pushed: false };
  }
  if (idx > lastIdx) {
    if (idx > lastIdx + 1) {
      // 跳转增长（如浏览器前进/外部 go）：保留现有栈并追加入栈顶。
      const next = [...stack.entries, entry];
      internal.routeStack = { ...stack, lastIdx: idx, entries: next };
      emit();
      return { previous: stack.entries[stack.entries.length - 1] ?? null, pushed: true };
    }
    const next = [...stack.entries, entry];
    internal.routeStack = { ...stack, lastIdx: idx, entries: next };
    emit();
    return { previous: stack.entries[stack.entries.length - 1] ?? null, pushed: true };
  }
  // idx < lastIdx: POP
  if (idx < stack.baseIdx) {
    internal.routeStack = { baseIdx: idx, lastIdx: idx, entries: [entry] };
    emit();
    return { previous: null, pushed: false };
  }
  const diff = lastIdx - idx;
  let nextEntries = stack.entries.slice(0, Math.max(1, stack.entries.length - diff));
  const top = nextEntries[nextEntries.length - 1];
  if (top && top.key === entry.key && top.path === entry.path) {
    // 与预期条目一致。
  } else if (top && top.key === entry.key) {
    nextEntries[nextEntries.length - 1] = entry;
  } else {
    // 历史游标与内存条目无法对齐（例如刷新/外部跳转）：按当前条目收敛。
    nextEntries = [entry];
    internal.routeStack = { baseIdx: idx, lastIdx: idx, entries: nextEntries };
    emit();
    return { previous: null, pushed: false };
  }
  internal.routeStack = { ...stack, lastIdx: idx, entries: nextEntries };
  emit();
  return {
    previous: nextEntries.length >= 2 ? nextEntries[nextEntries.length - 2] ?? null : null,
    pushed: false,
  };
}

export function getPreviousRouteEntry(): RouteEntry | null {
  const entries = internal.routeStack.entries;
  return entries.length >= 2 ? entries[entries.length - 2] ?? null : null;
}

export function getCurrentRouteEntry(): RouteEntry | null {
  const entries = internal.routeStack.entries;
  return entries.length > 0 ? entries[entries.length - 1] ?? null : null;
}

/** 查找当前条目之前（不含当前）最后一个匹配目标路径的条目，返回相对条目数（负数）。 */
export function findRouteEntryDelta(targetPath: string): { delta: number; entry: RouteEntry } | null {
  const entries = internal.routeStack.entries;
  const current = entries[entries.length - 1];
  if (!current) return null;
  const normalizedTarget = stripTrailingSlash(targetPath.split(/[?#]/)[0] ?? targetPath);
  for (let i = entries.length - 2; i >= 0; i -= 1) {
    const candidate = entries[i];
    if (!candidate) continue;
    const path = candidate.path.split(/[?#]/)[0] ?? candidate.path;
    if (stripTrailingSlash(path) === normalizedTarget) {
      return { delta: i - (entries.length - 1), entry: candidate };
    }
  }
  return null;
}

/** 查找内存栈中指向来源路径的条目（取最近一个，包含当前之前）。 */
export function findRouteEntryByPathPrefix(prefix: string): { index: number; entry: RouteEntry } | null {
  const entries = internal.routeStack.entries;
  const normalized = stripTrailingSlash(prefix.split(/[?#]/)[0] ?? prefix);
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const candidate = entries[i];
    if (!candidate) continue;
    const path = candidate.path.split(/[?#]/)[0] ?? candidate.path;
    if (stripTrailingSlash(path) === normalized) return { index: i, entry: candidate };
  }
  return null;
}

function stripTrailingSlash(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, '') : path;
}

/* ── 脏编辑器 flush 登记（Q8 B：内容重挂前先落库） ───────── */

export function registerDirtyFlusher(flusher: () => Promise<boolean>): () => void {
  dirtyFlushers.add(flusher);
  return () => dirtyFlushers.delete(flusher);
}

/** 依次执行所有已登记的编辑器 flush；任一失败返回 false（调用方应延后重挂）。 */
export async function flushRegisteredEditors(): Promise<boolean> {
  let ok = true;
  for (const flusher of [...dirtyFlushers]) {
    try {
      const result = await flusher();
      if (result === false) ok = false;
    } catch {
      ok = false;
    }
  }
  return ok;
}

export function hasRegisteredFlushers(): boolean {
  return dirtyFlushers.size > 0;
}
