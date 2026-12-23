/**
 * 共享应用路由表。
 * ---------------------------------------------------------------
 * 页面按路由懒加载：登录、分享、账号、后台与计划详情等页面分别拆包，
 * 首屏只加载应用壳与当前路由页面；在线专属页面不会进入本地首屏 chunk。
 * 路由表按能力档案裁剪：本地模式不注册登录、邀请协作、公开分享、平台管理路由。
 * 路由守卫只负责体验，每个 API 仍由服务端强制。
 */

import { lazy, Suspense, type ComponentType, type LazyExoticComponent, type ReactNode } from 'react';
import {
  createBrowserRouter,
  createHashRouter,
  Navigate,
  Outlet,
  RouterProvider,
  useLocation,
  type RouteObject,
} from 'react-router-dom';
import CircularProgress from '@mui/material/CircularProgress';
import Box from '@mui/material/Box';
import { hasFeature, type CapabilityProfile } from '@tripatlas/core';
import { AppShell } from './components/AppShell.js';
import { useSession } from './session.js';
import { CLOUD_CAPABILITIES, useCapabilityProfile } from './appCapabilities.js';

const LoginPage = lazy(() => import('./LoginPage.js').then((m) => ({ default: m.LoginPage })));
const JoinPage = lazy(() => import('./JoinPage.js').then((m) => ({ default: m.JoinPage })));
const PlanListPage = lazy(() => import('./PlanListPage.js').then((m) => ({ default: m.PlanListPage })));
const PlanFormPage = lazy(() => import('./PlanFormPage.js').then((m) => ({ default: m.PlanFormPage })));
const PlanProfilePage = lazy(() => import('./PlanProfilePage.js').then((m) => ({ default: m.PlanProfilePage })));
const PlanDetailPage = lazy(() => import('./pages/PlanDetailPage.js').then((m) => ({ default: m.PlanDetailPage })));
const ImportPage = lazy(() => import('./pages/ImportPage.js').then((m) => ({ default: m.ImportPage })));
const DraftWorkspacePage = lazy(() =>
  import('./pages/DraftWorkspacePage.js').then((m) => ({ default: m.DraftWorkspacePage })),
);
const TemplatePage = lazy(() => import('./pages/TemplatePage.js').then((m) => ({ default: m.TemplatePage })));
const SharePage = lazy(() => import('./pages/SharePage.js').then((m) => ({ default: m.SharePage })));
const AdminPage = lazy(() => import('./pages/AdminPage.js').then((m) => ({ default: m.AdminPage })));
const AdminPlanDetailPage = lazy(() =>
  import('./pages/AdminPlanDetailPage.js').then((m) => ({ default: m.AdminPlanDetailPage })),
);
const InviteAcceptPage = lazy(() =>
  import('./InviteAcceptPage.js').then((m) => ({ default: m.InviteAcceptPage })),
);
const AccountPage = lazy(() => import('./pages/AccountPage.js').then((m) => ({ default: m.AccountPage })));
const SettingsPage = lazy(() => import('./pages/SettingsPage.js').then((m) => ({ default: m.SettingsPage })));
const NotFoundPage = lazy(() => import('./NotFoundPage.js').then((m) => ({ default: m.NotFoundPage })));
const SyncConflictsPage = lazy(() => import('./pages/SyncConflictsPage.js'));

/** 全屏加载态（路由懒加载与守卫共用）。 */
function FullPageLoading(): JSX.Element {
  return (
    <Box
      sx={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        minHeight: '60vh',
      }}
    >
      <CircularProgress size={28} />
    </Box>
  );
}

/** 为懒加载页面提供统一的 Suspense 加载态。 */
function lazyPage(Component: LazyExoticComponent<ComponentType>): JSX.Element {
  return (
    <Suspense fallback={<FullPageLoading />}>
      <Component />
    </Suspense>
  );
}

/** 登录守卫：有账号能力时无会话跳 `/login`；无账号本地模式直接放行。 */
function RequireAuth({ children }: { children: ReactNode }): JSX.Element {
  const profile = useCapabilityProfile();
  const { session, loading } = useSession();
  const location = useLocation();
  if (!hasFeature(profile, 'accounts')) return <>{children}</>;
  if (loading) return <FullPageLoading />;
  if (!session) {
    const from = `${location.pathname}${location.search}${location.hash}`;
    return <Navigate to="/login" replace state={{ from }} />;
  }
  return <>{children}</>;
}

/** 超管守卫：普通用户不可通过直接输入 URL 进入平台管理。 */
function RequireSuperAdmin({ children }: { children: ReactNode }): JSX.Element {
  const { session, loading, isSuperAdmin } = useSession();
  if (loading) return <FullPageLoading />;
  if (!session) return <Navigate to="/login" replace />;
  if (!isSuperAdmin) return <Navigate to="/plans" replace />;
  return <>{children}</>;
}

