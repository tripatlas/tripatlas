// @vitest-environment jsdom
/**
 * 登录页的封禁会话态：恢复会话遇到封禁账号时显示封禁说明、切换账号与重试入口。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import {
  LoginPage,
  OnlineAccountBannedError,
  OnlineAuthProvider,
  SessionProvider,
  type AuthPort,
} from '../src/online/index.js';

afterEach(cleanup);

function makeBannedAuth(overrides: Partial<AuthPort> = {}): AuthPort {
  return {
    restoreSession: vi.fn(async () => {
      throw new OnlineAccountBannedError(
        '账号已被封禁（至 2026-12-31）',
        '2026-12-31T00:00:00.000Z',
      );
    }),
    signIn: vi.fn(async () => {
      throw new Error('not used');
    }),
    signUp: vi.fn(async () => {
      throw new Error('not used');
    }),
    signOut: vi.fn(async () => undefined),
    ...overrides,
  };
}

function renderLogin(auth: AuthPort): void {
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
}

describe('LoginPage 封禁会话', () => {
  it('展示封禁说明而不是无法连接服务器，并支持切换账号回到登录表单', async () => {
    const signOut = vi.fn(async () => undefined);
    const auth = makeBannedAuth({ signOut });
    renderLogin(auth);

    const banned = await screen.findByTestId('bootstrap-banned');
    expect(banned.textContent).toContain('账号已被封禁');
    expect(banned.textContent).toContain('2026-12-31');
    expect(screen.queryByTestId('bootstrap-error')).toBeNull();
    expect(screen.queryByText('无法连接服务器')).toBeNull();

    fireEvent.click(screen.getByTestId('bootstrap-sign-out'));
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(await screen.findByTestId('login-email')).toBeTruthy();
    expect(screen.queryByTestId('bootstrap-banned')).toBeNull();
  });

  it('封禁态下点击重试会重新尝试恢复会话', async () => {
    const restoreSession = vi.fn(async () => {
      throw new OnlineAccountBannedError('账号已被封禁（永久）');
    });
    renderLogin(makeBannedAuth({ restoreSession }));

    await screen.findByTestId('bootstrap-banned');
    expect(restoreSession).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('bootstrap-retry'));
    await vi.waitFor(() => expect(restoreSession).toHaveBeenCalledTimes(2));
  });
});
