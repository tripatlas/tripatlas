/**
 * QA 独立复核 · 启动健壮性。
 * ---------------------------------------------------------------
 * 数据层初始化失败时，App **永久卡在转圈**，既无错误提示也无重试入口。
 *
 * 修复后语义：有本地会话 + 服务端不可达 → **应用级错误页（错误提示 + 重试）**；
 * 网络恢复后点「重试」重新校验会话并进入 `/plans`。
 * （断网不再静默降级、也不再永久转圈。）
 */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

/** 渲染完整页面 + 真实 fetch 桩，CI 满负载下放宽到 30s（模块级，仅本文件）。 */
vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const { LoginPage } = await import('../../src/pages/LoginPage');
const { PlanListPage } = await import('../../src/pages/PlanListPage');
const { SessionProvider } = await import('../../src/hooks/useSession');
const { persistSession } = await import('../../src/data/session');
const { fakeServer } = await import('../support/fakeServer');

describe('服务端不可达时给出错误态 + 重试（不再永久转圈）', () => {
 beforeEach(() => {
 fakeServer.install();
 fakeServer.reset();
 localStorage.clear();
 const { token, user } = fakeServer.loginAs('qa@example.com');
 persistSession({ token, user });
 });

 afterEach(() => {
 cleanup();
 fakeServer.uninstall();
 });

 it('有会话 + 网络错误 → 错误提示 + 重试；恢复后点重试进入 /plans', { timeout: 30000 }, async () => {
 fakeServer.setOffline(true);
 render(
 <MemoryRouter initialEntries={['/login']}>
 <SessionProvider>
 <Routes>
 <Route path="/login" element={<LoginPage />} />
 <Route path="/plans" element={<PlanListPage />} />
 </Routes>
 </SessionProvider>
 </MemoryRouter>,
 );

 // 不再是「正在准备本地数据…」转圈：应出现错误 + 重试。
 const errorPage = await screen.findByTestId('bootstrap-error', {}, { timeout: 8000 });
 const body = document.body.textContent ?? '';
 expect(body.includes('正在准备本地数据')).toBe(false);
 expect(errorPage.textContent).toContain('无法连接服务器');
 expect(screen.getByTestId('bootstrap-retry')).toBeTruthy();

 // 网络恢复 → 重试 → 进入计划列表。
 fakeServer.setOffline(false);
 fireEvent.click(screen.getByTestId('bootstrap-retry'));
 await waitFor(() => expect(screen.getByText('我的旅行计划')).toBeTruthy(), { timeout: 10000 });
 });
});
