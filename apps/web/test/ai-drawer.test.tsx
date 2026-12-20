import { withTestServices } from './support/webHarness';
/**
 * 「和 AI 改」抽屉：平台 AI 整份改写、外部 AI 通道（MCP / HTML 任务包 / 只读链接）与任务包纯函数。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { extractDataRegion } from '@tripatlas/core/contract';
import type { TripData } from '@tripatlas/core/types';
import type { Permissions } from '@tripatlas/ui/online';

const aiMock = vi.hoisted(() => ({
  channels: {
    mcp: { enabled: false, endpoint: 'https://tripatlas.example.test/api/mcp', token_ready: false },
    html: true,
    readonly_text: true,
  },
  txt: '# 只读行程\n第 1 天 抵达大理',
}));

const repoMock = vi.hoisted(() => ({
  options: {
    personal_configured: true,
    personal_model: 'deepseek-chat',
    platform_available: true,
    platform_model: 'platform-model',
    platform_remaining: 5,
    default_source: 'personal' as 'personal' | 'platform' | null,
    can_generate: true,
    max_days: 30,
    max_extra_requirements: 2000,
  },
  startCalls: [] as Array<Record<string, unknown>>,
  mcp: {
    enabled: false,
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
    token: 'tmcp_new_token',
    token_hint: 'oken',
    created_at: '2031-05-01T00:00:00.000Z',
    last_used_at: null as string | null,
  },
  rotateCalls: 0,
  shareCalls: [] as Array<Record<string, unknown>>,
  job: {
    id: 'aigen_1',
    plan_id: 'plan_edit',
    status: 'queued',
    source: 'personal',
    model: 'deepseek-chat',
    draft_id: null as string | null,
    error_code: null,
    error_message: null,
    created_at: '2031-05-01T00:00:00.000Z',
    started_at: null,
    finished_at: null,
  },
}));

vi.mock('../src/services/http/ai', () => ({
  getAiChannels: vi.fn(async () => aiMock.channels),
  getAiTxt: vi.fn(async () => aiMock.txt),
}));

vi.mock('../src/services/http/onlineApi', () => ({
  getAiGenerationOptions: vi.fn(async () => repoMock.options),
  startAiGeneration: vi.fn(async (_planId: string, input: Record<string, unknown>) => {
    repoMock.startCalls.push(input);
    return repoMock.job;
  }),
  getAiGeneration: vi.fn(async () => ({
    ...repoMock.job,
    status: 'succeeded',
    draft_id: 'draft_1',
  })),
  getMcpAccess: vi.fn(async () => repoMock.mcp),
  rotateMcpToken: vi.fn(async () => {
    repoMock.rotateCalls += 1;
    return repoMock.rotated;
  }),
  createShareLink: vi.fn(async (_planId: string, options: Record<string, unknown>) => {
    repoMock.shareCalls.push(options);
    return {
      id: 'share_1',
      plan_id: 'plan_edit',
      token: 'share-tok',
      url: '/s/share-tok',
      include_budget: true,
      show_members: false,
      include_notes: false,
      has_password: false,
      view_count: 0,
      revoked: false,
      created_at: '2031-05-01T00:00:00.000Z',
      created_by: '',
      mode: 'latest',
      frozen_version_id: null,
      show_map: false,
    };
  }),
}));

const { AiDrawer: SharedAiDrawer } = await import('@tripatlas/ui/online');
const AiDrawer = withTestServices(SharedAiDrawer);
const { buildTaskPackage } = await import('@tripatlas/ui/online');
const { buildEditTrip } = await import('./support/editHarness');

let writeTextMock: ReturnType<typeof vi.fn>;
let createObjectURLMock: ReturnType<typeof vi.fn>;
let lastBlob: Blob | null;

function makePermissions(capabilities: string[]): Permissions {
  return {
    role: 'owner',
    isMember: true,
    isOwner: true,
    isAdmin: false,
    isParticipant: false,
    isSuperAdmin: false,
    capabilities: capabilities as Permissions['capabilities'],
    can: (id) => capabilities.includes(id),
    canEditExpense: () => false,
    canDeleteExpense: () => false,
    members: [],
    userId: 'user-owner',
    loading: false,
    error: null,
    refresh: async () => undefined,
  };
}

function parseTripFromHtml(html: string): TripData {
  const region = extractDataRegion(html);
  expect(region.found).toBe(true);
  const parsed = JSON.parse(region.raw ?? '{}') as { trip?: TripData };
  if (!parsed.trip) throw new Error('数据区缺少 trip');
  return parsed.trip;
}

function blobText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('读取 Blob 失败'));
    reader.readAsText(blob);
  });
}

function LocationProbe({ testId, label }: { testId: string; label: string }): JSX.Element {
  const location = useLocation();
  return (
    <div data-testid={testId} data-state={JSON.stringify(location.state)}>
      {label}
    </div>
  );
}

function renderDrawer(options: { permissions?: Permissions; baseVersionId?: string; baseVersionNo?: number } = {}): HTMLElement {
  const permissions = options.permissions ?? makePermissions(['itinerary:read', 'itinerary:write']);
  const { container } = render(
    <MemoryRouter initialEntries={['/']}>
      <Routes>
        <Route
          path="/"
          element={
            <AiDrawer
              open
              onClose={() => undefined}
              trip={buildEditTrip()}
              planId="plan_edit"
              baseVersionId={options.baseVersionId ?? 'ver_active'}
              baseVersionNo={options.baseVersionNo ?? 2}
              permissions={permissions}
            />
          }
        />
        <Route
          path="/plans/:planId/drafts/:draftId"
          element={<LocationProbe testId="draft-route" label="草稿评审页" />}
        />
        <Route
          path="/plans/:planId/import"
          element={<LocationProbe testId="import-route" label="导入行程页" />}
        />
      </Routes>
    </MemoryRouter>,
  );
  return container;
}

beforeEach(() => {
  aiMock.channels = {
    mcp: { enabled: false, endpoint: 'https://tripatlas.example.test/api/mcp', token_ready: false },
    html: true,
    readonly_text: true,
  };
  repoMock.options = {
    personal_configured: true,
    personal_model: 'deepseek-chat',
    platform_available: true,
    platform_model: 'platform-model',
    platform_remaining: 5,
    default_source: 'personal',
    can_generate: true,
    max_days: 30,
    max_extra_requirements: 2000,
  };
  repoMock.startCalls = [];
  repoMock.mcp = {
    enabled: false,
    endpoint: 'https://tripatlas.example.test/api/mcp',
    has_token: false,
    token: null,
    token_hint: null,
    created_at: null,
    last_used_at: null,
  };
  repoMock.rotateCalls = 0;
  repoMock.shareCalls = [];

  writeTextMock = vi.fn(async () => undefined);
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: writeTextMock },
  });
  lastBlob = null;
  createObjectURLMock = vi.fn((blob: Blob) => {
    lastBlob = blob;
    return 'blob:mock';
  });
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURLMock });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('平台 AI 整份改写', () => {
  it('只开放整份范围，局部范围置灰', async () => {
    renderDrawer();
    const dayScope = await screen.findByTestId('ai-scope-day');
    expect(dayScope.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(dayScope);
    expect(screen.queryByTestId('ai-day-select')).toBeNull();
    expect(screen.getByTestId('ai-scope-all').getAttribute('aria-pressed')).toBe('true');
  });

  it('提交后带当前版本 ID 与场景要求发起整份改写，并跳转草稿评审', async () => {
    renderDrawer({ baseVersionId: 'ver_active', baseVersionNo: 2 });
    await waitFor(() =>
      expect(screen.getByTestId('ai-source-personal').getAttribute('aria-disabled')).toBe('false'),
    );
    fireEvent.click(screen.getByTestId('ai-scenario-tired'));
    fireEvent.change(screen.getByTestId('ai-edit-requirement'), {
      target: { value: '第二天下午改成洱海骑行' },
    });
    await waitFor(() => expect((screen.getByTestId('ai-platform-submit') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('ai-platform-submit'));

    await waitFor(() => expect(repoMock.startCalls).toHaveLength(1));
    const call = repoMock.startCalls[0]!;
    expect(call).toMatchObject({
      source: 'personal',
      mode: 'edit',
      base_version_id: 'ver_active',
    });
    expect(call).not.toHaveProperty('base_version_no');
    expect(String(call['extra_requirements'])).toContain('太赶');
    expect(String(call['extra_requirements'])).toContain('第二天下午改成洱海骑行');
    expect(String(call['client_mutation_id'])).toMatch(/^mut_/);

    const draftRoute = await screen.findByTestId('draft-route', {}, { timeout: 4000 });
    expect(draftRoute).toBeTruthy();
    expect(String(draftRoute.getAttribute('data-state'))).toContain('"origin":["/"]');
  });

  it('没有编辑权限时禁用改写并给出说明', async () => {
    renderDrawer({ permissions: makePermissions(['itinerary:read']) });
    expect(await screen.findByTestId('ai-write-disabled')).toBeTruthy();
    expect((screen.getByTestId('ai-platform-submit') as HTMLButtonElement).disabled).toBe(true);
  });

  it('个人与平台 AI 都不可用时禁用提交并提示配置', async () => {
    repoMock.options = {
      ...repoMock.options,
      personal_configured: false,
      platform_available: false,
      default_source: null,
      can_generate: true,
    };
    renderDrawer();
    expect(await screen.findByTestId('ai-no-source')).toBeTruthy();
    expect((screen.getByTestId('ai-platform-submit') as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('外部 AI 接入', () => {
  it('默认展示精简任务包开关；下载的任务包含完整数据并跳过预算', async () => {
    const trip = buildEditTrip();
    trip.budget_items = [
      { id: 'b1', day_no: 1, category: '门票', item: '洱海骑行', low: 50, high: 80, node_key: `d1-spot-${trip.places[0]?.key ?? 'p1'}` },
      { id: 'b2', day_no: 2, category: '餐饮', item: '烤鱼', low: 80, high: 120, node_key: 'd2-meal-dinner' },
    ];
    render(
      <MemoryRouter initialEntries={['/']}>
        <AiDrawer
          open
          onClose={() => undefined}
          trip={trip}
          planId="plan_edit"
          baseVersionId="ver_active"
          baseVersionNo={2}
          permissions={makePermissions(['itinerary:read', 'itinerary:write'])}
        />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByTestId('ai-mode-external'));
    expect(await screen.findByTestId('ai-mcp-card')).toBeTruthy();
    expect(screen.getByTestId('ai-mcp-card').textContent).toContain('尚未在平台管理中开启');
    expect(screen.queryByTestId('ai-compact')).toBeNull();

    fireEvent.click(screen.getByTestId('ai-check-budget'));
    fireEvent.click(screen.getByTestId('ai-generate'));
    await waitFor(() => expect(createObjectURLMock).toHaveBeenCalledTimes(1));
    const html = await blobText(lastBlob as Blob);
    expect(parseTripFromHtml(html).budget_items).toHaveLength(0);
    const budgetItem = await screen.findByTestId('ai-check-item-budget');
    expect(budgetItem.getAttribute('data-included')).toBe('false');
    expect(await screen.findByText(/开场白已复制/)).toBeTruthy();
  });

  it('MCP 开启且有令牌时默认选中 MCP，可复制配置与带场景/修改要求的提示词', async () => {
    aiMock.channels = {
      mcp: { enabled: true, endpoint: 'https://tripatlas.example.test/api/mcp', token_ready: true },
      html: true,
      readonly_text: true,
    };
    repoMock.mcp = {
      ...repoMock.mcp,
      enabled: true,
      has_token: true,
      token: 'tmcp_secret',
      token_hint: 'cret',
    };
    renderDrawer();
    fireEvent.click(screen.getByTestId('ai-mode-external'));
    // 修改要求在外部 AI 模式下同样可见、可用。
    fireEvent.click(screen.getByTestId('ai-scenario-tired'));
    fireEvent.change(screen.getByTestId('ai-edit-requirement'), {
      target: { value: '第二天下午改成洱海骑行' },
    });
    expect(await screen.findByTestId('ai-channel-mcp')).toBeTruthy();
    expect(screen.getByTestId('ai-channel-mcp').getAttribute('aria-pressed')).toBe('true');
    expect(await screen.findByTestId('mcp-copy-config')).toBeTruthy();
    expect((screen.getByTestId('mcp-endpoint') as HTMLInputElement).value).toBe(
      'https://tripatlas.example.test/api/mcp',
    );

    fireEvent.click(screen.getByTestId('mcp-copy-config'));
    await waitFor(() => expect(writeTextMock).toHaveBeenCalledTimes(1));
    const configText = String(writeTextMock.mock.calls[0]![0]);
    expect(configText).toContain('https://tripatlas.example.test/api/mcp');
    expect(configText).toContain('Bearer tmcp_secret');

    const preview = screen.getByTestId('ai-mcp-prompt-preview').textContent ?? '';
    expect(preview).toContain('太赶');
    expect(preview).toContain('第二天下午改成洱海骑行');

    fireEvent.click(screen.getByTestId('ai-mcp-copy-prompt'));
    await waitFor(() => expect(writeTextMock).toHaveBeenCalledTimes(2));
    const promptText = String(writeTextMock.mock.calls[1]![0]);
    expect(promptText).toContain('plan_edit');
    expect(promptText).toContain('get_trip');
    expect(promptText).toContain('create_draft');
    expect(promptText).toContain('第二天下午改成洱海骑行');
    expect(promptText).toContain('必须调用上述 TripAtlas MCP 工具');
    expect(promptText).not.toContain('tmcp_secret');

    // 可切回材料包，任务包开场白也带上修改要求。
    fireEvent.click(screen.getByTestId('ai-channel-package'));
    fireEvent.click(await screen.findByTestId('ai-generate'));
    await waitFor(() => expect(writeTextMock).toHaveBeenCalled());
    expect(String(writeTextMock.mock.calls.at(-1)![0])).toContain('我的补充要求：第二天下午改成洱海骑行');
  });

  it('MCP 已开启但没有令牌时默认展示连接引导，一键生成并复制配置', async () => {
    aiMock.channels = {
      mcp: { enabled: true, endpoint: 'https://tripatlas.example.test/api/mcp', token_ready: false },
      html: true,
      readonly_text: true,
    };
    repoMock.mcp = { ...repoMock.mcp, enabled: true };
    renderDrawer();
    fireEvent.click(screen.getByTestId('ai-mode-external'));
    fireEvent.click(await screen.findByTestId('mcp-create-token'));
    await waitFor(() => expect(repoMock.rotateCalls).toBe(1));
    expect(await screen.findByTestId('mcp-copy-config')).toBeTruthy();
    const copied = String(writeTextMock.mock.calls.at(-1)![0]);
    expect(copied).toContain('Bearer tmcp_new_token');
    expect((screen.getByTestId('ai-mcp-copy-prompt') as HTMLButtonElement).disabled).toBe(false);
  });

  it('有分享权限时可生成并复制只读链接，下载只读文本', async () => {
    renderDrawer({
      permissions: makePermissions(['itinerary:read', 'itinerary:write', 'share:manage']),
    });
    fireEvent.click(screen.getByTestId('ai-mode-external'));
    fireEvent.click(await screen.findByTestId('ai-readonly-link'));
    await waitFor(() => expect(repoMock.shareCalls).toHaveLength(1));
    expect(repoMock.shareCalls[0]).toMatchObject({ mode: 'latest', include_budget: true, show_members: false });
    const input = (await screen.findByTestId('ai-readonly-url')) as HTMLInputElement;
    expect(input.value).toContain('/plan/plan_edit/ai.txt?share=share-tok');
    expect(input.value.startsWith('http')).toBe(true);

    fireEvent.click(screen.getByTestId('ai-copy-readonly-link'));
    await waitFor(() => expect(writeTextMock).toHaveBeenCalled());
    expect(String(writeTextMock.mock.calls.at(-1)![0])).toBe(input.value);

    fireEvent.click(screen.getByTestId('ai-readonly'));
    await waitFor(() => expect(createObjectURLMock).toHaveBeenCalled());
  });

  it('无分享权限时禁用只读链接生成', async () => {
    renderDrawer({ permissions: makePermissions(['itinerary:read', 'itinerary:write']) });
    fireEvent.click(screen.getByTestId('ai-mode-external'));
    expect((await screen.findByTestId('ai-readonly-link') as HTMLButtonElement).disabled).toBe(true);
  });

  it('材料包模式下有「导入 AI 改好的内容」入口，点击进入导入页并带上来源', async () => {
    renderDrawer();
    fireEvent.click(screen.getByTestId('ai-mode-external'));
    const entry = await screen.findByTestId('ai-import-entry');
    expect((entry as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByTestId('ai-import-entry-card').textContent).toContain('导入 AI 改好的内容');
    fireEvent.click(entry);
    const route = await screen.findByTestId('import-route');
    expect(route.textContent).toContain('导入行程页');
    expect(String(route.getAttribute('data-state'))).toContain('"origin":["/"]');
  });

  it('MCP 模式下同样能看到导入入口', async () => {
    aiMock.channels = {
      mcp: { enabled: true, endpoint: 'https://tripatlas.example.test/api/mcp', token_ready: true },
      html: true,
      readonly_text: true,
    };
    repoMock.mcp = {
      ...repoMock.mcp,
      enabled: true,
      has_token: true,
      token: 'tmcp_secret',
      token_hint: 'cret',
    };
    renderDrawer();
    fireEvent.click(screen.getByTestId('ai-mode-external'));
    expect(await screen.findByTestId('ai-channel-mcp')).toBeTruthy();
    expect(screen.getByTestId('ai-import-entry')).toBeTruthy();
  });

  it('没有编辑权限时禁用导入入口并给出说明', async () => {
    renderDrawer({ permissions: makePermissions(['itinerary:read']) });
    fireEvent.click(screen.getByTestId('ai-mode-external'));
    const entry = await screen.findByTestId('ai-import-entry');
    expect((entry as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('ai-import-entry-card').textContent).toContain('需要行程编辑权限');
  });
});

describe('taskPackage 纯函数', () => {
  it('任务包默认精简且数据区完整，导入仍能还原同一行程', () => {
    const trip = buildEditTrip();
    const pkg = buildTaskPackage({
      trip,
      scope: 'all',
      scenario: 'recolor',
      includeBudget: true,
      includeMembers: false,
    });
    expect(pkg.html).not.toContain('trip-contract-doc');
    expect(pkg.html).not.toContain('trip-map-data');
    expect(parseTripFromHtml(pkg.html).title).toBe(trip.title);
    expect(pkg.opening).toContain('完整文件');
  });
});
