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

import { useMemo, type ComponentType, type ReactNode } from 'react';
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
import { PlanWorkspaceLayout } from './pages/PlanDetailPage.js';
import { FocusShell } from './components/PlanShell.js';
// 路由页面随路由表静态装配：页面级懒加载首次渲染必然先挂一次 Suspense fallback，
// 即使分片已预取也会先闪转圈或空白；这里不再按路由分片，切页首帧直接提交目标页面。
import { LoginPage } from './LoginPage.js';
import { JoinPage } from './JoinPage.js';
import { PlanListPage } from './PlanListPage.js';
import { PlanFormPage } from './PlanFormPage.js';
import { ImportPage } from './pages/ImportPage.js';
import { TemplatePage } from './pages/TemplatePage.js';
import { SharePage } from './pages/SharePage.js';
import { AdminPage } from './pages/AdminPage.js';
import { AdminPlanDetailPage } from './pages/AdminPlanDetailPage.js';
import { InviteAcceptPage } from './InviteAcceptPage.js';
import { AccountPage } from './pages/AccountPage.js';
import { SettingsPage } from './pages/SettingsPage.js';
import { NotFoundPage } from './NotFoundPage.js';
import { SyncConflictsPage } from './pages/SyncConflictsPage.js';
// 计划工作区四个分区不按路由单独分包：它们随工作区布局一起静态加载、首访后保活，
// 因此这里的分区路由只需占位匹配，由 PlanWorkspaceLayout 渲染面板。
import { RouteStackRecorder } from './components/RouteStackRecorder.js';
import { AiGenerationNotices } from './aiGenerationTracker.js';
import { RouteErrorPage } from './components/ErrorBoundary.js';
import { useSession } from './session.js';
import { CLOUD_CAPABILITIES, useCapabilityProfile } from './appCapabilities.js';

/** 全屏加载态（会话守卫初始化时使用）。 */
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

/** 专注子页壳（页面已随路由表静态装配，不再需要 Suspense fallback）。 */
function focusPage(variant: 'flush' | 'scroll', Component: ComponentType): JSX.Element {
  return (
    <FocusShell variant={variant}>
      <Component />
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
    routes.push({ path: '/login', element: <LoginPage /> });
    routes.push({ path: '/join/:token', element: <JoinPage /> });
  }
  if (has('publicShare')) {
    routes.push({ path: '/s/:token', element: <SharePage /> });
  }

  const authedChildren: RouteObject[] = [
    { path: '/', element: <Navigate to="/plans" replace /> },
    { path: '/plans', element: <PlanListPage /> },
    { path: '/plans/new', element: <PlanFormPage /> },
    { path: '/plans/:planId/import', element: <ImportPage /> },
    { path: '/templates', element: <TemplatePage /> },
  ];
  if (has('collaboration')) {
    authedChildren.push({ path: '/invite/:token', element: <InviteAcceptPage /> });
  }
  if (has('accounts')) {
    authedChildren.push({ path: '/account', element: <AccountPage /> });
  }
  if (!has('accounts') || options.localSettings === true) {
    authedChildren.push({ path: '/settings', element: <SettingsPage /> });
  }
  if (has('platformAdmin')) {
    authedChildren.push({
      element: (
        <RequireSuperAdmin>
          <Outlet />
        </RequireSuperAdmin>
      ),
      children: [
        { path: '/admin', element: <AdminPage /> },
        { path: '/admin/plans/:planId', element: <AdminPlanDetailPage /> },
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
        <PlanWorkspaceLayout />
      </RequireAuth>
    ),
    children: [
      {
        path: '/plans/:planId',
        children: [
          { index: true, element: <WorkspaceIndexRedirect /> },
          { path: 'live', element: <WorkspaceIndexRedirect /> },
          { path: 'itinerary', element: null },
          { path: 'expenses', element: null },
          { path: 'team', element: null },
          { path: 'drafts', element: null },
          // 覆盖层子页：布局保持挂载并在其上渲染专注壳（不卸载工作区）；element 为空，页面由 PlanDetailPage 渲染。
          { path: 'archives/:versionId', element: null },
          { path: 'drafts/:draftId', element: null },
          { path: 'profile', element: null },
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
    children: [{ path: '/plans/:planId/conflicts', element: focusPage('scroll', SyncConflictsPage) }],
  });

  routes.push({ path: '*', element: <NotFoundPage /> });

  return [
    {
      element: (
        <>
          <RouteStackRecorder />
          <AiGenerationNotices />
        </>
      ),
      errorElement: <RouteErrorPage />,
      children: routes,
    },
  ];
}

/** 创建应用路由（按能力档案裁剪在线专属路由）。 */
export function createOnlineRouter(options: OnlineRouterOptions = {}) {
  const profile = options.capabilities ?? CLOUD_CAPABILITIES;
  const routes = createOnlineRoutes(profile, { localSettings: options.localSettings === true });
  return options.history === 'hash' ? createHashRouter(routes) : createBrowserRouter(routes);
}

const routerKeys = new WeakMap<ReturnType<typeof createOnlineRouter>, number>();
let nextRouterKey = 0;

/** 默认路由 Provider。 */
export function OnlineRouterProvider({
  router,
}: {
  router?: ReturnType<typeof createOnlineRouter>;
}): JSX.Element {
  const activeRouter = useMemo(() => router ?? createOnlineRouter(), [router]);
  let key = routerKeys.get(activeRouter);
  if (key === undefined) {
    key = nextRouterKey++;
    routerKeys.set(activeRouter, key);
  }
  // RouterProvider 只在挂载时读取初始位置与匹配；能力切换换路由器时必须丢弃旧匹配。
  return <RouterProvider key={key} router={activeRouter} />;
}
