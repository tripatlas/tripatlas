/**
 * 进入计划工作区的意图预取。
 * ---------------------------------------------------------------
 * 计划列表卡片进入视口（或悬停、聚焦、触摸按下）时：
 *  - 提前拉取该计划的行程摘要 + 生效版本正文，供 `useTripShell` 首次加载一次性交接；
 *  - 同时预取计划记录与成员列表，已取回时作为工作区首帧的初始数据（仍会后台重新校验），
 *    避免进入后先闪骨架。
 * 列表点击进入前可用 `ensurePlanWorkspaceData` 等待本轮预取落定（带超时兜底）。
 * 预取失败不阻断导航：真正进入时 hook 会各自按正常路径重新加载。
 * 行程摘要只在途交接、不落缓存；计划记录与成员列表保留到 TTL（15s）内供首帧读取。
 */
import type { OnlineServices } from '../services.js';

const PRELOAD_TTL_MS = 15_000;

type PlanRecordData = Awaited<ReturnType<OnlineServices['plans']['getPlanRecord']>>;
type VersionDetailData = Awaited<ReturnType<OnlineServices['itinerary']['getVersionDetail']>>;
type DraftDetailData = Awaited<ReturnType<OnlineServices['drafts']['getDraft']>>;
type ActiveTripData = Awaited<ReturnType<OnlineServices['itinerary']['getActiveItinerary']>>;
type PlanMembersData = Awaited<ReturnType<OnlineServices['members']['listMembers']>>;

interface PreloadedBundle {
  planId: string;
  services: OnlineServices;
  promise: Promise<unknown>;
  at: number;
  done: boolean;
  value: unknown;
}

interface VersionDetailPreload {
  planId: string;
  versionId: string;
  services: OnlineServices;
  at: number;
  done: boolean;
  value: VersionDetailData | null;
  promise: Promise<VersionDetailData>;
}

interface DraftDetailPreload {
  planId: string;
  draftId: string;
  services: OnlineServices;
  at: number;
  done: boolean;
  value: DraftDetailData | null;
  promise: Promise<DraftDetailData>;
}

interface ActiveTripPreload {
  planId: string;
  services: OnlineServices;
  at: number;
  done: boolean;
  value: ActiveTripData | null;
  promise: Promise<ActiveTripData>;
}

interface SeededPreload<T> {
  planId: string;
  services: OnlineServices;
  at: number;
  done: boolean;
  value: T | null;
  promise: Promise<unknown>;
}

