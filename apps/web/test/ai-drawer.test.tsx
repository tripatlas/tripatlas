import { withTestServices } from './support/webHarness';
/**
 * 「和 AI 改」抽屉：平台 AI 生成修改草稿与外部 AI 接入（MCP / 只读文本 / 只读链接 / 导入入口）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import type { Trip } from '@tripatlas/core';
import type { Permissions } from '@tripatlas/ui/online';

const draftMock = vi.hoisted(() => ({
  calls: [] as Array<{ planId: string; body: Record<string, unknown> }>,
}));

const aiMock = vi.hoisted(() => ({
  channels: {
    mcp: { enabled: false, endpoint: 'https://tripatlas.example.test/api/mcp', token_ready: false },
    readonly_text: true,
  },
  txt: '# 只读行程\n第 1 天 抵达大理',
  txtError: false,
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
  getAiTxt: vi.fn(async () => {
    if (aiMock.txtError) throw new Error('只读文本暂不可用');
    return aiMock.txt;
  }),
}));

vi.mock('../src/services/http/drafts', () => ({
  draftsApi: {
    create: vi.fn(async (planId: string, body: Record<string, unknown>) => {
      draftMock.calls.push({ planId, body });
      return { id: 'draft_ext_1', plan_id: planId, status: 'pending' };
    }),
    get: vi.fn(),
    reject: vi.fn(),
    discard: vi.fn(),
    list: vi.fn(),
  },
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
const { buildEditTrip, buildEditTripV1 } = await import('./support/editHarness');

/** 带末日返程高铁的 v1 基准（供外部 AI 补丁通过语义校验）。 */
function editableBaseTrip(): Trip {
  const base = buildEditTripV1();
  base.places['p4'] = { name: '杭州', type: 'city', city: '杭州' };
  base.days[1]?.steps.push({
    id: 's5',
    place: 'p4',
    do: '高铁返回杭州',
    slot: 'evening',
    move: { mode: 'rail', how: '高铁 大理→杭州' },
  });
  return base;
}

const EDIT_PLAN = { title: '大理两日', origin: '杭州', destinations: ['大理'], days: 2, travelers: 2 };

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

