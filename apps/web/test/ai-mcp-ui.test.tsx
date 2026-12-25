import { withTestServices } from './support/webHarness';
/**
 * MCP 页面入口：管理配置、个人令牌卡片与待审草稿提示。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { createCapabilityProfile } from '@tripatlas/core';

const mocks = vi.hoisted(() => ({
  config: {
    enabled: false,
    public_base_url: null as string | null,
    rate_limit_per_minute: 60,
    allow_direct_write: false,
    updated_at: null as string | null,
    updated_by: null as string | null,
  },
  saved: [] as unknown[],
  access: {
    enabled: true,
    endpoint: 'https://tripatlas.example.test/api/mcp',
    has_token: false,
    token: null as string | null,
    token_hint: null as string | null,
    created_at: null as string | null,
    last_used_at: null as string | null,
  },
  rotated: {
    enabled: true,
    endpoint: 'https://tripatlas.example.test/api/mcp',
    has_token: true,
    token: 'tmcp_token_1234',
    token_hint: '1234',
    created_at: '2031-05-01T00:00:00.000Z',
    last_used_at: null as string | null,
  },
  revoked: {
    enabled: true,
    endpoint: 'https://tripatlas.example.test/api/mcp',
    has_token: false,
    token: null as string | null,
    token_hint: null as string | null,
    created_at: null as string | null,
    last_used_at: null as string | null,
  },
  drafts: [] as Array<Record<string, unknown>>,
  revokeCalls: 0,
}));

vi.mock('../src/services/http/onlineApi', () => ({
  adminGetMcpConfig: vi.fn(async () => mocks.config),
  adminSaveMcpConfig: vi.fn(async (input: unknown) => {
    mocks.saved.push(input);
    const record = input as { enabled: boolean; public_base_url: string | null; rate_limit_per_minute: number };
    return { ...mocks.config, ...record };
  }),
  getMcpAccess: vi.fn(async () => mocks.access),
  rotateMcpToken: vi.fn(async () => mocks.rotated),
  revokeMcpToken: vi.fn(async () => {
    mocks.revokeCalls += 1;
    return mocks.revoked;
  }),
  listDrafts: vi.fn(async () => mocks.drafts),
}));

const { AdminMcpSettings: SharedAdminMcpSettings } = await import('@tripatlas/ui/online');
const AdminMcpSettings = withTestServices(SharedAdminMcpSettings);
const { McpAccessCard: SharedMcpAccessCard } = await import('@tripatlas/ui/online');
const McpAccessCard = withTestServices(SharedMcpAccessCard);
const {
  CapabilityProvider,
  McpConnectionPanel,
} = await import('@tripatlas/ui/online');

let writeTextMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  cleanup();
  mocks.config = {
    enabled: false,
    public_base_url: null,
    rate_limit_per_minute: 60,
    allow_direct_write: false,
    updated_at: null,
    updated_by: null,
  };
  mocks.saved = [];
  mocks.access = {
    enabled: true,
    endpoint: 'https://tripatlas.example.test/api/mcp',
    has_token: false,
    token: null,
    token_hint: null,
    created_at: null,
    last_used_at: null,
  };
  mocks.revokeCalls = 0;
  mocks.drafts = [];
  writeTextMock = vi.fn(async () => undefined);
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: writeTextMock },
  });
});

describe('AdminMcpSettings', () => {
  it('加载配置并保存开关、公开地址与限流', async () => {
    render(<AdminMcpSettings />);
    expect(await screen.findByTestId('admin-mcp-settings')).toBeTruthy();
    fireEvent.click(screen.getByTestId('admin-mcp-enabled'));
    fireEvent.change(screen.getByTestId('admin-mcp-public-url'), {
      target: { value: 'https://mcp.example.test' },
    });
    fireEvent.change(screen.getByTestId('admin-mcp-rate-limit'), { target: { value: '30' } });
    fireEvent.click(screen.getByTestId('admin-mcp-save'));
    await waitFor(() => expect(mocks.saved).toHaveLength(1));
    expect(mocks.saved[0]).toEqual({
      enabled: true,
      public_base_url: 'https://mcp.example.test',
      rate_limit_per_minute: 30,
      allow_direct_write: false,
    });
    expect(await screen.findByTestId('admin-mcp-notice')).toBeTruthy();
  });

  it('开启直写正式版本开关后保存 allow_direct_write=true，关闭 MCP 时开关禁用', async () => {
    render(<AdminMcpSettings />);
    await screen.findByTestId('admin-mcp-settings');
    expect((screen.getByTestId('admin-mcp-allow-direct-write') as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('admin-mcp-enabled'));
    fireEvent.click(screen.getByTestId('admin-mcp-allow-direct-write'));
    fireEvent.click(await screen.findByTestId('admin-mcp-direct-write-confirm'));
    fireEvent.click(screen.getByTestId('admin-mcp-save'));
    await waitFor(() => expect(mocks.saved).toHaveLength(1));
    expect(mocks.saved[0]).toMatchObject({ enabled: true, allow_direct_write: true });
    expect(screen.getByTestId('admin-mcp-direct-write-hint').textContent).toContain('create_version');
    fireEvent.click(screen.getByTestId('admin-mcp-enabled'));
    const directSwitch = screen.getByTestId('admin-mcp-allow-direct-write') as HTMLInputElement;
    expect(directSwitch.checked).toBe(false);
    expect(directSwitch.disabled).toBe(true);
  });

  it('限流非法时在本地拦截并提示', async () => {
    render(<AdminMcpSettings />);
    await screen.findByTestId('admin-mcp-settings');
    fireEvent.change(screen.getByTestId('admin-mcp-rate-limit'), { target: { value: '0' } });
    fireEvent.click(screen.getByTestId('admin-mcp-save'));
    expect(await screen.findByTestId('admin-mcp-error')).toBeTruthy();
    expect(mocks.saved).toHaveLength(0);
  });
});

describe('McpAccessCard', () => {
  it('生成、复制配置并吊销个人 MCP 令牌', async () => {
    render(<McpAccessCard />);
    expect(await screen.findByTestId('my-mcp-status')).toBeTruthy();
    fireEvent.click(screen.getByTestId('my-mcp-generate'));
    expect(await screen.findByTestId('my-mcp-copy-config')).toBeTruthy();
    fireEvent.click(screen.getByTestId('my-mcp-copy-config'));
    await waitFor(() => expect(writeTextMock).toHaveBeenCalledTimes(1));
    const copied = String(writeTextMock.mock.calls[0]![0]);
    expect(copied).toContain('Bearer tmcp_token_1234');
    expect(copied).toContain('https://tripatlas.example.test/api/mcp');

    fireEvent.click(screen.getByTestId('my-mcp-revoke'));
    fireEvent.click(await screen.findByTestId('my-mcp-revoke-confirm'));
    await waitFor(() => expect(mocks.revokeCalls).toBe(1));
    expect(screen.getByTestId('my-mcp-status').textContent).toContain('尚未生成');
  });

  it('已有令牌时重置需要二次确认，确认后才吊销旧令牌', async () => {
    mocks.access = {
      ...mocks.access,
      has_token: true,
      token: 'tmcp_token_1234',
      token_hint: '1234',
    };
    render(<McpAccessCard />);
    fireEvent.click(await screen.findByTestId('my-mcp-generate'));
    expect(await screen.findByTestId('my-mcp-rotate-confirm')).toBeTruthy();
    fireEvent.click(screen.getByTestId('my-mcp-rotate-confirm'));
    await waitFor(() => expect(screen.getByTestId('my-mcp-notice')).toBeTruthy());
  });
});

describe('McpConnectionPanel 本地模式', () => {
  const enabledAccess = {
    enabled: true,
    endpoint: 'https://tripatlas.example.test/api/mcp',
    has_token: false,
    token: null,
    token_hint: null,
    created_at: null,
    last_used_at: null,
  };
  const disabledAccess = { ...enabledAccess, enabled: false };

  function renderPanel(access: typeof enabledAccess, isSuperAdmin: boolean): void {
    render(
      <CapabilityProvider capabilities={createCapabilityProfile('local')}>
        <MemoryRouter>
          <McpConnectionPanel
            access={access}
            loading={false}
            error={null}
            busy={false}
            isSuperAdmin={isSuperAdmin}
            onGenerateToken={async () => null}
            onCopy={() => undefined}
          />
        </MemoryRouter>
      </CapabilityProvider>,
    );
  }

  it('未启用账号能力时不展示个人管理入口', () => {
    renderPanel(enabledAccess, false);
    expect(screen.getByTestId('mcp-panel-setup')).toBeTruthy();
    expect(screen.queryByTestId('mcp-account-link')).toBeNull();
  });

  it('MCP 关闭时仅平台超管显示去平台管理开启链接；已开启或无账号能力时不出现', () => {
    renderPanel(disabledAccess, true);
    const adminLink = screen.getByTestId('mcp-admin-link');
    expect(adminLink.getAttribute('href')).toBe('/admin?tab=mcp');
    cleanup();

    renderPanel(disabledAccess, false);
    expect(screen.queryByTestId('mcp-admin-link')).toBeNull();
    cleanup();

    renderPanel(enabledAccess, true);
    expect(screen.queryByTestId('mcp-admin-link')).toBeNull();
  });
});

