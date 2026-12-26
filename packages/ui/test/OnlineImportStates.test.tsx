// @vitest-environment jsdom
/**
 * 导入页生效版本三态：
 * - 加载中不得按「无行程」直接确认导入；
 * - 失败展示可重试错误而不是空行程态；
 * - 重试成功后才按已有/无生效版本渲染提交入口。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Trip } from '@tripatlas/core';
import {
  ImportPage,
  OnlineAuthProvider,
  OnlineServicesProvider,
  SessionProvider,
  type AuthPort,
  type OnlineServices,
} from '../src/online/index.js';
import { createStubServices } from './support/serviceStubs.js';

afterEach(cleanup);

const TRIP: Trip = {
  v: 1,
  title: '大理三日',
  places: {
    home: { name: '昆明', type: 'city', city: '昆明' },
    dali: { name: '大理古城', type: 'spot', city: '大理' },
    stay: { name: '大理古城片区', type: 'area', city: '大理' },
  },
  days: [
    {
      title: '抵达大理',
      steps: [
        {
          id: 'd1-1',
          place: 'dali',
          slot: 'morning',
          do: '游览大理古城',
          move: { mode: 'rail', how: '高铁 昆明→大理', cost: { low: 80, high: 120, basis: 'per_person' } },
        },
        { id: 'd1-2', place: 'stay', slot: 'evening', do: '入住休息' },
      ],
      night: { area: 'stay', cost: { low: 200, high: 400, basis: 'per_group' } },
    },
    {
      title: '古城慢游',
      steps: [
        { id: 'd2-1', place: 'dali', slot: 'morning', do: '古城漫步' },
        { id: 'd2-2', place: 'stay', slot: 'evening', do: '返回住处' },
      ],
      night: { area: 'stay', cost: { low: 200, high: 400, basis: 'per_group' } },
    },
    {
      title: '返回昆明',
      steps: [
        { id: 'd3-1', place: 'dali', slot: 'morning', do: '自由活动' },
        {
          id: 'd3-2',
          place: 'home',
          slot: 'evening',
          do: '返回昆明',
          move: { mode: 'rail', how: '高铁 大理→昆明', cost: { low: 80, high: 120, basis: 'per_person' } },
        },
      ],
    },
  ],
};

const auth: AuthPort = {
  restoreSession: async () => ({
    token: 't',
    user: {
      id: 'u1', email: 'u@example.test', display_name: '用户', platform_role: 'user',
      status: 'active', created_at: '2031-01-01T00:00:00.000Z',
    },
  }),
  signIn: async () => { throw new Error('unused'); },
  signUp: async () => { throw new Error('unused'); },
  signOut: async () => undefined,
};

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeServices(getItineraryBundle: ReturnType<typeof vi.fn>): OnlineServices {
  const fail = vi.fn(async (): Promise<never> => {
    throw new Error('not mocked');
  });
  const base = createStubServices(fail);
  return {
    ...base,
    plans: {
      ...base.plans,
      getPlan: vi.fn(async () => ({
        id: 'plan-1', title: '样例计划', origin: '昆明', destinations: ['大理'], travelers: 2,
        date_from: '2031-05-01', date_to: '2031-05-03', preferences: [], accommodation_standard: '',
        member_roles: [], notes: '',
      })),
    },
    itinerary: {
      ...base.itinerary,
      getItineraryBundle: getItineraryBundle as OnlineServices['itinerary']['getItineraryBundle'],
    },
    members: {
      ...base.members,
      listMembers: vi.fn(async () => [{
        id: 'm1', plan_id: 'plan-1', user_id: 'u1', display_name: '用户', role: 'owner' as const,
        contact: 'none' as const, joined_at: '2031-01-01T00:00:00.000Z', status: 'active' as const,
      }]),
    },
    drafts: {
      ...base.drafts,
      createDraft: vi.fn(async () => ({
        id: 'draft-1', plan_id: 'plan-1', base_version_id: 'v-active', base_version_no: 1, status: 'pending' as const,
        source_channel: 'manual' as const, created_at: '2031-01-01T00:00:00.000Z',
        expires_at: '2031-01-02T00:00:00.000Z', expired: false, adopted_version_id: null, issues_count: 0,
        conflict: null,
      })),
      adoptDraft: vi.fn(async () => ({}) as never),
    },
  };
}

function renderImport(services: OnlineServices): void {
  render(
    <OnlineAuthProvider auth={auth}>
      <SessionProvider>
        <OnlineServicesProvider services={services}>
          <MemoryRouter initialEntries={['/plans/plan-1/import']}>
            <Routes>
              <Route path="/plans/:planId/import" element={<ImportPage />} />
              <Route path="/plans/:planId/itinerary" element={<div>行程页落点</div>} />
              <Route path="/plans/:planId/drafts/:draftId" element={<div>草稿工作台落点</div>} />
            </Routes>
          </MemoryRouter>
        </OnlineServicesProvider>
      </SessionProvider>
    </OnlineAuthProvider>,
  );
}

async function pasteTrip(): Promise<void> {
  const textarea = await screen.findByPlaceholderText(/粘贴完整行程 JSON/);
  fireEvent.change(textarea, { target: { value: JSON.stringify({ trip: TRIP }) } });
  await screen.findByTestId('import-result');
}

describe('导入页生效版本加载状态', () => {
  it('加载中禁用确认导入并提示正在检查；返回无生效版本后才允许确认导入', async () => {
    const pending = deferred<never>();
    const bundle = vi.fn(() => pending.promise);
    const services = makeServices(bundle);
    renderImport(services);
    await pasteTrip();

    await waitFor(() => expect(bundle).toHaveBeenCalledWith('plan-1'));
    expect((screen.getByTestId('import-adopt') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('import-save-draft') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('import-active-hint').textContent).toContain('正在检查当前计划是否已有行程');
    expect(screen.queryByText(/当前计划尚无行程/)).toBeNull();

    await act(async () => {
      pending.resolve({ versions: [], active: null, activeDetail: null } as never);
      await pending.promise;
    });

    await waitFor(() =>
      expect(screen.getByTestId('import-active-hint').textContent).toContain('当前计划尚无行程：可直接确认导入。'),
    );
    expect((screen.getByTestId('import-adopt') as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByTestId('import-save-draft') as HTMLButtonElement).disabled).toBe(false);
  });

  it('加载中禁用操作；慢返回已有生效版本后隐藏确认导入，仅允许生成草稿', async () => {
    const pending = deferred<never>();
    const bundle = vi.fn(() => pending.promise);
    const services = makeServices(bundle);
    renderImport(services);
    await pasteTrip();

    expect((screen.getByTestId('import-adopt') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => {
      pending.resolve({
        versions: [],
        active: { id: 'v-active' },
        activeDetail: null,
      } as never);
      await pending.promise;
    });

    await waitFor(() =>
      expect(screen.getByTestId('import-active-hint').textContent).toContain('当前计划已有行程：导入会先生成草稿'),
    );
    expect(screen.queryByTestId('import-adopt')).toBeNull();
    const draftButton = screen.getByTestId('import-save-draft') as HTMLButtonElement;
    expect(draftButton.disabled).toBe(false);
    expect(draftButton.textContent).toBe('生成草稿并去确认');
  });

  it('加载失败展示错误与重试，不回退为无行程且不提交；重试成功后恢复草稿导入', async () => {
    const bundle = vi
      .fn()
      .mockRejectedValueOnce(new Error('服务暂不可用'))
      .mockResolvedValueOnce({
        versions: [],
        active: { id: 'v-active' },
        activeDetail: null,
      } as never);
    const services = makeServices(bundle);
    renderImport(services);
    await pasteTrip();

    const activeError = await screen.findByTestId('import-active-error');
    expect(activeError.textContent).toContain('服务暂不可用');
    expect(screen.getByTestId('import-active-hint').textContent).toContain('暂时无法确认当前计划是否已有行程');
    expect(screen.queryByText(/当前计划尚无行程/)).toBeNull();
    expect((screen.getByTestId('import-adopt') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('import-save-draft') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('import-adopt'));
    fireEvent.click(screen.getByTestId('import-save-draft'));
    expect(services.drafts.createDraft).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('import-active-retry'));
    await waitFor(() => expect(bundle).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId('import-active-error')).toBeNull());
    await waitFor(() =>
      expect(screen.getByTestId('import-active-hint').textContent).toContain('当前计划已有行程'),
    );
    expect(screen.queryByTestId('import-adopt')).toBeNull();
    const draftButton = screen.getByTestId('import-save-draft') as HTMLButtonElement;
    expect(draftButton.disabled).toBe(false);

    fireEvent.click(draftButton);
    await waitFor(() => expect(services.drafts.createDraft).toHaveBeenCalledTimes(1));
    expect(services.drafts.createDraft).toHaveBeenCalledWith(
      'plan-1',
      expect.objectContaining({ base_version_id: 'v-active' }),
    );
    expect(await screen.findByText('草稿工作台落点')).toBeTruthy();
  });
});
