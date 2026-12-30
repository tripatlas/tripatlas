// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, MemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SyncConnectionView, SyncPort, SyncStatusView } from '@tripatlas/core';
import type { AiConfigProfileInput, AiConfigTestInput } from '@tripatlas/core/contracts/ai';
import {
  AccountPage,
  OnlineAuthProvider,
  OnlineServicesProvider,
  SessionProvider,
  getHostPort,
  setHostPort,
  type AuthPort,
  type OnlineAccountDeletionStatus,
  type OnlineServices,
  type AiConfigProfileView,
} from '../src/online/index.js';
import { createBackHandlerController } from '../src/online/lib/backHandler.js';
import { AdminAiSettings } from '../src/online/components/AdminAiSettings.js';
import { createStubServices } from './support/serviceStubs.js';

const originalHost = getHostPort();
afterEach(() => {
  cleanup();
  setHostPort(originalHost);
});

const PROFILE: AiConfigProfileView = {
  id: 'cfg-1',
  name: '默认配置',
  enabled: true,
  configured: true,
  protocol: 'openai_chat',
  base_url: 'https://ai.example.test/v1',
  model: 'model-a',
  has_key: true,
  key_hint: '****1234',
  reasoning_effort: 'provider_default',
  max_tokens_mode: 'auto',
  max_tokens: null,
  timeout_mode: 'auto',
  timeout_seconds: null,
  last_test: { ok: null, code: null, tested_at: null },
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
};

function makeServices(overrides: { ai?: Partial<OnlineServices['ai']>; mcp?: Partial<OnlineServices['mcp']> } = {}): OnlineServices {
  const fail = vi.fn(async (): Promise<never> => {
    throw new Error('not mocked');
  });
  const base = createStubServices(fail);
  return {
    ...base,
    ai: {
      ...base.ai,
      getMyAiConfigs: vi.fn(async () => [PROFILE]),
      deleteMyAiConfig: vi.fn(async () => undefined),
      testMyAiConfig: vi.fn(async () => ({ ok: true, code: null, message: 'ok', latency_ms: 12, tested_at: '2026-01-01T00:00:00.000Z' })),
      listMyAiModels: vi.fn(async () => []),
      ...overrides.ai,
    },
    mcp: {
      ...base.mcp,
      getMcpAccess: vi.fn(async () => ({
        enabled: true,
        endpoint: 'https://tripatlas.example.test/api/mcp',
        has_token: false,
        token: null,
        token_hint: null,
        created_at: null,
        last_used_at: null,
      })),
      ...overrides.mcp,
    },
  };
}

const auth: AuthPort = {
  restoreSession: async () => ({
    token: 't',
    user: {
      id: 'u1', email: 'lin@example.com', display_name: '小林', platform_role: 'user',
      status: 'active', created_at: '2026-01-01T00:00:00.000Z',
    },
  }),
  signIn: async () => { throw new Error('unused'); },
  signUp: async () => { throw new Error('unused'); },
  signOut: async () => undefined,
};

function renderAccount(services: OnlineServices, authPort: AuthPort = auth, router?: ReturnType<typeof createMemoryRouter>): void {
  render(
    <OnlineAuthProvider auth={authPort}>
      <SessionProvider>
        <OnlineServicesProvider services={services}>
          {router ? <RouterProvider router={router} /> : <MemoryRouter><AccountPage /></MemoryRouter>}
        </OnlineServicesProvider>
      </SessionProvider>
    </OnlineAuthProvider>,
  );
}

