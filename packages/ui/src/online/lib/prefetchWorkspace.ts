import type { OnlineServices } from '../services.js';

const PRELOAD_TTL_MS = 15_000;
const WORKSPACE_OPEN_WAIT_MS = 900;
const MAX_CONCURRENT_PREFETCHES = 4;

type WorkspaceBundleData = Awaited<ReturnType<OnlineServices['itinerary']['getItineraryBundle']>>;
type PlanRecordData = Awaited<ReturnType<OnlineServices['plans']['getPlanRecord']>>;
type VersionDetailData = Awaited<ReturnType<OnlineServices['itinerary']['getVersionDetail']>>;
type DraftDetailData = Awaited<ReturnType<OnlineServices['drafts']['getDraft']>>;
type ActiveTripData = Awaited<ReturnType<OnlineServices['itinerary']['getActiveItinerary']>>;
type PlanMembersData = Awaited<ReturnType<OnlineServices['members']['listMembers']>>;

interface PreloadEntry<T> {
  at: number;
  done: boolean;
  value: T | null;
  promise: Promise<T>;
  taken?: boolean;
}

interface QueuedPrefetch {
  planId: string;
  start: () => void;
}

interface PrefetchScheduler {
  active: number;
  queue: QueuedPrefetch[];
}

const preloadCaches = new WeakMap<OnlineServices, Map<string, PreloadEntry<unknown>>>();
const schedulers = new WeakMap<OnlineServices, PrefetchScheduler>();

function bundleKey(planId: string): string {
  return `bundle:${planId}`;
}

function recordKey(planId: string): string {
  return `record:${planId}`;
}

function membersKey(planId: string): string {
  return `members:${planId}`;
}

function versionKey(planId: string, versionId: string): string {
  return `version:${planId}\u0000${versionId}`;
}

function draftKey(planId: string, draftId: string): string {
  return `draft:${planId}\u0000${draftId}`;
}

function activeTripKey(planId: string): string {
  return `active:${planId}`;
}

function getScheduler(services: OnlineServices): PrefetchScheduler {
  let scheduler = schedulers.get(services);
  if (!scheduler) {
    scheduler = { active: 0, queue: [] };
    schedulers.set(services, scheduler);
  }
  return scheduler;
}

function drainQueue(scheduler: PrefetchScheduler): void {
  while (scheduler.active < MAX_CONCURRENT_PREFETCHES && scheduler.queue.length > 0) {
    const next = scheduler.queue.shift();
    next?.start();
  }
}

function schedulePrefetch<T>(
  services: OnlineServices,
  planId: string,
  load: () => Promise<T>,
): Promise<T> {
  const scheduler = getScheduler(services);
  return new Promise<T>((resolve, reject) => {
    const start = (): void => {
      scheduler.active += 1;
      let request: Promise<T>;
      try {
        request = Promise.resolve(load());
      } catch (error) {
        scheduler.active -= 1;
        reject(error);
        drainQueue(scheduler);
        return;
      }
      void request.then(
        (value) => {
          scheduler.active -= 1;
          resolve(value);
          drainQueue(scheduler);
        },
        (error: unknown) => {
          scheduler.active -= 1;
          reject(error);
          drainQueue(scheduler);
        },
      );
    };
    if (scheduler.active < MAX_CONCURRENT_PREFETCHES) start();
    else scheduler.queue.push({ planId, start });
  });
}

function prioritizePlanQueue(services: OnlineServices, planId: string): void {
  const scheduler = schedulers.get(services);
  if (!scheduler || scheduler.queue.length < 2) return;
  const priority: QueuedPrefetch[] = [];
  const rest: QueuedPrefetch[] = [];
  for (const task of scheduler.queue) {
    if (task.planId === planId) priority.push(task);
    else rest.push(task);
  }
  if (priority.length === 0) return;
  scheduler.queue = [...priority, ...rest];
}

function getCache(services: OnlineServices): Map<string, PreloadEntry<unknown>> {
  let cache = preloadCaches.get(services);
  if (!cache) {
    cache = new Map();
    preloadCaches.set(services, cache);
  }
  return cache;
}

function isUsable(entry: PreloadEntry<unknown>, now: number): boolean {
  return !entry.done || now - entry.at < PRELOAD_TTL_MS;
}

function pruneExpired(cache: Map<string, PreloadEntry<unknown>>, now: number): void {
  for (const [key, entry] of cache) {
    if (entry.done && now - entry.at >= PRELOAD_TTL_MS) cache.delete(key);
  }
}

