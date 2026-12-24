// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SyncConnectionView, SyncPort, SyncStatusView } from '@tripatlas/core';
import {
  AccountPage,
  OnlineAuthProvider,
  OnlineServicesProvider,
  SessionProvider,
  type AuthPort,
  type OnlineServices,
  type AiConfigProfileView,
} from '../src/online/index.js';
import { createStubServices } from './support/serviceStubs.js';

afterEach(cleanup);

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

function renderAccount(services: OnlineServices, authPort: AuthPort = auth): void {
  render(
    <OnlineAuthProvider auth={authPort}>
      <SessionProvider>
        <OnlineServicesProvider services={services}>
          <MemoryRouter>
            <AccountPage />
          </MemoryRouter>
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