function renderDrawer(
  options: {
    permissions?: Permissions;
    baseVersionId?: string;
    baseVersionNo?: number;
    baseTrip?: Trip;
    plan?: unknown;
  } = {},
): HTMLElement {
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
              baseTrip={options.baseTrip ?? editableBaseTrip()}
              plan={options.plan ?? EDIT_PLAN}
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

function enableMcp(tokens: { ready: true } | { ready: false } = { ready: true }): void {
  aiMock.channels = {
    mcp: { enabled: true, endpoint: 'https://tripatlas.example.test/api/mcp', token_ready: tokens.ready },
    readonly_text: true,
  };
  repoMock.mcp = {
    ...repoMock.mcp,
    enabled: true,
    has_token: tokens.ready,
    token: tokens.ready ? 'tmcp_secret' : null,
    token_hint: tokens.ready ? 'cret' : null,
  };
}

beforeEach(() => {
  aiMock.channels = {
    mcp: { enabled: false, endpoint: 'https://tripatlas.example.test/api/mcp', token_ready: false },
    readonly_text: true,
  };
  aiMock.txtError = false;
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
  draftMock.calls = [];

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

describe('平台 AI 生成修改草稿', () => {
  it('只开放整份范围，局部范围置灰', async () => {
    renderDrawer();
    const dayScope = await screen.findByTestId('ai-scope-day');
    expect(dayScope.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(dayScope);
    expect(screen.queryByTestId('ai-day-select')).toBeNull();
    expect(screen.getByTestId('ai-scope-all').getAttribute('aria-pressed')).toBe('true');
  });

  it('提交后带当前版本 ID 与场景要求发起生成，并跳转草稿评审', async () => {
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

  it('没有编辑权限时禁用生成并给出说明', async () => {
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
  it('MCP 未开启时只展示说明，不再出现任务包下载与渠道选择', async () => {
    renderDrawer();
    fireEvent.click(screen.getByTestId('ai-mode-external'));
    const card = await screen.findByTestId('ai-mcp-card');
    expect(card.textContent).toContain('平台暂未开启外部 AI 接入（MCP）');
    const buttonLabels = screen
      .queryAllByRole('button')
      .map((button) => button.textContent ?? '')
      .join('|');
    expect(buttonLabels).not.toContain('任务包');
    expect(buttonLabels).not.toContain('材料包');
    expect(screen.queryAllByRole('checkbox')).toEqual([]);
    expect(screen.queryByText('带走清单')).toBeNull();
    expect(screen.queryByText(/单文件 HTML/)).toBeNull();
    expect(screen.queryByText('这次会带走什么')).toBeNull();
    expect(screen.getByTestId('ai-readonly-card')).toBeTruthy();
    expect(screen.getByTestId('ai-import-entry-card')).toBeTruthy();
  });

  it('MCP 开启时可在 MCP 直连与复制提示词两条通道间切换，只展示当前通道', async () => {
    enableMcp();
    renderDrawer();
    fireEvent.click(screen.getByTestId('ai-mode-external'));
    expect(await screen.findByTestId('ai-channel-picker')).toBeTruthy();
    const mcpTab = screen.getByTestId('ai-channel-mcp');
    const promptTab = screen.getByTestId('ai-channel-prompt');
    expect(mcpTab.getAttribute('aria-selected')).toBe('true');
    await screen.findByTestId('mcp-endpoint');
    expect(screen.queryByTestId('ai-external-patch-card')).toBeNull();

    fireEvent.click(promptTab);
    await screen.findByTestId('ai-external-patch-card');
    expect(promptTab.getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByTestId('mcp-endpoint')).toBeNull();
    expect(screen.getByTestId('ai-external-steps-step-1').textContent).toContain('复制提示词');

    fireEvent.click(mcpTab);
    await screen.findByTestId('mcp-endpoint');
    expect(screen.queryByTestId('ai-external-patch-card')).toBeNull();
  });

  it('MCP 开启且有令牌时展示连接配置与带场景/修改要求的提示词', async () => {
    enableMcp();
    renderDrawer();
    fireEvent.click(screen.getByTestId('ai-mode-external'));
    // 修改要求在外部 AI 模式下同样可见、可用。
    fireEvent.click(screen.getByTestId('ai-scenario-tired'));
    fireEvent.change(screen.getByTestId('ai-edit-requirement'), {
      target: { value: '第二天下午改成洱海骑行' },
    });
    expect(await screen.findByTestId('mcp-copy-config')).toBeTruthy();
    expect(screen.queryByText('用哪种方式交给外部 AI')).toBeNull();
    expect(
      screen
        .queryAllByRole('button')
        .map((button) => button.textContent ?? '')
        .join('|'),
    ).not.toContain('任务包');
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
  });

  it('MCP 已开启但没有令牌时默认展示连接引导，一键生成并复制配置', async () => {
    enableMcp({ ready: false });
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
    expect(await blobText(lastBlob as Blob)).toBe(aiMock.txt);
    expect((await screen.findByTestId('ai-toast')).textContent).toContain('只读文件已下载');
  });

  it('只读文本获取失败时提示稍后再试', async () => {
    aiMock.txtError = true;
    renderDrawer({
      permissions: makePermissions(['itinerary:read', 'itinerary:write']),
    });
    fireEvent.click(screen.getByTestId('ai-mode-external'));
    fireEvent.click(await screen.findByTestId('ai-readonly'));
    const toast = await screen.findByTestId('ai-toast');
    expect(toast.textContent).toBe('暂时拿不到只读材料，请稍后再试');
    expect(toast.textContent).not.toContain('任务包');
  });

  it('无分享权限时禁用只读链接生成', async () => {
    renderDrawer({ permissions: makePermissions(['itinerary:read', 'itinerary:write']) });
    fireEvent.click(screen.getByTestId('ai-mode-external'));
    expect((await screen.findByTestId('ai-readonly-link') as HTMLButtonElement).disabled).toBe(true);
  });

  it('外部 AI 模式有「导入 AI 改好的内容」入口，点击进入导入页并带上来源', async () => {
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
    enableMcp();
    renderDrawer();
    fireEvent.click(screen.getByTestId('ai-mode-external'));
    expect(await screen.findByTestId('mcp-copy-config')).toBeTruthy();
    expect(screen.getByTestId('ai-import-entry')).toBeTruthy();
  });

  it('没有编辑权限时禁用导入入口并给出说明', async () => {
    renderDrawer({ permissions: makePermissions(['itinerary:read']) });
    fireEvent.click(screen.getByTestId('ai-mode-external'));
    const entry = await screen.findByTestId('ai-import-entry');
    expect((entry as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('ai-import-entry-card').textContent).toContain('需要行程编辑权限');
  });

  it('不依赖 MCP：外部 AI 补丁提示词包含当前行程切片与操作规范，可复制', async () => {
    renderDrawer();
    fireEvent.click(screen.getByTestId('ai-mode-external'));
    await screen.findByTestId('ai-external-patch-card');
    const prompt = (screen.getByTestId('ai-external-prompt-text') as HTMLTextAreaElement).value;
    expect(prompt).toContain('相关切片');
    expect(prompt).toContain('ops');
    expect(prompt).toContain('setStepDo');
    expect(prompt).toContain('s4');
    expect(prompt).toContain('addReminder');
    fireEvent.click(screen.getByTestId('ai-external-prompt-copy'));
    await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith(prompt));
    await waitFor(() =>
      expect(screen.getByTestId('ai-external-prompt-copy').textContent).toContain('已复制'),
    );
  });

  it('粘贴合法补丁 JSON：应用后生成待审草稿并跳到评审页预览', async () => {
    renderDrawer({ baseVersionId: 'ver_active', baseVersionNo: 2 });
    fireEvent.click(screen.getByTestId('ai-mode-external'));
    await screen.findByTestId('ai-external-patch-card');
    const patch = JSON.stringify({
      reply: '第二天下午改为环湖骑行',
      ops: [{ op: 'setStepDo', step_id: 's4', do: '环湖骑行' }],
    });
    fireEvent.change(screen.getByTestId('ai-external-patch-input'), { target: { value: patch } });
    fireEvent.click(screen.getByTestId('ai-external-patch-apply'));
    const route = await screen.findByTestId('draft-route');
    expect(route).toBeTruthy();
    expect(draftMock.calls).toHaveLength(1);
    expect(draftMock.calls[0]?.planId).toBe('plan_edit');
    expect(draftMock.calls[0]?.body['source_channel']).toBe('manual');
    expect(draftMock.calls[0]?.body['base_version_id']).toBe('ver_active');
    const trip = draftMock.calls[0]?.body['trip'] as Trip;
    expect(trip.v).toBe(1);
    expect(trip.days[1]?.steps[0]?.do).toBe('环湖骑行');
    expect(draftMock.calls[0]?.body['ai_reply']).toBe('第二天下午改为环湖骑行');
    expect(String(draftMock.calls[0]?.body['client_mutation_id'] ?? '').length).toBeGreaterThan(0);
  });

  it('粘贴非 JSON 补丁：显示错误且不创建草稿', async () => {
    renderDrawer();
    fireEvent.click(screen.getByTestId('ai-mode-external'));
    await screen.findByTestId('ai-external-patch-card');
    fireEvent.change(screen.getByTestId('ai-external-patch-input'), { target: { value: '不是 JSON' } });
    fireEvent.click(screen.getByTestId('ai-external-patch-apply'));
    const error = await screen.findByTestId('ai-external-patch-error');
    expect(error.textContent).toContain('补丁');
    expect(error.getAttribute('data-failure-kind')).toBe('no_json');
    expect(draftMock.calls).toHaveLength(0);
    expect(screen.queryByTestId('draft-route')).toBeNull();
  });

  it('外部 AI 只返回回答（空 ops）：展示 reply，不创建草稿', async () => {
    renderDrawer();
    fireEvent.click(screen.getByTestId('ai-mode-external'));
    await screen.findByTestId('ai-external-patch-card');
    fireEvent.change(screen.getByTestId('ai-external-patch-input'), {
      target: { value: JSON.stringify({ reply: '配色请在界面主题中调整，行程内容无需改动', ops: [] }) },
    });
    fireEvent.click(screen.getByTestId('ai-external-patch-apply'));
    const reply = await screen.findByTestId('ai-external-patch-reply');
    expect(reply.textContent).toContain('配色请在界面主题中调整');
    expect(draftMock.calls).toHaveLength(0);
  });

  it('没有编辑权限时禁用应用补丁按钮并说明原因', async () => {
    renderDrawer({ permissions: makePermissions(['itinerary:read']) });
    fireEvent.click(screen.getByTestId('ai-mode-external'));
    await screen.findByTestId('ai-external-patch-card');
    expect((screen.getByTestId('ai-external-patch-apply') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('ai-external-patch-card').textContent).toContain(
      '需要行程编辑权限才能应用补丁并生成草稿',
    );
  });

  it('外部 AI 步骤条与提示词范围可见，修改要求变化后提示重新复制', async () => {
    renderDrawer();
    fireEvent.click(screen.getByTestId('ai-mode-external'));
    await screen.findByTestId('ai-external-patch-card');
    expect(screen.getByTestId('ai-external-steps-step-1').textContent).toContain('复制提示词');
    const scope = screen.getByTestId('ai-external-prompt-scope');
    expect(scope.textContent).toContain('个地点');
    expect(scope.textContent).toContain('晚住宿');
    expect(scope.textContent).toContain('预算摘要');
    fireEvent.click(screen.getByTestId('ai-external-prompt-copy'));
    await waitFor(() =>
      expect(screen.getByTestId('ai-external-prompt-copy').textContent).toContain('已复制'),
    );
    fireEvent.change(screen.getByTestId('ai-edit-requirement'), { target: { value: '第二天下午改成环湖骑行' } });
    expect(await screen.findByTestId('ai-external-prompt-dirty')).toBeTruthy();
    expect(screen.getByTestId('ai-external-prompt-copy').textContent).not.toContain('已复制');
  });

  it('粘贴即预检：合法补丁显示改动摘要与 AI 说明，非法时可复制纠错提示词', async () => {
    renderDrawer();
    fireEvent.click(screen.getByTestId('ai-mode-external'));
    await screen.findByTestId('ai-external-patch-card');
    fireEvent.change(screen.getByTestId('ai-external-patch-input'), {
      target: {
        value: JSON.stringify({
          reply: '第二天下午改为环湖骑行',
          ops: [{ op: 'setStepDo', step_id: 's4', do: '环湖骑行' }],
        }),
      },
    });
    const preview = await screen.findByTestId('ai-external-patch-preview');
    expect(preview.textContent).toContain('第 2 天');
    expect(preview.textContent).toContain('1 处');
    expect(preview.textContent).toContain('第二天下午改为环湖骑行');

    fireEvent.change(screen.getByTestId('ai-external-patch-input'), { target: { value: '不是 JSON' } });
    const liveError = await screen.findByTestId('ai-external-patch-live-error');
    expect(liveError.textContent).toContain('补丁');
    expect(liveError.getAttribute('data-failure-kind')).toBe('no_json');
    fireEvent.click(await screen.findByTestId('ai-external-patch-fix-copy'));
    await waitFor(() => expect(writeTextMock).toHaveBeenCalled());
    const repair = String(writeTextMock.mock.calls.at(-1)![0]);
    expect(repair).toContain('不是 JSON');
    expect(repair).toContain('{"reply"');
  });

  it('整份行程 JSON 模式：复制整份提示词、预检并生成待审草稿', async () => {
    renderDrawer({ baseVersionId: 'ver_active', baseVersionNo: 2 });
    fireEvent.click(screen.getByTestId('ai-mode-external'));
    await screen.findByTestId('ai-external-patch-card');
    fireEvent.click(screen.getByTestId('ai-external-mode-full'));
    const prompt = (screen.getByTestId('ai-external-full-prompt-text') as HTMLTextAreaElement).value;
    expect(prompt).toContain('完整行程 JSON');
    expect(prompt).toContain('"v":1');
    expect(prompt).toContain('"version_no":2');
    const modified = { ...editableBaseTrip(), title: '环湖慢游两日' };
    fireEvent.change(screen.getByTestId('ai-external-full-input'), {
      target: { value: `以下是完整行程 JSON：\n\`\`\`json\n${JSON.stringify(modified, null, 2)}\n\`\`\`` },
    });
    const preview = await screen.findByTestId('ai-external-full-preview');
    expect(preview.textContent).toContain('2 天');
    fireEvent.click(screen.getByTestId('ai-external-full-apply'));
    const route = await screen.findByTestId('draft-route');
    expect(route).toBeTruthy();
    expect(draftMock.calls).toHaveLength(1);
    expect(draftMock.calls[0]?.body['base_version_id']).toBe('ver_active');
    const trip = draftMock.calls[0]?.body['trip'] as Trip;
    expect(trip.title).toBe('环湖慢游两日');
  });

  it('当前版本缺少有效行程数据时：不崩溃，提示刷新并隐藏补丁输入', async () => {
    renderDrawer({ baseTrip: {} as Trip });
    fireEvent.click(screen.getByTestId('ai-mode-external'));
    expect(await screen.findByTestId('ai-external-prompt-missing')).toBeTruthy();
    expect(screen.queryByTestId('ai-external-prompt-text')).toBeNull();
    expect(screen.queryByTestId('ai-external-patch-apply')).toBeNull();
  });
});
