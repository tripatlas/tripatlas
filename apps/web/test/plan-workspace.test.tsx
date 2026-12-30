/**
 * 计划工作区集成行为：
 * - 持久壳 DOM 稳定、不重复拉取 plan/permissions/bundle；
 * - 权限延迟/失败重试/竞态、只读成员空行程、只读深链 /drafts 重定向；
 * - 移动端 ⋯ 菜单顺序/分组/关闭时不渲染菜单项、草稿角标可访问名称；
 * - 空行程仍提供资料/删除/同步，删除后回到 /plans 且不残留被删计划。
 */
import { useMemo, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, Link, MemoryRouter, RouterProvider, useLocation, useRoutes } from 'react-router-dom';
import {
  OnlineAuthProvider,
  OnlineServicesProvider,
  SessionProvider,
  createLocalAuthPort,
  createOnlineRoutes,
  getHostPort,
  setHostPort,
  TEXT_INPUT_TESTID,
  setPlanActionsWidthForTests,
  usePermissions,
  type Member,
  type OnlineServices,
  type Plan,
  type Permissions,
} from '@tripatlas/ui/online';
import { createBackHandlerController } from '../../../packages/ui/src/online/lib/backHandler';
import { createStubServices } from '../../../packages/ui/test/support/serviceStubs';
import {
  ensurePlanWorkspaceData,
  peekPrefetchedPlanBundle,
  peekPrefetchedPlanMembers,
  peekPrefetchedPlanRecord,
  prefetchPlanWorkspaceData,
} from '../../../packages/ui/src/online/lib/prefetchWorkspace';
import { buildEditTripV1, makeVersion, makePlan, textHostOfEid } from './support/editHarness';

vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

const PLAN_ROUTES = createOnlineRoutes();
const AUTH = createLocalAuthPort();

const OWNER_MEMBER: Member = {
  id: 'mem_owner',
  plan_id: 'plan_edit',
  user_id: 'local-owner',
  display_name: '我',
  role: 'owner',
  contact: 'none',
  joined_at: '2031-05-01T00:00:00.000Z',
  status: 'active',
  seq: 1,
};

function makePlanRecord(overrides: Partial<Plan> = {}): Plan {
  return {
    ...makePlan(),
    id: 'plan_edit',
    owner_user_id: 'local-owner',
    title: '工作区计划 · 长标题回归',
    ...overrides,
  };
}

function makeSync() {
  return {
    readStatus: vi.fn(async () => ({ binding: 'bound', pendingCount: 0, openConflictCount: 0 })),
    syncNow: vi.fn(async () => ({ ok: true, message: '同步完成' })),
    subscribe: vi.fn(() => () => undefined),
  };
}

function makeServices(overrides: Partial<OnlineServices> = {}): OnlineServices {
  const fail = vi.fn(async (): Promise<never> => {
    throw new Error('not mocked');
  });
  const base = createStubServices(fail);
  const version = makeVersion();
  return {
    ...base,
    plans: {
      ...base.plans,
      getPlanRecord: vi.fn(async () => makePlanRecord()),
      deletePlan: vi.fn(async () => undefined),
      listSyncConflicts: vi.fn(async () => []),
      ...(overrides.plans ?? {}),
    },
    members: {
      ...base.members,
      listMembers: vi.fn(async () => [OWNER_MEMBER]),
      ...(overrides.members ?? {}),
    },
    itinerary: {
      ...base.itinerary,
      getItineraryBundle: vi.fn(async () => ({
        versions: [version],
        active: version,
        activeDetail: version,
      })),
      ...(overrides.itinerary ?? {}),
    },
    expenses: {
      ...base.expenses,
      listExpenses: vi.fn(async () => []),
      listExpensesAll: vi.fn(async () => []),
      ...(overrides.expenses ?? {}),
    },
    drafts: {
      ...base.drafts,
      listDrafts: vi.fn(async () => []),
      ...(overrides.drafts ?? {}),
    },
    ...overrides,
  };
}

function LocationProbe(): JSX.Element {
  const location = useLocation();
  return (
    <output data-testid="location-probe" data-pathname={location.pathname} data-search={location.search}>
      {location.pathname}
    </output>
  );
}

function RoutesWithProbe(): JSX.Element | null {
  const routes = useMemo(() => PLAN_ROUTES, []);
  return (
    <>
      {useRoutes(routes)}
      <LocationProbe />
    </>
  );
}

function renderWorkspace(
  services: OnlineServices,
  initialEntry = '/plans/plan_edit/itinerary',
): void {
  render(
    <OnlineAuthProvider auth={AUTH}>
      <SessionProvider>
        <OnlineServicesProvider services={services}>
          <MemoryRouter initialEntries={[initialEntry]}>
            <RoutesWithProbe />
          </MemoryRouter>
        </OnlineServicesProvider>
      </SessionProvider>
    </OnlineAuthProvider>,
  );
}

function setMobileViewport(): () => void {
  const previous = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query.includes('max-width') || query.includes('pointer: fine'),
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  return () => {
    window.matchMedia = previous;
  };
}

afterEach(() => {
  setPlanActionsWidthForTests(null);
  cleanup();
});

