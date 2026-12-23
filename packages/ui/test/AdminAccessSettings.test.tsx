// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  AdminAccessSettings,
  OnlineAuthProvider,
  OnlineServicesProvider,
  SessionProvider,
  createLocalAuthPort,
  type OnlineMailConfigView,
  type OnlineRegistrationPolicyView,
  type OnlineServices,
} from '../src/online/index.js';
import { createStubServices } from './support/serviceStubs.js';

afterEach(cleanup);

function makeWrapper(services: OnlineServices): JSX.Element {
  return (
    <OnlineAuthProvider auth={createLocalAuthPort()}>
      <SessionProvider>
        <OnlineServicesProvider services={services}>{<AdminAccessSettings />}</OnlineServicesProvider>
      </SessionProvider>
    </OnlineAuthProvider>
  );
}

const BASE_POLICY: OnlineRegistrationPolicyView = {
  mode: 'open',
  email_verification_enabled: false,
  mail_verified: false,
  updated_at: null,
  updated_by: null,
};

const BASE_MAIL: OnlineMailConfigView = {
  host: '',
  port: 587,
  secure: 'starttls',
  username: '',
  has_password: false,
  password_mask: null,
  from_name: '',
  from_address: '',
  configured: false,
  verified: false,
  verified_at: null,
  updated_at: null,
  updated_by: null,
};

const LINK = {
  id: 'invite_1',
  status: 'paused' as const,
  note: '给朋友',
  max_uses: 3,
  used_count: 1,
  expires_at: '2026-12-30T00:00:00.000Z',
  created_by: 'admin_1',
  created_by_display_name: '管理员',
  created_at: '2026-12-23T00:00:00.000Z',
  revoked_at: null,
  revoked_by: null,
  token_hint: 'abcd',
};

