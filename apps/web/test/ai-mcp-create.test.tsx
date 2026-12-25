import { withTestServices } from './support/webHarness';
/**
 * 从零生成的外部 AI 接入：
 * - 生成行程页「交给外部 AI」通过 MCP 直接生成待审草稿；
 * - MCP 从零提示词包含计划资料步骤、天数与用户要求，且不含令牌；
 * - 未开启 MCP 时说明原因与开启方式。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { buildMcpPrompt } from '@tripatlas/ui/online';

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
    ready: true,
    forbidden: false,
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

function ImportProbe(): JSX.Element {
  const location = useLocation();
  return (
    <div data-testid="import-route" data-state={JSON.stringify(location.state)}>
      导入页占位
    </div>
  );
}

function renderPage(entry = '/templates?mode=template'): void {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/templates" element={<TemplatePage />} />
        <Route path="/plans" element={<div>计划列表占位</div>} />
        <Route path="/plans/:planId/import" element={<ImportProbe />} />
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
    // 工具参数与作者态一致：create_draft 传 trip（完整行程 JSON），不再提 TripData / skeleton / payload
    expect(prompt).toContain('"v": 1');
    expect(prompt).toContain('trip');
    expect(prompt).not.toContain('TripData');
    expect(prompt).not.toContain('skeleton');
    expect(prompt).not.toContain('payload');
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
    expect(filled).toContain('"v": 1');
    expect(filled).not.toContain('TripData');
    expect(filled).not.toContain('payload');
  });
});

describe('生成行程页 · 交给外部 AI', () => {
  it('MCP 已开启：展示连接与从零提示词，一键生成令牌后可复制提示词', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByTestId('template-mcp-panel')).toBeTruthy());
    expect(screen.getByTestId('template-channels')).toBeTruthy();
    expect(screen.queryByTestId('template-prompt-card')).toBeNull();
    expect(screen.queryByTestId('template-channel-package')).toBeNull();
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

    // MCP 开启时只展示当前所选通道；可切换到手动复制提示词。
    const channels = screen.getByTestId('template-channels');
    const steps = screen.getByTestId('template-steps');
    expect(channels.compareDocumentPosition(steps) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(screen.getByTestId('template-channel-prompt'));
    expect(await screen.findByTestId('template-prompt-card')).toBeTruthy();
    expect(screen.queryByTestId('template-mcp-panel')).toBeNull();
    expect(screen.getByTestId('template-prompt-steps').textContent).not.toContain('无需 MCP');
    fireEvent.click(screen.getByTestId('template-channel-mcp'));
    expect(await screen.findByTestId('template-mcp-panel')).toBeTruthy();
    expect(screen.queryByTestId('template-prompt-card')).toBeNull();
  });

  it('带 plan 参数进入时预选该计划，提示词对应该计划', async () => {
    mocks.access = { ...mocks.rotated };
    renderPage('/templates?mode=template&plan=plan_other');
    await waitFor(() => expect(screen.getByTestId('template-plan-select')).toBeTruthy());
    await waitFor(() => {
      const preview = screen.getByTestId('template-mcp-prompt-preview').textContent ?? '';
      expect(preview).toContain('备选计划');
      expect(preview).toContain('plan_other');
      expect(preview).toContain('共 3 天');
    });
  });

  it('从平台内切到交给外部 AI：保留计划与附加要求', async () => {
    mocks.access = { ...mocks.rotated };
    renderPage('/templates?plan=plan_other&extra=亲子节奏');
    fireEvent.click(await screen.findByTestId('generate-mode-template'));
    await waitFor(() => expect(screen.getByTestId('template-mcp-panel')).toBeTruthy());
    expect((screen.getByTestId('template-extra') as HTMLInputElement).value).toBe('亲子节奏');
    expect(screen.getByTestId('template-mcp-prompt-preview').textContent).toContain('亲子节奏');
    expect(screen.getByTestId('template-mcp-prompt-preview').textContent).toContain('备选计划');
  });

  it('MCP 未开启：不展示连接与提示词，说明原因与开启方式', async () => {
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
    expect(await screen.findByTestId('template-mcp-disabled-note')).toBeTruthy();
    expect(screen.getByTestId('template-mcp-disabled-note').textContent).toContain('平台暂未开启外部 AI 接入（MCP）');
    expect(screen.queryByTestId('template-mcp-panel')).toBeNull();
    expect(screen.queryByText(/HTML 模板/)).toBeNull();
  });

  it('MCP 未开启：仍可复制完整生成提示词，并去导入页粘贴 JSON 预览', async () => {
    mocks.access = {
      enabled: false,
      endpoint: 'https://tripatlas.example.test/api/mcp',
      has_token: false,
      token: null,
      token_hint: null,
      created_at: null,
      last_used_at: null,
    };
    renderPage('/templates?mode=template&plan=plan_new&extra=亲子节奏');
    const card = await screen.findByTestId('template-prompt-card');
    expect(card.textContent).toContain('复制生成提示词');
    await waitFor(() =>
      expect((screen.getByTestId('template-prompt-text') as HTMLTextAreaElement).value).toContain('"v": 1'),
    );
    const prompt = (screen.getByTestId('template-prompt-text') as HTMLTextAreaElement).value;
    expect(prompt).toContain('云岭两日');
    expect(prompt).toContain('亲子节奏');
    expect(prompt).not.toContain('HTML');

    fireEvent.change(screen.getByTestId('template-extra'), { target: { value: '多安排自然风光' } });
    await waitFor(() =>
      expect((screen.getByTestId('template-prompt-text') as HTMLTextAreaElement).value).toContain('多安排自然风光'),
    );
    fireEvent.click(screen.getByTestId('template-prompt-copy'));
    await waitFor(() => expect(writeTextMock).toHaveBeenCalledTimes(1));
    expect(String(writeTextMock.mock.calls[0]![0])).toContain('多安排自然风光');
    await waitFor(() =>
      expect(screen.getByTestId('template-prompt-copy').textContent).toContain('已复制'),
    );
    const importLink = screen.getByTestId('template-prompt-import');
    expect(importLink.getAttribute('href')).toBe('/plans/plan_new/import');
    expect(screen.getByTestId('template-steps-step-1').textContent).toContain('复制生成提示词');
    const scope = screen.getByTestId('template-prompt-scope');
    expect(scope.textContent).toContain('共 2 天');
    expect(scope.textContent).toContain('1 个目的地：云岭');
    expect(scope.textContent).toContain('2 人');
    expect(scope.textContent).toContain('预算约束');

    fireEvent.change(screen.getByTestId('template-extra'), { target: { value: '改成安静古镇路线' } });
    await waitFor(() =>
      expect((screen.getByTestId('template-prompt-text') as HTMLTextAreaElement).value).toContain('改成安静古镇路线'),
    );
    expect(await screen.findByTestId('template-prompt-dirty')).toBeTruthy();

    fireEvent.click(screen.getByTestId('template-prompt-import'));
    const importRoute = await screen.findByTestId('import-route');
    expect(String(importRoute.getAttribute('data-state'))).toContain('/templates?mode=template');
  });
});
