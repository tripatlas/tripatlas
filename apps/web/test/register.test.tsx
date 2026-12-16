/**
 * 登录 / 注册入口（在线路径）。
 * ---------------------------------------------------------------
 * 账号体系只在服务端：注册打 `/api/auth/register`，成功后直接进入应用；
 * 邮箱被占用、两次密码不一致都要给出明确提示。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import { App } from '../src/App';
import { fakeServer } from './support/fakeServer';

describe('登录页的注册入口（在线）', () => {
  beforeEach(() => {
    fakeServer.install();
    fakeServer.reset();
    localStorage.clear();
    window.history.pushState({}, '', '/login');
  });

  afterEach(() => {
    fakeServer.uninstall();
  });

  it('注册新账号 → 直接进入应用', { timeout: 30000 }, async () => {
    render(<App />);
    await waitFor(() => expect(screen.getByTestId('login-submit')).toBeTruthy(), { timeout: 5000 });

    fireEvent.click(screen.getByTestId('auth-tab-register'));
    fireEvent.change(screen.getByTestId('register-name'), { target: { value: '新用户' } });
    fireEvent.change(screen.getByTestId('register-email'), { target: { value: 'newbie@example.com' } });
    fireEvent.change(screen.getByTestId('register-password'), { target: { value: 'password-123' } });
    fireEvent.change(screen.getByTestId('register-confirm'), { target: { value: 'password-123' } });
    fireEvent.click(screen.getByTestId('register-submit'));

    await waitFor(() => expect(screen.getByText('我的旅行计划')).toBeTruthy(), { timeout: 8000 });
    expect(screen.queryByTestId('login-submit')).toBeNull();
  });

  it('邮箱已被占用 → 明确报错，不进入应用', { timeout: 30000 }, async () => {
    fakeServer.addUser({
      id: 'u_taken',
      email: 'taken@example.com',
      display_name: '已存在',
      platform_role: 'user',
      status: 'active',
      created_at: '2031-01-01T00:00:00.000Z',
    });

    render(<App />);
    await waitFor(() => expect(screen.getByTestId('login-submit')).toBeTruthy(), { timeout: 5000 });

    fireEvent.click(screen.getByTestId('auth-tab-register'));
    fireEvent.change(screen.getByTestId('register-name'), { target: { value: '重复' } });
    fireEvent.change(screen.getByTestId('register-email'), { target: { value: 'taken@example.com' } });
    fireEvent.change(screen.getByTestId('register-password'), { target: { value: 'password-123' } });
    fireEvent.change(screen.getByTestId('register-confirm'), { target: { value: 'password-123' } });
    fireEvent.click(screen.getByTestId('register-submit'));

    const notice = await screen.findByTestId('register-error', {}, { timeout: 8000 });
    expect(notice.textContent).toContain('该邮箱已被注册');
    expect(screen.queryByText('我的旅行计划')).toBeNull();
  });

  it('两次密码不一致 → 前端拦截并提示，不发请求', { timeout: 30000 }, async () => {
    render(<App />);
    await waitFor(() => expect(screen.getByTestId('login-submit')).toBeTruthy(), { timeout: 5000 });

    fireEvent.click(screen.getByTestId('auth-tab-register'));
    fireEvent.change(screen.getByTestId('register-name'), { target: { value: '手滑用户' } });
    fireEvent.change(screen.getByTestId('register-email'), { target: { value: 'typo@example.com' } });
    fireEvent.change(screen.getByTestId('register-password'), { target: { value: 'password-123' } });
    fireEvent.change(screen.getByTestId('register-confirm'), { target: { value: 'password-456' } });
    fireEvent.click(screen.getByTestId('register-submit'));

    const notice = await screen.findByTestId('register-error');
    expect(notice.textContent).toContain('两次输入的密码不一致');
    // 未发注册请求。
    expect(
      fakeServer.requests.filter((req) => req.path === '/api/auth/register'),
    ).toHaveLength(0);
  });
});