describe('共享在线页面 · 个人管理（注入 AI/MCP 服务）', () => {
  it('从注入服务加载个人 AI 配置、测试连接并清除配置', async () => {
    const services = makeServices();
    renderAccount(services);
    await waitFor(() => expect(screen.getByTestId('my-ai-status').textContent).toContain('model-a'));
    expect(screen.getByTestId('my-mcp-status').textContent).toContain('/api/mcp');

    fireEvent.click(screen.getByTestId('my-ai-test'));
    await waitFor(() => expect(screen.getByTestId('my-ai-test-result').textContent).toContain('连接成功（12 ms）'));
    expect(services.ai.testMyAiConfig).toHaveBeenCalledWith(expect.objectContaining({ model: 'model-a' }));

    fireEvent.click(screen.getByTestId('my-ai-remove'));
    fireEvent.click(await screen.findByTestId('my-ai-remove-confirm'));
    await waitFor(() => expect(services.ai.deleteMyAiConfig).toHaveBeenCalledWith('cfg-1'));
  });

  it('退出登录收在账号信息卡，默认焦点在取消，二次确认后才退出', async () => {
    const signOut = vi.fn(async () => undefined);
    renderAccount(makeServices(), { ...auth, signOut });
    const open = await screen.findByTestId('account-signout-open');
    expect(screen.getByTestId('account-signout-hint').textContent).toContain('重新登录');
    expect(screen.getByTestId('account-signout-hint').textContent).not.toContain('设备凭证');

    fireEvent.click(open);
    const cancel = await screen.findByTestId('signout-cancel');
    expect(screen.getByTestId('signout-confirm')).toBeTruthy();
    expect(document.activeElement).toBe(cancel);
    fireEvent.click(cancel);
    await waitFor(() => expect(screen.queryByTestId('signout-confirm')).toBeNull());
    expect(signOut).not.toHaveBeenCalled();

    fireEvent.click(open);
    fireEvent.click(await screen.findByTestId('signout-confirm'));
    await waitFor(() => expect(signOut).toHaveBeenCalledTimes(1));
  });

  it('注入同步端口时退出文案说明暂停同步、撤销本机设备凭证并保留本机数据', async () => {
    const signOut = vi.fn(async () => undefined);
    const sync = {
      readConnection: vi.fn(async () => null),
      readStatus: vi.fn(async () => null),
      listConflicts: vi.fn(async () => []),
      listDevices: vi.fn(async () => []),
      subscribe: vi.fn(() => () => undefined),
    } as unknown as SyncPort;
    renderAccount({ ...makeServices(), sync }, { ...auth, signOut });
    expect((await screen.findByTestId('account-signout-hint')).textContent).toContain('暂停同步');
    expect(screen.getByTestId('account-signout-hint').textContent).toContain('本机设备凭证');
    fireEvent.click(screen.getByTestId('account-signout-open'));
    expect((await screen.findByTestId('signout-confirm')).closest('[role="dialog"]')?.textContent).toContain(
      '本机计划、绑定关系与未发送的修改都会保留',
    );
    fireEvent.click(screen.getByTestId('signout-confirm'));
    await waitFor(() => expect(signOut).toHaveBeenCalledTimes(1));
  });

  it('仅在注入本地端口时显示设置入口，链接到本地设置页', async () => {
    renderAccount(makeServices());
    await waitFor(() => expect(screen.getByTestId('my-ai-status').textContent).toContain('model-a'));
    expect(screen.queryByTestId('account-settings-entry')).toBeNull();
    cleanup();

    renderAccount({ ...makeServices(), workspace: {} as never });
    await waitFor(() => expect(screen.getByTestId('account-settings-entry')).toBeTruthy());
    expect(screen.getByTestId('account-settings-link').getAttribute('href')).toBe('/settings');
  });

  it('账号注销卡片：展示阻塞项，前置条件解除后申请进入冷静期并可撤销', async () => {
    let status = {
      status: 'none' as 'none' | 'pending',
      requested_at: null as string | null,
      scheduled_at: null as string | null,
      cooling_off_days: 7,
      blockers: [
        {
          code: 'owns_plans',
          count: 1,
          message: '名下仍有 1 个计划（云南计划），请先转移所有权或彻底删除后再申请注销',
          plans: [{ id: 'p1', name: '云南计划' }],
        },
      ],
    };
    const getStatus = vi.fn(async () => status);
    const request = vi.fn(async () => {
      status = {
        status: 'pending',
        requested_at: '2026-01-01T00:00:00.000Z',
        scheduled_at: '2026-01-08T00:00:00.000Z',
        cooling_off_days: 7,
        blockers: [],
      };
      return status;
    });
    const cancel = vi.fn(async () => {
      status = {
        status: 'none',
        requested_at: null,
        scheduled_at: null,
        cooling_off_days: 7,
        blockers: [],
      };
      return status;
    });
    const services: OnlineServices = {
      ...makeServices(),
      account: { getStatus, request, cancel },
    };
    renderAccount(services);

    await waitFor(() => expect(screen.getByTestId('account-deletion-status').textContent).toContain('未申请注销'));
    expect(screen.getByTestId('account-deletion-blockers').textContent).toContain('云南计划');
    expect((screen.getByTestId('account-deletion-request') as HTMLButtonElement).disabled).toBe(true);

    // 前置条件处理后刷新页面（重新读取状态）即可申请。
    status = { ...status, blockers: [] };
    cleanup();
    renderAccount(services);
    await waitFor(() => expect(screen.getByTestId('account-deletion-request')).toBeTruthy());
    expect(screen.queryByTestId('account-deletion-blockers')).toBeNull();
    fireEvent.click(screen.getByTestId('account-deletion-request'));
    fireEvent.click(await screen.findByTestId('account-deletion-confirm'));
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('account-deletion-status').textContent).toContain('已申请注销'));
    expect(screen.getByTestId('account-deletion-notice').textContent).toContain('撤销');
    expect(screen.queryByTestId('account-deletion-request')).toBeNull();

    fireEvent.click(screen.getByTestId('account-deletion-cancel'));
    fireEvent.click(await screen.findByTestId('account-deletion-cancel-confirm'));
    await waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('account-deletion-status').textContent).toContain('未申请注销'));
  });

  it.each([
    { action: 'request', open: '申请注销账号', title: '确认申请注销账号？', safe: '取消', confirm: '确认申请注销' },
    { action: 'cancel', open: '撤销注销申请', title: '撤销注销申请？', safe: '保留申请', confirm: '确认撤销' },
  ] as const)('账号注销确认（$action）显示身份；在途写入锁住返回，失败可在同一框重试', async ({ action, open, title, safe, confirm }) => {
    const none: OnlineAccountDeletionStatus = { status: 'none', requested_at: null, scheduled_at: null, cooling_off_days: 7, blockers: [] };
    const pending: OnlineAccountDeletionStatus = { ...none, status: 'pending' };
    const getStatus = vi.fn(async () => action === 'request' ? none : pending);
    let rejectWrite!: (cause: Error) => void;
    const write = vi.fn()
      .mockImplementationOnce(() => new Promise<OnlineAccountDeletionStatus>((_resolve, reject) => { rejectWrite = reject; }))
      .mockResolvedValueOnce(action === 'request' ? pending : none);
    const otherAction = vi.fn();
    const account = action === 'request' ? { getStatus, request: write, cancel: otherAction } : { getStatus, request: otherAction, cancel: write };
    const router = createMemoryRouter([
      { path: '/', element: <div>来源页面</div> },
      { path: '/account', element: <AccountPage /> },
    ], { initialEntries: ['/', '/account'] });
    const go = vi.fn();
    const controller = createBackHandlerController({ getHistoryIdx: () => 1, go });
    setHostPort({ ...originalHost, backHandler: controller });
    renderAccount({ ...makeServices(), account }, auth, router);

    fireEvent.click(await screen.findByRole('button', { name: open }));
    const dialog = screen.getByRole('dialog', { name: title });
    expect(dialog.textContent).toContain('目标账号：小林（lin@example.com） · 账号 ID：u1');
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: safe }));
    const confirmButton = within(dialog).getByRole('button', { name: confirm }) as HTMLButtonElement;
    act(() => { fireEvent.click(confirmButton); fireEvent.click(confirmButton); });
    expect(write).toHaveBeenCalledTimes(1);
    expect(confirmButton.disabled).toBe(true);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await act(() => controller.dispatchBack());
    expect(go).not.toHaveBeenCalled();
    await act(() => router.navigate(-1));
    expect(router.state.location.pathname).toBe('/account');
    expect(screen.getByRole('dialog')).toBe(dialog);

    await act(async () => rejectWrite(new Error('服务暂时不可用')));
    expect(within(dialog).getByRole('alert').textContent).toContain('服务暂时不可用');
    fireEvent.click(confirmButton);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(write).toHaveBeenCalledTimes(2);
    expect(otherAction).not.toHaveBeenCalled();
    expect(screen.getByTestId('account-deletion-status').textContent).toContain(action === 'request' ? '已申请注销' : '未申请注销');
    await act(() => router.navigate(-1));
    expect(await screen.findByText('来源页面')).toBeTruthy();
  });

  it('加载失败展示错误与重试', async () => {
    const services = makeServices({
      ai: { getMyAiConfigs: vi.fn().mockRejectedValueOnce(new Error('网络异常')).mockResolvedValueOnce([PROFILE]) },
    });
    renderAccount(services);
    expect((await screen.findByTestId('my-ai-load-error')).textContent).toContain('网络异常');
    fireEvent.click(screen.getByTestId('my-ai-reload'));
    await waitFor(() => expect(screen.getByTestId('my-ai-status').textContent).toContain('model-a'));
  });

  it('绑定账号空间时在个人管理页保留同步管理入口', async () => {
    const connection: SyncConnectionView = {
      phase: 'connected_signed_in',
      serverUrl: 'https://sync.example.test',
      instanceId: 'inst-1',
      protocolVersion: 1,
      mergeRulesVersion: 1,
      minClientVersion: '0.1.0',
      clientCompatible: true,
      account: { accountId: 'u1', displayName: '小林', email: 'lin@example.com' },
      deviceCredential: {
        deviceId: 'dev-1',
        label: '我的手机',
        issuedAt: '2026-01-01T00:00:00.000Z',
        state: 'active',
      },
      requiresRelogin: false,
      failure: null,
    };
    const status: SyncStatusView = {
      binding: 'bound',
      libraryId: 'lib-1',
      epoch: 1,
      cursorLibrarySeq: 1,
      runtime: null,
      pendingCount: 0,
      quarantinedCount: 0,
      openConflictCount: 0,
      maintenance: { active: false, reason: null },
      readOnly: false,
      canSync: true,
      failure: null,
    };
    const sync = {
      readConnection: vi.fn(async () => connection),
      readStatus: vi.fn(async () => status),
      listConflicts: vi.fn(async () => []),
      listDevices: vi.fn(async () => []),
      subscribe: vi.fn(() => () => undefined),
    } as unknown as SyncPort;
    const services: OnlineServices = { ...makeServices(), sync };
    renderAccount(services);
    expect(await screen.findByTestId('account-sync-section')).toBeTruthy();
    expect(await screen.findByTestId('sync-panel')).toBeTruthy();
    expect(await screen.findByTestId('sync-connection-summary')).toBeTruthy();
    expect(screen.getByTestId('sync-now')).toBeTruthy();
  });
});

