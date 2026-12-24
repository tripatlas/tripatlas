// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { SyncPassResultView, SyncPort } from '@tripatlas/core';
import {
  OnlineServicesProvider,
  SyncConflictEntry,
  type OnlineServices,
  type OnlineSyncConflict,
} from '../src/online/index.js';
import { createStubServices } from './support/serviceStubs.js';

const unsupported = async (): Promise<never> => {
  throw new Error('测试未提供该服务');
};

function makeConflict(conflictId = 'conflict-1'): OnlineSyncConflict {
  return {
    conflictId,
    planId: 'plan-1',
    register: 'plan/title',
    candidates: [{ opId: 'op-1', origin: { replicaId: 'replica-a', replicaSeq: 1 }, value: '标题' }],
  };
}

function makeResult(overrides: Partial<SyncPassResultView> = {}): SyncPassResultView {
  return {
    outcome: 'idle',
    pushedOps: 0,
    acceptedAcks: 0,
    pulledOps: 0,
    cursorLibrarySeq: 0,
    changedPlanIds: [],
    failure: null,
    ...overrides,
  };
}

function makeServices(
  conflicts: OnlineSyncConflict[] = [],
  options: { withSync?: boolean; syncNow?: SyncPort['syncNow'] } = {},
): OnlineServices {
  const syncNow = options.syncNow ?? vi.fn(async () => makeResult());
  const base = createStubServices(unsupported);
  return {
    ...base,
    plans: {
      ...base.plans,
      listSyncConflicts: vi.fn(async () => conflicts),
    },
    ...(options.withSync === false
      ? {}
      : {
          sync: {
            subscribe: vi.fn(() => () => undefined),
            syncNow,
          } as unknown as SyncPort,
        }),
  } as unknown as OnlineServices;
}

function renderEntry(services: OnlineServices, syncBound = true) {
  return render(
    <MemoryRouter>
      <OnlineServicesProvider services={services}>
        <SyncConflictEntry planId="plan-1" syncBound={syncBound} />
      </OnlineServicesProvider>
    </MemoryRouter>,
  );
}

afterEach(() => cleanup());

describe('计划内快速同步入口', () => {
  it('已绑定且无冲突时仍显示立即同步，点击后同步并反馈已是最新', async () => {
    const syncNow = vi.fn(async () => makeResult());
    const services = makeServices([], { syncNow });
    renderEntry(services);

    const button = await screen.findByTestId('sync-conflict-sync');
    expect(button.getAttribute('aria-label')).toBe('立即同步');
    expect(screen.queryByTestId('sync-conflict-link')).toBeNull();

    fireEvent.click(button);
    await waitFor(() => expect(syncNow).toHaveBeenCalledWith({ reason: 'manual' }));
    expect(await screen.findByText('已是最新，没有需要同步的更改。')).toBeTruthy();
  });

  it('有冲突时同时显示冲突入口与立即同步，同步失败返回结果时给出原因', async () => {
    const syncNow = vi.fn(async () =>
      makeResult({
        outcome: 'backoff',
        failure: { code: 'RATE_LIMITED', message: '请求过于频繁，请稍后再试', retryAfterAt: null },
      }),
    );
    const services = makeServices([makeConflict()], { syncNow });
    renderEntry(services);

    expect(await screen.findByTestId('sync-conflict-link')).toBeTruthy();
    fireEvent.click(screen.getByTestId('sync-conflict-sync'));

    expect(await screen.findByText('同步失败：请求过于频繁，请稍后再试')).toBeTruthy();
  });

  it('无同步端口且无冲突时不渲染入口', async () => {
    const services = makeServices([], { withSync: false });
    renderEntry(services);
    await waitFor(() => expect(screen.queryByTestId('sync-conflict-sync')).toBeNull());
  });
});
