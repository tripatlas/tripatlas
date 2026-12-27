// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ensurePlanWorkspaceData,
  peekPrefetchedActiveTrip,
  peekPrefetchedDraftDetail,
  peekPrefetchedPlanBundle,
  peekPrefetchedPlanMembers,
  peekPrefetchedPlanRecord,
  peekPrefetchedVersionDetail,
  prefetchDraftWorkspace,
  prefetchPlanWorkspaceData,
  prefetchVersionDetail,
  takePrefetchedPlanBundle,
} from '../src/online/lib/prefetchWorkspace.js';
import type { OnlineServices } from '../src/online/services.js';
import { createStubServices } from './support/serviceStubs.js';

interface Pending {
  promise: Promise<never>;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
}

function pending(): Pending {
  let resolveRaw!: (value: never) => void;
  let rejectRaw!: (reason?: unknown) => void;
  const promise = new Promise<never>((resolve, reject) => {
    resolveRaw = resolve;
    rejectRaw = reject;
  });
  return { promise, resolve: (value) => resolveRaw(value as never), reject: rejectRaw };
}

function makeServices(): OnlineServices {
  return createStubServices(async () => {
    throw new Error('not mocked');
  });
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
}

function stubWorkspaceResolved(services: OnlineServices): void {
  services.itinerary.getItineraryBundle = vi.fn(async (planId: string) => ({ planId }) as never);
  services.plans.getPlanRecord = vi.fn(async (planId: string) => ({ id: planId }) as never);
  services.members.listMembers = vi.fn(async (planId: string) => [{ id: planId }] as never);
}

afterEach(() => {
  vi.useRealTimers();
});

