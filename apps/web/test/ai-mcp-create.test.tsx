import { withTestServices } from './support/webHarness';
/**
 * 从零生成的外部 AI 接入：
 * - 生成行程页「交给外部 AI」按 MCP 状态给出 MCP 直接生成 / HTML 模板包两条路径；
 * - MCP 从零提示词包含计划资料步骤、天数与用户要求，且不含令牌；
 * - 未开启 MCP 时保持模板包流程。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { buildMcpPrompt } from '@tripatlas/ui/online';
import { resolveBackTarget } from '../../../packages/ui/src/online/lib/navigation';

const mocks = vi.hoisted(() => ({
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
    token: 'tmcp_created_secret',
    token_hint: 'cret',
    created_at: '2031-05-01T00:00:00.000Z',
    last_used_at: null as string | null,
  },
  rotateCalls: 0,
  canWrite: true,
  plan: {
    id: 'plan_new',
    title: '云岭两日',
    origin: '杭州',
    destinations: ['云岭'],
    date_from: '2031-05-01',
    date_to: '2031-05-02',
    travelers: 2,
    budget_min: 2000,
    budget_max: 4000,
    created_at: '2031-05-01T00:00:00.000Z',
    updated_at: '2031-05-01T00:00:00.000Z',
    my_role: 'owner' as const,
    member_count: 1,
    itinerary_version_count: 0,
    latest_version_no: 0,
    expense_total_cents: 0,
    budget_estimate_yuan: 0,
  },
  planOther: {
    id: 'plan_other',
    title: '备选计划',
    origin: '上海',
    destinations: ['徽州'],
    date_from: '2031-06-01',
    date_to: '2031-06-03',
    travelers: 1,
    budget_min: 1000,
    budget_max: 2000,
    created_at: '2031-05-01T00:00:00.000Z',
    updated_at: '2031-05-01T00:00:00.000Z',
    my_role: 'owner' as const,
    member_count: 1,
    itinerary_version_count: 0,
    latest_version_no: 0,
    expense_total_cents: 0,
    budget_estimate_yuan: 0,
  },
}));

vi.mock('../../../packages/ui/src/online/hooks/usePermissions', () => ({
  usePermissions: () => ({
    role: mocks.canWrite ? 'owner' : 'viewer',
    isMember: true,
    isOwner: mocks.canWrite,
    isAdmin: false,
    isParticipant: false,
    isSuperAdmin: false,
    capabilities: [],
    can: (id: string) => mocks.canWrite && id === 'itinerary:write',
    canEditExpense: () => false,
    canDeleteExpense: () => false,
    members: [],
    userId: 'u_test',
    loading: false,
    error: null,
    refresh: async () => undefined,
  }),
}));

vi.mock('../src/services/http/onlineApi', () => ({
  listPlans: vi.fn(async () => [mocks.plan, mocks.planOther]),
  getPlan: vi.fn(async (id: string) => ({
    ...(id === 'plan_other' ? mocks.planOther : mocks.plan),
    preferences: ['慢节奏'],
    member_roles: ['成人'],
    accommodation_standard: '舒适',
    notes: '想看日出',
  })),
  getMcpAccess: vi.fn(async () => mocks.access),
  rotateMcpToken: vi.fn(async () => {
    mocks.rotateCalls += 1;
    return mocks.rotated;
  }),
}));

const { TemplatePage: SharedTemplatePage } = await import('@tripatlas/ui/online');
const TemplatePage = withTestServices(SharedTemplatePage);

let writeTextMock: ReturnType<typeof vi.fn>;

function renderPage(entry = '/templates?mode=template'): void {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/templates" element={<TemplatePage />} />
        <Route path="/plans" element={<div>计划列表占位</div>} />
        <Route path="/plans/:planId/import" element={<div>导入页占位</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  mocks.canWrite = true;
  mocks.access = {
    enabled: true,
    endpoint: 'https://tripatlas.example.test/api/mcp',
    has_token: false,
    token: null,
    token_hint: null,
    created_at: null,
    last_used_at: null,
  };
  mocks.rotateCalls = 0;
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

describe('buildMcpPrompt 从零 / 修改两种场景', () => {
  it('从零生成：带计划资料步骤、天数、要求，不输出 HTML 或无工具调用', () => {
    const prompt = buildMcpPrompt({
      mode: 'create',
      planId: 'plan_new',
      planTitle: '云岭两日',
      endpoint: 'https://tripatlas.example.test/api/mcp',
      days: 2,
      requirement: '多安排自然风光',
    });
    expect(prompt).toContain('从零生成');
    expect(prompt).toContain('plan_new');
    expect(prompt).toContain('has_active_trip');
    expect(prompt).toContain('共 2 天');
    expect(prompt).toContain('base_version_id');
    expect(prompt).toContain('version_id');
    expect(prompt).not.toContain('base_version_no');
    expect(prompt).toContain('多安排自然风光');
    expect(prompt).toContain('必须调用上述 TripAtlas MCP 工具');
    expect(prompt).toContain('review_path');
    expect(prompt).not.toContain('请只输出一个 JSON');
  });

  it('修改行程：未填要求时提醒补充，填了则原样带上', () => {
    const empty = buildMcpPrompt({
      planId: 'plan_1',
      planTitle: '旧行程',
      endpoint: 'https://tripatlas.example.test/api/mcp',
    });
    expect(empty).toContain('未填写，请先提醒我补充修改要求');
    const filled = buildMcpPrompt({
      planId: 'plan_1',
      planTitle: '旧行程',
      endpoint: 'https://tripatlas.example.test/api/mcp',
      requirement: '太赶了：第一天下午轻松一点',
    });
    expect(filled).toContain('太赶了：第一天下午轻松一点');
    expect(filled).toContain('get_trip');
    expect(filled).toContain('create_draft');
  });
});

describe('生成行程页 · 交给外部 AI', () => {
  it('MCP 已开启：默认 MCP 直接生成，一键生成令牌并复制配置，再复制从零提示词', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByTestId('template-channels')).toBeTruthy());
    // 默认渠道取决于 MCP 接入状态（异步读取），需等待状态到位后再断言。
    await waitFor(() =>
      expect(screen.getByTestId('template-channel-mcp').getAttribute('aria-pressed')).toBe('true'),
    );
    expect(await screen.findByTestId('mcp-create-token')).toBeTruthy();
    expect((screen.getByTestId('template-mcp-copy-prompt') as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(screen.getByTestId('template-extra'), { target: { value: '多安排自然风光' } });
    const preview = screen.getByTestId('template-mcp-prompt-preview').textContent ?? '';
    expect(preview).toContain('从零生成');
    expect(preview).toContain('云岭两日');
    expect(preview).toContain('plan_new');
    expect(preview).toContain('共 2 天');
    expect(preview).toContain('多安排自然风光');
    expect(preview).not.toContain('tmcp_');

    fireEvent.click(screen.getByTestId('mcp-create-token'));
    await waitFor(() => expect(mocks.rotateCalls).toBe(1));
    expect(await screen.findByTestId('mcp-copy-config')).toBeTruthy();
    const configText = String(writeTextMock.mock.calls[0]![0]);
    expect(configText).toContain('Bearer tmcp_created_secret');
    expect((screen.getByTestId('template-mcp-copy-prompt') as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByTestId('template-mcp-copy-prompt'));
    await waitFor(() => expect(writeTextMock).toHaveBeenCalledTimes(2));
    const promptText = String(writeTextMock.mock.calls[1]![0]);
    expect(promptText).toContain('从零生成');
    expect(promptText).toContain('多安排自然风光');
    expect(promptText).not.toContain('tmcp_created_secret');
  });

  it('已连接 MCP 时可切回 HTML 模板包，提示词 / 模板 / 导回与切换提示都在', async () => {
    mocks.access = { ...mocks.rotated };
    renderPage();
    await waitFor(() => expect(screen.getByTestId('template-channels')).toBeTruthy());
    fireEvent.click(screen.getByTestId('template-channel-package'));
    expect(await screen.findByTestId('prompt-text')).toBeTruthy();
    expect(screen.getByTestId('prompt-text').textContent).toContain('单文件 HTML');
    expect(screen.getByTestId('template-mcp-hint')).toBeTruthy();
    expect(screen.getByTestId('download-template')).toBeTruthy();
    expect(screen.getByTestId('copy-all')).toBeTruthy();
    expect(screen.queryByTestId('copy-appendix')).toBeNull();
    expect(screen.queryByText(/契约附录/)).toBeNull();
    const importPanel = screen.getByTestId('template-import-panel');
    expect(importPanel.textContent).toContain('③ 导回行程');
    const usageSteps = screen.getByTestId('template-usage-steps');
    expect(usageSteps.textContent).toContain('打开任意可用的外部 AI 对话');
    expect(usageSteps.textContent).toContain('回到「③ 导回行程」导入');
    expect(usageSteps.textContent).not.toContain('Claude');
    expect(
      importPanel.compareDocumentPosition(usageSteps) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    fireEvent.click(screen.getByTestId('template-import-button'));
    expect(await screen.findByText('导入页占位')).toBeTruthy();
  });

  it('带 plan 参数进入时「交给外部 AI」预选该计划，导回入口指向它', async () => {
    renderPage('/templates?mode=template&plan=plan_other');
    await waitFor(() => expect(screen.getByTestId('template-channel-package')).toBeTruthy());
    fireEvent.click(screen.getByTestId('template-channel-package'));
    const importButton = await screen.findByTestId('template-import-button');
    expect(importButton.getAttribute('href')).toBe('/plans/plan_other/import');
    expect(screen.getByTestId('prompt-text').textContent).toContain('备选计划');
    fireEvent.click(importButton);
    expect(await screen.findByText('导入页占位')).toBeTruthy();
  });

  it('从外部 AI 的导入入口进入再返回：保留模式、渠道、计划与附加要求', async () => {
    function ImportProbe(): JSX.Element {
      const location = useLocation();
      const navigate = useNavigate();
      return (
        <button
          type="button"
          data-testid="import-probe-back"
          onClick={() => {
            const target = resolveBackTarget(location, '/plans');
            navigate(target.to, { state: target.state });
          }}
        >
          返回来源页
        </button>
      );
    }
    render(
      <MemoryRouter initialEntries={['/templates']}>
        <Routes>
          <Route path="/templates" element={<TemplatePage />} />
          <Route path="/plans/:planId/import" element={<ImportProbe />} />
        </Routes>
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByTestId('generate-mode-template'));
    await waitFor(() => expect(screen.getByTestId('template-channel-package')).toBeTruthy());
    fireEvent.click(screen.getByTestId('template-channel-package'));
    fireEvent.change(screen.getByTestId('template-extra'), { target: { value: '亲子节奏' } });
    await waitFor(() => expect(screen.getByTestId('template-import-button')).toBeTruthy());
    fireEvent.click(screen.getByTestId('template-import-button'));
    expect(await screen.findByTestId('import-probe-back')).toBeTruthy();

    fireEvent.click(screen.getByTestId('import-probe-back'));
    await waitFor(() => expect(screen.getByTestId('generate-mode-template').getAttribute('aria-selected')).toBe('true'));
    expect(screen.getByTestId('template-channel-package').getAttribute('aria-pressed')).toBe('true');
    expect((screen.getByTestId('template-extra') as HTMLInputElement).value).toBe('亲子节奏');
    expect(screen.getByTestId('template-import-button').getAttribute('href')).toBe('/plans/plan_new/import');
  });

  it('无写入权限时导回区只给说明不给按钮', async () => {
    mocks.canWrite = false;
    renderPage();
    await waitFor(() => expect(screen.getByTestId('template-channel-package')).toBeTruthy());
    fireEvent.click(screen.getByTestId('template-channel-package'));
    expect(await screen.findByTestId('template-import-no-permission')).toBeTruthy();
    expect(screen.queryByTestId('template-import-button')).toBeNull();
  });

  it('MCP 未开启：不展示渠道选择，保持模板包流程并说明原因', async () => {
    mocks.access = {
      enabled: false,
      endpoint: 'https://tripatlas.example.test/api/mcp',
      has_token: false,
      token: null,
      token_hint: null,
      created_at: null,
      last_used_at: null,
    };
    renderPage();
    expect(await screen.findByTestId('prompt-text')).toBeTruthy();
    expect(screen.queryByTestId('template-channels')).toBeNull();
    expect(screen.getByTestId('template-mcp-disabled-note').textContent).toContain('平台暂未开启 MCP 接入');
  });
});