describe('AdminAccessSettings', () => {
  it('邮件未验证时禁用邮箱验证开关；保存配置 → 测试邮件成功后可开启并保存策略', async () => {
    let mailVerified = false;
    const saveMailConfig = vi.fn(async (input) => {
      const view: OnlineMailConfigView = {
        ...BASE_MAIL,
        ...input,
        has_password: true,
        password_mask: '********',
        configured: true,
        verified: false,
      };
      return view;
    });
    const verifiedMail: OnlineMailConfigView = {
      ...BASE_MAIL,
      host: 'smtp.example.com',
      port: 587,
      username: 'mailer',
      has_password: true,
      password_mask: '********',
      from_name: 'TripAtlas',
      from_address: 'no-reply@example.com',
      configured: true,
      verified: true,
      verified_at: '2026-12-23T00:00:00.000Z',
    };
    const testMailConfig = vi.fn(async () => {
      mailVerified = true;
      return verifiedMail;
    });
    const getRegistrationPolicy = vi.fn(async () => ({
      ...BASE_POLICY,
      mail_verified: mailVerified,
    }));
    const saveRegistrationPolicy = vi.fn(async (input) => ({
      ...BASE_POLICY,
      ...input,
      mail_verified: true,
    }));
    const base = createStubServices(vi.fn(async () => {
      throw new Error('not mocked');
    }));
    const services: OnlineServices = {
      ...base,
      admin: {
        ...base.admin,
        getRegistrationPolicy,
        saveRegistrationPolicy,
        getMailConfig: vi.fn(async () => BASE_MAIL),
        saveMailConfig,
        testMailConfig,
        listInviteLinks: vi.fn(async () => ({ items: [], total: 0, page: 1, pageSize: 20 })),
      },
    };

    render(makeWrapper(services));
    expect(await screen.findByTestId('admin-access-settings')).toBeTruthy();
    const toggle = screen.getByTestId('admin-access-policy-email-verification') as HTMLInputElement;
    expect(toggle.disabled).toBe(true);

    fireEvent.change(screen.getByTestId('admin-access-mail-host'), { target: { value: 'smtp.example.com' } });
    fireEvent.change(screen.getByTestId('admin-access-mail-username'), { target: { value: 'mailer' } });
    fireEvent.change(screen.getByTestId('admin-access-mail-password'), { target: { value: 'smtp-secret-password' } });
    fireEvent.change(screen.getByTestId('admin-access-mail-from-name'), { target: { value: 'TripAtlas' } });
    fireEvent.change(screen.getByTestId('admin-access-mail-from-address'), {
      target: { value: 'no-reply@example.com' },
    });
    fireEvent.click(screen.getByTestId('admin-access-mail-save'));
    await waitFor(() => expect(saveMailConfig).toHaveBeenCalledTimes(1));
    expect(saveMailConfig).toHaveBeenCalledWith({
      host: 'smtp.example.com',
      port: 587,
      secure: 'starttls',
      username: 'mailer',
      password: 'smtp-secret-password',
      from_name: 'TripAtlas',
      from_address: 'no-reply@example.com',
    });
    // 保存后密码输入被清空，且页面不出现明文
    expect((screen.getByTestId('admin-access-mail-password') as HTMLInputElement).value).toBe('');
    expect(document.body.textContent ?? '').not.toContain('smtp-secret-password');
    expect((screen.getByTestId('admin-access-policy-email-verification') as HTMLInputElement).disabled).toBe(true);

    fireEvent.change(screen.getByTestId('admin-access-mail-test-to'), { target: { value: 'ops@example.com' } });
    await waitFor(() =>
      expect((screen.getByTestId('admin-access-mail-test') as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(screen.getByTestId('admin-access-mail-test'));
    await waitFor(() => expect(testMailConfig).toHaveBeenCalledWith('ops@example.com'));
    expect(await screen.findByTestId('admin-access-mail-notice')).toBeTruthy();
    await waitFor(() =>
      expect((screen.getByTestId('admin-access-policy-email-verification') as HTMLInputElement).disabled).toBe(false),
    );

    fireEvent.click(screen.getByTestId('admin-access-policy-email-verification'));
    fireEvent.click(screen.getByTestId('admin-access-policy-save'));
    await waitFor(() =>
      expect(saveRegistrationPolicy).toHaveBeenCalledWith({
        mode: 'open',
        email_verification_enabled: true,
      }),
    );
    expect(await screen.findByTestId('admin-access-policy-notice')).toBeTruthy();
  });

  it('创建邀请链接显示一次性链接；可查看注册账号并可确认吊销', async () => {
    const base = createStubServices(vi.fn(async () => {
      throw new Error('not mocked');
    }));
    const createInviteLink = vi.fn(async (input) => ({
      link: {
        ...LINK,
        id: 'invite_new',
        status: 'valid' as const,
        note: input.note ?? null,
        max_uses: input.max_uses,
        used_count: 0,
      },
      token: 'tinv_ui_token',
      path: '/join/tinv_ui_token',
    }));
    const revokeInviteLink = vi.fn(async () => ({ ...LINK, status: 'revoked' as const }));
    const listInviteLinkUsers = vi.fn(async () => ({
      items: [
        {
          user_id: 'user_1',
          display_name: '受邀用户',
          email_masked: 'i***@example.com',
          registered_at: '2026-12-23T01:00:00.000Z',
        },
      ],
      total: 1,
      page: 1,
      pageSize: 20,
    }));
    const services: OnlineServices = {
      ...base,
      admin: {
        ...base.admin,
        getRegistrationPolicy: vi.fn(async () => ({ ...BASE_POLICY, mail_verified: true })),
        getMailConfig: vi.fn(async () => ({ ...BASE_MAIL, verified: true, verified_at: '2026-12-23T00:00:00.000Z' })),
        listInviteLinks: vi.fn(async () => ({ items: [LINK], total: 1, page: 1, pageSize: 20 })),
        createInviteLink,
        revokeInviteLink,
        listInviteLinkUsers,
      },
    };

    render(makeWrapper(services));
    expect(await screen.findByTestId('admin-access-settings')).toBeTruthy();
    expect((await screen.findByTestId('admin-access-invite-status-invite_1')).textContent).toContain('已暂停');
    expect(screen.getByTestId('admin-access-invite-row-invite_1').textContent).toContain('1 / 3');

    fireEvent.change(screen.getByTestId('admin-access-invite-note'), { target: { value: '活动邀请' } });
    fireEvent.change(screen.getByTestId('admin-access-invite-max-uses'), { target: { value: '5' } });
    fireEvent.click(screen.getByTestId('admin-access-invite-create'));
    await waitFor(() => expect(createInviteLink).toHaveBeenCalledTimes(1));
    expect(createInviteLink).toHaveBeenCalledWith({
      note: '活动邀请',
      expires_in_days: 7,
      max_uses: 5,
    });
    const createdUrl = await screen.findByTestId('admin-access-invite-created-url');
    expect(createdUrl.textContent).toContain('/join/tinv_ui_token');

    fireEvent.click(screen.getByTestId('admin-access-invite-users-invite_1'));
    await waitFor(() =>
      expect(listInviteLinkUsers).toHaveBeenCalledWith('invite_1', { page: 1, pageSize: 20 }),
    );
    expect(await screen.findByText('i***@example.com')).toBeTruthy();
    expect(screen.getByText('受邀用户')).toBeTruthy();
    fireEvent.click(screen.getByTestId('admin-access-users-close'));

    fireEvent.click(screen.getByTestId('admin-access-invite-revoke-invite_1'));
    fireEvent.click(await screen.findByTestId('admin-access-invite-revoke-confirm'));
    await waitFor(() => expect(revokeInviteLink).toHaveBeenCalledWith('invite_1'));
  });
});
