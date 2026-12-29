import {
  TestAppProviders,
  TestSession,
  webOnlineServices,
  withTestServices,
} from './support/webHarness';
/**
 * 分享出口与快照语义（§2.10）+ 分享页地图开关。
 * ---------------------------------------------------------------
 * - 分享对话框保留「冻结当前版本」等精简选项，默认值真的变成数据层参数与请求体；
 * - 页头「分享」菜单里只有「复制分享链接」，没有「下载单文件 HTML」；
 * - 分享页地图开关来自服务端 DTO（`public_meta.show_map`），不再本地构造 DTO。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useMemo } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useRoutes } from 'react-router-dom';

import { TeamTab as SharedTeamTab } from '@tripatlas/ui/online';
const TeamTab = withTestServices(SharedTeamTab);
import { OnlineServicesProvider, createOnlineRoutes } from '@tripatlas/ui/online';
import { SharePage as SharedSharePage } from '@tripatlas/ui/online';
const SharePage = withTestServices(SharedSharePage);
import { getPublicPlan } from '../src/services/http/onlineApi';
import { createShareLink, listShareLinks } from '../src/services/http/onlineApi';
import { toCreateShareLinkBody } from '../src/services/http/share';

import { persistSession } from './support/data/session';
import { fakeServer } from './support/fakeServer';
import { buildEditTrip } from './support/editHarness';
import type { OnlineServices, Permissions } from '@tripatlas/ui/online';
import type { PublicPlanDTO } from '@tripatlas/ui/online';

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
    ready: true,
    forbidden: false,
    refresh: async () => undefined,
  } as unknown as Permissions;
}

/** 构造一份公开 DTO 字面量（不经任何本地构造器）。 */
function makeDto(showMap: boolean, includesBudget = false): PublicPlanDTO {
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
      title: trip.title,
      meta: trip.meta,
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
    ...(includesBudget ? { budget_items: trip.budget_items } : {}),
    public_meta: {
      share_id: 'sl_1',
      generated_at: NOW,
      includes_budget: includesBudget,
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

  it('精简后的创建对话框：默认含预算/显示地图/含备注/不含成员名单/7 天有效期；可切冻结版本', async () => {
    render(
      <MemoryRouter>
        <TestAppProviders>
          <TeamTab planId={PLAN_ID} permissions={makePermissions()} />
        </TestAppProviders>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByTestId('create-share-link'));

    expect((screen.getByTestId('share-mode-latest') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('share-include-budget') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('share-show-members') as HTMLInputElement).checked).toBe(false);
    expect(screen.getByTestId('share-expires-date')).toBeTruthy();
    // 旧选项已移除
    expect(screen.queryByTestId('share-show-map')).toBeNull();
    expect(screen.queryByText('包含备注')).toBeNull();
    expect(screen.queryByText('在地图上看')).toBeNull();

    fireEvent.click(screen.getByTestId('share-mode-frozen'));
    expect((screen.getByTestId('share-mode-frozen') as HTMLInputElement).checked).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: '创建' }));

    await waitFor(() => expect(createShareLink).toHaveBeenCalledTimes(1));
    const [, options] = vi.mocked(createShareLink).mock.calls[0]!;
    expect(options.mode).toBe('frozen');
    expect(options.show_map).toBe(true);
    expect(options.include_notes).toBe(true);
    expect(options.include_budget).toBe(true);
    expect(options.show_members).toBe(false);
    // 默认 7 天后的本地 23:59:59 → ISO 字符串
    expect(typeof options.expires_at).toBe('string');
    expect(Number.isNaN(Date.parse(String(options.expires_at)))).toBe(false);
    expect(Date.parse(String(options.expires_at))).toBeGreaterThan(Date.now() + 6 * 86_400_000);
  });

  it('请求体映射：mode / show_map 进 JSON；清空有效期显式发送 expires_at: null', () => {
    const frozen = toCreateShareLinkBody({
      include_budget: true,
      show_members: false,
      include_notes: true,
      mode: 'frozen',
      show_map: false,
    });
    expect(frozen).toMatchObject({ mode: 'frozen', show_map: false });
    expect(frozen).not.toHaveProperty('expires_at');

    const permanent = toCreateShareLinkBody({
      include_budget: true,
      show_members: false,
      include_notes: true,
      expires_at: null,
    });
    expect(permanent.expires_at).toBeNull();
    expect(JSON.parse(JSON.stringify(permanent))).toHaveProperty('expires_at', null);

    const defaults = toCreateShareLinkBody({
      include_budget: true,
      show_members: false,
      include_notes: true,
    });
    expect(defaults).not.toHaveProperty('mode');
    expect(defaults).not.toHaveProperty('show_map');
  });
});

