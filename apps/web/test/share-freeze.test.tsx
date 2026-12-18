/**
 * 分享出口与快照语义（§2.10）+ 分享页地图开关。
 * ---------------------------------------------------------------
 * - 分享对话框能选「冻结当前版本」/「在地图上看」，选择真的变成数据层参数与请求体；
 * - 页头「分享」菜单里只有「复制分享链接」，没有「下载单文件 HTML」；
 * - 分享页地图开关来自服务端 DTO（`public_meta.show_map`），不再本地构造 DTO。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

import { TeamTab } from '../src/pages/TeamTab';
import { PlanDetailPage } from '../src/pages/PlanDetailPage';
import { SharePage } from '../src/pages/SharePage';
import { getPublicPlan } from '../src/services/http/onlineApi';
import { createShareLink, listShareLinks } from '../src/services/http/onlineApi';
import { toCreateShareLinkBody } from '../src/services/http/share';
import { SessionProvider } from '../src/hooks/useSession';
import { persistSession } from '../src/data/session';
import { fakeServer } from './support/fakeServer';
import { buildEditTrip } from './support/editHarness';
import type { Permissions } from '../src/hooks/usePermissions';
import type { PublicPlanDTO } from '../src/data/types';

// 只替换分享相关的两三个函数；其余（getPlan / listMembers / getItineraryBundle）保持真实，
// 让页头用例跑真实数据链路（经 fakeServer）。
vi.mock('../src/services/http/onlineApi', async () => {
  const actual = await vi.importActual<typeof import('../src/services/http/onlineApi')>(
    '../src/services/http/onlineApi',
  );
  return {
    ...actual,
    createShareLink: vi.fn(),
    listShareLinks: vi.fn(async () => []),
    getPublicPlan: vi.fn(),
  };
});

const PLAN_ID = 'plan_share';
const NOW = '2031-01-01T00:00:00.000Z';

/** 拥有全部能力的权限桩。 */
function makePermissions(): Permissions {
  return {
    role: 'owner',
    isMember: true,
    isOwner: true,
    isAdmin: false,
    isParticipant: false,
    isSuperAdmin: false,
    capabilities: [],
    can: () => true,
    canEditExpense: () => true,
    canDeleteExpense: () => true,
    members: [],
    loading: false,
    error: null,
    refresh: async () => undefined,
  } as unknown as Permissions;
}

/** 构造一份公开 DTO 字面量（不经任何本地构造器）。 */
function makeDto(showMap: boolean): PublicPlanDTO {
  const trip = buildEditTrip();
  return {
    plan_public: {
      title: trip.title,
      subtitle: '测试副标题',
      meta: {
        headcount: trip.meta.travelers,
        origin: trip.meta.origin,
        destinations: trip.meta.destinations,
        start_date: trip.meta.date_from,
        end_date: trip.meta.date_to,
        days: trip.meta.days,
        nights: trip.meta.nights,
      },
    },
    itinerary: {
      contract_version: trip.contract_version,
      renderer_version: trip.renderer_version,
      title: trip.title,      meta: trip.meta,
      overview: trip.overview,
      stays: trip.stays,
      reminders: trip.reminders,
      days: trip.days,
      places: trip.places,
      place_infos: trip.place_infos,
      ratings: trip.ratings,
      meals: trip.meals,
      segments: trip.segments,
      transit_details: trip.transit_details,
      phases: [],
    },
    public_meta: {
      share_id: 'sl_1',
      generated_at: NOW,
      includes_budget: false,
      show_members: false,
      include_notes: true,
      show_map: showMap,
      renderer_version: trip.renderer_version,
      contract_version: trip.contract_version,
      read_only: true,
    },
  };
}

describe('分享对话框：快照语义与地图开关', () => {
  beforeEach(() => {
    fakeServer.install();
    fakeServer.reset();
    localStorage.clear();
    vi.mocked(listShareLinks).mockResolvedValue([]);
    vi.mocked(createShareLink).mockResolvedValue({
      id: 'sl_1',
      plan_id: PLAN_ID,
      token: 'tok_1',
      url: 'http://localhost/s/tok_1',
      include_budget: true,
      show_members: false,
      include_notes: true,
      has_password: false,
      view_count: 0,
      revoked: false,
      created_at: NOW,
      created_by: '',
      mode: 'frozen',
      frozen_version_id: 'iv_1',
      show_map: false,
    });
  });

  afterEach(() => {
    fakeServer.uninstall();
  });

  it('选「冻结当前版本」+ 关掉「在地图上看」→ createShareLink 收到 mode/show_map', async () => {
    render(
      <MemoryRouter>
        <SessionProvider>
          <TeamTab planId={PLAN_ID} permissions={makePermissions()} />
        </SessionProvider>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByTestId('create-share-link'));

    expect((screen.getByTestId('share-mode-latest') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('share-show-map') as HTMLInputElement).checked).toBe(true);

    fireEvent.click(screen.getByTestId('share-mode-frozen'));
    fireEvent.click(screen.getByTestId('share-show-map'));
    expect((screen.getByTestId('share-mode-frozen') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('share-show-map') as HTMLInputElement).checked).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: '创建' }));

    await waitFor(() => expect(createShareLink).toHaveBeenCalledTimes(1));
    const [, options] = vi.mocked(createShareLink).mock.calls[0]!;
    expect(options.mode).toBe('frozen');
    expect(options.show_map).toBe(false);
  });

  it('请求体映射：mode 与 show_map 真的进 JSON（服务端 schema 是 .strict）', () => {
    const frozen = toCreateShareLinkBody({
      include_budget: true,
      show_members: false,
      include_notes: true,
      mode: 'frozen',
      show_map: false,
    });
    expect(frozen).toMatchObject({ mode: 'frozen', show_map: false });
    expect(frozen).not.toHaveProperty('expires_at');

    const defaults = toCreateShareLinkBody({
      include_budget: true,
      show_members: false,
      include_notes: true,
    });
    expect(defaults).not.toHaveProperty('mode');
    expect(defaults).not.toHaveProperty('show_map');
  });
});

