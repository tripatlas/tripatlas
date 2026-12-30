// @vitest-environment jsdom
/**
 * 能力行为矩阵：同一套共享 UI 在不同端侧能力档案与角色下的入口/路由裁剪。
 *
 * - 能力差异通过路由可达性、导航入口与页面入口的行为断言，不依赖截图像素；
 * - 未绑定本地空间不出现登录、账号、协作、分享、平台管理入口；
 * - 已绑定空间由服务端能力清单决定可用扩展，不因平台（Web/移动端）写死差异。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, configure, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useRoutes } from 'react-router-dom';
import { hasFeature, type CapabilityProfile } from '@tripatlas/core';
import type {
  AdminPlanListItem,
  AdminUserListItem,
  AuditLog,
  OnlinePlanSummary,
  PagedResponse,
  Session,
} from '@tripatlas/core/contracts';

import { createOnlineRouter, createOnlineRoutes, OnlineRouterProvider } from '../src/online/AppRouter.js';
import { CapabilityProvider } from '../src/online/appCapabilities.js';
import { OnlineServicesProvider } from '../src/online/services.js';
import { OnlineAuthProvider, SessionProvider, type AuthPort } from '../src/online/session.js';
import { createStubServices } from './support/serviceStubs.js';
import { BOUND_BASIC, BOUND_FULL, CAPABILITY_MATRIX, LOCAL_UNBOUND } from './support/capabilityProfiles.js';

vi.setConfig({ testTimeout: 20000 });

configure({ asyncUtilTimeout: 5000 });

afterEach(() => {
  cleanup();
});

const SESSION_USER: Session = {
  token: 'tok-user',
  user: {
    id: 'u1',
    email: 'lin@example.com',
    display_name: '小林',
    platform_role: 'user',
    status: 'active',
    created_at: '2026-01-01T00:00:00.000Z',
  },
};

const SESSION_ADMIN: Session = {
  token: 'tok-admin',
  user: {
    ...SESSION_USER.user,
    id: 'u-admin',
    email: 'admin@example.com',
    display_name: '平台超管',
    platform_role: 'super_admin',
  },
};

const PLAN: OnlinePlanSummary = {
  id: 'p1',
  title: '测试计划',
  origin: '成都',
  destinations: ['九寨沟'],
  date_from: '2031-05-01',
  date_to: '2031-05-03',
  travelers: 2,
  budget_min: 1000,
  budget_max: 2000,
  my_role: 'owner',
  latest_version_no: 0,
  expense_total_cents: 0,
  budget_estimate_yuan: 0,
};

function makeAuth(session: Session | null): AuthPort {
  return {
    restoreSession: vi.fn(async () => session),
    signIn: vi.fn(async () => session ?? SESSION_USER),
    signUp: vi.fn(async () => session ?? SESSION_USER),
    signOut: vi.fn(async () => undefined),
  };
}

function emptyPage<T>(): PagedResponse<T> {
  return { items: [], total: 0, page: 1, page_size: 20 };
}

function makeServices(plans: OnlinePlanSummary[] = []) {
  const services = createStubServices(async () => {
    throw new Error('not mocked');
  });
  services.plans.listPlans = vi.fn(async () => plans);
  services.members.previewInvitation = vi.fn(async () => ({ plan_title: '成都四日', role: 'participant' as const }));
  services.share.getPublicPlan = vi.fn(async () => null);
  services.admin.listPlans = vi.fn(async () => emptyPage<AdminPlanListItem>());
  services.admin.listUsers = vi.fn(async () => emptyPage<AdminUserListItem>());
  services.admin.listAuditLogs = vi.fn(async () => emptyPage<AuditLog>());
  return services;
}

function AppRoutes({
  capabilities,
  localSettings,
}: {
  capabilities: CapabilityProfile;
  localSettings?: boolean;
}): JSX.Element | null {
  return useRoutes(createOnlineRoutes(capabilities, { localSettings }));
}

function renderAt(
  capabilities: CapabilityProfile,
  path: string,
  {
    session = SESSION_USER,
    services = makeServices(),
    localSettings = false,
  }: {
    session?: Session | null;
    services?: ReturnType<typeof makeServices>;
    localSettings?: boolean;
  } = {},
) {
  const view = render(
    <CapabilityProvider capabilities={capabilities}>
      <OnlineAuthProvider auth={makeAuth(session)}>
        <SessionProvider>
          <OnlineServicesProvider services={services}>
            <MemoryRouter initialEntries={[path]}>
              <AppRoutes capabilities={capabilities} localSettings={localSettings} />
            </MemoryRouter>
          </OnlineServicesProvider>
        </SessionProvider>
      </OnlineAuthProvider>
    </CapabilityProvider>,
  );
  return { ...view, services };
}

async function expectNotFound(): Promise<void> {
  expect(await screen.findByText('页面不存在')).toBeTruthy();
}

describe('能力行为矩阵 · 档案能力集合', () => {
  it('三个档案的能力集合符合矩阵定义', () => {
    for (const entry of Object.values(CAPABILITY_MATRIX)) {
      for (const feature of entry.allowed) {
        expect(hasFeature(entry.profile, feature), `${entry.profile.mode} 应具备 ${feature}`).toBe(true);
      }
      for (const feature of entry.denied) {
        expect(hasFeature(entry.profile, feature), `${entry.profile.mode} 不应具备 ${feature}`).toBe(false);
      }
    }
  });
});

describe('能力行为矩阵 · 未绑定本地空间（local-unbound）', () => {
  it('只保留本地导航、齿轮设置入口与本地计划入口，不渲染头像/账号/退出/管理入口', async () => {
    renderAt(LOCAL_UNBOUND, '/plans');

    expect(await screen.findByText('我的旅行计划')).toBeTruthy();
    expect(screen.getAllByRole('link', { name: '我的计划' })).toHaveLength(2);
    expect(screen.getAllByRole('link', { name: '生成行程' })).toHaveLength(2);
    expect(screen.queryByRole('link', { name: '平台管理' })).toBeNull();
    expect(screen.queryByText('退出')).toBeNull();
    expect(document.querySelector('[data-testid="admin-entry"]')).toBeNull();
    for (const nav of screen.getAllByRole('navigation')) {
      expect(within(nav).queryByRole('link', { name: '设置' })).toBeNull();
      expect(within(nav).getAllByRole('link').map((link) => link.textContent)).toEqual([
        '我的计划',
        '生成行程',
      ]);
    }
    const currentUser = screen.getByTestId('current-user');
    expect(currentUser.tagName).toBe('A');
    expect(currentUser.getAttribute('href')).toBe('/settings');
    expect(currentUser.getAttribute('aria-label')).toBe('设置');
    expect(currentUser.querySelector('.ta-avatar')).toBeNull();
    expect(currentUser.textContent).toBe('');
  });

  it('无账号能力时绕过登录守卫，/settings 可达，账号/协作/分享/管理路由不存在', async () => {
    const first = renderAt(LOCAL_UNBOUND, '/settings', { session: null });
    expect(await screen.findByTestId('settings-page')).toBeTruthy();
    first.unmount();

    renderAt(LOCAL_UNBOUND, '/login', { session: null });
    await expectNotFound();
  });

  it.each(['/account', '/invite/token-1', '/s/token-1', '/admin', '/admin/plans/p1'])(
    '未注册路由 %s 显示页面不存在',
    async (path) => {
      renderAt(LOCAL_UNBOUND, path, { session: null });
      await expectNotFound();
    },
  );

  it('计划卡片不出现分享入口，第三按钮为本地团队', async () => {
    renderAt(LOCAL_UNBOUND, '/plans', { session: null, services: makeServices([PLAN]) });
    expect(await screen.findByText('测试计划')).toBeTruthy();
    expect(screen.getByRole('link', { name: '团队' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: '分享' })).toBeNull();
  });
});

describe('能力行为矩阵 · 已绑定基础能力（bound-basic）', () => {
  it('未登录打开邀请只显示登录页，不读取邀请', async () => {
    const { services } = renderAt(BOUND_FULL, '/invite/token-1', { session: null });
    expect(await screen.findByTestId('login-email')).toBeTruthy();
    expect(services.members.previewInvitation).not.toHaveBeenCalled();
    expect(screen.queryByTestId('invite-accept')).toBeNull();
  });

  it('相同邀请切换账号时重新预览，迟到结果不能覆盖当前账号', async () => {
    const services = makeServices();
    const auth = makeAuth(SESSION_USER);
    let finish!: () => void;
    vi.mocked(services.members.previewInvitation).mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ plan_title: '上一账号的邀请', role: 'admin' });
    }));
    const page = (session: Session) => (
      <CapabilityProvider capabilities={BOUND_FULL}>
        <OnlineAuthProvider auth={auth}>
          <SessionProvider initialSession={session}>
            <OnlineServicesProvider services={services}>
              <MemoryRouter initialEntries={['/invite/token-1']}>
                <AppRoutes capabilities={BOUND_FULL} />
              </MemoryRouter>
            </OnlineServicesProvider>
          </SessionProvider>
        </OnlineAuthProvider>
      </CapabilityProvider>
    );
    const view = render(page(SESSION_USER));
    await waitFor(() => expect(services.members.previewInvitation).toHaveBeenCalledTimes(1));
    view.rerender(page(SESSION_ADMIN));
    expect(await screen.findByText('成都四日')).toBeTruthy();
    await act(async () => finish());
    expect(screen.queryByText('上一账号的邀请')).toBeNull();
    expect(screen.getByText('参与')).toBeTruthy();
    expect(services.members.previewInvitation).toHaveBeenCalledTimes(2);
  });

  it('有账号能力时未登录访问计划列表跳转登录页', async () => {
    renderAt(BOUND_BASIC, '/plans', { session: null });
    expect(await screen.findByTestId('login-email')).toBeTruthy();
  });

  it('登录后导航含头像账号入口，顶栏不直接放退出按钮，也不含平台管理、设置与在线协作入口', async () => {
    renderAt(BOUND_BASIC, '/plans', { session: SESSION_USER });

    expect(await screen.findByText('我的旅行计划')).toBeTruthy();
    expect(screen.getAllByRole('link', { name: '我的计划' })).toHaveLength(2);
    expect(screen.getAllByRole('link', { name: '生成行程' })).toHaveLength(2);
    expect(screen.getByTestId('current-user').getAttribute('href')).toBe('/account');
    expect(screen.queryByRole('button', { name: '退出' })).toBeNull();
    expect(screen.queryByText('退出')).toBeNull();
    expect(screen.queryByRole('link', { name: '设置' })).toBeNull();
    expect(screen.queryByRole('link', { name: '平台管理' })).toBeNull();
  });

  it('账号页可达；未开放的协作/分享/平台管理/设置路由不可达', async () => {
    const account = renderAt(BOUND_BASIC, '/account', { session: SESSION_USER });
    expect(await screen.findByTestId('account-page')).toBeTruthy();
    account.unmount();

    renderAt(BOUND_BASIC, '/settings', { session: SESSION_USER });
    await expectNotFound();
  });

  it('宿主开启本地设置路由时，账号模式下 /settings 仍可达且不进入主导航', async () => {
    const view = renderAt(BOUND_BASIC, '/settings', { session: SESSION_USER, localSettings: true });
    expect(await screen.findByTestId('settings-page')).toBeTruthy();
    for (const nav of screen.getAllByRole('navigation')) {
      expect(within(nav).queryByRole('link', { name: '设置' })).toBeNull();
    }
    view.unmount();
  });

  it('移动宿主解绑后重建 hash 路由，在当前条目直接显示本地设置', async () => {
    const originalUrl = window.location.href;
    const originalState = window.history.state;
    window.history.replaceState(null, '', '#/account?from=sync');
    const boundRouter = createOnlineRouter({ capabilities: BOUND_BASIC, history: 'hash', localSettings: true });
    let localRouter: ReturnType<typeof createOnlineRouter> | undefined;
    const services = makeServices();
    const auth = makeAuth(SESSION_USER);
    const renderRouter = (capabilities: CapabilityProfile, router: ReturnType<typeof createOnlineRouter>) => (
      <CapabilityProvider capabilities={capabilities}>
        <OnlineAuthProvider auth={auth}>
          <SessionProvider initialSession={SESSION_USER}>
            <OnlineServicesProvider services={services}>
              <OnlineRouterProvider router={router} />
            </OnlineServicesProvider>
          </SessionProvider>
        </OnlineAuthProvider>
      </CapabilityProvider>
    );

    try {
      const view = render(renderRouter(BOUND_BASIC, boundRouter));
      expect(await screen.findByTestId('account-page')).toBeTruthy();
      const historyLength = window.history.length;

      window.history.replaceState(window.history.state, '', '#/settings?from=sync');
      localRouter = createOnlineRouter({ capabilities: LOCAL_UNBOUND, history: 'hash', localSettings: true });
      view.rerender(renderRouter(LOCAL_UNBOUND, localRouter));

      expect(window.location.hash).toBe('#/settings?from=sync');
      expect(window.history.length).toBe(historyLength);
      expect(screen.queryByText('页面不存在')).toBeNull();
      expect(screen.getByTestId('settings-page')).toBeTruthy();
      expect(screen.queryByTestId('account-page')).toBeNull();
    } finally {
      cleanup();
      localRouter?.dispose();
      boundRouter.dispose();
      window.history.replaceState(originalState, '', originalUrl);
    }
  });

  it.each(['/invite/token-1', '/s/token-1', '/admin'])(
    '未开放能力对应路由 %s 返回不存在',
    async (path) => {
      renderAt(BOUND_BASIC, path, { session: SESSION_USER });
      await expectNotFound();
    },
  );

  it('普通用户与超管均看不到平台管理入口（能力未开放）', async () => {
    const normal = renderAt(BOUND_BASIC, '/plans', { session: SESSION_ADMIN });
    expect(await screen.findByText('我的旅行计划')).toBeTruthy();
    expect(screen.queryByRole('link', { name: '平台管理' })).toBeNull();
    normal.unmount();
  });

  it('计划卡片仍使用本地团队入口，不渲染分享入口', async () => {
    renderAt(BOUND_BASIC, '/plans', { session: SESSION_USER, services: makeServices([PLAN]) });
    expect(await screen.findByText('测试计划')).toBeTruthy();
    expect(screen.getByRole('link', { name: '团队' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: '分享' })).toBeNull();
  });
});

describe('能力行为矩阵 · 服务端能力全开（bound-full）', () => {
  it('普通用户具备协作/分享路由，但没有平台管理入口且访问 /admin 被重定向回计划列表', async () => {
    const invite = renderAt(BOUND_FULL, '/invite/token-1', { session: SESSION_USER });
    expect(await screen.findByTestId('invite-accept')).toBeTruthy();
    invite.unmount();

    const share = renderAt(BOUND_FULL, '/s/token-1', { session: SESSION_USER });
    expect(await screen.findByText('链接不存在、已撤销或已过期。')).toBeTruthy();
    expect(document.querySelector('.ta-share-page')).toBeTruthy();
    share.unmount();

    renderAt(BOUND_FULL, '/admin', { session: SESSION_USER });
    expect(await screen.findByText('我的旅行计划')).toBeTruthy();
    expect(screen.queryByTestId('admin-identity')).toBeNull();
    expect(screen.queryByRole('link', { name: '平台管理' })).toBeNull();
  });

  it('超管可见平台管理入口并进入平台管理页', async () => {
    const services = makeServices();
    renderAt(BOUND_FULL, '/admin', { session: SESSION_ADMIN, services });

    expect(await screen.findByTestId('admin-identity')).toBeTruthy();
    expect(document.querySelector('[data-testid="admin-entry"]')?.getAttribute('href')).toBe('/admin');
    expect(screen.getAllByRole('link', { name: '平台管理' })).toHaveLength(2);
    await waitFor(() => expect(services.admin.listPlans).toHaveBeenCalled());
    await waitFor(() => expect(services.admin.listUsers).toHaveBeenCalled());
    await waitFor(() => expect(services.admin.listAuditLogs).toHaveBeenCalled());
  });

  it('有公开分享能力时计划卡片第三按钮显示分享', async () => {
    renderAt(BOUND_FULL, '/plans', { session: SESSION_USER, services: makeServices([PLAN]) });
    expect(await screen.findByText('测试计划')).toBeTruthy();
    expect(screen.getByRole('link', { name: '分享' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: '团队' })).toBeNull();
  });
});
