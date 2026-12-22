import { withTestServices } from './support/webHarness';
/**
 * 「和 AI 改」抽屉：平台 AI 生成修改草稿与外部 AI 接入（MCP / 复制提示词并粘贴回复）。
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
  },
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
    geocoding_enabled: true,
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

/** 三天基准：用于验证多选日期与结构类场景互斥。 */
function threeDayBaseTrip(): Trip {
  const base = editableBaseTrip();
  const middle = JSON.parse(JSON.stringify(base.days[0])) as Trip['days'][number];
  middle.title = '第二天';
  middle.steps = middle.steps.map((step, index) => ({ ...step, id: `d2-mid-${index + 1}` }));
  base.days = [base.days[0]!, middle, base.days[1]!];
  return base;
}

const EDIT_PLAN = { title: '大理两日', origin: '杭州', destinations: ['大理'], days: 2, travelers: 2 };

let writeTextMock: ReturnType<typeof vi.fn>;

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

function LocationProbe({ testId, label }: { testId: string; label: string }): JSX.Element {
  const location = useLocation();
  return (
    <div data-testid={testId} data-pathname={location.pathname} data-state={JSON.stringify(location.state)}>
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
          element={<LocationProbe testId="draft-route" label="草稿工作台" />}
        />
      </Routes>
    </MemoryRouter>,
  );
  return container;
}