describe('团队分享预览与页头快捷复制', () => {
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
            display_name: '演示领队',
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

  const PLAN_ROUTES = createOnlineRoutes();
  it('八种分享范围按公开页渲染；预览不访问链接，返回保留密码和时限，仅最终提交写入', async () => {
    vi.mocked(createShareLink).mockClear();
    vi.mocked(getPublicPlan).mockClear();
    render(
      <MemoryRouter>
        <TestAppProviders>
          <TeamTab planId={PLAN_ID} permissions={makePermissions()} />
        </TestAppProviders>
      </MemoryRouter>,
    );
    const click = (id: string): void => { fireEvent.click(screen.getByTestId(id)); };
    fireEvent.click(await screen.findByTestId('create-share-link'));
    await screen.findByTestId('share-preview');
    click('share-expires-permanent');
    const password = (): HTMLInputElement => screen.getByLabelText('访问密码（可选）');
    fireEvent.change(password(), { target: { value: '123' } });
    expect((screen.getByTestId('share-submit') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(password(), { target: { value: '082619' } });
    for (const mode of ['latest', 'frozen']) {
      click(`share-mode-${mode}`);
      for (const budget of [true, false]) {
        for (const members of [false, true]) {
          for (const [id, value] of [['share-include-budget', budget], ['share-show-members', members]] as const) {
            if ((screen.getByTestId(id) as HTMLInputElement).checked !== value) click(id);
          }
          const summary = screen.getByTestId('share-scope').textContent;
          expect(summary).toContain(mode === 'latest' ? '之后的行程改动也会展示给对方' : '版本 v1');
          expect(summary).toContain(budget ? '包含预算估算' : '不含预算估算');
          expect(summary).toContain(members ? '显示同行人昵称' : '隐藏同行人昵称');
          click('share-preview');
          const dialog = await screen.findByTestId('share-preview-dialog');
          expect(dialog.querySelector('[data-tab-key="tab-stay"]')).not.toBeNull();
          expect(Boolean(dialog.querySelector('[data-tab-key="tab-cost"]'))).toBe(budget);
          expect(dialog.textContent?.includes('演示领队')).toBe(members);
          expect(dialog.innerHTML).not.toContain('082619');
          expect(dialog.innerHTML).not.toContain('mem_share_owner');
          expect(dialog.querySelector('input[type="password"]')).toBeNull();
          expect(screen.queryByTestId('share-submit')).toBeNull();
          click('share-preview-back');
          expect(password().type).toBe('password');
          expect(password().value).toBe('082619');
          expect(screen.queryByTestId('share-expires-permanent')).toBeNull();
        }
      }
    }
    expect(getPublicPlan).not.toHaveBeenCalled();
    expect(createShareLink).not.toHaveBeenCalled();
    click('share-submit');
    await waitFor(() => expect(createShareLink).toHaveBeenCalledTimes(1));
    expect(createShareLink).toHaveBeenCalledWith(PLAN_ID, expect.objectContaining({
      mode: 'frozen', show_members: true, include_budget: false, password: '082619', expires_at: null,
    }));
  });
  function PlanWorkspaceRoutes(): JSX.Element | null {
    const routes = useMemo(() => PLAN_ROUTES, []);
    return useRoutes(routes);
  }

  it('页头直接复制「含预算分享链接」，没有分享二级菜单或「下载单文件 HTML」', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    vi.mocked(listShareLinks).mockResolvedValue([
      {
        id: 'sl_reuse',
        plan_id: PLAN_ID,
        token: 'tok_reuse',
        include_budget: true,
        show_members: false,
        include_notes: true,
        has_password: false,
        view_count: 0,
        revoked: false,
        created_at: NOW,
        created_by: '',
        mode: 'frozen',
        frozen_version_id: 'iv_share',
        show_map: true,
      },
    ]);
    render(
      <MemoryRouter initialEntries={[`/plans/${PLAN_ID}/itinerary`]}>
        <TestAppProviders>
          <PlanWorkspaceRoutes />
        </TestAppProviders>
      </MemoryRouter>,
    );

    const trigger = await waitFor(() => screen.getByTestId('export-button'), { timeout: 10000 });
    expect(trigger.textContent).toBe('复制分享链接');
    expect(trigger.getAttribute('title')).not.toContain('含预算');
    expect(trigger.getAttribute('title')).toContain('固定当前生效版本');

    fireEvent.click(trigger);
    expect(await screen.findByTestId('share-copy-notice')).toBeTruthy();
    expect(await screen.findByText('已复制分享链接')).toBeTruthy();
    expect(screen.queryByTestId('share-menu')).toBeNull();
    expect(screen.queryByTestId('copy-share-link')).toBeNull();
    expect(screen.queryByText(/下载单文件/)).toBeNull();
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('/s/tok_reuse'));
    expect(createShareLink).not.toHaveBeenCalled();
  });

  function renderDetailWithSync(status: { pendingCount: number; openConflictCount: number }) {
    const readStatus = vi.fn(async () => status);
    const sync = { readStatus } as unknown as NonNullable<OnlineServices['sync']>;
    render(
      <MemoryRouter initialEntries={[`/plans/${PLAN_ID}/itinerary`]}>
        <TestSession>
          <OnlineServicesProvider services={{ ...webOnlineServices, sync }}>
            <PlanWorkspaceRoutes />
          </OnlineServicesProvider>
        </TestSession>
      </MemoryRouter>,
    );
    return { readStatus };
  }

  it('本机有待同步修改或冲突时阻止分享并显示常驻提示与同步/冲突动作', async () => {
    vi.mocked(listShareLinks).mockClear();
    vi.mocked(createShareLink).mockClear();
    const { readStatus } = renderDetailWithSync({ pendingCount: 2, openConflictCount: 1 });

    fireEvent.click(await screen.findByTestId('export-button'));

    await waitFor(() => expect(readStatus).toHaveBeenCalledTimes(1));
    const notice = await screen.findByTestId('share-sync-gate-notice');
    expect(notice.textContent).toContain('本机还有2 条修改待同步、1 个冲突待处理');
    expect(screen.getByTestId('share-sync-now').textContent).toContain('立即同步');
    expect(screen.getByTestId('share-view-conflicts').textContent).toContain('查看冲突');
    expect(listShareLinks).not.toHaveBeenCalled();
    expect(createShareLink).not.toHaveBeenCalled();
  });

  it('同步状态干净时允许创建冻结当前行程的分享链接', async () => {
    vi.mocked(listShareLinks).mockClear();
    vi.mocked(listShareLinks).mockResolvedValue([]);
    vi.mocked(createShareLink).mockClear();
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
      frozen_version_id: 'iv_share',
      show_map: true,
    });
    const { readStatus } = renderDetailWithSync({ pendingCount: 0, openConflictCount: 0 });

    fireEvent.click(await screen.findByTestId('export-button'));

    await waitFor(() => expect(readStatus).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(createShareLink).toHaveBeenCalledTimes(1));
    expect(vi.mocked(createShareLink).mock.calls[0]?.[1]).toMatchObject({
      mode: 'frozen',
      include_budget: true,
      show_map: true,
    });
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

  it('includes_budget = false 时分享页不渲染「预算」页签；为 true 时照常渲染', async () => {
    vi.mocked(getPublicPlan).mockResolvedValue(makeDto(true, false));
    const noBudget = renderShare();
    expect(await screen.findByText('你正在查看只读分享视图')).toBeTruthy();
    await waitFor(() => expect(noBudget.container.querySelector('#app')).toBeTruthy(), { timeout: 10000 });
    expect(noBudget.container.querySelector('[data-tab-key="tab-cost"]')).toBeNull();
    expect(noBudget.container.querySelector('#costpanel')).toBeNull();
    expect(noBudget.container.querySelector('label[data-tab-key="tab-cost"]')).toBeNull();
    expect(noBudget.container.querySelector('[data-tab-key="tab-stay"]')).not.toBeNull();
    cleanup();

    vi.mocked(getPublicPlan).mockResolvedValue(makeDto(true, true));
    const withBudget = renderShare();
    expect(await screen.findByText('你正在查看只读分享视图')).toBeTruthy();
    await waitFor(() => expect(withBudget.container.querySelector('#app')).toBeTruthy(), { timeout: 10000 });
    expect(withBudget.container.querySelector('[data-tab-key="tab-cost"]')).not.toBeNull();
  });
});
