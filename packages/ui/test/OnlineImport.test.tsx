// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TripData } from '@tripatlas/core/types';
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

const TRIP: TripData = {
  contract_version: '2.0',
  renderer_version: '1.5',
  title: '大理三日',
  subtitle: '昆明出发 · 3 天',
  meta: { travelers: 2, origin: '昆明', destinations: ['大理'], date_from: '', date_to: '', days: 1, nights: 0 },
  overview: { kpis: [], route: [], decisions: [] },
  stays: [],
  reminders: [],
  days: [{ day_no: 1, title: '抵达大理', place_keys: [], slots: { morning: '集合', afternoon: '古城', evening: '夜游' } }],
  places: [],
  place_infos: {},
  ratings: {},
  meals: {},
  segments: [],
  transit_details: {},
  budget_items: [],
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
      listVersions: vi.fn(async () => []),
      getActiveItinerary: vi.fn(async () => null),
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
        id: 'draft-1', plan_id: 'plan-1', base_version_no: 0, status: 'pending' as const,
        source_channel: 'inbox_json' as const, created_at: '2031-01-01T00:00:00.000Z',
        expires_at: '2031-01-02T00:00:00.000Z', expired: false, adopted_version_id: null, issues_count: 0,
        conflict: null,
      })),
      adoptDraft: vi.fn(async () => ({}) as never),
    },
  };
}

describe('共享在线页面 · 导入检查站', () => {
  it('只通过注入服务读取计划、创建并采纳草稿后跳转行程页', async () => {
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

    fireEvent.change(await screen.findByTestId('import-textarea'), {
      target: { value: JSON.stringify({ trip: TRIP }) },
    });
    await waitFor(() => expect(screen.getByTestId('inbox-tier').textContent).toBe('能采纳'));
    await waitFor(() => expect(screen.getByTestId('inbox-adopt').hasAttribute('disabled')).toBe(false));
    fireEvent.click(screen.getByTestId('inbox-adopt'));

    await waitFor(() => expect(services.plans.getPlan).toHaveBeenCalledWith('plan-1'));
    expect(services.drafts.createDraft).toHaveBeenCalledWith(
      'plan-1',
      expect.objectContaining({ payload: expect.objectContaining({ title: '样例计划' }) }),
    );
    expect(services.drafts.adoptDraft).toHaveBeenCalledWith('draft-1');
    expect(await screen.findByText('行程页落点')).toBeTruthy();
  });
});