function enableMcp(tokens: { ready: true } | { ready: false } = { ready: true }): void {
  aiMock.channels = {
    mcp: { enabled: true, endpoint: 'https://tripatlas.example.test/api/mcp', token_ready: tokens.ready },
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
    geocoding_enabled: true,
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
  draftMock.calls = [];

  writeTextMock = vi.fn(async () => undefined);
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: writeTextMock },
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('平台 AI 生成修改草稿', () => {
  it('“改哪儿”默认整份行程，点日期可多选，选满或取消全部回到全选', async () => {
    renderDrawer();
    const all = screen.getByTestId('ai-scope-all') as HTMLButtonElement;
    const day1 = screen.getByTestId('ai-scope-day-1') as HTMLButtonElement;
    const day2 = screen.getByTestId('ai-scope-day-2') as HTMLButtonElement;
    expect(all.getAttribute('aria-pressed')).toBe('true');
    expect(all.disabled).toBe(false);
    // 日期始终可直接点选，不再弱化或禁用
    expect(day1.getAttribute('aria-pressed')).toBe('false');
    expect(day1.disabled).toBe(false);
    expect(day1.className).not.toContain('ta-choice-chip--muted');
    expect(screen.getByTestId('ai-scope-hint').textContent).toContain('整份行程');

    fireEvent.click(day1);
    expect(all.getAttribute('aria-pressed')).toBe('false');
    expect(day1.getAttribute('aria-pressed')).toBe('true');
    expect(day2.disabled).toBe(false);
    expect(screen.getByTestId('ai-scope-hint').textContent).toContain('只改第 1 天');

    // 点亮全部日期 → 自动折叠回全选
    fireEvent.click(day2);
    expect(all.getAttribute('aria-pressed')).toBe('true');
    expect(day1.getAttribute('aria-pressed')).toBe('false');
    expect(day2.getAttribute('aria-pressed')).toBe('false');

    // 全选态点某天 = 只选该天；再点一次取消最后一个日期 → 回到全选
    fireEvent.click(day2);
    expect(all.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(day2);
    expect(all.getAttribute('aria-pressed')).toBe('true');
  });

  it('点「全选」不会丢失刚才的选择：显示恢复上次选择，可一键恢复', () => {
    renderDrawer({ baseTrip: threeDayBaseTrip() });
    const all = screen.getByTestId('ai-scope-all');
    fireEvent.click(screen.getByTestId('ai-scope-day-1'));
    fireEvent.click(screen.getByTestId('ai-scope-day-3'));
    expect(screen.getByTestId('ai-scope-hint').textContent).toContain('只改第 1、3 天');
    expect(screen.queryByTestId('ai-scope-restore')).toBeNull();

    fireEvent.click(all);
    expect(all.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('ai-scope-hint').textContent).toContain('整份行程');
    const restore = screen.getByTestId('ai-scope-restore');
    expect(restore.getAttribute('title')).toContain('第 1、3 天');

    fireEvent.click(restore);
    expect(all.getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByTestId('ai-scope-day-1').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('ai-scope-day-2').getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByTestId('ai-scope-day-3').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('ai-scope-hint').textContent).toContain('只改第 1、3 天');
  });

  it('按住日期滑动可连续多选一段日期', () => {
    renderDrawer({ baseTrip: threeDayBaseTrip() });
    const day1 = screen.getByTestId('ai-scope-day-1');
    const day2 = screen.getByTestId('ai-scope-day-2');
    const day3 = screen.getByTestId('ai-scope-day-3');
    fireEvent.pointerDown(day1, { pointerType: 'mouse', button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerEnter(day2);
    expect(day1.getAttribute('aria-pressed')).toBe('true');
    expect(day2.getAttribute('aria-pressed')).toBe('true');
    expect(day3.getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByTestId('ai-scope-hint').textContent).toContain('只改第 1、2 天');
    fireEvent.pointerUp(window);

    // 松开后保留滑动选区，不因随后的 click 再翻转锚点日期
    fireEvent.click(day1);
    expect(day1.getAttribute('aria-pressed')).toBe('true');
    expect(day2.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('ai-scope-hint').textContent).toContain('只改第 1、2 天');
  });

  it('按天范围选「多玩一天」：所选一天扩成两天，不锁定整份范围', async () => {
    renderDrawer({ baseTrip: threeDayBaseTrip() });
    await waitFor(() =>
      expect(screen.getByTestId('ai-source-personal').getAttribute('aria-disabled')).toBe('false'),
    );
    const addDay = screen.getByTestId('ai-scenario-addDay') as HTMLButtonElement;
    const removeDay = screen.getByTestId('ai-scenario-removeDay') as HTMLButtonElement;
    fireEvent.click(screen.getByTestId('ai-scope-day-2'));
    expect(addDay.disabled).toBe(false);
    expect(removeDay.disabled).toBe(false);
    fireEvent.click(addDay);
    expect(addDay.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('ai-scope-day-2').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('ai-scope-hint').textContent).toContain('只改第 2 天');

    fireEvent.click(screen.getByTestId('ai-platform-submit'));
    await waitFor(() => expect(repoMock.startCalls).toHaveLength(1));
    const call = repoMock.startCalls[0]!;
    expect(call['scope']).toEqual({ kind: 'days', day_nos: [2] });
    expect(String(call['extra_requirements'])).toContain('第 2 天');
    expect(String(call['extra_requirements'])).toContain('多安排 1 天');
    expect(String(call['extra_requirements'])).toContain('由你根据节奏决定');
  });

  it('按天范围选「少玩一天」：所选两天并成一天，单日则去掉该天', async () => {
    renderDrawer({ baseTrip: threeDayBaseTrip() });
    fireEvent.click(screen.getByTestId('ai-scope-day-1'));
    fireEvent.click(screen.getByTestId('ai-scope-day-2'));
    fireEvent.click(screen.getByTestId('ai-scenario-removeDay'));
    fireEvent.click(screen.getByTestId('ai-mode-external'));
    await screen.findByTestId('ai-external-patch-card');
    const promptText = () =>
      (screen.getByTestId('ai-external-prompt-text') as HTMLTextAreaElement).value;
    expect(screen.getByTestId('ai-scenario-removeDay').getAttribute('aria-pressed')).toBe('true');
    expect(promptText()).toContain('第 1、2 天');
    expect(promptText()).toContain('少安排 1 天');
    expect(promptText()).toContain('并成一天');
    expect(promptText()).toContain('由你根据节奏决定');

    // 取消第 2 天，只剩第 1 天：仍按所选范围让 AI 决定如何压缩少一天
    fireEvent.click(screen.getByTestId('ai-scope-day-2'));
    expect(screen.getByTestId('ai-scope-hint').textContent).toContain('只改第 1 天');
    expect(screen.getByTestId('ai-scenario-removeDay').getAttribute('aria-pressed')).toBe('true');
    expect(promptText()).toContain('所选日期（第 1 天）里少安排 1 天');
  });

  it('想干什么：去掉重复的“换个写法”，六个候选动作互不重叠', () => {
    renderDrawer();
    expect(screen.queryByTestId('ai-scenario-restyle')).toBeNull();
    const labels = ['plan', 'tired', 'rain', 'budget', 'addDay', 'removeDay'].map(
      (id) => screen.getByTestId(`ai-scenario-${id}`).textContent,
    );
    expect(labels).toEqual(['重新安排', '放慢节奏', '雨天替换方案', '降低花费', '多玩一天', '少玩一天']);
    expect(new Set(labels).size).toBe(labels.length);
  });

  it('按天范围提交平台 AI：scope 为选中日期，场景文案与要求随范围变化', async () => {
    renderDrawer();
    await waitFor(() =>
      expect(screen.getByTestId('ai-source-personal').getAttribute('aria-disabled')).toBe('false'),
    );
    fireEvent.click(screen.getByTestId('ai-scope-day-2'));
    fireEvent.click(screen.getByTestId('ai-scenario-plan'));
    fireEvent.click(screen.getByTestId('ai-platform-submit'));
    await waitFor(() => expect(repoMock.startCalls).toHaveLength(1));
    const call = repoMock.startCalls[0]!;
    expect(call['scope']).toEqual({ kind: 'days', day_nos: [2] });
    expect(String(call['extra_requirements'])).toContain('第 2 天');
  });

  it('提交后带当前版本 ID 与场景要求发起生成，完成后打开对比修改', async () => {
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
      scope: { kind: 'all' },
    });
    expect(call).not.toHaveProperty('base_version_no');
    expect(String(call['extra_requirements'])).toContain('太赶');
    expect(String(call['extra_requirements'])).toContain('第二天下午改成洱海骑行');
    expect(String(call['client_mutation_id'])).toMatch(/^mut_/);

    const draftRoute = await screen.findByTestId('draft-route', {}, { timeout: 4000 });
    expect(draftRoute.getAttribute('data-pathname')).toBe('/plans/plan_edit/drafts/draft_1');
    expect(String(draftRoute.getAttribute('data-state'))).toContain('"origin":["/"]');
  });

  it('不提供生成后打开位置选择，平台与外部入口都不渲染切换', async () => {
    renderDrawer();
    await waitFor(() =>
      expect(screen.getByTestId('ai-source-personal').getAttribute('aria-disabled')).toBe('false'),
    );
    expect(screen.queryByTestId('ai-open-target')).toBeNull();
    expect(screen.queryByText('生成后打开')).toBeNull();
    expect(screen.queryByText('完整预览')).toBeNull();

    fireEvent.click(screen.getByTestId('ai-mode-external'));
    await screen.findByTestId('ai-external-patch-card');
    expect(screen.queryByTestId('ai-open-target')).toBeNull();
    expect(screen.queryByText('生成后打开')).toBeNull();
    expect(screen.queryByText('完整预览')).toBeNull();

    fireEvent.click(screen.getByTestId('ai-external-mode-full'));
    expect(screen.queryByTestId('ai-open-target')).toBeNull();
    expect(screen.queryByText('完整预览')).toBeNull();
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
    expect(screen.queryByTestId('ai-other-methods')).toBeNull();
    expect(screen.queryByTestId('ai-readonly-card')).toBeNull();
    expect(screen.queryByTestId('ai-import-entry-card')).toBeNull();
    expect(screen.queryByTestId('ai-import-entry')).toBeNull();
  });

  it('MCP 开启时可在 MCP 直连与复制提示词两条通道间切换，只展示当前通道', async () => {
    enableMcp();
    renderDrawer();
    fireEvent.click(screen.getByTestId('ai-mode-external'));
    expect(await screen.findByTestId('ai-channel-picker')).toBeTruthy();
    const mcpTab = screen.getByTestId('ai-channel-mcp');
    const promptTab = screen.getByTestId('ai-channel-prompt');
    expect(mcpTab.getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByTestId('ai-open-target')).toBeNull();
    await screen.findByTestId('mcp-endpoint');
    expect(screen.queryByTestId('ai-external-patch-card')).toBeNull();

    fireEvent.click(promptTab);
    await screen.findByTestId('ai-external-patch-card');
    expect(promptTab.getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByTestId('ai-open-target')).toBeNull();
    expect(screen.queryByTestId('mcp-endpoint')).toBeNull();
    expect(screen.getByTestId('ai-external-steps-step-1').textContent).toContain('复制提示词');

    fireEvent.click(mcpTab);
    await screen.findByTestId('mcp-endpoint');
    expect(screen.queryByTestId('ai-open-target')).toBeNull();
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

  it('粘贴合法补丁 JSON：应用后生成待审草稿并打开对比修改', async () => {
    renderDrawer({ baseVersionId: 'ver_active', baseVersionNo: 2 });
    fireEvent.click(screen.getByTestId('ai-mode-external'));
    await screen.findByTestId('ai-external-patch-card');
    expect(screen.queryByTestId('ai-open-target')).toBeNull();
    const patch = JSON.stringify({
      reply: '第二天下午改为环湖骑行',
      ops: [{ op: 'setStepDo', step_id: 's4', do: '环湖骑行' }],
    });
    fireEvent.change(screen.getByTestId('ai-external-patch-input'), { target: { value: patch } });
    expect(screen.getByTestId('ai-external-patch-apply').textContent).toBe('应用补丁并生成草稿');
    fireEvent.click(screen.getByTestId('ai-external-patch-apply'));
    const route = await screen.findByTestId('draft-route');
    expect(route.getAttribute('data-pathname')).toBe('/plans/plan_edit/drafts/draft_ext_1');
    expect(String(route.getAttribute('data-state'))).toContain('"origin":["/"]');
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

  it('整份行程 JSON 模式：复制整份提示词、预检并打开对比修改', async () => {
    renderDrawer({ baseVersionId: 'ver_active', baseVersionNo: 2 });
    fireEvent.click(screen.getByTestId('ai-mode-external'));
    await screen.findByTestId('ai-external-patch-card');
    fireEvent.click(screen.getByTestId('ai-external-mode-full'));
    expect(screen.queryByTestId('ai-open-target')).toBeNull();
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
    expect(screen.getByTestId('ai-external-full-apply').textContent).toBe('应用并生成草稿');
    fireEvent.click(screen.getByTestId('ai-external-full-apply'));
    const route = await screen.findByTestId('draft-route');
    expect(route.getAttribute('data-pathname')).toBe('/plans/plan_edit/drafts/draft_ext_1');
    expect(String(route.getAttribute('data-state'))).toContain('"origin":["/"]');
    expect(draftMock.calls).toHaveLength(1);
    expect(draftMock.calls[0]?.body['base_version_id']).toBe('ver_active');
    const trip = draftMock.calls[0]?.body['trip'] as Trip;
    expect(trip.title).toBe('环湖慢游两日');
  });

  it('按天范围：提示词、切片与提示词范围随选中日期变化，越界补丁被拒绝、选中日补丁可应用', async () => {
    renderDrawer();
    fireEvent.click(screen.getByTestId('ai-scope-day-2'));
    fireEvent.click(screen.getByTestId('ai-mode-external'));
    await screen.findByTestId('ai-external-patch-card');
    const prompt = (screen.getByTestId('ai-external-prompt-text') as HTMLTextAreaElement).value;
    expect(prompt).toContain('【修改范围】');
    expect(prompt).toContain('只修改第 2 天');
    const scope = screen.getByTestId('ai-external-prompt-scope').textContent ?? '';
    expect(scope).toContain('只改第 2 天');

    // 改范围外第 1 天：预检直接报范围错误，不创建草稿
    fireEvent.change(screen.getByTestId('ai-external-patch-input'), {
      target: {
        value: JSON.stringify({
          reply: '改第 1 天',
          ops: [{ op: 'setDayTitle', day_no: 1, title: '不该改的标题' }],
        }),
      },
    });
    const liveError = await screen.findByTestId('ai-external-patch-live-error');
    expect(liveError.textContent).toContain('补丁超出修改范围');
    expect(liveError.getAttribute('data-failure-kind')).toBe('invalid_op');
    expect(screen.queryByTestId('ai-external-patch-preview')).toBeNull();

    // 只改选中的第 2 天：预检通过并可生成草稿
    fireEvent.change(screen.getByTestId('ai-external-patch-input'), {
      target: {
        value: JSON.stringify({
          reply: '只改第 2 天标题',
          ops: [{ op: 'setDayTitle', day_no: 2, title: '环湖慢游' }],
        }),
      },
    });
    const preview = await screen.findByTestId('ai-external-patch-preview');
    expect(preview.textContent).toContain('第 2 天');
    fireEvent.click(screen.getByTestId('ai-external-patch-apply'));
    await screen.findByTestId('draft-route');
    expect(draftMock.calls).toHaveLength(1);
    const trip = draftMock.calls[0]?.body['trip'] as Trip;
    expect(trip.days[1]?.title).toBe('环湖慢游');
    expect(trip.days[0]?.title).toBe(editableBaseTrip().days[0]?.title);
  });

  it('按天范围整份 JSON：改动范围外内容或标题会被预检拒绝，选中日改动可通过', async () => {
    renderDrawer();
    fireEvent.click(screen.getByTestId('ai-scope-day-2'));
    fireEvent.click(screen.getByTestId('ai-mode-external'));
    await screen.findByTestId('ai-external-patch-card');
    fireEvent.click(screen.getByTestId('ai-external-mode-full'));
    const fullPrompt = (screen.getByTestId('ai-external-full-prompt-text') as HTMLTextAreaElement).value;
    expect(fullPrompt).toContain('【修改范围】');
    expect(fullPrompt).toContain('只修改第 2 天');

    // 改标题（全局字段）越界
    const badTitle = { ...editableBaseTrip(), title: '不该改的总标题' };
    fireEvent.change(screen.getByTestId('ai-external-full-input'), {
      target: { value: JSON.stringify(badTitle) },
    });
    const titleError = await screen.findByTestId('ai-external-full-live-error');
    expect(titleError.textContent).toContain('整份行程超出修改范围');

    // 只改范围外第 1 天标题也越界
    const badDay = editableBaseTrip();
    badDay.days = badDay.days.map((day, index) => (index === 0 ? { ...day, title: '越界标题' } : day));
    fireEvent.change(screen.getByTestId('ai-external-full-input'), {
      target: { value: JSON.stringify(badDay) },
    });
    await waitFor(() =>
      expect(screen.getByTestId('ai-external-full-live-error').textContent).toContain('整份行程超出修改范围'),
    );

    // 只改第 2 天：通过预检并可生成草稿
    const good = editableBaseTrip();
    good.days[1] = { ...good.days[1]!, title: '环湖慢游' };
    fireEvent.change(screen.getByTestId('ai-external-full-input'), {
      target: { value: JSON.stringify(good) },
    });
    await screen.findByTestId('ai-external-full-preview');
    fireEvent.click(screen.getByTestId('ai-external-full-apply'));
    await screen.findByTestId('draft-route');
    expect(draftMock.calls).toHaveLength(1);
    expect((draftMock.calls[0]?.body['trip'] as Trip).days[1]?.title).toBe('环湖慢游');
  });

  it('全选范围外部提示词仍声明整份行程并允许增删天', async () => {
    renderDrawer();
    fireEvent.click(screen.getByTestId('ai-mode-external'));
    await screen.findByTestId('ai-external-patch-card');
    const scope = screen.getByTestId('ai-external-prompt-scope').textContent ?? '';
    expect(scope).toContain('整份行程（2 天）');
    const prompt = (screen.getByTestId('ai-external-prompt-text') as HTMLTextAreaElement).value;
    expect(prompt).toContain('修改整份行程');
    expect(prompt).toContain('addDay');
    expect(prompt).toContain('removeDay');
  });

  it('当前版本缺少有效行程数据时：不崩溃，提示刷新并隐藏补丁输入', async () => {
    renderDrawer({ baseTrip: {} as Trip });
    fireEvent.click(screen.getByTestId('ai-mode-external'));
    expect(await screen.findByTestId('ai-external-prompt-missing')).toBeTruthy();
    expect(screen.queryByTestId('ai-external-prompt-text')).toBeNull();
    expect(screen.queryByTestId('ai-external-patch-apply')).toBeNull();
  });
});
