/**
 * 计划详情页的存档入口与恢复（Web 侧，轻量服务桩）。
 * ---------------------------------------------------------------
 * - 页头不再有版本切换器 / 历史版本横幅 /「设为当前」；当前行为是「存档」入口；
 * - 点「存档」打开存档面板，可列出命名存档与自动存档；
 * - 恢复存档调用 `restoreArchive`，并刷新当前行程与页头。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

import { buildReferenceTrip } from './support/data/referenceTrip';
import {
  OnlineAuthProvider,
  OnlineServicesProvider,
  PlanDetailPage,
  SessionProvider,
  type AuthPort,
  type ItineraryVersionDetail,
  type ItineraryVersionSummary,
  type OnlineServices,
  type Plan,
} from '@tripatlas/ui/online';
import { createStubServices } from '../../../packages/ui/test/support/serviceStubs';

const PLAN: Plan = {
  id: 'plan_archives',
  owner_user_id: 'local-owner',
  title: '存档语义',
  origin: '杭州',
  destinations: ['婺源'],
  date_from: '2031-05-01',
  date_to: '2031-05-01',
  travelers: 2,
  preferences: [],
  accommodation_standard: '',
  member_roles: [],
  notes: '',
  created_at: '2031-05-01T00:00:00.000Z',
  updated_at: '2031-05-01T00:00:00.000Z',
};

const AUTH: AuthPort = {
  restoreSession: async () => ({
    token: 'test-token',
    user: {
      id: 'local-owner',
      email: 'owner@example.com',
      display_name: 'Owner',
      platform_role: 'user',
      status: 'active',
      created_at: '2031-05-01T00:00:00.000Z',
    },
  }),
  signIn: async () => {
    throw new Error('本用例不涉及登录');
  },
  signUp: async () => {
    throw new Error('本用例不涉及注册');
  },
  signOut: async () => undefined,
};

function makeSummary(overrides: Partial<ItineraryVersionSummary>): ItineraryVersionSummary {
  return {
    id: 'iv_summary',
    version_no: 1,
    source: 'manual',
    created_at: '2031-05-01T00:00:00.000Z',
    is_active: false,
    ...overrides,
  };
}

function makeDetail(version: ItineraryVersionSummary): ItineraryVersionDetail {
  const data = buildReferenceTrip();
  return {
    ...version,
    plan_id: PLAN.id,
    trip: {
      v: 1,
      title: data.title,
      places: {},
      days: [{ title: 'D1', steps: [] }],
    },
    data,
    phases: [],
  };
}

const NAMED = makeSummary({
  id: 'arc_named',
  version_no: 0,
  kind: 'snapshot',
  archive_kind: 'named',
  archive_name: '出发前定稿',
  note: '和同伴确认过的版本',
  created_at: '2031-05-02T10:00:00.000Z',
});

const AUTO = makeSummary({
  id: 'arc_auto',
  version_no: 0,
  kind: 'snapshot',
  archive_kind: 'auto',
  archive_trigger: 'draft_apply',
  created_at: '2031-05-03T10:00:00.000Z',
});

function makeServices() {
  const fail = vi.fn(async (): Promise<never> => {
    throw new Error('not mocked');
  });
  const base = createStubServices(fail);
  const getPlanRecord = vi.fn(async () => PLAN);
  const getItineraryBundle = vi.fn(async () => ({
    versions: [],
    active: null,
    activeDetail: null,
  }));
  const listArchives = vi.fn(async () => [NAMED, AUTO]);
  const restoreArchive = vi.fn(async (_planId: string, archiveId: string) => ({
    version: makeDetail(NAMED),
    auto_archive_id: archiveId === 'arc_named' ? 'arc_before_restore' : null,
  }));
  const services: OnlineServices = {
    ...base,
    plans: { ...base.plans, getPlanRecord },
    members: { ...base.members, listMembers: vi.fn(async () => []) },
    drafts: { ...base.drafts, listDrafts: vi.fn(async () => []) },
    itinerary: {
      ...base.itinerary,
      getItineraryBundle,
      listArchives,
      restoreArchive,
    },
    expenses: {
      ...base.expenses,
      listExpenses: vi.fn(async () => []),
      listExpensesAll: vi.fn(async () => []),
    },
  };
  return { services, getPlanRecord, getItineraryBundle, listArchives, restoreArchive };
}

function renderPage(services: OnlineServices): void {
  render(
    <OnlineAuthProvider auth={AUTH}>
      <SessionProvider>
        <OnlineServicesProvider services={services}>
          <MemoryRouter initialEntries={[`/plans/${PLAN.id}/itinerary`]}>
            <Routes>
              <Route path="/plans/:planId/itinerary" element={<PlanDetailPage />} />
            </Routes>
          </MemoryRouter>
        </OnlineServicesProvider>
      </SessionProvider>
    </OnlineAuthProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('计划详情页 · 存档入口（替代旧版本切换器）', () => {
  it('没有版本切换器 / 历史横幅 /「设为当前」；点「存档」打开面板并列出命名与自动存档', async () => {
    const { services, listArchives } = makeServices();
    renderPage(services);

    const openButton = await screen.findByTestId('archives-open');
    expect(screen.queryByTestId('version-switcher')).toBeNull();
    expect(screen.queryByTestId('version-history-banner')).toBeNull();
    expect(screen.queryByTestId('itinerary-unsealed-banner')).toBeNull();
    expect(screen.queryByText(/设为当前/)).toBeNull();
    expect(screen.queryByText(/正在查看 v/)).toBeNull();
    expect(screen.queryByText(/当前为 v/)).toBeNull();
    expect(listArchives).not.toHaveBeenCalled();

    fireEvent.click(openButton);
    await screen.findByTestId('archives-panel');
    await waitFor(() => expect(listArchives).toHaveBeenCalledWith(PLAN.id));

    // 命名存档直接列出；自动存档折叠在「自动存档」分组里，展开后可看到。
    expect(await screen.findByTestId('archive-item-arc_named')).toBeTruthy();
    expect(screen.getByTestId('archive-item-arc_named').textContent).toContain('出发前定稿');
    expect(screen.getByTestId('archive-item-arc_named').textContent).toContain('和同伴确认过的版本');

    fireEvent.click(screen.getByTestId('archives-auto-toggle'));
    expect(await screen.findByTestId('archive-item-arc_auto')).toBeTruthy();
    expect(screen.getByTestId('archive-item-arc_auto').textContent).toContain('应用草稿前');
    expect(screen.getByTestId('archives-named-section').textContent).toContain('1');
    expect(screen.getByTestId('archives-auto-section').textContent).toContain('1');
  });

  it('恢复存档调用 restoreArchive，并刷新当前行程 / 页头，显示恢复提示', async () => {
    const { services, getPlanRecord, getItineraryBundle, listArchives, restoreArchive } = makeServices();
    renderPage(services);

    fireEvent.click(await screen.findByTestId('archives-open'));
    await screen.findByTestId('archive-item-arc_named');

    const planCallsBefore = getPlanRecord.mock.calls.length;
    const bundleCallsBefore = getItineraryBundle.mock.calls.length;
    const archivesCallsBefore = listArchives.mock.calls.length;

    fireEvent.click(screen.getByTestId('archive-restore-arc_named'));
    const confirm = await screen.findByTestId('archive-restore-confirm');
    expect(screen.getByTestId('archive-restore-dialog').textContent).toContain('出发前定稿');
    fireEvent.click(confirm);

    await waitFor(() => expect(restoreArchive).toHaveBeenCalledWith(PLAN.id, 'arc_named'));
    await waitFor(() => {
      expect(screen.getByTestId('archives-notice').textContent).toContain('已恢复为存档「出发前定稿」');
    });
    // 恢复后刷新当前行程、页头计划数据与存档列表。
    await waitFor(() => expect(getItineraryBundle.mock.calls.length).toBeGreaterThan(bundleCallsBefore));
    await waitFor(() => expect(getPlanRecord.mock.calls.length).toBeGreaterThan(planCallsBefore));
    await waitFor(() => expect(listArchives.mock.calls.length).toBeGreaterThan(archivesCallsBefore));
  });
});