function getOrStartPreload<T>(
  services: OnlineServices,
  key: string,
  planId: string,
  load: () => Promise<T>,
): PreloadEntry<T> {
  const now = Date.now();
  const cache = getCache(services);
  const existing = cache.get(key);
  if (existing && isUsable(existing, now)) return existing as unknown as PreloadEntry<T>;

  pruneExpired(cache, now);
  const entry: PreloadEntry<T> = {
    at: now,
    done: false,
    value: null,
    promise: Promise.resolve() as unknown as Promise<T>,
  };
  const promise = schedulePrefetch(services, planId, load).then(
    (value) => {
      if (cache.get(key) === (entry as unknown as PreloadEntry<unknown>)) {
        entry.done = true;
        entry.at = Date.now();
        entry.value = value;
        if (entry.taken) cache.delete(key);
      }
      return value;
    },
    (error: unknown) => {
      if (cache.get(key) === (entry as unknown as PreloadEntry<unknown>)) cache.delete(key);
      throw error;
    },
  );
  void promise.catch(() => undefined);
  entry.promise = promise;
  cache.set(key, entry);
  return entry;
}

function peekDone<T>(services: OnlineServices, key: string): T | null {
  const cache = getCache(services);
  const entry = cache.get(key);
  if (!entry || !entry.done) return null;
  if (Date.now() - entry.at >= PRELOAD_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return (entry as unknown as PreloadEntry<T>).value;
}

export function prefetchPlanWorkspaceData(planId: string, services: OnlineServices): void {
  getOrStartPreload<WorkspaceBundleData>(services, bundleKey(planId), planId, () =>
    services.itinerary.getItineraryBundle(planId),
  );
  getOrStartPreload<PlanRecordData>(services, recordKey(planId), planId, () =>
    services.plans.getPlanRecord(planId),
  );
  getOrStartPreload<PlanMembersData>(services, membersKey(planId), planId, () =>
    services.members.listMembers(planId),
  );
}

export function ensurePlanWorkspaceData(
  planId: string,
  services: OnlineServices,
  waitMs: number = WORKSPACE_OPEN_WAIT_MS,
): Promise<void> {
  prefetchPlanWorkspaceData(planId, services);
  prioritizePlanQueue(services, planId);

  const cache = getCache(services);
  const now = Date.now();
  const waits: Promise<unknown>[] = [];
  for (const key of [bundleKey(planId), recordKey(planId), membersKey(planId)]) {
    const entry = cache.get(key);
    if (entry && isUsable(entry, now)) waits.push(entry.promise);
  }
  if (waits.length === 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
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

export function takePrefetchedPlanBundle<T>(planId: string, services: OnlineServices): Promise<T> | null {
  const cache = getCache(services);
  const key = bundleKey(planId);
  const entry = cache.get(key) as PreloadEntry<T> | undefined;
  if (!entry) return null;
  if (!entry.done) {
    entry.taken = true;
    return entry.promise;
  }
  cache.delete(key);
  if (Date.now() - entry.at >= PRELOAD_TTL_MS) return null;
  return entry.promise;
}

export function peekPrefetchedPlanBundle<T>(planId: string, services: OnlineServices): T | null {
  const entry = getCache(services).get(bundleKey(planId));
  if (!entry || entry.taken) return null;
  return peekDone<T>(services, bundleKey(planId));
}

export function peekPrefetchedPlanRecord<T>(planId: string, services: OnlineServices): T | null {
  return peekDone<T>(services, recordKey(planId));
}

export function peekPrefetchedPlanMembers<T>(planId: string, services: OnlineServices): T | null {
  return peekDone<T>(services, membersKey(planId));
}

export function prefetchVersionDetail(
  planId: string,
  versionId: string,
  services: OnlineServices,
): Promise<VersionDetailData> {
  return getOrStartPreload<VersionDetailData>(services, versionKey(planId, versionId), planId, () =>
    services.itinerary.getVersionDetail(planId, versionId),
  ).promise;
}

export function peekPrefetchedVersionDetail(
  planId: string,
  versionId: string,
  services: OnlineServices,
): VersionDetailData | null {
  return peekDone<VersionDetailData>(services, versionKey(planId, versionId));
}

export function prefetchDraftWorkspace(
  planId: string,
  draftId: string,
  services: OnlineServices,
): Promise<PromiseSettledResult<DraftDetailData>[]> {
  const draftPromise = getOrStartPreload<DraftDetailData>(services, draftKey(planId, draftId), planId, () =>
    services.drafts.getDraft(draftId),
  ).promise;
  getOrStartPreload<ActiveTripData>(services, activeTripKey(planId), planId, () =>
    services.itinerary.getActiveItinerary(planId),
  );
  return Promise.allSettled([draftPromise]);
}

export function peekPrefetchedDraftDetail<T>(
  planId: string,
  draftId: string,
  services: OnlineServices,
): T | null {
  return peekDone<T>(services, draftKey(planId, draftId));
}

export function peekPrefetchedActiveTrip<T>(planId: string, services: OnlineServices): T | null {
  return peekDone<T>(services, activeTripKey(planId));
}
