// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  JoinPage,
  LoginPage,
  OnlineAuthProvider,
  SessionProvider,
  type AuthPort,
  type OnlineSession,
} from '../src/online/index.js';
import type { OnlinePublicRegistrationPolicy } from '@tripatlas/core/contracts/services';

afterEach(cleanup);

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

function makeAuth(overrides: Partial<AuthPort> = {}): AuthPort {
  return {
    restoreSession: vi.fn(async () => null),
    signIn: vi.fn(async () => makeSession()),
    signUp: vi.fn(async () => makeSession()),
    signOut: vi.fn(async () => undefined),
    ...overrides,
  };
}

function renderLogin(auth: AuthPort, initialTab?: 'login' | 'register', initialInviteToken?: string) {
  return render(
    <OnlineAuthProvider auth={auth}>
      <SessionProvider>
        <MemoryRouter initialEntries={['/login']}>
          <Routes>
            <Route path="/login" element={<LoginPage initialTab={initialTab} initialInviteToken={initialInviteToken} />} />
            <Route path="/plans" element={<div>计划列表页</div>} />
          </Routes>
        </MemoryRouter>
      </SessionProvider>
    </OnlineAuthProvider>,
  );
}

const OPEN_POLICY: OnlinePublicRegistrationPolicy = {
  mode: 'open',
  registration_enabled: true,
  invite_required: false,
  email_verification_required: false,
  password_reset_available: false,
};

const CLOSED_POLICY: OnlinePublicRegistrationPolicy = {
  mode: 'closed',
  registration_enabled: false,
  invite_required: false,
  email_verification_required: false,
  password_reset_available: false,
};

const INVITE_VERIFY_POLICY: OnlinePublicRegistrationPolicy = {
  mode: 'invite_only',
  registration_enabled: true,
  invite_required: true,
  email_verification_required: true,
  password_reset_available: false,
};

const RESET_AVAILABLE_POLICY: OnlinePublicRegistrationPolicy = {
  mode: 'open',
  registration_enabled: true,
  invite_required: false,
  email_verification_required: false,
  password_reset_available: true,
};

