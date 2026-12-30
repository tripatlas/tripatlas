/**
 * 端到端（真实 fetch = fakeServer，不 mock 在线 HTTP 适配器）：
 * 登录 → 空列表 → 新建计划 → 列表出现该计划 → 打开详情看到标题与「暂无行程」。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { App } from '../src/App';
import { fakeServer } from './support/fakeServer';

describe('应用端到端（服务端直读）', () => {
  beforeEach(() => {
    fakeServer.install();
    fakeServer.reset();
    localStorage.clear();
    fakeServer.addUser({
      id: 'u_e2e',
      email: 'e2e@example.com',
      display_name: '端到端用户',
      platform_role: 'user',
      status: 'active',
      created_at: '2031-01-01T00:00:00.000Z',
    });
    window.history.pushState({}, '', '/login');
  });

  afterEach(() => {
    fakeServer.uninstall();
  });

  it('登录 → 空列表 → 新建计划 → 列表出现 → 详情无行程', { timeout: 40000 }, async () => {
    render(<App />);
    await waitFor(() => expect(screen.getByTestId('login-submit')).toBeTruthy(), { timeout: 8000 });

    fireEvent.change(screen.getByTestId('login-email'), { target: { value: 'e2e@example.com' } });
    fireEvent.change(screen.getByTestId('login-password'), { target: { value: 'password-123' } });
    fireEvent.click(screen.getByTestId('login-submit'));

    // 空列表
    await waitFor(() => expect(screen.getByText('我的旅行计划')).toBeTruthy(), { timeout: 10000 });
    await waitFor(() => expect(screen.getByText('还没有旅行计划')).toBeTruthy(), { timeout: 10000 });

    // 新建计划
    fireEvent.click(screen.getByTestId('create-plan-button'));
    await waitFor(() => expect(screen.getByTestId('wizard-title')).toBeTruthy(), { timeout: 8000 });
    fireEvent.change(screen.getByTestId('wizard-title'), { target: { value: '端到端婺源行' } });
    fireEvent.click(screen.getByTestId('wizard-submit'));

    // 落到计划资料页，再通过页头返回回到列表
    await waitFor(() => expect(screen.getByTestId('profile-title')).toBeTruthy(), { timeout: 10000 });
    fireEvent.click(screen.getByRole('button', { name: '温泉' }));
    fireEvent.click(screen.getByTestId('profile-save-stay'));
    const notice = await screen.findByTestId('profile-saved-notice');
    expect(notice.getAttribute('role')).toBe('status');
    expect(notice.textContent).toContain('已保存');
    fireEvent.click(within(notice).getByRole('button', { name: '关闭提示' }));
    expect(screen.queryByTestId('profile-saved-notice')).toBeNull();
    expect(screen.getByRole('button', { name: '温泉' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByTestId('profile-back'));

    const openButton = await waitFor(() => screen.getByTestId('open-itinerary'), { timeout: 10000 });
    expect(screen.getAllByText('端到端婺源行').length).toBeGreaterThan(0);

    // 打开详情 → 行程 Tab 无行程
    fireEvent.click(openButton);
    await waitFor(
      () => expect(screen.getByText(/这个计划还没有行程/)).toBeTruthy(),
      { timeout: 10000 },
    );
    expect(screen.getAllByText('端到端婺源行').length).toBeGreaterThan(0);
  });
});
