// @vitest-environment jsdom
/**
 * 平台管理页「解除封禁」：请求期间禁用按钮防重入，失败展示原因并可重试，
 * 重试成功后刷新用户列表。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { AdminPlanListItem, AdminUserListItem, AuditLog, PagedResponse, Session } from '@tripatlas/core/contracts';
import { AdminPage } from '../src/online/pages/AdminPage.js';
import { getHostPort, setHostPort } from '../src/online/host.js';
import { createBackHandlerController } from '../src/online/lib/backHandler.js';
import { OnlineServicesProvider, type OnlineServices } from '../src/online/services.js';
import { OnlineAuthProvider, SessionProvider, type AuthPort } from '../src/online/session.js';
import { createStubServices } from './support/serviceStubs.js';

function emptyPage<T>(): PagedResponse<T> {
  return { items: [], total: 0, page: 1, page_size: 20 };
}

const SESSION_ADMIN: Session = {
  token: 'tok-admin',
  user: {
    id: 'u-admin',
    email: 'admin@example.com',
    display_name: '平台超管',
    platform_role: 'super_admin',
    status: 'active',
    created_at: '2026-01-01T00:00:00.000Z',
  },
};

function makeAuth(session: Session): AuthPort {
  return {
    restoreSession: vi.fn(async () => session),
    signIn: vi.fn(async () => session),
    signUp: vi.fn(async () => session),
    signOut: vi.fn(async () => undefined),
  };
}

const BANNED_USER: AdminUserListItem = {
  id: 'u1',
  display_name: '封禁用户',
  email_masked: 'b***@example.com',
  platform_role: 'user',
  status: 'banned',
  banned_until: '2026-12-31T00:00:00.000Z',
  registered_at: '2026-01-01T00:00:00.000Z',
  has_plans: true,
};

const originalHost = getHostPort();
afterEach(() => {
  cleanup();
  setHostPort(originalHost);
  vi.restoreAllMocks();
});

function renderAdmin(overrides: Partial<OnlineServices['admin']>) {
  const services = createStubServices(async () => { throw new Error('not mocked'); });
  services.admin = {
    ...services.admin,
    listPlans: vi.fn(async () => emptyPage<AdminPlanListItem>()),
    listAuditLogs: vi.fn(async () => emptyPage<AuditLog>()),
    ...overrides,
  };
  render(
    <OnlineAuthProvider auth={makeAuth(SESSION_ADMIN)}>
      <SessionProvider>
        <OnlineServicesProvider services={services}>
          <MemoryRouter initialEntries={['/admin?tab=users']}>
            <AdminPage />
          </MemoryRouter>
        </OnlineServicesProvider>
      </SessionProvider>
    </OnlineAuthProvider>,
  );
}

describe('AdminPage 解除封禁', () => {
  it('请求中禁用按钮，失败展示可重试错误，重试成功后刷新列表', async () => {
    const pending: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
    const unbanUser = vi.fn(
      () =>
        new Promise<void>((resolve, reject) => {
          pending.push({ resolve, reject });
        }),
    );
    const listUsers = vi
      .fn()
      .mockResolvedValueOnce({ items: [BANNED_USER], total: 1, page: 1, page_size: 20 })
      .mockResolvedValue({
        items: [{ ...BANNED_USER, status: 'active', banned_until: undefined }],
        total: 1,
        page: 1,
        page_size: 20,
      });
    renderAdmin({ listUsers, unbanUser });

    const unban = await screen.findByTestId('unban-u1');
    expect(unban.textContent).toContain('解除封禁');
    fireEvent.click(unban);
    expect(unbanUser).toHaveBeenCalledTimes(1);
    expect(unbanUser).toHaveBeenCalledWith('u1');

    const busyButton = screen.getByTestId('unban-u1') as HTMLButtonElement;
    expect(busyButton.disabled).toBe(true);
    expect(busyButton.textContent).toContain('解除中');
    fireEvent.click(busyButton);
    expect(unbanUser).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending[0]!.reject(new Error('网络异常'));
    });
    const error = await screen.findByTestId('admin-unban-error');
    expect(error.textContent).toContain('解除封禁失败：网络异常');

    fireEvent.click(screen.getByTestId('admin-unban-retry'));
    expect(unbanUser).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('admin-unban-error')).toBeNull();
    const busyAgain = screen.getByTestId('unban-u1') as HTMLButtonElement;
    expect(busyAgain.disabled).toBe(true);
    expect(busyAgain.textContent).toContain('解除中');
    fireEvent.click(busyAgain);
    expect(unbanUser).toHaveBeenCalledTimes(2);

    await act(async () => {
      pending[1]!.resolve();
    });
    await waitFor(() => expect(listUsers).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId('unban-u1')).toBeNull());
    expect(screen.getByText(/已解除 封禁用户 的封禁/)).toBeTruthy();
    expect(screen.queryByTestId('admin-unban-error')).toBeNull();
  });
});

it('管理员理由框核对目标，就地验证和重试；提交中不重复写入或响应返回关闭', async () => {
  const exitApp = vi.fn();
  const controller = createBackHandlerController({ getHistoryIdx: () => 0, go: vi.fn(), exitApp });
  setHostPort({ ...originalHost, backHandler: controller });
  const firstUser = { ...BANNED_USER, display_name: '同名用户', status: 'active' as const };
  const target = { ...firstUser, id: 'u2', email_masked: 't***@example.com' };
  const listUsers = vi.fn()
    .mockResolvedValueOnce({ ...emptyPage<AdminUserListItem>(), items: [firstUser, target], total: 2 })
    .mockRejectedValueOnce(new Error('刷新失败'));
  let rejectWrite!: (cause: Error) => void;
  const banUser = vi.fn()
    .mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectWrite = reject; }))
    .mockResolvedValueOnce(undefined);
  renderAdmin({ listUsers, banUser });

  fireEvent.click(await screen.findByTestId('ban-u2'));
  const dialog = screen.getByRole('dialog', { name: '禁用用户' });
  expect(dialog.textContent).toContain('同名用户（t***@example.com，账号 ID：u2）');
  expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '取消' }));
  const reason = within(dialog).getByRole('textbox', { name: '理由（必填）' }) as HTMLTextAreaElement;
  const confirm = within(dialog).getByRole('button', { name: '确认' }) as HTMLButtonElement;
  fireEvent.change(reason, { target: { value: '  ' } });
  fireEvent.click(confirm);
  expect(within(dialog).getByText('必须填写理由。')).toBeTruthy();
  expect(reason.getAttribute('aria-invalid')).toBe('true');
  expect(banUser).not.toHaveBeenCalled();

  fireEvent.change(reason, { target: { value: '  重复违规  ' } });
  act(() => { fireEvent.click(confirm); fireEvent.click(confirm); });
  expect(banUser).toHaveBeenCalledExactlyOnceWith('u2', '重复违规');
  expect(confirm.disabled).toBe(true);
  fireEvent.keyDown(dialog, { key: 'Escape' });
  await act(() => controller.dispatchBack());
  expect(screen.getByRole('dialog')).toBe(dialog);
  expect(exitApp).not.toHaveBeenCalled();

  await act(async () => rejectWrite(new Error('暂时无法禁用')));
  expect(within(dialog).getByRole('alert').textContent).toContain('暂时无法禁用');
  expect(reason.value).toBe('  重复违规  ');
  fireEvent.click(confirm);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(banUser.mock.calls).toEqual([['u2', '重复违规'], ['u2', '重复违规']]);
  expect(await screen.findByText('已封禁 同名用户。')).toBeTruthy();
  expect((await screen.findByTestId('admin-users-error')).textContent).toContain('刷新失败');
});