describe('注册策略与找回密码界面', () => {
  it('登录与注册页签有名称和面板关联，方向键与 Home/End 切换选中项及焦点', async () => {
    renderLogin(makeAuth());
    const tablist = await screen.findByRole('tablist', { name: '登录与注册' });
    const loginTab = within(tablist).getByRole('tab', { name: '登录' });
    const registerTab = within(tablist).getByRole('tab', { name: '注册' });

    const expectSelected = (active: HTMLElement, inactive: HTMLElement, name: string): void => {
      const panel = screen.getByRole('tabpanel', { name });
      expect(screen.getAllByRole('tabpanel')).toEqual([panel]);
      expect(panel.id).toBe(active.getAttribute('aria-controls'));
      expect(panel.getAttribute('aria-labelledby')).toBe(active.id);
      expect(document.getElementById(inactive.getAttribute('aria-controls')!)?.hidden).toBe(true);
      expect(active.getAttribute('aria-selected')).toBe('true');
      expect(inactive.getAttribute('aria-selected')).toBe('false');
      expect(active.tabIndex).toBe(0);
      expect(inactive.tabIndex).toBe(-1);
      expect(document.activeElement).toBe(active);
    };

    loginTab.focus();
    expectSelected(loginTab, registerTab, '登录');
    fireEvent.keyDown(loginTab, { key: 'ArrowRight' });
    expectSelected(registerTab, loginTab, '注册');
    fireEvent.keyDown(registerTab, { key: 'ArrowRight' });
    expectSelected(loginTab, registerTab, '登录');
    fireEvent.keyDown(loginTab, { key: 'ArrowLeft' });
    expectSelected(registerTab, loginTab, '注册');
    fireEvent.keyDown(registerTab, { key: 'Home' });
    expectSelected(loginTab, registerTab, '登录');
    fireEvent.keyDown(loginTab, { key: 'End' });
    expectSelected(registerTab, loginTab, '注册');
  });

  it('禁止注册时展示暂停提示并禁用注册提交', async () => {
    const auth = makeAuth({
      getRegistrationPolicy: vi.fn(async () => CLOSED_POLICY),
    });
    renderLogin(auth, 'register');
    expect(await screen.findByTestId('register-closed')).toBeTruthy();
    expect((screen.getByTestId('register-submit') as HTMLButtonElement).disabled).toBe(true);
  });

  it('仅限邀请 + 邮箱验证：发送验证码并携带邀请 token 与验证码注册', async () => {
    const signUp = vi.fn(async () => makeSession());
    const sendRegistrationEmailCode = vi.fn(async () => ({
      message: '验证码已发送',
      expires_in_seconds: 600,
      cooldown_seconds: 60,
    }));
    const auth = makeAuth({
      getRegistrationPolicy: vi.fn(async () => INVITE_VERIFY_POLICY),
      getInviteLinkInfo: vi.fn(async () => ({
        valid: true,
        status: 'valid' as const,
        expires_at: '2026-12-31T00:00:00.000Z',
        remaining_uses: 2,
      })),
      sendRegistrationEmailCode,
      signUp,
    });
    renderLogin(auth, 'register', 'tinv_demo');
    expect(await screen.findByTestId('register-invite-required')).toBeTruthy();
    const inviteInput = screen.getByTestId('register-invite') as HTMLInputElement;
    expect(inviteInput.value).toBe('tinv_demo');
    await waitFor(() =>
      expect(screen.getByTestId('register-invite-status').textContent).toContain('邀请链接有效'),
    );

    fireEvent.change(screen.getByTestId('register-name'), { target: { value: '受邀用户' } });
    fireEvent.change(screen.getByTestId('register-email'), { target: { value: 'invitee@example.com' } });
    fireEvent.change(screen.getByTestId('register-password'), { target: { value: 'password-123' } });
    fireEvent.change(screen.getByTestId('register-confirm'), { target: { value: 'password-123' } });

    // 未填验证码时本地拦截
    fireEvent.click(screen.getByTestId('register-submit'));
    expect((await screen.findByTestId('register-error')).textContent).toContain('验证码');

    fireEvent.click(screen.getByTestId('register-send-code'));
    await waitFor(() => expect(sendRegistrationEmailCode).toHaveBeenCalledWith('invitee@example.com'));
    expect(await screen.findByTestId('register-code-notice')).toBeTruthy();
    fireEvent.change(screen.getByTestId('register-code'), { target: { value: '123456' } });
    fireEvent.click(screen.getByTestId('register-submit'));
    await waitFor(() => expect(signUp).toHaveBeenCalledTimes(1));
    expect(signUp).toHaveBeenCalledWith({
      email: 'invitee@example.com',
      password: 'password-123',
      display_name: '受邀用户',
      verification_code: '123456',
      invite_token: 'tinv_demo',
    });
    expect(await screen.findByText('计划列表页')).toBeTruthy();
  });

  it.each([
    ['register', '换邮箱', '成功'],
    ['register', '换邮箱', '失败'],
    ['register', '切回登录', '失败'],
    ['forgot', '换邮箱', '成功'],
    ['forgot', '换邮箱', '失败'],
    ['forgot', '重开弹窗', '成功'],
  ] as const)('%s 发送验证码后%s：忽略迟到的%s反馈，不锁定新表单', async (form, action, outcome) => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const send = vi.fn(async () => {
      await pending;
      if (outcome === '失败') throw new Error('旧请求失败');
      return { message: '旧验证码已发送', expires_in_seconds: 600, cooldown_seconds: 60 };
    });
    const register = form === 'register';
    renderLogin(makeAuth({
      getRegistrationPolicy: async () => register ? INVITE_VERIFY_POLICY : RESET_AVAILABLE_POLICY,
      sendRegistrationEmailCode: send,
      requestPasswordReset: send,
    }), register ? 'register' : 'login');
    if (!register) fireEvent.click(await screen.findByTestId('forgot-open'));
    const email = await screen.findByTestId(`${form}-email`);
    fireEvent.change(email, { target: { value: 'first@example.com' } });
    const sendButton = await screen.findByTestId(`${form}-send-code`) as HTMLButtonElement;
    fireEvent.click(sendButton);
    expect(send).toHaveBeenCalledExactlyOnceWith('first@example.com');
    expect(sendButton.disabled).toBe(true);
    if (action === '换邮箱') {
      fireEvent.change(email, { target: { value: 'next@example.com' } });
    } else if (action === '切回登录') {
      fireEvent.click(screen.getByTestId('auth-tab-login'));
    } else {
      fireEvent.click(screen.getByTestId('forgot-cancel'));
      fireEvent.click(screen.getByTestId('forgot-open'));
    }
    await act(async () => finish());
    if (action === '切回登录') {
      expect(screen.queryByTestId('login-error')).toBeNull();
      fireEvent.click(screen.getByTestId('auth-tab-register'));
    }
    expect(screen.queryByTestId(`${form}-error`)).toBeNull();
    expect(screen.queryByTestId(register ? 'register-code-notice' : 'forgot-notice')).toBeNull();
    expect((screen.getByTestId(`${form}-send-code`) as HTMLButtonElement).disabled).toBe(false);
  });

  it('开放注册 + 无需邮箱验证时只提交最小字段（兼容旧服务端与现有契约）', async () => {
    const signUp = vi.fn(async () => makeSession());
    const auth = makeAuth({ getRegistrationPolicy: vi.fn(async () => OPEN_POLICY), signUp });
    renderLogin(auth, 'register');
    await waitFor(() => expect(screen.getByTestId('register-name')).toBeTruthy());
    fireEvent.change(screen.getByTestId('register-name'), { target: { value: '新用户' } });
    fireEvent.change(screen.getByTestId('register-email'), { target: { value: 'new@example.com' } });
    fireEvent.change(screen.getByTestId('register-password'), { target: { value: 'password-123' } });
    fireEvent.change(screen.getByTestId('register-confirm'), { target: { value: 'password-123' } });
    expect(screen.queryByTestId('register-code')).toBeNull();
    expect(screen.queryByTestId('register-invite')).toBeNull();
    fireEvent.click(screen.getByTestId('register-submit'));
    await waitFor(() => expect(signUp).toHaveBeenCalledTimes(1));
    expect(signUp).toHaveBeenCalledWith({
      email: 'new@example.com',
      password: 'password-123',
      display_name: '新用户',
    });
  });

  it('邀请落地页 /join/:token 直接进入注册并预填邀请 token', async () => {
    const auth = makeAuth({ getRegistrationPolicy: vi.fn(async () => OPEN_POLICY) });
    render(
      <OnlineAuthProvider auth={auth}>
        <SessionProvider>
          <MemoryRouter initialEntries={['/join/tinv_route_token']}>
            <Routes>
              <Route path="/join/:token" element={<JoinPage />} />
            </Routes>
          </MemoryRouter>
        </SessionProvider>
      </OnlineAuthProvider>,
    );
    const invite = (await screen.findByTestId('register-invite')) as HTMLInputElement;
    expect(invite.value).toBe('tinv_route_token');
  });

  it('邮件服务未配置 / 未验证时不展示忘记密码入口', async () => {
    const auth = makeAuth({
      getRegistrationPolicy: vi.fn(async () => OPEN_POLICY),
      requestPasswordReset: vi.fn(),
    });
    renderLogin(auth);
    expect(await screen.findByTestId('login-email')).toBeTruthy();
    // 等策略请求完成后再断言入口不存在
    await waitFor(() => expect(auth.getRegistrationPolicy).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('forgot-open')).toBeNull();
  });

  it('忘记密码：发送验证码、重置成功后回到登录并提示', async () => {
    const requestPasswordReset = vi.fn(async () => ({
      message: '验证码已发送',
      expires_in_seconds: 600,
      cooldown_seconds: 60,
    }));
    const confirmPasswordReset = vi.fn(async () => ({ message: '密码已重置，请使用新密码登录' }));
    const auth = makeAuth({
      getRegistrationPolicy: vi.fn(async () => RESET_AVAILABLE_POLICY),
      requestPasswordReset,
      confirmPasswordReset,
    });
    renderLogin(auth);
    await waitFor(() => expect(screen.getByTestId('forgot-open')).toBeTruthy());
    fireEvent.click(screen.getByTestId('forgot-open'));
    fireEvent.change(screen.getByTestId('forgot-email'), { target: { value: 'lin@example.com' } });
    fireEvent.click(screen.getByTestId('forgot-send-code'));
    await waitFor(() => expect(requestPasswordReset).toHaveBeenCalledWith('lin@example.com'));
    expect(await screen.findByTestId('forgot-notice')).toBeTruthy();
    fireEvent.change(screen.getByTestId('forgot-code'), { target: { value: '123456' } });
    fireEvent.change(screen.getByTestId('forgot-password'), { target: { value: 'new-password-456' } });
    fireEvent.change(screen.getByTestId('forgot-confirm'), { target: { value: 'new-password-456' } });
    fireEvent.click(screen.getByTestId('forgot-submit'));
    await waitFor(() => expect(confirmPasswordReset).toHaveBeenCalledTimes(1));
    expect(confirmPasswordReset).toHaveBeenCalledWith({
      email: 'lin@example.com',
      code: '123456',
      new_password: 'new-password-456',
    });
    expect((await screen.findByTestId('login-notice')).textContent).toContain('密码已重置');
  });

  it('忘记密码：末字段回车只提交一次，不触发发送验证码或登录', async () => {
    let finishReset!: (result: { message: string }) => void;
    const confirmPasswordReset = vi.fn(() => new Promise<{ message: string }>((resolve) => {
      finishReset = resolve;
    }));
    const requestPasswordReset = vi.fn();
    const auth = makeAuth({
      getRegistrationPolicy: vi.fn(async () => RESET_AVAILABLE_POLICY),
      requestPasswordReset,
      confirmPasswordReset,
    });
    renderLogin(auth);
    fireEvent.click(await screen.findByRole('button', { name: '忘记密码？' }));
    const dialog = within(await screen.findByRole('dialog', { name: '忘记密码' }));
    const newPassword = ['reset', 'test', 'fixture'].join('-');
    fireEvent.change(dialog.getByTestId('forgot-email'), { target: { value: 'lin@example.com' } });
    fireEvent.change(dialog.getByLabelText(/邮箱验证码/), { target: { value: '123456' } });
    fireEvent.change(dialog.getByLabelText(/^新密码/), { target: { value: newPassword } });
    const lastInput = dialog.getByLabelText(/确认新密码/);
    fireEvent.change(lastInput, { target: { value: newPassword } });
    lastInput.focus();

    fireEvent.keyDown(lastInput, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(lastInput, { key: 'Enter', repeat: true });
    expect(confirmPasswordReset).not.toHaveBeenCalled();
    fireEvent.keyDown(lastInput, { key: 'Enter' });
    fireEvent.keyDown(lastInput, { key: 'Enter' });
    fireEvent.click(dialog.getByRole('button', { name: '重置中…' }));
    expect(confirmPasswordReset).toHaveBeenCalledExactlyOnceWith({
      email: 'lin@example.com', code: '123456', new_password: newPassword,
    });
    expect(requestPasswordReset).not.toHaveBeenCalled();
    expect(auth.signIn).not.toHaveBeenCalled();

    await act(async () => finishReset({ message: '密码已重置' }));
    expect((await screen.findByTestId('login-notice')).textContent).toContain('密码已重置');
  });
});
