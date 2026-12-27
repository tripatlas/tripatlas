// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  LoginPage,
  NotFoundPage,
  OnlineAuthProvider,
  SessionProvider,
  useSession,
  type AuthPort,
  type OnlineSession,
} from '../src/online/index.js';

afterEach(cleanup);

function makeAuth(overrides: Partial<AuthPort> = {}): AuthPort {
  return {
    restoreSession: vi.fn(async () => null),
    signIn: vi.fn(async () => makeSession()),
    signUp: vi.fn(async () => makeSession()),
    signOut: vi.fn(async () => undefined),
    ...overrides,
  };
}

function makeSession(): OnlineSession {
  return {
    token: 'token-1',
    user: {
      id: 'u1',
      email: 'lin@example.com',
      display_name: '小林',
      platform_role: 'user',
      status: 'active',
      created_at: '2026-01-01T00:00:00.000Z',
    },
  };
}

function SessionProbe(): JSX.Element {
  const { session, loading, isSuperAdmin } = useSession();
  return (
    <div data-testid="probe">
      {loading ? 'loading' : session ? `${session.user.display_name}:${String(isSuperAdmin)}` : 'guest'}
    </div>
  );
}

describe('在线共享会话与登录页（注入认证端口）', () => {
  it('恢复会话失败时设置错误且结束加载，不永久转圈', async () => {
    const auth = makeAuth({
      restoreSession: vi.fn(async () => {
        throw new Error('无法连接服务器');
      }),
    });
    render(
      <OnlineAuthProvider auth={auth}>
        <SessionProvider>
          <SessionProbe />
        </SessionProvider>
      </OnlineAuthProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('probe').textContent).toBe('guest'));
    expect(auth.restoreSession).toHaveBeenCalledTimes(1);
  });

  it('宿主提供初始会话时直接完成加载，会话切换不回到 loading', async () => {
    const auth = makeAuth();
    const firstSession = makeSession();
    const secondSession = { ...makeSession(), user: { ...makeSession().user, display_name: '小周' } };
    const view = render(
      <OnlineAuthProvider auth={auth}>
        <SessionProvider initialSession={firstSession}>
          <SessionProbe />
        </SessionProvider>
      </OnlineAuthProvider>,
    );

    expect(screen.getByTestId('probe').textContent).toBe('小林:false');
    view.rerender(
      <OnlineAuthProvider auth={auth}>
        <SessionProvider initialSession={secondSession}>
          <SessionProbe />
        </SessionProvider>
      </OnlineAuthProvider>,
    );
    expect(screen.getByTestId('probe').textContent).toBe('小周:false');
    expect(screen.getByTestId('probe').textContent).not.toBe('loading');
    expect(auth.restoreSession).not.toHaveBeenCalled();
  });

  it('登录页通过注入端口登录并导航到 /plans', async () => {
    const auth = makeAuth();
    render(
      <OnlineAuthProvider auth={auth}>
        <SessionProvider>
          <MemoryRouter initialEntries={['/login']}>
            <Routes>
              <Route path="/login" element={<LoginPage />} />
              <Route path="/plans" element={<div>计划列表页</div>} />
            </Routes>
          </MemoryRouter>
        </SessionProvider>
      </OnlineAuthProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('login-email')).toBeTruthy());
    fireEvent.change(screen.getByTestId('login-email'), { target: { value: 'lin@example.com' } });
    fireEvent.change(screen.getByTestId('login-password'), { target: { value: 'secret-123' } });
    fireEvent.click(screen.getByTestId('login-submit'));
    await waitFor(() => expect(screen.getByText('计划列表页')).toBeTruthy());
    expect(auth.signIn).toHaveBeenCalledWith('lin@example.com', 'secret-123');
  });

  it('未注入认证端口时给出明确错误；404 页可独立渲染', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() =>
      render(
        <SessionProvider>
          <SessionProbe />
        </SessionProvider>,
      ),
    ).toThrow('在线会话缺少认证端口');
    error.mockRestore();

    render(
      <MemoryRouter initialEntries={['/missing']}>
        <NotFoundPage />
      </MemoryRouter>,
    );
    expect(screen.getByText('页面不存在')).toBeTruthy();
  });
});
