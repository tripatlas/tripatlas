/**
 * 共享应用路由表。
 * ---------------------------------------------------------------
 * 分域与壳：
 * - 全局壳：计划列表/新建、生成行程、导入、账号、设置、平台管理、邀请；
 * - 计划工作区持久布局：/plans/:planId 下 itinerary/expenses/team/drafts 为子路由，
 *   分区面板保活（隐藏而不卸载）+ 壳与数据不重建；未知子路径 splat 归位到 itinerary；
 * - 存档预览 /plans/:planId/archives/:versionId 与草稿工作台 /plans/:planId/drafts/:draftId
 *   同为工作区子路由：由布局以全屏覆盖层（专注壳）压在工作区之上渲染，底层壳与数据不卸载，
 *   返回零重建；URL 深链直开也走同一覆盖层；未知子路径 splat 归位到 itinerary；
 * - 专注子页壳（无全局/工作区 chrome）：计划资料（弹窗）、同步冲突（普通滚动）；
 * - 壳外：登录、接受邀请、公开分享、NotFound。
 * 所有路由最外层由 RouteStackRecorder 维护内存条目栈与路由切换播报。
 */

import { lazy, Suspense, type ComponentType, type LazyExoticComponent, type ReactNode } from 'react';
import {
  createBrowserRouter,
  createHashRouter,
  Navigate,
  Outlet,
  RouterProvider,
  useLocation,
  useParams,
  type RouteObject,
} from 'react-router-dom';
import CircularProgress from '@mui/material/CircularProgress';
import Box from '@mui/material/Box';
import { hasFeature, type CapabilityProfile } from '@tripatlas/core';
import { AppShell } from './components/AppShell.js';
import { FocusShell } from './components/PlanShell.js';
// 计划工作区四个分区属于同一工作区：与布局一起打包、首访后保活（不再按分区懒加载整页 loading）。
import {
  DraftsSection,
  ExpensesSection,
  ItinerarySection,
  TeamSection,
} from './pages/PlanWorkspaceSections.js';
import { RouteStackRecorder } from './components/RouteStackRecorder.js';
import { useSession } from './session.js';
import { CLOUD_CAPABILITIES, useCapabilityProfile } from './appCapabilities.js';

const LoginPage = lazy(() => import('./LoginPage.js').then((m) => ({ default: m.LoginPage })));
const JoinPage = lazy(() => import('./JoinPage.js').then((m) => ({ default: m.JoinPage })));
const PlanListPage = lazy(() => import('./PlanListPage.js').then((m) => ({ default: m.PlanListPage })));
const PlanFormPage = lazy(() => import('./PlanFormPage.js').then((m) => ({ default: m.PlanFormPage })));
const PlanProfilePage = lazy(() => import('./PlanProfilePage.js').then((m) => ({ default: m.PlanProfilePage })));
const PlanWorkspaceLayout = lazy(() =>
  import('./pages/PlanDetailPage.js').then((m) => ({ default: m.PlanWorkspaceLayout })),
);
const ImportPage = lazy(() => import('./pages/ImportPage.js').then((m) => ({ default: m.ImportPage })));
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

/**
 * 工作区路由 chunk 加载期间的壳骨架（不是整页 spinner）：
 * 先到工作区的 chrome（顶栏/底栏占位），内容区用局部骨架，chunk 就绪后无缝替换。
 */
function WorkspaceRouteFallback(): JSX.Element {
  return (
    <div
      className="ta-shell ta-plan-shell ta-plan-shell--fallback"
      aria-busy="true"
      data-testid="plan-workspace-fallback"
    >
      <div className="ta-plan-fallback__bar" />
      <div className="ta-plan-fallback__body">
        <div className="ta-skeleton" style={{ height: 28, width: '42%', marginBottom: 14 }} />
        <div className="ta-skeleton" style={{ height: 160 }} />
      </div>
    </div>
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

/** 专注子页壳 + 懒加载页面。 */
function focusPage(variant: 'flush' | 'scroll', Component: LazyExoticComponent<ComponentType>): JSX.Element {
  return (
    <FocusShell variant={variant}>
      <Suspense fallback={<FullPageLoading />}>
        <Component />
      </Suspense>
    </FocusShell>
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

/** 超管守卫：未登录也携带 from，普通用户不可通过直接输入 URL 进入平台管理。 */
function RequireSuperAdmin({ children }: { children: ReactNode }): JSX.Element {
  const { session, loading, isSuperAdmin } = useSession();
  const location = useLocation();
  if (loading) return <FullPageLoading />;
  if (!session) {
    const from = `${location.pathname}${location.search}${location.hash}`;
    return <Navigate to="/login" replace state={{ from }} />;
  }
  if (!isSuperAdmin) return <Navigate to="/plans" replace />;
  return <>{children}</>;
}

/** 带内边距的已登录全局布局。 */
function AuthedLayout(): JSX.Element {
  return (
    <AppShell>
      <Outlet />
    </AppShell>
  );
}

/** /plans/:planId 与 /live 重定向到行程分区并保留 returnTo state。 */
function WorkspaceIndexRedirect(): JSX.Element {
  const { planId = '' } = useParams<{ planId: string }>();
  const location = useLocation();
  return (
    <Navigate
      to={`/plans/${encodeURIComponent(planId)}/itinerary`}
      replace
      state={location.state ?? undefined}
    />
  );
}

/** 工作区内未知子路径重定向到行程分区（保留 state）。 */
function WorkspaceSplatRedirect(): JSX.Element {
  return <WorkspaceIndexRedirect />;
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
    { path: '/plans/:planId/import', element: lazyPage(ImportPage) },
    { path: '/import', element: lazyPage(ImportPage) },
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

  // 计划工作区：持久父布局 + 四分区子路由 + splat。
  routes.push({
    element: (
      <RequireAuth>
        <Suspense fallback={<WorkspaceRouteFallback />}>
          <PlanWorkspaceLayout />
        </Suspense>
      </RequireAuth>
    ),
    children: [
      {
        path: '/plans/:planId',
        children: [
          { index: true, element: <WorkspaceIndexRedirect /> },
          { path: 'live', element: <WorkspaceIndexRedirect /> },
          { path: 'itinerary', element: <ItinerarySection /> },
          { path: 'expenses', element: <ExpensesSection /> },
          { path: 'team', element: <TeamSection /> },
          { path: 'drafts', element: <DraftsSection /> },
          // 覆盖层子页：布局保持挂载并在其上渲染专注壳（不卸载工作区）；element 为空，页面由 PlanDetailPage 渲染。
          { path: 'archives/:versionId', element: null },
          { path: 'drafts/:draftId', element: null },
          { path: '*', element: <WorkspaceSplatRedirect /> },
        ],
      },
    ],
  });

  // 专注子页壳：无全局/工作区 chrome，按页区分 flush / 普通滚动。
  routes.push({
    element: (
      <RequireAuth>
        <Outlet />
      </RequireAuth>
    ),
    children: [
      { path: '/plans/:planId/conflicts', element: focusPage('scroll', SyncConflictsPage) },
      // 计划资料：页面自身呈现为弹窗（PC 居中弹窗 / 手机全屏任务弹层），不再套专注子页壳
      {
        path: '/plans/:planId/profile',
        element: (
          <Suspense fallback={<FullPageLoading />}>
            <PlanProfilePage />
          </Suspense>
        ),
      },
    ],
  });

  routes.push({ path: '*', element: lazyPage(NotFoundPage) });

  return [{ element: <RouteStackRecorder />, children: routes }];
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
