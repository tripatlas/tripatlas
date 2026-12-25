/**
 * 路由条目栈记录器与路由切换播报（包在全部路由最外层）。
 * ---------------------------------------------------------------
 * - 按宿主 historyIdx 与 React Router location 差分维护内存条目栈；
 * - 身份变化时清空计划级状态并重置栈（Web 退出/换账号不重挂 Router）；
 * - 仅 pathname 变化时更新 aria-live 播报，初始加载不播报。
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import { getHostPort } from '../host.js';
import { routeEntryOf } from '../lib/navigation.js';
import {
  ensureUiIdentity,
  resetRouteStack,
  syncRouteStackEntry,
} from '../lib/planUiStore.js';
import { useSessionUserId } from '../session.js';

const ROUTE_LABELS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /^\/plans\/[^/]+\/itinerary$/, label: '行程' },
  { pattern: /^\/plans\/[^/]+\/expenses$/, label: '记账' },
  { pattern: /^\/plans\/[^/]+\/team$/, label: '团队' },
  { pattern: /^\/plans\/[^/]+\/drafts$/, label: '草稿' },
  { pattern: /^\/plans\/[^/]+\/drafts\/[^/]+$/, label: '草稿工作台' },
  { pattern: /^\/plans\/[^/]+\/archives\/[^/]+$/, label: '存档预览' },
  { pattern: /^\/plans\/[^/]+\/conflicts$/, label: '同步冲突' },
  { pattern: /^\/plans\/[^/]+\/profile$/, label: '计划资料' },
  { pattern: /^\/plans\/[^/]+\/import$/, label: '导入行程' },
  { pattern: /^\/plans\/new$/, label: '新建计划' },
  { pattern: /^\/plans$/, label: '我的计划' },
  { pattern: /^\/templates$/, label: '生成行程' },
  { pattern: /^\/account$/, label: '个人管理' },
  { pattern: /^\/settings$/, label: '设置' },
  { pattern: /^\/admin\/plans\/[^/]+$/, label: '平台计划详情' },
  { pattern: /^\/admin$/, label: '平台管理' },
];

function routeLabel(pathname: string): string {
  for (const item of ROUTE_LABELS) {
    if (item.pattern.test(pathname)) return item.label;
  }
  return '新页面';
}

function currentHistoryIdx(): number {
  const port = getHostPort();
  const idx = port.backHandler?.historyIdx();
  return typeof idx === 'number' && Number.isFinite(idx) ? idx : 0;
}

export function RouteStackRecorder({ children }: { children?: ReactNode }): JSX.Element {
  const location = useLocation();
  const userId = useSessionUserId();
  const entry = routeEntryOf(location);
  const idx = currentHistoryIdx();
  const prevIdentityRef = useRef(userId);
  const initializedRef = useRef(false);
  const prevPathnameRef = useRef(location.pathname);
  const [announcement, setAnnouncement] = useState('');

  // 身份变化立即清理计划状态与条目栈（渲染期同步，避免旧身份数据闪一帧）。
  if (prevIdentityRef.current !== userId) {
    prevIdentityRef.current = userId;
    ensureUiIdentity(userId);
    initializedRef.current = false;
  } else {
    ensureUiIdentity(userId);
  }

  useLayoutEffect(() => {
    if (!initializedRef.current) {
      initializedRef.current = true;
      resetRouteStack(idx, entry);
      return;
    }
    syncRouteStackEntry(idx, entry);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idx, entry.key, entry.path, userId]);

  useEffect(() => {
    if (prevPathnameRef.current === location.pathname) return;
    prevPathnameRef.current = location.pathname;
    setAnnouncement(`已切换到${routeLabel(location.pathname)}`);
  }, [location.pathname]);

  return (
    <>
      {children ?? <Outlet />}
      <div className="ta-sr-only" aria-live="polite" aria-atomic="true" data-testid="route-announcer">
        {announcement}
      </div>
    </>
  );
}


