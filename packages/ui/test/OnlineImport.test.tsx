// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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

/** 合法 Trip v1：昆明 → 大理 3 天 2 晚（与计划日期一致）。 */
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

function makeServices(): OnlineServices {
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
      getItineraryBundle: vi.fn(async () => ({ versions: [], active: null, activeDetail: null })),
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
        id: 'draft-1', plan_id: 'plan-1', base_version_id: null, base_version_no: 0, status: 'pending' as const,
        source_channel: 'manual' as const, created_at: '2031-01-01T00:00:00.000Z',
        expires_at: '2031-01-02T00:00:00.000Z', expired: false, adopted_version_id: null, issues_count: 0,
        conflict: null,
      })),
      adoptDraft: vi.fn(async () => ({}) as never),
    },
  };
}

describe('共享在线页面 · Trip v1 JSON 导入', () => {
  it('只通过注入服务读取计划、以 Trip v1 作者态创建并采纳草稿后跳转行程页', async () => {
    const services = makeServices();
    render(
      <OnlineAuthProvider auth={auth}>
        <SessionProvider>
          <OnlineServicesProvider services={services}>
            <MemoryRouter initialEntries={['/plans/plan-1/import']}>
              <Routes>
                <Route path="/plans/:planId/import" element={<ImportPage />} />
                <Route path="/plans/:planId/itinerary" element={<div>行程页落点</div>} />
              </Routes>
            </MemoryRouter>
          </OnlineServicesProvider>
        </SessionProvider>
      </OnlineAuthProvider>,
    );

    const textarea = await screen.findByPlaceholderText(/v": 1/);
    fireEvent.change(textarea, { target: { value: JSON.stringify({ trip: TRIP }) } });
    const result = await screen.findByTestId('import-result');
    expect(result.textContent).toContain('大理三日');
    expect(result.textContent).toContain('已通过 Trip v1 校验：3 天 · 3 个地点');
    await waitFor(() => expect(screen.getByText(/当前计划尚无行程/)).toBeTruthy());

    const adoptButton = screen.getByRole('button', { name: '确认导入' }) as HTMLButtonElement;
    expect(adoptButton.disabled).toBe(false);
    fireEvent.click(adoptButton);

    await waitFor(() => expect(services.plans.getPlan).toHaveBeenCalledWith('plan-1'));
    await waitFor(() => expect(services.drafts.adoptDraft).toHaveBeenCalledWith('draft-1'));
    expect(services.drafts.createDraft).toHaveBeenCalledWith(
      'plan-1',
      expect.objectContaining({
        trip: expect.objectContaining({ v: 1, title: '大理三日' }),
        source_channel: 'manual',
        base_version_id: null,
      }),
    );
    expect(await screen.findByText('行程页落点')).toBeTruthy();
  });
});
