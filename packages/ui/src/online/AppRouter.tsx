/**
 * 在线应用路由表（共享 UI）。
 * ---------------------------------------------------------------
 * 页面按路由懒加载：登录、分享、账号、后台与计划详情等页面分别拆包，
 * 首屏只加载应用壳与当前路由页面；在线专属页面不会进入本地壳首屏 chunk。
 * 路由守卫只负责体验，每个 API 仍由服务端强制。
 */

import { lazy, Suspense, type ComponentType, type LazyExoticComponent, type ReactNode } from 'react';
import {
  createBrowserRouter,
  Navigate,
  Outlet,
  RouterProvider,
  useLocation,
} from 'react-router-dom';
import CircularProgress from '@mui/material/CircularProgress';
import Box from '@mui/material/Box';
import { AppShell } from './components/AppShell.js';
import { useSession } from './session.js';

const LoginPage = lazy(() => import('./LoginPage.js').then((m) => ({ default: m.LoginPage })));
const PlanListPage = lazy(() => import('./PlanListPage.js').then((m) => ({ default: m.PlanListPage })));
const PlanFormPage = lazy(() => import('./PlanFormPage.js').then((m) => ({ default: m.PlanFormPage })));
const PlanProfilePage = lazy(() => import('./PlanProfilePage.js').then((m) => ({ default: m.PlanProfilePage })));
const PlanDetailPage = lazy(() => import('./pages/PlanDetailPage.js').then((m) => ({ default: m.PlanDetailPage })));
const ImportPage = lazy(() => import('./pages/ImportPage.js').then((m) => ({ default: m.ImportPage })));
const DraftReviewPage = lazy(() => import('./pages/DraftReviewPage.js').then((m) => ({ default: m.DraftReviewPage })));
const TemplatePage = lazy(() => import('./pages/TemplatePage.js').then((m) => ({ default: m.TemplatePage })));
const SharePage = lazy(() => import('./pages/SharePage.js').then((m) => ({ default: m.SharePage })));
const AdminPage = lazy(() => import('./pages/AdminPage.js').then((m) => ({ default: m.AdminPage })));
const AdminPlanDetailPage = lazy(() =>
  import('./pages/AdminPlanDetailPage.js').then((m) => ({ default: m.AdminPlanDetailPage })),
);
const InviteAcceptPage = lazy(() => import('./InviteAcceptPage.js').then((m) => ({ default: m.InviteAcceptPage })));
const AccountPage = lazy(() => import('./pages/AccountPage.js').then((m) => ({ default: m.AccountPage })));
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

/** 登录守卫：无会话 → 跳到 `/login`。 */
function RequireAuth({ children }: { children: ReactNode }): JSX.Element {
  const { session, loading } = useSession();
  const location = useLocation();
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

/** 创建在线应用路由。 */
export function createOnlineRouter() {
  return createBrowserRouter([
    { path: '/login', element: lazyPage(LoginPage) },
    { path: '/s/:token', element: lazyPage(SharePage) },
    {
      element: (
        <RequireAuth>
          <AuthedLayout />
        </RequireAuth>
      ),
      children: [
        { path: '/', element: <Navigate to="/plans" replace /> },
        { path: '/plans', element: lazyPage(PlanListPage) },
        { path: '/plans/new', element: lazyPage(PlanFormPage) },
        { path: '/plans/:planId/profile', element: lazyPage(PlanProfilePage) },
        { path: '/plans/:planId/conflicts', element: lazyPage(SyncConflictsPage) },
        { path: '/plans/:planId/import', element: lazyPage(ImportPage) },
        { path: '/templates', element: lazyPage(TemplatePage) },
        { path: '/invite/:token', element: lazyPage(InviteAcceptPage) },
        { path: '/account', element: lazyPage(AccountPage) },
        {
          element: (
            <RequireSuperAdmin>
              <Outlet />
            </RequireSuperAdmin>
          ),
          children: [
            { path: '/admin', element: lazyPage(AdminPage) },
            { path: '/admin/plans/:planId', element: lazyPage(AdminPlanDetailPage) },
          ],
        },
      ],
    },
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
        { path: '/plans/:planId/drafts/:draftId', element: lazyPage(DraftReviewPage) },
      ],
    },
    { path: '*', element: lazyPage(NotFoundPage) },
  ]);
}

/** 默认路由 Provider。 */
export function OnlineRouterProvider({
  router = createOnlineRouter(),
}: {
  router?: ReturnType<typeof createOnlineRouter>;
}): JSX.Element {
  return <RouterProvider router={router} />;
}