describe('计划工作区持久壳', () => {
  it.each(['owner', 'participant'] as const)('无日期行程：%s 的设置日期入口遵守资料权限和离开保护', async (role) => {
    const services = makeServices();
    const plan = makePlanRecord();
    delete plan.date_from;
    delete plan.date_to;
    const version = makeVersion();
    for (const day of version.data.days) delete day.date;
    services.plans.getPlanRecord = vi.fn(async () => plan);
    services.members.listMembers = vi.fn(async () => [{ ...OWNER_MEMBER, role }]);
    services.itinerary.getItineraryBundle = vi.fn(async () => ({ versions: [version], active: version, activeDetail: version }));
    const itinerary = '/plans/plan_edit/itinerary';
    const router = createMemoryRouter(PLAN_ROUTES, { initialEntries: [itinerary] });
    render(<OnlineAuthProvider auth={AUTH}><SessionProvider><OnlineServicesProvider services={services}>
      <RouterProvider router={router} />
    </OnlineServicesProvider></SessionProvider></OnlineAuthProvider>);
    await screen.findAllByTestId('record-button');
    expect(screen.queryByTestId('record-day-button')).toBeNull();
    if (role === 'participant') {
      expect(screen.queryByText('设置日期')).toBeNull();
      return;
    }
    fireEvent.click(screen.getByTestId('itinerary-edit-toggle'));
    fireEvent.click(textHostOfEid(document.body, 'day:1:slot:morning'));
    fireEvent.click(screen.getByTestId('ti-inline-edit-trigger'));
    const input = screen.getByTestId(TEXT_INPUT_TESTID);
    fireEvent.change(input, { target: { value: '设置日期前的修改' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.click((await screen.findAllByText('设置日期'))[0]!);
    fireEvent.click(await screen.findByTestId('itinerary-leave-cancel'));
    await waitFor(() => expect(screen.queryByTestId('itinerary-leave-dialog')).toBeNull());
    expect(router.state.location.pathname).toBe(itinerary);
    expect(textHostOfEid(document.body, 'day:1:slot:morning').textContent).toBe('设置日期前的修改');
    fireEvent.click(screen.getAllByText('设置日期')[0]!);
    fireEvent.click(await screen.findByTestId('itinerary-leave-discard'));
    await screen.findByTestId('profile-title');
    expect(router.state.location).toMatchObject({ pathname: '/plans/plan_edit/profile', state: { returnTo: itinerary } });
  });

  it('系统返回打开离开确认，再按返回只关闭对话框且保留未保存的行程', async () => {
    const host = getHostPort();
    const go = vi.fn();
    const controller = createBackHandlerController({ getHistoryIdx: () => 1, go });
    setHostPort({ ...host, backHandler: controller });
    try {
      renderWorkspace(makeServices());
      fireEvent.click(await screen.findByTestId('itinerary-edit-toggle'));
      fireEvent.click(textHostOfEid(document.body, 'day:1:slot:morning'));
      fireEvent.click(screen.getByTestId('ti-inline-edit-trigger'));
      const input = screen.getByTestId(TEXT_INPUT_TESTID);
      fireEvent.change(input, { target: { value: '返回时保留的修改' } });
      fireEvent.keyDown(input, { key: 'Enter' });

      // 不等待第一次返回：旧行为会把路由返回一直锁到用户答复。
      let back!: Promise<void>;
      act(() => { back = controller.dispatchBack(); });
      const prompt = await screen.findByTestId('itinerary-leave-dialog');
      expect(within(prompt).getByRole('button', { name: '继续编辑' })).toBe(document.activeElement);
      act(() => { void controller.dispatchBack(); });
      await waitFor(() => expect(screen.queryByTestId('itinerary-leave-dialog')).toBeNull());
      await back;
      expect(go).not.toHaveBeenCalled();
      expect(screen.getByTestId('location-probe').textContent).toBe('/plans/plan_edit/itinerary');
      expect(textHostOfEid(document.body, 'day:1:slot:morning').textContent).toBe('返回时保留的修改');

      fireEvent.click(screen.getByTestId('itinerary-edit-cancel'));
      expect(await screen.findByTestId('itinerary-discard-dialog')).toBeTruthy();
      await act(() => controller.dispatchBack());
      expect(screen.queryByTestId('itinerary-discard-dialog')).toBeNull();
      expect(textHostOfEid(document.body, 'day:1:slot:morning').textContent).toBe('返回时保留的修改');
    } finally {
      cleanup();
      setHostPort(host);
    }
  });

  it('首次定位今天 D3，切到 D4 后往返账单保留选择，仍能一步回今天', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(2031, 4, 3, 12));
      const services = makeServices();
      const trip = buildEditTripV1();
      trip.days.push({ title: '第三天', steps: [] }, { title: '第四天', steps: [] });
      const version = makeVersion(trip);
      services.plans.getPlanRecord = async () => makePlanRecord({ date_to: '2031-05-04' });
      services.itinerary.getItineraryBundle = async () => ({ versions: [version], active: version, activeDetail: version });
      renderWorkspace(services);
      const chip = (day: number) => document.querySelector<HTMLButtonElement>(`#daybar button[data-day="${day}"]`);
      await waitFor(() => expect(chip(3)?.classList.contains('on')).toBe(true));
      fireEvent.click(chip(4)!);
      fireEvent.click(screen.getByTestId('detail-tab-expenses'));
      await waitFor(() => expect(document.querySelector('[data-tab-panel="expenses"]')).toBeTruthy());
      fireEvent.click(screen.getByTestId('detail-tab-itinerary'));
      await waitFor(() => expect(document.querySelector('[data-tab-panel="itinerary"]')?.hasAttribute('hidden')).toBe(false));
      expect(chip(4)?.classList.contains('on')).toBe(true);
      expect(chip(3)?.textContent).toContain('今天');
      fireEvent.click(chip(3)!);
      expect(chip(3)?.classList.contains('on')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('切换四个分区时壳 DOM 不变、复用 plan/permissions/bundle；初始加载不播报，切换后播报', async () => {
    const services = makeServices();
    renderWorkspace(services);

    await waitFor(() => expect(screen.getByTestId('plan-workspace')).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId('detail-tabs')).toBeTruthy());
    await waitFor(() =>
      expect((screen.getByTestId('location-probe') as HTMLElement).dataset.pathname).toBe(
        '/plans/plan_edit/itinerary',
      ),
    );
    await waitFor(() =>
      expect(document.querySelector('[data-testid="trip-render-host"] #app')).toBeTruthy(),
    );

    const header = screen.getByTestId('plan-workspace-header');
    const root = screen.getByTestId('plan-workspace');
    const announcer = screen.getByTestId('route-announcer');
    expect(announcer.textContent).toBe('');
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('工作区计划 · 长标题回归');

    fireEvent.click(screen.getByTestId('detail-tab-expenses'));
    await waitFor(() =>
      expect((screen.getByTestId('location-probe') as HTMLElement).dataset.pathname).toBe(
        '/plans/plan_edit/expenses',
      ),
    );
    await waitFor(() => expect(announcer.textContent).toBe('已切换到记账'));
    expect(screen.getByTestId('plan-workspace-header')).toBe(header);
    expect(screen.getByTestId('plan-workspace')).toBe(root);

    fireEvent.click(screen.getByTestId('detail-tab-team'));
    await waitFor(() =>
      expect((screen.getByTestId('location-probe') as HTMLElement).dataset.pathname).toBe(
        '/plans/plan_edit/team',
      ),
    );
    await waitFor(() => expect(screen.getByTestId('member-row-mem_owner')).toBeTruthy());
    await waitFor(() => expect(announcer.textContent).toBe('已切换到团队'));
    expect(screen.getByTestId('plan-workspace-header')).toBe(header);

    fireEvent.click(screen.getByTestId('detail-tab-itinerary'));
    await waitFor(() =>
      expect((screen.getByTestId('location-probe') as HTMLElement).dataset.pathname).toBe(
        '/plans/plan_edit/itinerary',
      ),
    );
    expect(screen.getByTestId('plan-workspace-header')).toBe(header);

    const plans = services.plans as unknown as { getPlanRecord: ReturnType<typeof vi.fn> };
    const members = services.members as unknown as { listMembers: ReturnType<typeof vi.fn> };
    const itinerary = services.itinerary as unknown as {
      getItineraryBundle: ReturnType<typeof vi.fn>;
    };
    expect(plans.getPlanRecord).toHaveBeenCalledTimes(1);
    expect(members.listMembers).toHaveBeenCalled();
    // 首次进入行程加载一次；切回行程时按激活刷新重新校验一次，保活期间不重复加载。
    expect(itinerary.getItineraryBundle).toHaveBeenCalledTimes(2);
  });

  it('行程键盘焦点按吸顶栏实际位置避让，仅滚动当前侧栏或窄屏宿主', async () => {
    renderWorkspace(makeServices());
    const host = await screen.findByTestId('trip-render-host');
    const side = host.querySelector<HTMLElement>('#side')!;
    const header = side.querySelector<HTMLElement>('.sidehead')!;
    const button = side.querySelector<HTMLElement>('.panel button, .panel summary')!;
    host.getBoundingClientRect = side.getBoundingClientRect = () => new DOMRect(0, 50, 360, 600);
    header.getBoundingClientRect = () => new DOMRect(0, 50, 360, 120);
    button.getBoundingClientRect = () => new DOMRect(20, 90, 44, 32);
    Object.defineProperty(side, 'scrollHeight', { value: 900 });
    side.scrollTop = 200;
    host.scrollTop = 300;
    button.focus();
    expect(side.scrollTop).toBe(120);
    expect(host.scrollTop).toBe(300);

    button.blur();
    Object.defineProperty(side, 'clientHeight', { value: 900 });
    header.getBoundingClientRect = () => new DOMRect(0, 50, 360, 85);
    button.focus();
    expect(side.scrollTop).toBe(120);
    expect(host.scrollTop).toBe(255);
    button.blur();
    fireEvent.focusIn(button);
    expect(host.scrollTop).toBe(255);
  });

  it('移动端深链打开草稿时，权限就绪后挂载的底栏也不能进入焦点顺序', async () => {
    const restore = setMobileViewport();
    try {
      renderWorkspace(makeServices(), '/plans/plan_edit/drafts/draft_1');
      expect((await screen.findByTestId('plan-overlay')).dataset.overlayKind).toBe('draft');
      expect((await screen.findByTestId('detail-tabs')).hasAttribute('inert')).toBe(true);
    } finally {
      restore();
    }
  });

  it('分区保活：切走的分区隐藏 + inert 且不卸载，切回恢复滚动位置并重新校验数据', async () => {
    const listExpenses = vi.fn(async () => []);
    const listExpensesAll = vi.fn(async () => []);
    const listMembers = vi.fn(async () => [OWNER_MEMBER]);
    const services = makeServices({
      expenses: {
        listExpenses,
        listExpensesAll,
      } as unknown as OnlineServices['expenses'],
      members: {
        listMembers,
      } as unknown as OnlineServices['members'],
    });
    renderWorkspace(services);
    await waitFor(() =>
      expect(document.querySelector('[data-testid="trip-render-host"] #app')).toBeTruthy(),
    );
    const itinerary = services.itinerary as unknown as {
      getItineraryBundle: ReturnType<typeof vi.fn>;
    };

    const body = document.getElementById('ta-plan-body') as HTMLElement;
    const itineraryHost = document.querySelector('[data-testid="trip-render-host"]')!;
    const itineraryPanel = document.querySelector('[data-tab-panel="itinerary"]') as HTMLElement;
    expect(itineraryPanel.hasAttribute('hidden')).toBe(false);
    expect(itineraryPanel.hasAttribute('inert')).toBe(false);
    body.scrollTop = 320;

    fireEvent.click(screen.getByTestId('detail-tab-expenses'));
    await waitFor(() =>
      expect(document.querySelector('[data-tab-panel="expenses"]')).toBeTruthy(),
    );
    const expensesPanel = document.querySelector('[data-tab-panel="expenses"]') as HTMLElement;
    expect(document.querySelector('[data-tab-panel="itinerary"]')).toBe(itineraryPanel);
    expect(itineraryPanel.hasAttribute('hidden')).toBe(true);
    expect(itineraryPanel.hasAttribute('inert')).toBe(true);
    expect(expensesPanel.hasAttribute('hidden')).toBe(false);
    expect(body.scrollTop).toBe(0);
    // 切走的分区保持挂载：行程宿主未被卸载重建。
    expect(document.querySelector('[data-testid="trip-render-host"]')).toBe(itineraryHost);
    await waitFor(() => expect(listExpensesAll).toHaveBeenCalled());
    const expenseLoads = listExpenses.mock.calls.length + listExpensesAll.mock.calls.length;
    body.scrollTop = 80;

    // 切到团队再回行程：恢复行程当时的滚动位置。
    fireEvent.click(screen.getByTestId('detail-tab-team'));
    await waitFor(() => expect(screen.getByTestId('member-row-mem_owner')).toBeTruthy(), {
      timeout: 5000,
    });
    expect(expensesPanel.hasAttribute('hidden')).toBe(true);
    expect(expensesPanel.hasAttribute('inert')).toBe(true);
    const itineraryLoadsBeforeReturn = itinerary.getItineraryBundle.mock.calls.length;
    fireEvent.click(screen.getByTestId('detail-tab-itinerary'));
    await waitFor(() =>
      expect(document.querySelector('[data-tab-panel="itinerary"]')?.hasAttribute('hidden')).toBe(false),
    );
    expect(body.scrollTop).toBe(320);
    expect(document.querySelector('[data-testid="trip-render-host"]')).toBe(itineraryHost);
    // 切回行程同样重新校验行程与版本，不保留过期快照。
    await waitFor(() =>
      expect(itinerary.getItineraryBundle.mock.calls.length).toBeGreaterThan(
        itineraryLoadsBeforeReturn,
      ),
    );

    // 切回记账：恢复记账的滚动位置，并重新校验数据（保活不保留过期数据）。
    fireEvent.click(screen.getByTestId('detail-tab-expenses'));
    await waitFor(() =>
      expect(document.querySelector('[data-tab-panel="expenses"]')?.hasAttribute('hidden')).toBe(false),
    );
    expect(body.scrollTop).toBe(80);
    expect(document.querySelector('[data-tab-panel="expenses"]')).toBe(expensesPanel);
    await waitFor(() =>
      expect(listExpenses.mock.calls.length + listExpensesAll.mock.calls.length).toBeGreaterThan(
        expenseLoads,
      ),
    );
  });

  it('覆盖层子页：进入存档预览时工作区不卸载且底层 inert，返回后覆盖层关闭并静默回填', async () => {
    const archive = {
      ...makeVersion(undefined, 3),
      id: 'arc_overlay',
      kind: 'version',
      archive_kind: 'named',
      archive_name: '出发前定稿',
      is_active: false,
    };
    const baseServices = makeServices();
    const getItineraryBundle = vi.fn(async () => {
      const version = makeVersion();
      return { versions: [version], active: version, activeDetail: version };
    });
    const getVersionDetail = vi.fn(async () => archive);
    const listArchives = vi.fn(async () => [archive]);
    const services = makeServices({
      itinerary: {
        ...baseServices.itinerary,
        getItineraryBundle,
        getVersionDetail,
        listArchives,
      } as unknown as OnlineServices['itinerary'],
    });
    render(
      <OnlineAuthProvider auth={AUTH}>
        <SessionProvider>
          <OnlineServicesProvider services={services}>
            <MemoryRouter initialEntries={['/plans/plan_edit/itinerary']}>
              <RoutesWithProbe />
              <Link data-testid="test-open-archive" to="/plans/plan_edit/archives/arc_overlay">
                打开存档预览
              </Link>
            </MemoryRouter>
          </OnlineServicesProvider>
        </SessionProvider>
      </OnlineAuthProvider>,
    );
    await waitFor(() =>
      expect(document.querySelector('[data-testid="trip-render-host"] #app')).toBeTruthy(),
    );
    const workspace = screen.getByTestId('plan-workspace');
    const host = document.querySelector('[data-testid="trip-render-host"]')!;
    const header = document.querySelector('[data-testid="plan-workspace-header"]') as HTMLElement;
    const main = document.getElementById('ta-plan-body') as HTMLElement;
    const bundleCallsBefore = getItineraryBundle.mock.calls.length;

    fireEvent.click(screen.getByTestId('test-open-archive'));
    const overlay = await screen.findByTestId('plan-overlay');
    expect(overlay.getAttribute('data-overlay-kind')).toBe('archive');
    await waitFor(() => expect(screen.getByTestId('archive-preview-page')).toBeTruthy());
    expect(screen.getByTestId('archive-preview-title').textContent).toContain('出发前定稿');
    // 工作区保持挂载（同一 DOM 节点），底层 chrome 不可交互/不可聚焦，文档切到专注态。
    expect(screen.getByTestId('plan-workspace')).toBe(workspace);
    expect(document.querySelector('[data-testid="trip-render-host"]')).toBe(host);
    expect(header.hasAttribute('inert')).toBe(true);
    expect(main.hasAttribute('inert')).toBe(true);
    expect(document.body.dataset.planShell).toBe('focus');
    expect(document.querySelector('[data-tab-panel="itinerary"]')?.hasAttribute('hidden')).toBe(false);
    await waitFor(() => expect(overlay.contains(document.activeElement)).toBe(true));

    fireEvent.click(await screen.findByTestId('archive-preview-back'));
    await waitFor(() => expect(screen.queryByTestId('plan-overlay')).toBeNull());
    await waitFor(() =>
      expect(screen.getByTestId('location-probe').dataset.pathname).toBe('/plans/plan_edit/itinerary'),
    );
    expect(screen.getByTestId('plan-workspace')).toBe(workspace);
    expect(document.querySelector('[data-testid="trip-render-host"]')).toBe(host);
    expect(header.hasAttribute('inert')).toBe(false);
    expect(main.hasAttribute('inert')).toBe(false);
    expect(document.body.dataset.planShell).toBe('workspace');
    // 关闭覆盖层后静默回填（重新拉取 bundle，不切整页 loading 骨架）。
    await waitFor(() => expect(getItineraryBundle.mock.calls.length).toBeGreaterThan(bundleCallsBefore));
    expect(screen.queryByTestId('plan-loading')).toBeNull();
  });

  it('从当前正式版打开路线预览，取消不创建计划或草稿', async () => {
    const services = makeServices();
    const create = vi.fn(async () => ({ id: 'new' }));
    services.plans.createFromRoute = create;
    renderWorkspace(services);
    fireEvent.click(await screen.findByTestId('detail-more'));
    fireEvent.click(await screen.findByTestId('menu-reuse-route'));
    const dialog = await screen.findByRole('dialog', { name: '复用路线' });
    expect(within(dialog).getByRole('region', { name: '路线预览' })).toBeTruthy();
    fireEvent.click(within(dialog).getByText('取消'));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '复用路线' })).toBeNull());
    expect(create).not.toHaveBeenCalled();
  });

  it('仅在提供本机检查能力时从更多菜单检查当前计划，空间待发送数不触发同步', async () => {
    const sync = makeSync();
    sync.readStatus.mockResolvedValue({ binding: 'bound', pendingCount: 3, openConflictCount: 0 });
    const checkPlan = vi.fn(async () => ({ version: 'V2', attachments: [] }));
    renderWorkspace(makeServices({
      offlineCheck: { checkPlan },
      sync: sync as unknown as OnlineServices['sync'],
    }));
    fireEvent.click(await screen.findByTestId('detail-more'));
    fireEvent.click(await screen.findByTestId('menu-offline-check'));
    expect(await screen.findByText('此空间有 3 项待发送，可能包含其他计划。')).toBeTruthy();
    expect(checkPlan).toHaveBeenCalledWith('plan_edit');
    expect(sync.syncNow).not.toHaveBeenCalled();
  });

  it('空行程仍提供资料/删除/同步入口；桌面更多菜单按顺序与分组渲染、关闭时无菜单项', async () => {
    const sync = makeSync();
    const services = makeServices({
      plans: {
        getPlanRecord: vi.fn(async () => makePlanRecord({ sync_bound: true })),
        deletePlan: vi.fn(async () => undefined),
        listSyncConflicts: vi.fn(async () => []),
      } as unknown as OnlineServices['plans'],
      itinerary: {
        getItineraryBundle: vi.fn(async () => ({ versions: [], active: null, activeDetail: null })),
      } as unknown as OnlineServices['itinerary'],
      sync: sync as unknown as OnlineServices['sync'],
    });
    renderWorkspace(services);

    await waitFor(() => expect(screen.getByTestId('detail-tabs')).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId('empty-generate-button')).toBeTruthy());
    expect(screen.queryByTestId('detail-more-menu')).toBeNull();

    fireEvent.click(screen.getByTestId('detail-more'));
    const menu = await screen.findByTestId('detail-more-menu');
    expect(screen.getByTestId('detail-more').getAttribute('aria-expanded')).toBe('true');
    const items = Array.from(menu.querySelectorAll('[role="menuitem"]')).map((node) =>
      node.getAttribute('data-testid'),
    );
    expect(items).toEqual(['menu-profile', 'sync-conflict-sync', 'delete-plan']);
    // 分组切换处渲染 MUI 分隔线。
    expect(menu.querySelectorAll('.MuiDivider-root').length).toBeGreaterThanOrEqual(1);

    fireEvent.keyDown(menu, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('detail-more-menu')).toBeNull());
    expect(screen.queryByTestId('menu-profile')).toBeNull();
    expect(screen.getByTestId('detail-more').getAttribute('aria-expanded')).toBe('false');
  });

  it('移动端菜单含全部动作与分隔线，打开时底栏 inert，12 条草稿可访问名称为真实数量', async () => {
    const restore = setMobileViewport();
    const now = Date.now();
    const drafts = Array.from({ length: 12 }, (_, index) => ({
      id: `d_${index}`,
      plan_id: 'plan_edit',
      status: 'pending',
      expires_at: new Date(now + 60_000 + index * 1000).toISOString(),
      created_at: new Date(now - 1000).toISOString(),
    }));
    const services = makeServices({
      plans: {
        getPlanRecord: vi.fn(async () => makePlanRecord({ sync_bound: true })),
        listSyncConflicts: vi.fn(async () => []),
      } as unknown as OnlineServices['plans'],
      drafts: {
        listDrafts: vi.fn(async () => drafts),
      } as unknown as OnlineServices['drafts'],
      itinerary: {
        getItineraryBundle: vi.fn(async () => ({ versions: [], active: null, activeDetail: null })),
      } as unknown as OnlineServices['itinerary'],
      sync: makeSync() as unknown as OnlineServices['sync'],
    });
    try {
      const version = makeVersion();
      (services.itinerary.getItineraryBundle as ReturnType<typeof vi.fn>).mockResolvedValue({
        versions: [version],
        active: version,
        activeDetail: version,
      });
      renderWorkspace(services);
      await waitFor(() => expect(screen.getByTestId('detail-tabs')).toBeTruthy());
      const draftsTab = await screen.findByTestId('detail-tab-drafts');
      await waitFor(() =>
        expect(draftsTab.getAttribute('aria-label')).toBe('草稿，12 个待确认'),
      );
      expect(screen.getByTestId('drafts-tab-count').textContent).toBe('9+');
      expect(screen.getByTestId('detail-tabs').classList.contains('ta-plan-bottombar')).toBe(true);
      expect(screen.getByTestId('detail-tabs').classList.contains('ta-plan-nav')).toBe(false);

      const trigger = screen.getByTestId('detail-more');
      expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(trigger.getAttribute('aria-controls')).toBeTruthy();
      expect(screen.queryByTestId('detail-more-menu')).toBeNull();

      fireEvent.click(trigger);
      const menu = await screen.findByTestId('detail-more-menu');
      const items = Array.from(menu.querySelectorAll('[role="menuitem"]')).map((node) =>
        node.getAttribute('data-testid'),
      );
      expect(items).toEqual([
        'menu-archives',
        'menu-ai-open',
        'menu-profile',
        'menu-copy-share-link',
        'sync-conflict-sync',
        'delete-plan',
      ]);
      expect(menu.querySelectorAll('.MuiDivider-root')).toHaveLength(2);
      expect(screen.getByTestId('detail-tabs').hasAttribute('inert')).toBe(true);
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      expect(trigger.getAttribute('aria-controls')).toBe(
        menu.getAttribute('id'),
      );
    } finally {
      restore();
    }
  });

  it('桌面头部动作按可用宽度贪心收进更多菜单（769 隐藏分享，900/1024/1440 全部内联）', async () => {
    for (const [width, expectedInline] of [
      [769, ['archives-open', 'ai-drawer-open']],
      [900, ['archives-open', 'ai-drawer-open', 'export-button']],
      [1024, ['archives-open', 'ai-drawer-open', 'export-button']],
      [1440, ['archives-open', 'ai-drawer-open', 'export-button']],
    ] as const) {
      setPlanActionsWidthForTests(width);
      const services = makeServices({
        drafts: { listDrafts: vi.fn(async () => []) } as unknown as OnlineServices['drafts'],
      });
      const view = render(
        <OnlineAuthProvider auth={AUTH}>
          <SessionProvider>
            <OnlineServicesProvider services={services}>
              <MemoryRouter initialEntries={['/plans/plan_edit/itinerary']}>
                <RoutesWithProbe />
              </MemoryRouter>
            </OnlineServicesProvider>
          </SessionProvider>
        </OnlineAuthProvider>,
      );
      await waitFor(() => expect(screen.getByTestId('plan-header-actions')).toBeTruthy());
      for (const id of ['archives-open', 'ai-drawer-open', 'export-button']) {
        expect(Boolean(screen.queryByTestId(id))).toBe(expectedInline.includes(id as never));
      }
      fireEvent.click(screen.getByTestId('detail-more'));
      const menu = await screen.findByTestId('detail-more-menu');
      expect(Boolean(within(menu).queryByTestId('menu-copy-share-link'))).toBe(width === 769);
      expect(within(menu).queryByTestId('menu-profile')).toBeTruthy();
      view.unmount();
    }
  });

  it('只读 participant 空行程无生成 CTA、无草稿分区；资料只读', async () => {
    const participant: Member = {
      ...OWNER_MEMBER,
      id: 'mem_part',
      user_id: 'local-owner',
      display_name: '旁观者',
      role: 'participant',
    };
    const services = makeServices({
      plans: {
        getPlanRecord: vi.fn(async () => makePlanRecord({ owner_user_id: 'someone-else' })),
        listSyncConflicts: vi.fn(async () => []),
      } as unknown as OnlineServices['plans'],
      members: {
        listMembers: vi.fn(async () => [participant]),
      } as unknown as OnlineServices['members'],
      itinerary: {
        getItineraryBundle: vi.fn(async () => ({ versions: [], active: null, activeDetail: null })),
      } as unknown as OnlineServices['itinerary'],
    });
    renderWorkspace(services);

    await waitFor(() => expect(screen.getByTestId('detail-tabs')).toBeTruthy());
    await waitFor(() => expect(screen.getByText(/这个计划还没有行程/)).toBeTruthy());
    expect(screen.queryByTestId('empty-generate-button')).toBeNull();
    expect(screen.queryByTestId('detail-tab-drafts')).toBeNull();
    expect(screen.queryByTestId('delete-plan')).toBeNull();

    // 桌面更多菜单：只读成员仍可看资料，但没有删除。
    fireEvent.click(screen.getByTestId('detail-more'));
    const menu = await screen.findByTestId('detail-more-menu');
    expect(within(menu).queryByTestId('menu-profile')).toBeTruthy();
    expect(within(menu).queryByTestId('delete-plan')).toBeNull();
  });

  it('行程 bundle 加载失败显示错误与重试，不显示空行程', async () => {
    let fail = true;
    const services = makeServices({
      itinerary: {
        getItineraryBundle: vi.fn(async () => {
          if (fail) throw new Error('bundle boom');
          const version = makeVersion();
          return { versions: [version], active: version, activeDetail: version };
        }),
      } as unknown as OnlineServices['itinerary'],
    });
    renderWorkspace(services);
    await waitFor(() => expect(screen.getByTestId('itinerary-load-error')).toBeTruthy());
    expect(screen.queryByText(/还没有行程/)).toBeNull();
    expect(screen.queryByTestId('empty-generate-button')).toBeNull();

    fail = false;
    fireEvent.click(screen.getByTestId('itinerary-load-retry'));
    await waitFor(() =>
      expect(document.querySelector('[data-testid="trip-render-host"] #app')).toBeTruthy(),
    );
  });

  it('删除成功后 replace 到 /plans，Back 不会再回到已删除计划', async () => {
    const services = makeServices({
      plans: {
        getPlanRecord: vi.fn(async () => makePlanRecord()),
        deletePlan: vi.fn(async () => undefined),
        listPlans: vi.fn(async () => []),
        listSyncConflicts: vi.fn(async () => []),
      } as unknown as OnlineServices['plans'],
    });
    renderWorkspace(services);
    await waitFor(() => expect(screen.getByTestId('detail-tabs')).toBeTruthy());
    fireEvent.click(screen.getByTestId('detail-more'));
    fireEvent.click(await screen.findByTestId('delete-plan'));
    const confirm = await screen.findByTestId('plan-delete-confirm');
    fireEvent.click(confirm);

    await waitFor(() =>
      expect((services.plans as unknown as { deletePlan: ReturnType<typeof vi.fn> }).deletePlan).toHaveBeenCalledWith('plan_edit'),
    );
    await waitFor(() =>
      expect(screen.getByTestId('location-probe').dataset.pathname).toBe('/plans'),
    );
  });
});

