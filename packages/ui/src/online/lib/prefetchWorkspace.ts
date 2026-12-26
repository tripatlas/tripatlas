/**
 * 进入计划工作区的意图预取。
 * ---------------------------------------------------------------
 * 计划列表卡片进入视口（或悬停、聚焦、触摸按下）时：
 *  - 提前拉取工作区布局 chunk，点击进入时壳可立即渲染；
 *  - 提前拉取该计划的行程摘要 + 生效版本正文，供 `useTripShell` 首次加载一次性交接；
 *  - 同时预取计划记录与成员列表，已取回时作为工作区首帧的初始数据（仍会后台重新校验），
 *    避免进入后先闪骨架。
 * 预取失败不阻断导航：真正进入时 lazy 与 hook 会各自按正常路径重新加载。
 * 行程摘要只在途交接、不落缓存；计划记录与成员列表保留到 TTL（15s）内供首帧读取。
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

type PlanRecordData = Awaited<ReturnType<OnlineServices['plans']['getPlanRecord']>>;
type PlanMembersData = Awaited<ReturnType<OnlineServices['members']['listMembers']>>;

interface PreloadedBundle {
  planId: string;
  services: OnlineServices;
  promise: Promise<unknown>;
  at: number;
}

interface SeededPreload<T> {
  planId: string;
  services: OnlineServices;
  at: number;
  done: boolean;
  value: T | null;
}

let preloadedBundle: PreloadedBundle | null = null;
let preloadedRecord: SeededPreload<PlanRecordData> | null = null;
let preloadedMembers: SeededPreload<PlanMembersData> | null = null;

function isFresh(
  entry: { planId: string; services: OnlineServices; at: number } | null,
  planId: string,
  services: OnlineServices,
  now: number,
): boolean {
  return (
    entry !== null &&
    entry.planId === planId &&
    entry.services === services &&
    now - entry.at < PRELOAD_TTL_MS
  );
}

function startSeededPreload<T>(
  getSlot: () => SeededPreload<T> | null,
  setSlot: (entry: SeededPreload<T> | null) => void,
  planId: string,
  services: OnlineServices,
  now: number,
  load: () => Promise<T>,
): void {
  if (isFresh(getSlot(), planId, services, now)) return;
  const entry: SeededPreload<T> = { planId, services, at: now, done: false, value: null };
  setSlot(entry);
  void load()
    .then((value) => {
      if (getSlot() !== entry) return;
      entry.value = value;
      entry.done = true;
    })
    .catch(() => {
      if (getSlot() === entry) setSlot(null);
    });
}

function peekSeeded<T>(
  entry: SeededPreload<T> | null,
  planId: string,
  services: OnlineServices,
): T | null {
  if (!isFresh(entry, planId, services, Date.now()) || !entry || !entry.done) return null;
  return entry.value;
}

/** 预取计划的行程摘要 + 生效版本正文（同一计划在有效期内只发一次请求）。 */
export function prefetchPlanWorkspaceData(planId: string, services: OnlineServices): void {
  const now = Date.now();
  if (!isFresh(preloadedBundle, planId, services, now)) {
    const promise = services.itinerary.getItineraryBundle(planId);
    const entry: PreloadedBundle = { planId, services, promise, at: now };
    preloadedBundle = entry;
    promise.catch(() => {
      if (preloadedBundle === entry) preloadedBundle = null;
    });
  }
  startSeededPreload(
    () => preloadedRecord,
    (entry) => {
      preloadedRecord = entry;
    },
    planId,
    services,
    now,
    () => services.plans.getPlanRecord(planId),
  );
  startSeededPreload(
    () => preloadedMembers,
    (entry) => {
      preloadedMembers = entry;
    },
    planId,
    services,
    now,
    () => services.members.listMembers(planId),
  );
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

/** 读取已取回的计划记录（首帧初始数据用；不清空，TTL 内有效）。 */
export function peekPrefetchedPlanRecord<T>(planId: string, services: OnlineServices): T | null {
  return peekSeeded(preloadedRecord, planId, services) as T | null;
}

/** 读取已取回的成员列表（首帧权限初始数据用；不清空，TTL 内有效）。 */
export function peekPrefetchedPlanMembers<T>(planId: string, services: OnlineServices): T | null {
  return peekSeeded(preloadedMembers, planId, services) as T | null;
}