let preloadedBundle: PreloadedBundle | null = null;
let preloadedVersionDetail: VersionDetailPreload | null = null;
let preloadedDraftDetail: DraftDetailPreload | null = null;
let preloadedActiveTrip: ActiveTripPreload | null = null;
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
): Promise<unknown> {
  const existing = getSlot();
  if (isFresh(existing, planId, services, now) && existing) return existing.promise;
  const promise = load();
  const entry: SeededPreload<T> = { planId, services, at: now, done: false, value: null, promise };
  setSlot(entry);
  void promise
    .then((value) => {
      if (getSlot() !== entry) return;
      entry.value = value;
      entry.done = true;
    })
    .catch(() => {
      if (getSlot() === entry) setSlot(null);
    });
  return promise;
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
    const entry: PreloadedBundle = {
      planId,
      services,
      promise,
      at: now,
      done: false,
      value: null,
    };
    preloadedBundle = entry;
    void promise.then(
      (value) => {
        if (preloadedBundle !== entry) return;
        entry.value = value;
        entry.done = true;
      },
      () => {
        if (preloadedBundle === entry) preloadedBundle = null;
      },
    );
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

/** 列表点击进入计划前最多等这么久，避免极慢/断网时把点击卡死；超时后仍按正常路径进入并自行加载。 */
const WORKSPACE_OPEN_WAIT_MS = 900;

/**
 * 点击卡片进入工作区前调用：等待已在途/刚发起的 bundle、计划记录、成员权限预取落定。
 * 命中后 `PlanDetailPage` / `useTripShell` 首帧就能同步读到预取结果，不再先闪「加载计划中…」骨架。
 * 任何请求失败或超时都正常 resolve，由工作区页面兜底展示错误/重试。
 */
export async function ensurePlanWorkspaceData(
  planId: string,
  services: OnlineServices,
  waitMs = WORKSPACE_OPEN_WAIT_MS,
): Promise<void> {
  prefetchPlanWorkspaceData(planId, services);
  const now = Date.now();
  const waits: Promise<unknown>[] = [];
  if (isFresh(preloadedBundle, planId, services, now) && preloadedBundle) {
    waits.push(preloadedBundle.promise);
  }
  if (isFresh(preloadedRecord, planId, services, now) && preloadedRecord) {
    waits.push(preloadedRecord.promise);
  }
  if (isFresh(preloadedMembers, planId, services, now) && preloadedMembers) {
    waits.push(preloadedMembers.promise);
  }
  if (!waits.length) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, waitMs);
    void Promise.allSettled(waits).then(finish);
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

/** 读取已取回的计划记录（首帧初始数据用；不清空，TTL 内有效）。 */
export function peekPrefetchedPlanRecord<T>(planId: string, services: OnlineServices): T | null {
  return peekSeeded(preloadedRecord, planId, services) as T | null;
}

/** 读取已取回的成员列表（首帧权限初始数据用；不清空，TTL 内有效）。 */
export function peekPrefetchedPlanMembers<T>(planId: string, services: OnlineServices): T | null {
  return peekSeeded(preloadedMembers, planId, services) as T | null;
}

/**
 * 兼容旧调用点：工作区与覆盖层页面已随路由静态装配，不再有按需加载分片。
 * 保留该函数让列表卡片的预取钩子无需区分装配方式。
 */
export function prefetchPlanWorkspace(): void {}

/** 兼容旧调用点：覆盖层页面已随路由静态装配，这里直接完成。 */
export function prefetchWorkspaceOverlayChunks(): Promise<unknown> {
  return Promise.resolve();
}

/** 读取已取回的行程 bundle（首帧初始数据用；不清空，TTL 内有效）。 */
export function peekPrefetchedPlanBundle<T>(
  planId: string,
  services: OnlineServices,
): T | null {
  const entry = preloadedBundle;
  if (!entry || !isFresh(entry, planId, services, Date.now()) || !entry.done) return null;
  return entry.value as T;
}

function startVersionDetailPreload(
  planId: string,
  versionId: string,
  services: OnlineServices,
): Promise<VersionDetailData> {
  const now = Date.now();
  const existing = preloadedVersionDetail;
  if (
    existing &&
    existing.planId === planId &&
    existing.versionId === versionId &&
    existing.services === services &&
    now - existing.at < PRELOAD_TTL_MS
  ) {
    return existing.promise;
  }
  const promise = services.itinerary.getVersionDetail(planId, versionId);
  const entry: VersionDetailPreload = {
    planId,
    versionId,
    services,
    at: now,
    done: false,
    value: null,
    promise,
  };
  preloadedVersionDetail = entry;
  void promise.then(
    (value) => {
      if (preloadedVersionDetail !== entry) return;
      entry.value = value;
      entry.done = true;
    },
    () => {
      if (preloadedVersionDetail === entry) preloadedVersionDetail = null;
    },
  );
  return promise;
}

/** 预取指定存档/版本详情，查看存档前调用以让首帧直接拿到正文。 */
export function prefetchVersionDetail(
  planId: string,
  versionId: string,
  services: OnlineServices,
): Promise<VersionDetailData> {
  return startVersionDetailPreload(planId, versionId, services);
}

/** 读取已取回的版本详情（首帧初始数据用；不清空，TTL 内有效）。 */
export function peekPrefetchedVersionDetail(
  planId: string,
  versionId: string,
  services: OnlineServices,
): VersionDetailData | null {
  const entry = preloadedVersionDetail;
  if (
    !entry ||
    entry.planId !== planId ||
    entry.versionId !== versionId ||
    entry.services !== services ||
    !entry.done ||
    Date.now() - entry.at >= PRELOAD_TTL_MS
  ) {
    return null;
  }
  return entry.value;
}

/** 预取草稿工作台：分片 + 草稿详情 + 当前生效行程。 */
export function prefetchDraftWorkspace(
  planId: string,
  draftId: string,
  services: OnlineServices,
): Promise<unknown> {
  // 分片与数据并行预取；全部等待结束但失败不阻断导航，由草稿页按正常路径处理错误。
  const chunk = prefetchWorkspaceOverlayChunks();
  const now = Date.now();
  let draftPromise: Promise<DraftDetailData>;
  const existingDraft = preloadedDraftDetail;
  if (
    existingDraft &&
    existingDraft.planId === planId &&
    existingDraft.draftId === draftId &&
    existingDraft.services === services &&
    now - existingDraft.at < PRELOAD_TTL_MS
  ) {
    draftPromise = existingDraft.promise;
  } else {
    draftPromise = services.drafts.getDraft(draftId);
    const entry: DraftDetailPreload = {
      planId,
      draftId,
      services,
      at: now,
      done: false,
      value: null,
      promise: draftPromise,
    };
    preloadedDraftDetail = entry;
    void draftPromise.then(
      (value) => {
        if (preloadedDraftDetail !== entry) return;
        entry.value = value;
        entry.done = true;
      },
      () => {
        if (preloadedDraftDetail === entry) preloadedDraftDetail = null;
      },
    );
  }
  let activePromise: Promise<ActiveTripData>;
  const existingActive = preloadedActiveTrip;
  if (
    existingActive &&
    existingActive.planId === planId &&
    existingActive.services === services &&
    now - existingActive.at < PRELOAD_TTL_MS
  ) {
    activePromise = existingActive.promise;
  } else {
    activePromise = services.itinerary.getActiveItinerary(planId);
    const entry: ActiveTripPreload = {
      planId,
      services,
      at: now,
      done: false,
      value: null,
      promise: activePromise,
    };
    preloadedActiveTrip = entry;
    void activePromise.then(
      (value) => {
        if (preloadedActiveTrip !== entry) return;
        entry.value = value;
        entry.done = true;
      },
      () => {
        if (preloadedActiveTrip === entry) preloadedActiveTrip = null;
      },
    );
  }
  // 分片与草稿详情是首帧必需项；生效行程并行预取但不阻塞导航（缺失时工作台自行加载）。
  return Promise.allSettled([chunk, draftPromise]);
}

/** 读取已取回的草稿详情（首帧初始数据用；不清空，TTL 内有效）。 */
export function peekPrefetchedDraftDetail<T>(
  planId: string,
  draftId: string,
  services: OnlineServices,
): T | null {
  const entry = preloadedDraftDetail;
  if (
    !entry ||
    entry.planId !== planId ||
    entry.draftId !== draftId ||
    entry.services !== services ||
    !entry.done ||
    Date.now() - entry.at >= PRELOAD_TTL_MS
  ) {
    return null;
  }
  return entry.value as T | null;
}

/** 读取已取回的当前生效行程（首帧初始数据用；不清空，TTL 内有效）。 */
export function peekPrefetchedActiveTrip<T>(planId: string, services: OnlineServices): T | null {
  const entry = preloadedActiveTrip;
  if (
    !entry ||
    entry.planId !== planId ||
    entry.services !== services ||
    !entry.done ||
    Date.now() - entry.at >= PRELOAD_TTL_MS
  ) {
    return null;
  }
  return entry.value as T | null;
}
