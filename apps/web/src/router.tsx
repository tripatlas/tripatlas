/**
 * 前端路由表。
 * ---------------------------------------------------------------
 * | 路径 | 页面 | 所需权限 |
 * |---|---|---|
 * | `/login` | 登录 | 公开 |
 * | `/plans` | 计划列表 | 登录 |
 * | `/plans/new` | 新建计划（只填名称） | 登录 |
 * | `/plans/:planId/profile` | 补充计划资料 | 成员 |
 * | `/plans/:planId` | 重定向到 `/plans/:planId/itinerary` | 成员 |
 * | `/plans/:planId/live` | 重定向到 `/itinerary`（书签不 404） | 成员 |
 * | `/plans/:planId/itinerary` | 行程 Tab（含「记一笔」） | itinerary:read；写需 itinerary:write，记一笔需 expense:create |
 * | `/plans/:planId/expenses` | 记账 Tab | expense:create；团队视图需 expense:team_summary/settlement:view |
 * | `/plans/:planId/team` | 团队与权限 | 成员管理需 member:manage；分享需 share:manage |
 * | `/plans/:planId/import` | 导入向导 | itinerary:write |
 * | `/plans/:planId/versions/:versionId` | 指定版本 | itinerary:read |
 * | `/templates` | 模板生成 / 平台内 AI 生成 | 登录（平台内生成需计划 itinerary:write） |
 * | `/account` | 个人管理（账号信息 + 个人 AI 配置） | 登录 |
 * | `/s/:token` | 分享只读页 | 匿名 |
 * | `/admin` | 平台管理 | **仅超级管理员** |
 * | `*` | 404 | — |
 *
 * 能力码的含义见 `src/lib/capabilities.ts`：itinerary:read 查看行程 / overview:read 查看总览与提醒 /
 * itinerary:write 编辑行程 / itinerary:export 导出 / expense:create 新增账单 / expense:team_summary 团队总额 / settlement:view 全局结算 /
 * member:manage 成员管理 / share:manage 分享管理。
 * 【守卫只负责体验】每一个 API 仍由服务端强制。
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
import { AppShell } from './components/AppShell';
import { useSession } from './hooks/useSession';
import { LoginPage } from './pages/LoginPage';
import { PlanListPage } from './pages/PlanListPage';
import { PlanFormPage } from './pages/PlanFormPage';
import { PlanProfilePage } from './pages/PlanProfilePage';
import { PlanDetailPage } from './pages/PlanDetailPage';
import { ImportPage } from './pages/ImportPage';
import { DraftReviewPage } from './pages/DraftReviewPage';
import { TemplatePage } from './pages/TemplatePage';
import { SharePage } from './pages/SharePage';
import { AdminPage } from './pages/AdminPage';
import { AdminPlanDetailPage } from './pages/AdminPlanDetailPage';
import { InviteAcceptPage } from './pages/InviteAcceptPage';
import { AccountPage } from './pages/AccountPage';
import { NotFoundPage } from './pages/NotFoundPage';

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

/**
 * 超管守卫：普通用户**不可通过直接输入 URL 进入**平台管理
 * （服务端同样返回 403）。
 */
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

/** 无内边距的已登录布局（行程页需要贴合渲染器的高度布局）。 */
function AuthedFlushLayout(): JSX.Element {
  return (
    <AppShell flush>
      <Outlet />
    </AppShell>
  );
}

/** 路由表。 */
export const router = createBrowserRouter([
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
      // 书签兼容：/live 重定向到行程，不 404。
      { path: '/plans/:planId/live', element: <Navigate to="itinerary" replace /> },
      { path: '/plans/:planId/itinerary', element: <PlanDetailPage /> },
      { path: '/plans/:planId/expenses', element: <PlanDetailPage /> },
      { path: '/plans/:planId/team', element: <PlanDetailPage /> },
      { path: '/plans/:planId/versions/:versionId', element: <PlanDetailPage /> },
      { path: '/plans/:planId/drafts/:draftId', element: <DraftReviewPage /> },
    ],
  },
  { path: '*', element: <NotFoundPage /> },
]);

/** 路由 Provider。 */
export function AppRouter(): JSX.Element {
  return <RouterProvider router={router} />;
}