/** 带内边距的已登录布局。 */
function AuthedLayout(): JSX.Element {
  return (
    <AppShell>
      <Outlet />
    </AppShell>
  );
}

/** 无内边距的已登录布局。 */
function AuthedFlushLayout(): JSX.Element {
  return (
    <AppShell flush>
      <Outlet />
    </AppShell>
  );
}

/** 共享路由创建选项。 */
export interface OnlineRouterOptions {
  /** 端侧能力档案；缺省为完整在线能力。 */
  capabilities?: CapabilityProfile;
  /** 路由历史实现：浏览器地址栏或 hash（本地 WebView 深链重载安全）。 */
  history?: 'browser' | 'hash';
  /** 账号模式下是否保留本地设置页（移动端在个人管理页提供设置入口）。 */
  localSettings?: boolean;
}

/** 构建按能力档案裁剪的共享路由表（供组合根与能力行为矩阵测试使用）。 */
export function createOnlineRoutes(
  profile: CapabilityProfile = CLOUD_CAPABILITIES,
  options: { localSettings?: boolean } = {},
): RouteObject[] {
  const has = (feature: Parameters<typeof hasFeature>[1]): boolean => hasFeature(profile, feature);

  const routes: RouteObject[] = [];

  if (has('accounts')) {
    routes.push({ path: '/login', element: lazyPage(LoginPage) });
    routes.push({ path: '/join/:token', element: lazyPage(JoinPage) });
  }
  if (has('publicShare')) {
    routes.push({ path: '/s/:token', element: lazyPage(SharePage) });
  }

  const authedChildren: RouteObject[] = [
    { path: '/', element: <Navigate to="/plans" replace /> },
    { path: '/plans', element: lazyPage(PlanListPage) },
    { path: '/plans/new', element: lazyPage(PlanFormPage) },
    { path: '/plans/:planId/profile', element: lazyPage(PlanProfilePage) },
    { path: '/plans/:planId/conflicts', element: lazyPage(SyncConflictsPage) },
    { path: '/plans/:planId/import', element: lazyPage(ImportPage) },
    { path: '/templates', element: lazyPage(TemplatePage) },
  ];
  if (has('collaboration')) {
    authedChildren.push({ path: '/invite/:token', element: lazyPage(InviteAcceptPage) });
  }
  if (has('accounts')) {
    authedChildren.push({ path: '/account', element: lazyPage(AccountPage) });
  }
  if (!has('accounts') || options.localSettings === true) {
    authedChildren.push({ path: '/settings', element: lazyPage(SettingsPage) });
  }
  if (has('platformAdmin')) {
    authedChildren.push({
      element: (
        <RequireSuperAdmin>
          <Outlet />
        </RequireSuperAdmin>
      ),
      children: [
        { path: '/admin', element: lazyPage(AdminPage) },
        { path: '/admin/plans/:planId', element: lazyPage(AdminPlanDetailPage) },
      ],
    });
  }

  routes.push({
    element: (
      <RequireAuth>
        <AuthedLayout />
      </RequireAuth>
    ),
    children: authedChildren,
  });

  routes.push(
    {
      element: (
        <RequireAuth>
          <AuthedFlushLayout />
        </RequireAuth>
      ),
      children: [
        { path: '/plans/:planId', element: <Navigate to="itinerary" replace /> },
        { path: '/plans/:planId/live', element: <Navigate to="itinerary" replace /> },
        { path: '/plans/:planId/itinerary', element: lazyPage(PlanDetailPage) },
        { path: '/plans/:planId/expenses', element: lazyPage(PlanDetailPage) },
        { path: '/plans/:planId/team', element: lazyPage(PlanDetailPage) },
        { path: '/plans/:planId/versions/:versionId', element: lazyPage(PlanDetailPage) },
        { path: '/plans/:planId/drafts', element: lazyPage(PlanDetailPage) },
        {
          path: '/plans/:planId/drafts/:draftId',
          element: lazyPage(DraftWorkspacePage),
          children: [
            { index: true, element: null },
            { path: 'preview', element: null },
          ],
        },
      ],
    },
    { path: '*', element: lazyPage(NotFoundPage) },
  );

  return routes;
}

/** 创建应用路由（按能力档案裁剪在线专属路由）。 */
export function createOnlineRouter(options: OnlineRouterOptions = {}) {
  const profile = options.capabilities ?? CLOUD_CAPABILITIES;
  const routes = createOnlineRoutes(profile, { localSettings: options.localSettings === true });
  return options.history === 'hash' ? createHashRouter(routes) : createBrowserRouter(routes);
}

/** 默认路由 Provider。 */
export function OnlineRouterProvider({
  router = createOnlineRouter(),
}: {
  router?: ReturnType<typeof createOnlineRouter>;
}): JSX.Element {
  return <RouterProvider router={router} />;
}