describe('权限加载与只读深链', () => {
  it('权限 deferred 期间深链 /drafts 不重定向；resolve 为 participant 后 replace 到 itinerary 且提示只读', async () => {
    let resolveMembers!: (rows: Member[]) => void;
    const membersPromise = new Promise<Member[]>((resolve) => {
      resolveMembers = resolve;
    });
    const participant: Member = { ...OWNER_MEMBER, role: 'participant' };
    const services = makeServices({
      plans: {
        getPlanRecord: vi.fn(async () => makePlanRecord({ owner_user_id: 'someone-else' })),
        listSyncConflicts: vi.fn(async () => []),
      } as unknown as OnlineServices['plans'],
      members: {
        listMembers: vi.fn(() => membersPromise),
      } as unknown as OnlineServices['members'],
    });
    renderWorkspace(services, '/plans/plan_edit/drafts');

    await waitFor(() => expect(screen.getByTestId('plan-loading')).toBeTruthy());
    expect((screen.getByTestId('location-probe') as HTMLElement).dataset.pathname).toBe(
      '/plans/plan_edit/drafts',
    );
    expect(screen.queryByTestId('plan-drafts-redirecting')).toBeNull();

    resolveMembers([participant]);
    await waitFor(() =>
      expect((screen.getByTestId('location-probe') as HTMLElement).dataset.pathname).toBe(
        '/plans/plan_edit/itinerary',
      ),
    );
    expect(await screen.findByText(/草稿仅对可编辑成员开放/)).toBeTruthy();
  });

  it('权限请求失败显示 plan-permissions-error 并可重试恢复', async () => {
    let shouldFail = true;
    const services = makeServices({
      members: {
        listMembers: vi.fn(async () => {
          if (shouldFail) throw new Error('network down');
          return [OWNER_MEMBER];
        }),
      } as unknown as OnlineServices['members'],
    });
    renderWorkspace(services);
    await waitFor(() => expect(screen.getByTestId('plan-permissions-error')).toBeTruthy());
    expect(screen.queryByTestId('detail-tabs')).toBeNull();

    shouldFail = false;
    fireEvent.click(screen.getByTestId('plan-permissions-retry'));
    await waitFor(() => expect(screen.getByTestId('detail-tabs')).toBeTruthy());
  });

  it('A→B 权限响应乱序时旧 plan 响应不覆盖新 plan', async () => {
    const resolvers = new Map<string, (rows: Member[]) => void>();
    const services = makeServices({
      members: {
        listMembers: vi.fn(
          (planId: string) =>
            new Promise<Member[]>((resolve) => {
              resolvers.set(planId, resolve);
            }),
        ),
      } as unknown as OnlineServices['members'],
    });

    function Probe({ planId }: { planId: string }): JSX.Element {
      const permissions: Permissions = usePermissions(planId, 'local-owner');
      return (
        <output
          data-testid="probe-role"
          data-ready={permissions.ready ? 'true' : 'false'}
          data-role={permissions.role ?? 'none'}
        >
          {permissions.role ?? 'none'}
        </output>
      );
    }

    function PermissionHarness(): JSX.Element {
      const [planId, setPlanId] = usePlanSwitch();
      return (
        <>
          <button type="button" onClick={() => setPlanId('plan_a')}>
            A
          </button>
          <button type="button" onClick={() => setPlanId('plan_b')}>
            B
          </button>
          <Probe planId={planId} />
        </>
      );
    }

    function usePlanSwitch(): [string, (next: string) => void] {
      const [value, setValue] = useState('plan_a');
      return [value, setValue];
    }

    render(
      <OnlineAuthProvider auth={AUTH}>
        <SessionProvider>
          <OnlineServicesProvider services={services}>
            <PermissionHarness />
          </OnlineServicesProvider>
        </SessionProvider>
      </OnlineAuthProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'B' }));
    await waitFor(() => expect(resolvers.has('plan_a')).toBe(true));
    await waitFor(() => expect(resolvers.has('plan_b')).toBe(true));

    const ownerB: Member = { ...OWNER_MEMBER, id: 'mem_b', plan_id: 'plan_b', role: 'owner' };
    const viewerA: Member = { ...OWNER_MEMBER, id: 'mem_a', plan_id: 'plan_a', role: 'participant' };
    resolvers.get('plan_b')!([ownerB]);
    await waitFor(() => expect(screen.getByTestId('probe-role').dataset.role).toBe('owner'));
    resolvers.get('plan_a')!([viewerA]);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.getByTestId('probe-role').dataset.role).toBe('owner');
    expect(screen.getByTestId('probe-role').dataset.ready).toBe('true');
  });
});