describe('页头导出菜单只剩「复制分享链接」', () => {
  beforeEach(() => {
    fakeServer.install();
    fakeServer.reset();
    localStorage.clear();

    const { token, user } = fakeServer.loginAs('owner@trip.local');
    void token;
    persistSession({ token, user });
    fakeServer.seed({
      plans: [
        {
          id: PLAN_ID,
          owner_user_id: user.id,
          name: '分享出口样例行',
          origin: '杭州',
          destinations: ['大理'],
          headcount: 2,
          start_date: '2031-05-01',
          end_date: '2031-05-02',
          preferences: {},
          revision: 1,
          status: 'active',
          created_at: NOW,
          updated_at: NOW,
        },
      ],
      members: [
        {
          id: 'mem_share_owner',
          plan_id: PLAN_ID,
          user_id: user.id,
          display_name: '我',
          role: 'owner',
          contact: 'none',
          joined_at: NOW,
          status: 'active',
          seq: 1,
        },
      ],
      versions: [
        {
          id: 'iv_share',
          plan_id: PLAN_ID,
          version_no: 1,
          source: 'import',
          fingerprint: 'fp1',
          contract_version: '2.0',
          renderer_version: '1.5',
          is_active: true,
          created_at: NOW,
          data: buildEditTrip() as unknown as Record<string, unknown>,
          phases: [],
        },
      ],
    });
  });

  afterEach(() => {
    fakeServer.uninstall();
  });

  it('菜单里有「复制分享链接」，没有「下载单文件 HTML」', async () => {
    render(
      <MemoryRouter initialEntries={[`/plans/${PLAN_ID}/itinerary`]}>
        <SessionProvider>
          <Routes>
            <Route path="/plans/:planId/:tab" element={<PlanDetailPage />} />
          </Routes>
        </SessionProvider>
      </MemoryRouter>,
    );

    const trigger = await waitFor(() => screen.getByTestId('export-button'), { timeout: 10000 });
    expect(trigger.textContent).toContain('分享');

    fireEvent.click(trigger);
    expect(await screen.findByTestId('copy-share-link')).toBeTruthy();
    expect(screen.queryByText(/下载单文件/)).toBeNull();
  });
});

describe('分享页「在地图上看」开关', () => {
  /** 渲染分享路由。 */
  const renderShare = (): ReturnType<typeof render> =>
    render(
      <MemoryRouter initialEntries={['/s/tok_1']}>
        <Routes>
          <Route path="/s/:token" element={<SharePage />} />
        </Routes>
      </MemoryRouter>,
    );

  afterEach(() => {
    cleanup();
  });

  it('show_map = false → 不渲染地图区域', async () => {
    vi.mocked(getPublicPlan).mockResolvedValue(makeDto(false));
    const view = renderShare();

    expect(await screen.findByText('你正在查看只读分享视图')).toBeTruthy();
    await waitFor(() => expect(view.container.querySelector('#app')).toBeTruthy(), { timeout: 10000 });

    const mapEl = view.container.querySelector<HTMLElement>('#map');
    expect(mapEl?.style.display).toBe('none');
    expect(view.container.querySelector('[data-testid="map-canvas"]')).toBeNull();
  });

  it('show_map = true → 地图区域照旧渲染', async () => {
    vi.mocked(getPublicPlan).mockResolvedValue(makeDto(true));
    const view = renderShare();

    expect(await screen.findByText('你正在查看只读分享视图')).toBeTruthy();
    await waitFor(() => expect(view.container.querySelector('#app')).toBeTruthy(), { timeout: 10000 });

    const mapEl = view.container.querySelector<HTMLElement>('#map');
    expect(mapEl?.style.display).not.toBe('none');
  });
});
