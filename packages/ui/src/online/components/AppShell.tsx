/**
 * 应用外壳（顶栏 + 内容区 + 移动端底部导航）。
 * ---------------------------------------------------------------
 * 【红线 · 超管入口】平台管理入口**只对超级管理员出现**；
 * 普通用户界面中不存在任何「平台管理」字样或等价入口。
 * 超管在普通用户界面中看到的旅行页面与普通用户**完全一致**（无超管专属按钮）。
 *
 * 【导航层级】
 * - 顶栏（桌面）/ 底部 Tab Bar（移动）= 全局一级导航（我的计划、生成行程；超管桌面/移动另有平台管理）；
 * - 设置与个人管理收在右上角入口：账号模式显示头像进个人管理页，本地模式直接显示齿轮进设置页；
 * - 计划详情页的「行程 / 记账 / 团队」= 计划内二级导航（页面内 Tab）；
 * - 行程渲染器自带的「行程 / 费用 / 总览」= 三级视图（分段控件）。
 * 三层形态刻意不同，避免「两层一模一样的 Tab」这种困惑。
 */

import type { ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import Button from '@mui/material/Button';
import IconButton from '@mui/material/IconButton';
import { useSession } from '../session.js';
import { useAppFeature } from '../appCapabilities.js';
import { Icon, type IconName } from './Icon.js';

/** 应用外壳属性。 */
export interface AppShellProps {
  /** 内容。 */
  children: ReactNode;
  /** 内容区是否去掉内边距（行程页需要贴合渲染器布局）。 */
  flush?: boolean;
  /** 顶栏右侧的额外内容。 */
  actions?: ReactNode;
  /** 顶栏标题（默认「TripAtlas」）。 */
  title?: string;
}

/** 全局导航项。 */
const NAV: ReadonlyArray<{ to: string; label: string; icon: IconName; match: string }> = [
  { to: '/plans', label: '我的计划', icon: 'route', match: '/plans' },
  { to: '/templates', label: '生成行程', icon: 'compass', match: '/templates' },
];

/** 应用外壳。 */
export function AppShell({ children, flush = false, actions, title }: AppShellProps): JSX.Element {
  const { session, isSuperAdmin, signOut } = useSession();
  const accountsEnabled = useAppFeature('accounts');
  const adminEnabled = useAppFeature('platformAdmin');
  const navigate = useNavigate();
  const location = useLocation();

  /** `/plans/:planId/import` 属于「生成行程」流程，导航高亮归到「生成行程」。 */
  const isImportRoute = /^\/plans\/[^/]+\/import(?:\/|$)/.test(location.pathname);
  const isActive = (match: string): boolean => {
    if (match === '/templates') return location.pathname.startsWith('/templates') || isImportRoute;
    if (match === '/plans') return location.pathname.startsWith('/plans') && !isImportRoute;
    return location.pathname.startsWith(match);
  };
  const initial = (session?.user.display_name ?? '游').trim().slice(0, 1);

  const navItems =
    adminEnabled && isSuperAdmin
      ? [...NAV, { to: '/admin', label: '平台管理', icon: 'users' as IconName, match: '/admin' }]
      : NAV;

  return (
    <div className="ta-shell">
      <header className="ta-topbar">
        <Link to="/plans" className="ta-brand" style={{ textDecoration: 'none' }}>
          <span className="ta-brand__mark" aria-hidden="true">
            <Icon name="compass" size={18} />
          </span>
          <span className="ta-brand__title">{title ?? 'TripAtlas'}</span>
        </Link>

        <nav className="ta-nav" aria-label="主导航">
          {navItems.map((item) => (
            <Link
              key={item.to}
              to={item.to}
              className={
                isActive(item.match) ? 'ta-nav__item ta-nav__item--active' : 'ta-nav__item'
              }
              data-testid={item.to === '/admin' ? 'admin-entry' : undefined}
              aria-current={isActive(item.match) ? 'page' : undefined}
            >
              {item.label}
            </Link>
          ))}
        </nav>

        <div className="ta-topbar__spacer" />

        {actions}

        {session ? (
          accountsEnabled ? (
            <>
              <Link
                to="/account"
                className="ta-user"
                data-testid="current-user"
                title={`${session.user.email ?? ''} · 个人管理`}
                style={{ textDecoration: 'none', color: 'inherit' }}
              >
                <span className="ta-avatar" aria-hidden="true">
                  {initial}
                </span>
                <span className="ta-user__name">{session.user.display_name}</span>
              </Link>
              <Button
                size="small"
                variant="text"
                onClick={() => void signOut().then(() => navigate('/login'))}
              >
                退出
              </Button>
            </>
          ) : (
            <IconButton
              component={Link}
              to="/settings"
              data-testid="current-user"
              title="设置"
              aria-label="设置"
              sx={{ color: 'var(--sub)', '&:hover': { color: 'var(--ink)' } }}
            >
              <Icon name="settings" size={20} />
            </IconButton>
          )
        ) : null}
      </header>

      <main className={flush ? 'ta-content ta-content--flush' : 'ta-content'}>{children}</main>

      <nav className="ta-tabbar" aria-label="主导航（移动端）">
        {navItems.map((item) => (
          <Link
            key={item.to}
            to={item.to}
            className={
              isActive(item.match)
                ? 'ta-tabbar__item ta-tabbar__item--active'
                : 'ta-tabbar__item'
            }
          >
            <Icon name={item.icon} size={22} />
            <span>{item.label}</span>
          </Link>
        ))}
      </nav>
    </div>
  );
}

export default AppShell;
