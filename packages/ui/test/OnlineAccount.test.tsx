// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AccountPage,
  OnlineAuthProvider,
  OnlineServicesProvider,
  SessionProvider,
  type AuthPort,
  type OnlineServices,
  type UserAiConfigView,
} from '../src/online/index.js';

afterEach(cleanup);

const VIEW: UserAiConfigView = {
  configured: true,
  protocol: 'openai_chat',
  base_url: 'https://ai.example.test/v1',
  model: 'model-a',
  has_key: true,
  key_hint: '****1234',
  last_test: { ok: null, code: null, tested_at: null },
};

function makeServices(overrides: { ai?: Partial<OnlineServices['ai']>; mcp?: Partial<OnlineServices['mcp']> } = {}): OnlineServices {
  const fail = vi.fn(async (): Promise<never> => {
    throw new Error('not mocked');
  });
  return {
    plans: { createPlan: fail, listPlans: fail, getPlan: fail, updatePlan: fail, deletePlan: fail, restorePlan: fail },
    members: { acceptInvitation: fail },
    admin: { planDetail: fail },
    share: { getPublicPlan: fail, setSharePassword: fail },
    ai: {
      getMyAiConfig: vi.fn(async () => VIEW),
      saveMyAiConfig: vi.fn(async () => VIEW),
      removeMyAiConfig: vi.fn(async () => undefined),
      testMyAiConfig: vi.fn(async () => ({ ok: true, code: null, message: 'ok', latency_ms: 12, tested_at: '2026-01-01T00:00:00.000Z' })),
      listMyAiModels: vi.fn(async () => []),
      ...overrides.ai,
    },
    mcp: {
      getMcpAccess: vi.fn(async () => ({
        enabled: true,
        endpoint: 'https://tripatlas.example.test/api/mcp',
        has_token: false,
        token: null,
        token_hint: null,
        created_at: null,
        last_used_at: null,
      })),
      rotateMcpToken: fail,
      revokeMcpToken: fail,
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

function renderAccount(services: OnlineServices): void {
  render(
    <OnlineAuthProvider auth={auth}>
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
    await waitFor(() => expect(services.ai.removeMyAiConfig).toHaveBeenCalled());
  });

  it('加载失败展示错误与重试', async () => {
    const services = makeServices({
      ai: { getMyAiConfig: vi.fn().mockRejectedValueOnce(new Error('网络异常')).mockResolvedValueOnce(VIEW) },
    });
    renderAccount(services);
    expect((await screen.findByTestId('my-ai-load-error')).textContent).toContain('网络异常');
    fireEvent.click(screen.getByTestId('my-ai-reload'));
    await waitFor(() => expect(screen.getByTestId('my-ai-status').textContent).toContain('model-a'));
  });
});