describe('prefetchWorkspace', () => {
  it('按服务和计划隔离缓存，切换计划不覆盖已有预取且同 key 不重复请求', async () => {
    const services = makeServices();
    const bundles = new Map<string, Pending>();
    const records = new Map<string, Pending>();
    const members = new Map<string, Pending>();
    const getPending = (map: Map<string, Pending>, planId: string): Pending => {
      let item = map.get(planId);
      if (!item) {
        item = pending();
        map.set(planId, item);
      }
      return item;
    };
    services.itinerary.getItineraryBundle = vi.fn((planId: string) =>
      getPending(bundles, planId).promise,
    );
    services.plans.getPlanRecord = vi.fn((planId: string) => getPending(records, planId).promise);
    services.members.listMembers = vi.fn((planId: string) => getPending(members, planId).promise);

    prefetchPlanWorkspaceData('plan-a', services);
    prefetchPlanWorkspaceData('plan-a', services);
    prefetchPlanWorkspaceData('plan-b', services);

    expect(services.itinerary.getItineraryBundle).toHaveBeenCalledTimes(2);
    expect(services.plans.getPlanRecord).toHaveBeenCalledTimes(1);
    expect(services.members.listMembers).toHaveBeenCalledTimes(1);

    bundles.get('plan-a')?.resolve({ bundle: 'a' });
    await flushMicrotasks();
    expect(services.plans.getPlanRecord).toHaveBeenCalledTimes(2);
    expect(services.members.listMembers).toHaveBeenCalledTimes(1);

    records.get('plan-a')?.resolve({ id: 'a' });
    await flushMicrotasks();
    expect(services.members.listMembers).toHaveBeenCalledTimes(2);

    members.get('plan-a')?.resolve([{ memberId: 'a' }]);
    await flushMicrotasks();

    expect(peekPrefetchedPlanBundle('plan-a', services)).toEqual({ bundle: 'a' });
    expect(peekPrefetchedPlanRecord('plan-a', services)).toEqual({ id: 'a' });
    expect(peekPrefetchedPlanMembers('plan-a', services)).toEqual([{ memberId: 'a' }]);
    expect(peekPrefetchedPlanBundle('plan-b', services)).toBeNull();

    const taken = takePrefetchedPlanBundle('plan-a', services);
    expect(taken).not.toBeNull();
    await expect(taken).resolves.toEqual({ bundle: 'a' });
    expect(peekPrefetchedPlanBundle('plan-a', services)).toBeNull();
    expect(takePrefetchedPlanBundle('plan-a', services)).toBeNull();

    prefetchPlanWorkspaceData('plan-a', services);
    expect(services.itinerary.getItineraryBundle).toHaveBeenCalledTimes(3);
    expect(services.plans.getPlanRecord).toHaveBeenCalledTimes(2);
    expect(services.members.listMembers).toHaveBeenCalledTimes(2);
  });

  it('在途 bundle 被交接后仍复用请求，完成后不再作为首帧缓存', async () => {
    const services = makeServices();
    const bundle = pending();
    const record = pending();
    const members = pending();
    services.itinerary.getItineraryBundle = vi.fn((_planId: string) => bundle.promise);
    services.plans.getPlanRecord = vi.fn((_planId: string) => record.promise);
    services.members.listMembers = vi.fn((_planId: string) => members.promise);

    prefetchPlanWorkspaceData('plan-a', services);
    const taken = takePrefetchedPlanBundle<{ planId: string }>('plan-a', services);
    expect(taken).not.toBeNull();
    expect(peekPrefetchedPlanBundle('plan-a', services)).toBeNull();

    prefetchPlanWorkspaceData('plan-a', services);
    expect(services.itinerary.getItineraryBundle).toHaveBeenCalledTimes(1);

    bundle.resolve({ planId: 'plan-a' });
    await expect(taken).resolves.toEqual({ planId: 'plan-a' });
    expect(peekPrefetchedPlanBundle('plan-a', services)).toBeNull();
  });

  it('预取失败只清理对应资源，下一次请求可以重试', async () => {
    const services = makeServices();
    let recordAttempts = 0;
    services.itinerary.getItineraryBundle = vi.fn(async (planId: string) => ({ planId }) as never);
    services.members.listMembers = vi.fn(async (planId: string) => [{ id: planId }] as never);
    services.plans.getPlanRecord = vi.fn(async (planId: string) => {
      recordAttempts += 1;
      if (recordAttempts === 1) throw new Error('temporary failure');
      return { id: planId } as never;
    });

    prefetchPlanWorkspaceData('plan-a', services);
    await flushMicrotasks();
    expect(peekPrefetchedPlanBundle('plan-a', services)).toEqual({ planId: 'plan-a' });
    expect(peekPrefetchedPlanMembers('plan-a', services)).toEqual([{ id: 'plan-a' }]);
    expect(peekPrefetchedPlanRecord('plan-a', services)).toBeNull();

    prefetchPlanWorkspaceData('plan-a', services);
    await flushMicrotasks();
    expect(services.plans.getPlanRecord).toHaveBeenCalledTimes(2);
    expect(peekPrefetchedPlanRecord('plan-a', services)).toEqual({ id: 'plan-a' });
    expect(services.itinerary.getItineraryBundle).toHaveBeenCalledTimes(1);
  });

  it('已完成缓存超过有效期后失效并重新请求', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const services = makeServices();
    stubWorkspaceResolved(services);

    prefetchPlanWorkspaceData('plan-a', services);
    await flushMicrotasks();
    expect(peekPrefetchedPlanBundle('plan-a', services)).toEqual({ planId: 'plan-a' });

    vi.advanceTimersByTime(15_001);
    expect(peekPrefetchedPlanBundle('plan-a', services)).toBeNull();
    expect(peekPrefetchedPlanRecord('plan-a', services)).toBeNull();

    prefetchPlanWorkspaceData('plan-a', services);
    expect(services.itinerary.getItineraryBundle).toHaveBeenCalledTimes(2);
  });

  it('并发预取受上限约束，任务完成后队列继续启动', async () => {
    const services = makeServices();
    const pendingList: Array<{ label: string; item: Pending }> = [];
    const started: string[] = [];
    let active = 0;
    let maxActive = 0;
    const start = (label: string): Promise<never> => {
      const item = pending();
      started.push(label);
      active += 1;
      maxActive = Math.max(maxActive, active);
      pendingList.push({ label, item });
      return item.promise.then(
        (value) => {
          active -= 1;
          return value;
        },
        (error: unknown) => {
          active -= 1;
          throw error;
        },
      ) as Promise<never>;
    };
    services.itinerary.getItineraryBundle = vi.fn((planId: string) => start(`bundle:${planId}`));
    services.plans.getPlanRecord = vi.fn((planId: string) => start(`record:${planId}`));
    services.members.listMembers = vi.fn((planId: string) => start(`members:${planId}`));

    prefetchPlanWorkspaceData('a', services);
    prefetchPlanWorkspaceData('b', services);
    prefetchPlanWorkspaceData('c', services);

    expect(started).toHaveLength(4);
    expect(maxActive).toBe(4);

    while (pendingList.length > 0) {
      pendingList.shift()?.item.resolve({});
      await flushMicrotasks();
    }

    expect(started).toHaveLength(9);
    expect(maxActive).toBeLessThanOrEqual(4);
    expect(new Set(started).size).toBe(9);
  });

  it('等待进入计划时优先启动该计划的排队任务，超时后返回', async () => {
    vi.useFakeTimers();
    const services = makeServices();
    const pendingByLabel = new Map<string, Pending>();
    const started: string[] = [];
    const start = (label: string): Promise<never> => {
      const item = pending();
      started.push(label);
      pendingByLabel.set(label, item);
      return item.promise;
    };
    services.itinerary.getItineraryBundle = vi.fn((planId: string) => start(`bundle:${planId}`));
    services.plans.getPlanRecord = vi.fn((planId: string) => start(`record:${planId}`));
    services.members.listMembers = vi.fn((planId: string) => start(`members:${planId}`));

    prefetchPlanWorkspaceData('a', services);
    prefetchPlanWorkspaceData('b', services);
    expect(started).toEqual(['bundle:a', 'record:a', 'members:a', 'bundle:b']);

    const ensured = ensurePlanWorkspaceData('c', services);
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toEqual(['bundle:a', 'record:a', 'members:a', 'bundle:b']);

    pendingByLabel.get('bundle:b')?.resolve({});
    await flushMicrotasks();
    expect(started[4]).toBe('bundle:c');

    for (const label of ['bundle:a', 'record:a', 'members:a', 'bundle:c', 'record:c', 'members:c', 'record:b', 'members:b']) {
      pendingByLabel.get(label)?.resolve({});
      await flushMicrotasks();
    }
    await vi.advanceTimersByTimeAsync(0);
    await expect(ensured).resolves.toBeUndefined();
    expect(started).toHaveLength(9);
  });

  it('预取超过等待时限时 ensure 仍正常返回', async () => {
    vi.useFakeTimers();
    const services = makeServices();
    const bundle = pending();
    const record = pending();
    const members = pending();
    services.itinerary.getItineraryBundle = vi.fn((_planId: string) => bundle.promise);
    services.plans.getPlanRecord = vi.fn((_planId: string) => record.promise);
    services.members.listMembers = vi.fn((_planId: string) => members.promise);

    const ensured = ensurePlanWorkspaceData('plan-a', services, 900);
    let settled = false;
    void ensured.then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(899);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(ensured).resolves.toBeUndefined();
    expect(settled).toBe(true);
  });

  it('版本、草稿和生效行程按资源 key 缓存且互不覆盖', async () => {
    const services = makeServices();
    services.itinerary.getVersionDetail = vi.fn(async (planId: string, versionId: string) =>
      ({ planId, versionId }) as never,
    );
    services.drafts.getDraft = vi.fn(async (draftId: string) => ({ id: draftId }) as never);
    services.itinerary.getActiveItinerary = vi.fn(async (planId: string) => ({ planId }) as never);

    await expect(prefetchVersionDetail('plan-a', 'version-1', services)).resolves.toEqual({
      planId: 'plan-a',
      versionId: 'version-1',
    });
    expect(peekPrefetchedVersionDetail('plan-a', 'version-1', services)).toEqual({
      planId: 'plan-a',
      versionId: 'version-1',
    });
    expect(peekPrefetchedVersionDetail('plan-a', 'version-2', services)).toBeNull();

    const settled = await prefetchDraftWorkspace('plan-a', 'draft-1', services);
    await flushMicrotasks();
    expect(settled.every((result) => result.status === 'fulfilled')).toBe(true);
    expect(peekPrefetchedDraftDetail('plan-a', 'draft-1', services)).toEqual({ id: 'draft-1' });
    expect(peekPrefetchedActiveTrip('plan-a', services)).toEqual({ planId: 'plan-a' });
    expect(peekPrefetchedDraftDetail('plan-b', 'draft-1', services)).toBeNull();
  });
});
