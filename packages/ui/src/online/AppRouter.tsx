/**
 * 在线应用路由表（共享 UI）。
 * ---------------------------------------------------------------
 * 路由守卫只负责体验，每个 API 仍由服务端强制。
 */

import type { ReactNode } from 'react';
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
import { LoginPage } from './LoginPage.js';
import { PlanListPage } from './PlanListPage.js';
import { PlanFormPage } from './PlanFormPage.js';
import { PlanProfilePage } from './PlanProfilePage.js';
import { PlanDetailPage } from './pages/PlanDetailPage.js';
import { ImportPage } from './pages/ImportPage.js';
import { DraftReviewPage } from './pages/DraftReviewPage.js';
import { TemplatePage } from './pages/TemplatePage.js';
import { SharePage } from './pages/SharePage.js';
import { AdminPage } from './pages/AdminPage.js';
import { AdminPlanDetailPage } from './pages/AdminPlanDetailPage.js';
import { InviteAcceptPage } from './InviteAcceptPage.js';
import { AccountPage } from './pages/AccountPage.js';
import { NotFoundPage } from './NotFoundPage.js';
import SyncConflictsPage from './pages/SyncConflictsPage.js';

/** 全屏加载态。 */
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
    { path: '/login', element: <LoginPage /> },
    { path: '/s/:token', element: <SharePage /> },
    {
      element: (
        <RequireAuth>
          <AuthedLayout />
        </RequireAuth>
      ),
      children: [
        { path: '/', element: <Navigate to="/plans" replace /> },
        { path: '/plans', element: <PlanListPage /> },
        { path: '/plans/new', element: <PlanFormPage /> },
        { path: '/plans/:planId/profile', element: <PlanProfilePage /> },
        { path: '/plans/:planId/conflicts', element: <SyncConflictsPage /> },
        { path: '/plans/:planId/import', element: <ImportPage /> },
        { path: '/templates', element: <TemplatePage /> },
        { path: '/invite/:token', element: <InviteAcceptPage /> },
        { path: '/account', element: <AccountPage /> },
        {
          element: (
            <RequireSuperAdmin>
              <Outlet />
            </RequireSuperAdmin>
          ),
          children: [
            { path: '/admin', element: <AdminPage /> },
            { path: '/admin/plans/:planId', element: <AdminPlanDetailPage /> },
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
        { path: '/plans/:planId/itinerary', element: <PlanDetailPage /> },
        { path: '/plans/:planId/expenses', element: <PlanDetailPage /> },
        { path: '/plans/:planId/team', element: <PlanDetailPage /> },
        { path: '/plans/:planId/versions/:versionId', element: <PlanDetailPage /> },
        { path: '/plans/:planId/drafts', element: <PlanDetailPage /> },
        { path: '/plans/:planId/drafts/:draftId', element: <DraftReviewPage /> },
      ],
    },
    { path: '*', element: <NotFoundPage /> },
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
