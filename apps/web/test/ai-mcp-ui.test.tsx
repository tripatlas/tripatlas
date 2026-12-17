/**
 * MCP 页面入口：管理配置、个人令牌卡片与待审草稿提示。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const mocks = vi.hoisted(() => ({
  config: {
    enabled: false,
    public_base_url: null as string | null,
    rate_limit_per_minute: 60,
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

const { AdminMcpSettings } = await import('../src/components/AdminMcpSettings');
const { McpAccessCard } = await import('../src/components/McpAccessCard');
const { PendingDrafts } = await import('../src/components/PendingDrafts');

let writeTextMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  cleanup();
  mocks.config = {
    enabled: false,
    public_base_url: null,
    rate_limit_per_minute: 60,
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
    });
    expect(await screen.findByTestId('admin-mcp-notice')).toBeTruthy();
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
});

describe('PendingDrafts', () => {
  it('有待审草稿时展示来源、基准版本与评审链接', async () => {
    mocks.drafts = [
      {
        id: 'draft_1',
        plan_id: 'plan_1',
        base_version_no: 2,
        status: 'pending',
        source_channel: 'ai_mcp',
        created_at: '2031-05-01T00:00:00.000Z',
        expires_at: '2031-05-31T00:00:00.000Z',
        expired: false,
        adopted_version_id: null,
        issues_count: 0,
      },
    ];
    render(
      <MemoryRouter>
        <PendingDrafts planId="plan_1" />
      </MemoryRouter>,
    );
    const banner = await screen.findByTestId('pending-drafts');
    expect(banner.textContent).toContain('草稿待确认 1 份');
    const link = screen.getByTestId('pending-draft-link-draft_1');
    expect(link.getAttribute('href')).toBe('/plans/plan_1/drafts/draft_1');
    expect(link.textContent).toContain('外部 AI 修改');
    expect(link.textContent).toContain('基于 v2');
    expect(link.textContent).not.toContain('MCP');
  });

  it('导入草稿用「导入待确认」而不是内部通道名', async () => {
    mocks.drafts = [
      {
        id: 'draft_import',
        plan_id: 'plan_1',
        base_version_no: 0,
        status: 'pending',
        source_channel: 'inbox_html',
        created_at: '2031-05-01T00:00:00.000Z',
        expires_at: '2031-05-31T00:00:00.000Z',
        expired: false,
        adopted_version_id: null,
        issues_count: 1,
      },
    ];
    render(
      <MemoryRouter>
        <PendingDrafts planId="plan_1" />
      </MemoryRouter>,
    );
    const link = await screen.findByTestId('pending-draft-link-draft_import');
    expect(link.textContent).toContain('导入待确认');
    expect(link.textContent).not.toContain('inbox');
    expect(link.textContent).not.toContain('HTML');
  });

  it('没有待审草稿时不占位', async () => {
    mocks.drafts = [];
    render(
      <MemoryRouter>
        <PendingDrafts planId="plan_1" />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.queryByTestId('pending-drafts')).toBeNull());
  });
});
