// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { SyncPort } from '@tripatlas/core';
import { DraftsTab, OnlineServicesProvider, type OnlineServices } from '../src/online/index.js';
import {
  DRAFT_SYNC_HINT_COPY,
  DraftPrivacyHint,
  type DraftPrivacyHintProps,
  type DraftSyncScope,
} from '../src/online/components/DraftPrivacyHint.js';
import { createStubServices } from './support/serviceStubs.js';

afterEach(cleanup);

const unsupported = async (): Promise<never> => {
  throw new Error('测试未提供该服务');
};

function makeConnection(overrides: Record<string, unknown> = {}) {
  return {
    phase: 'connected_signed_in',
    serverUrl: 'https://sync.example.com',
    instanceId: 'inst',
    protocolVersion: 1,
    mergeRulesVersion: 1,
    minClientVersion: '0.1.0',
    clientCompatible: true,
    account: { accountId: 'u1', email: 'owner@example.com', displayName: 'Owner' },
    deviceCredential: {
      deviceId: 'dev-1',
      label: '我的手机',
      issuedAt: '2026-01-01T00:00:00.000Z',
      state: 'active',
    },
    requiresRelogin: false,
    failure: null,
    ...overrides,
  };
}

function makeStatus(overrides: Record<string, unknown> = {}) {
  return {
    binding: 'bound',
    libraryId: 'lib-1',
    epoch: 1,
    cursorLibrarySeq: 0,
    runtime: null,
    pendingCount: 0,
    quarantinedCount: 0,
    openConflictCount: 0,
    maintenance: { active: false, reason: null },
    readOnly: false,
    canSync: true,
    failure: null,
    ...overrides,
  };
}

interface SyncStub {
  sync: SyncPort;
  setStatus: (status: Record<string, unknown>) => void;
  setConnection: (connection: Record<string, unknown>) => void;
  emit: (event: unknown) => void;
}

function makeSync(
  options: { status?: Record<string, unknown>; connection?: Record<string, unknown> } = {},
): SyncStub {
  let status = makeStatus(options.status);
  let connection = makeConnection(options.connection);
  let listener: ((event: unknown) => void) | null = null;
  const sync = {
    readConnection: vi.fn(async () => connection),
    readStatus: vi.fn(async () => status),
    subscribe: vi.fn((fn: (event: unknown) => void) => {
      listener = fn;
      return () => {
        listener = null;
      };
    }),
    syncNow: vi.fn(),
    listConflicts: vi.fn(async () => []),
    listDevices: vi.fn(async () => []),
  } as unknown as SyncPort;
  return {
    sync,
    setStatus: (next) => {
      status = makeStatus(next);
    },
    setConnection: (next) => {
      connection = makeConnection(next);
    },
    emit: (event) => listener?.(event),
  };
}

function hintEl(): HTMLElement {
  return screen.getByTestId('draft-privacy-hint');
}

function expectScope(scope: DraftSyncScope): void {
  expect(hintEl().getAttribute('data-sync-scope')).toBe(scope);
  expect(hintEl().textContent).toBe(DRAFT_SYNC_HINT_COPY[scope]);
}

function renderHint(props: DraftPrivacyHintProps = {}, sync?: SyncPort): void {
  const services = {
    ...createStubServices(unsupported),
    ...(sync ? { sync } : {}),
  } as OnlineServices;
  render(
    <OnlineServicesProvider services={services}>
      <DraftPrivacyHint {...props} />
    </OnlineServicesProvider>,
  );
}

describe('草稿可见范围与同步提示', () => {
  it('Web 在线端没有本地同步端口时按账号同步文案展示', () => {
    renderHint({ planId: 'plan-1' });
    expectScope('account');
    expect(hintEl().textContent).toBe('仅自己可见 · 会同步到你的其他设备');
  });

  it('本地空间已绑定且登录有效时提示会同步到其他设备', async () => {
    const stub = makeSync();
    renderHint({ planId: 'plan-1' }, stub.sync);
    await waitFor(() => {
      expectScope('account');
    });
  });

  it('本地空间未绑定时提示仅保存在本机', async () => {
    const stub = makeSync({ status: { binding: 'unbound', libraryId: null } });
    renderHint({ planId: 'plan-1' }, stub.sync);
    await waitFor(() => {
      expectScope('local');
    });
    expect(hintEl().textContent).toBe('仅保存在本机');
  });

  it('仅共享副本的成员按计划判断：共享计划可同步，未共享计划仍仅保存在本机', async () => {
    const stub = makeSync({
      status: { binding: 'unbound', libraryId: null, sharedPlanIds: ['plan-shared'] },
    });
    const services = { ...createStubServices(unsupported), sync: stub.sync } as OnlineServices;
    const view = render(
      <OnlineServicesProvider services={services}>
        <DraftPrivacyHint planId="plan-shared" />
      </OnlineServicesProvider>,
    );
    await waitFor(() => {
      expectScope('account');
    });
    view.rerender(
      <OnlineServicesProvider services={services}>
        <DraftPrivacyHint planId="plan-other" />
      </OnlineServicesProvider>,
    );
    await waitFor(() => {
      expectScope('local');
    });
  });

  it('登录凭证需要重新登录时提示仅保存在本机', async () => {
    const stub = makeSync({
      status: { binding: 'bound' },
      connection: { phase: 'connected_paused', requiresRelogin: true },
    });
    renderHint({ planId: 'plan-1' }, stub.sync);
    await waitFor(() => {
      expectScope('local');
    });
  });

  it('订阅同步事件后刷新提示', async () => {
    const stub = makeSync({ status: { binding: 'unbound', libraryId: null } });
    renderHint({ planId: 'plan-1' }, stub.sync);
    await waitFor(() => {
      expectScope('local');
    });
    stub.setStatus({ binding: 'bound', libraryId: 'lib-1' });
    act(() => {
      stub.emit({ type: 'binding', state: 'bound', libraryId: 'lib-1' });
    });
    await waitFor(() => {
      expectScope('account');
    });
  });

  it('草稿 Tab 头部展示同一份提示', async () => {
    const base = createStubServices(unsupported);
    const services = {
      ...base,
      drafts: { ...base.drafts, listDrafts: vi.fn(async () => []) },
    } as OnlineServices;
    render(
      <MemoryRouter>
        <OnlineServicesProvider services={services}>
          <DraftsTab planId="plan-1" />
        </OnlineServicesProvider>
      </MemoryRouter>,
    );
    await waitFor(() => {
      expect(screen.getByTestId('drafts-empty')).toBeTruthy();
    });
    expect(hintEl().textContent).toBe('仅自己可见 · 会同步到你的其他设备');
  });
});