describe('进入计划前的预取', () => {
  it('预取并行取回计划记录与成员，取回后可供首帧读取，有效期内不重复请求', async () => {
    const services = makeServices();
    prefetchPlanWorkspaceData('plan_edit', services);
    expect(services.plans.getPlanRecord).toHaveBeenCalledTimes(1);
    expect(services.members.listMembers).toHaveBeenCalledTimes(1);
    expect(peekPrefetchedPlanRecord('plan_edit', services)).toBeNull();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(peekPrefetchedPlanRecord<Plan>('plan_edit', services)).toMatchObject({ id: 'plan_edit' });
    expect(peekPrefetchedPlanMembers<Member[]>('plan_edit', services)).toHaveLength(1);
    prefetchPlanWorkspaceData('plan_edit', services);
    expect(services.plans.getPlanRecord).toHaveBeenCalledTimes(1);
    expect(services.members.listMembers).toHaveBeenCalledTimes(1);
  });

  it('点击进入前 ensurePlanWorkspaceData 等并行预取落定，避免切路由首帧先闪骨架', async () => {
    let resolvePlan!: (plan: Plan) => void;
    let resolveMembers!: (members: Member[]) => void;
    let resolveBundle!: (bundle: unknown) => void;
    const version = makeVersion();
    const services = makeServices({
      plans: {
        getPlanRecord: vi.fn(
          () =>
            new Promise<Plan>((resolve) => {
              resolvePlan = resolve;
            }),
        ),
        listSyncConflicts: vi.fn(async () => []),
      } as unknown as OnlineServices['plans'],
      members: {
        listMembers: vi.fn(
          () =>
            new Promise<Member[]>((resolve) => {
              resolveMembers = resolve;
            }),
        ),
      } as unknown as OnlineServices['members'],
      itinerary: {
        getItineraryBundle: vi.fn(
          () =>
            new Promise((resolve) => {
              resolveBundle = resolve;
            }),
        ),
      } as unknown as OnlineServices['itinerary'],
    });

    let settled = false;
    const waiting = ensurePlanWorkspaceData('plan_edit', services, 500).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(peekPrefetchedPlanRecord('plan_edit', services)).toBeNull();

    resolvePlan(makePlanRecord());
    resolveMembers([OWNER_MEMBER]);
    resolveBundle({ versions: [version], active: version, activeDetail: version });
    await waiting;
    expect(settled).toBe(true);
    expect(peekPrefetchedPlanRecord<Plan>('plan_edit', services)).toMatchObject({ id: 'plan_edit' });
    expect(peekPrefetchedPlanMembers<Member[]>('plan_edit', services)).toHaveLength(1);
    expect(peekPrefetchedPlanBundle('plan_edit', services)).toMatchObject({
      active: { id: version.id },
    });
  });

  it('直接打开已有行程：慢加载只显示一组骨架，返回正文时从不显示空态', async () => {
    let resolveBundle!: (bundle: unknown) => void;
    const version = makeVersion();
    const services = makeServices({
      itinerary: {
        getItineraryBundle: vi.fn(
          () =>
            new Promise((resolve) => {
              resolveBundle = resolve;
            }),
        ),
      } as unknown as OnlineServices['itinerary'],
    });
    renderWorkspace(services);
    const loading = await screen.findByTestId('plan-loading');
    expect(loading.querySelector('.ta-skeleton')).toBeNull();
    await screen.findByText('正在加载行程…');
    expect(screen.getByTestId('plan-loading')).toBe(loading);
    expect(screen.queryByTestId('detail-tabs')).toBeNull();
    expect(screen.queryByText(/这个计划还没有行程/)).toBeNull();

    const addedText: string[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) addedText.push(node.textContent ?? '');
      }
    });
    observer.observe(screen.getByTestId('plan-workspace'), { childList: true, subtree: true });
    resolveBundle({ versions: [version], active: version, activeDetail: version });
    try {
      await waitFor(() =>
        expect(document.querySelector('[data-testid="trip-render-host"] #app')).toBeTruthy(),
      );
      expect(addedText.join('\n')).not.toContain('这个计划还没有行程');
      expect(screen.queryByTestId('plan-loading')).toBeNull();
      expect(screen.getByTestId('detail-tabs')).toBeTruthy();
    } finally {
      observer.disconnect();
    }
  });

  it.each([false, true])('无行程时先确认冲突再展示空态（已预取：%s）', async (prefetched) => {
    let resolveConflicts!: (conflicts: []) => void;
    const listSyncConflicts = vi.fn(() => new Promise<[]>((resolve) => {
      resolveConflicts = resolve;
    }));
    const services = makeServices();
    services.plans.listSyncConflicts = listSyncConflicts;
    services.itinerary.getItineraryBundle = async () => ({ versions: [], active: null, activeDetail: null });
    if (prefetched) await ensurePlanWorkspaceData('plan_edit', services);

    const emptyFrames: string[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          const text = node.textContent ?? '';
          if (text.includes('这个计划还没有行程')) emptyFrames.push(text);
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    try {
      renderWorkspace(services);
      await waitFor(() => expect(listSyncConflicts).toHaveBeenCalled());
      expect(screen.queryByTestId('empty-generate-button')).toBeNull();
      expect(emptyFrames).toEqual([]);

      resolveConflicts([]);
      expect(await screen.findByTestId('empty-generate-button')).toBeTruthy();
      expect(screen.queryByTestId('plan-loading')).toBeNull();
    } finally {
      observer.disconnect();
    }
  });

  it('窄屏打开行程：页内地图列首帧直接隐藏，不先挂空白地图卡再塌缩', async () => {
    const restoreViewport = setMobileViewport();
    try {
      renderWorkspace(makeServices());
      await waitFor(() =>
        expect(document.querySelector('[data-testid="trip-render-host"] #app')).toBeTruthy(),
      );
      const map = document.querySelector<HTMLElement>('[data-testid="trip-render-host"] #map');
      expect(map).not.toBeNull();
      expect(map!.style.display).toBe('none');
      // 窄屏由全屏地图浮层承接：页内不再挂一个隐藏的 MapView 实例。
      expect(map!.querySelector('.ta-mapview')).toBeNull();
      await waitFor(() => expect(screen.getByTestId('itinerary-map-toggle')).toBeTruthy());
    } finally {
      restoreViewport();
    }
  });
});