describe('在线 AI 配置测试保留未保存的编辑', () => {
  it.each(['personal', 'platform'] as const)('%s 使用已保存的凭证测试后，仍可保存刚编辑的名称', async (scope) => {
    let profile = { ...PROFILE, updated_by: null };
    const list = vi.fn(async () => [profile]);
    const testedAt = '2026-01-02T00:00:00.000Z';
    const test = vi.fn(async (_input: AiConfigTestInput) => {
      profile = { ...profile, last_test: { ok: true, code: null, tested_at: testedAt } };
      return { ok: true, code: null, message: 'ok', latency_ms: 12, tested_at: testedAt };
    });
    const update = vi.fn(async (_id: string, input: AiConfigProfileInput) => {
      profile = { ...profile, name: input.name ?? profile.name };
      return profile;
    });
    const services = makeServices({ ai: { getMyAiConfigs: list, testMyAiConfig: test, updateMyAiConfig: update } });
    const prefix = scope === 'personal' ? 'my-ai' : 'admin-ai';
    if (scope === 'personal') {
      renderAccount(services);
    } else {
      render(
        <OnlineServicesProvider services={{
          ...services,
          admin: {
            ...services.admin,
            getAiConfigs: list,
            testAiConfig: test,
            updateAiConfig: update,
            getAiSettings: async () => ({
              daily_limit: 10,
              max_concurrency: 1,
              geocode_during_generation: false,
              geocoding_providers: [],
              updated_at: null,
              updated_by: null,
            }),
          },
        }}>
          <AdminAiSettings />
        </OnlineServicesProvider>,
      );
      fireEvent.change(await screen.findByTestId('admin-ai-daily-limit'), { target: { value: '24' } });
      const panel = screen.getByTestId('admin-ai-settings');
      expect(within(panel).getAllByText(/平台 Key 只用于/)).toHaveLength(1);
      expect(within(panel).getByTestId('admin-ai-quota-settings').textContent).toContain('UTC');
    }

    const name = (await screen.findByTestId(`${prefix}-name`)) as HTMLInputElement;
    expect(name.value).toBe('默认配置');
    fireEvent.change(name, { target: { value: '出行主力配置' } });
    fireEvent.click(screen.getByTestId(`${prefix}-test`));
    expect((await screen.findByTestId(`${prefix}-test-result`)).textContent).toContain('连接成功（12 ms）');
    await waitFor(() => expect(screen.getByTestId(`${prefix}-status`).textContent).toContain('最近测试：通过'));
    expect(test).toHaveBeenCalledWith(expect.objectContaining({ config_id: 'cfg-1', model: 'model-a' }));
    expect(test.mock.calls[0]?.[0]).not.toHaveProperty('api_key');
    expect(update).not.toHaveBeenCalled();
    expect(name.value).toBe('出行主力配置');
    if (scope === 'platform') {
      expect((screen.getByTestId('admin-ai-daily-limit') as HTMLInputElement).value).toBe('24');
      expect(screen.getByTestId('admin-ai-dirty').textContent).toContain('尚未保存');
    } else {
      expect(screen.getByTestId('my-ai-dirty')).toBeTruthy();
    }

    fireEvent.click(screen.getByTestId(`${prefix}-save`));
    await waitFor(() => expect(update).toHaveBeenCalledWith('cfg-1', expect.objectContaining({ name: '出行主力配置' })));
    expect((await screen.findByTestId(`${prefix}-notice`)).textContent).toContain('已保存');
  });
});
