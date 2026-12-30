/**
 * 平台内 AI 的 Web 流程（真实 fetch = fakeServer，不 mock 在线 HTTP 适配器）：
 * 个人管理配置 / 测试 / 清除 → 管理员配置 → 平台内生成 → 草稿评审 → 采纳首版。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { App } from '../src/App';
import { router } from '../src/App';
import { persistSession } from './support/data/session';
import { fakeServer, type FakePlan, type FakeMember } from './support/fakeServer';

function loginAt(email: string, superAdmin = false): { userId: string; token: string } {
  const { token, user } = fakeServer.loginAs(email);
  if (superAdmin) user.platform_role = 'super_admin';
  persistSession({ token, user });
  return { userId: user.id, token };
}

/** 等应用落到计划列表后，用真实 router 切到目标页（路由是模块级单例）。 */
async function openAppAt(path: string): Promise<void> {
  render(<App />);
  await waitFor(() => expect(screen.getByText('我的旅行计划')).toBeTruthy(), { timeout: 10000 });
  await router.navigate(path);
}

function seedPlan(userId: string): { plan: FakePlan; member: FakeMember } {
  const plan: FakePlan = {
    id: 'plan_ai',
    owner_user_id: userId,
    name: '云岭两日',
    origin: '杭州',
    destinations: ['云岭'],
    headcount: 2,
    start_date: '2031-05-01',
    end_date: '2031-05-02',
    preferences: { tags: ['慢节奏'] },
    revision: 1,
    status: 'active',
    created_at: '2031-01-01T00:00:00.000Z',
    updated_at: '2031-01-01T00:00:00.000Z',
  };
  const member: FakeMember = {
    id: 'mem_ai',
    plan_id: plan.id,
    user_id: userId,
    display_name: '拥有者',
    role: 'owner',
    contact: 'none',
    joined_at: '2031-01-01T00:00:00.000Z',
    status: 'active',
    seq: 1,
  };
  fakeServer.seed({ plans: [plan], members: [member] });
  return { plan, member };
}

describe('平台内 AI · Web 流程', () => {
  beforeEach(async () => {
    fakeServer.install();
    fakeServer.reset();
    localStorage.clear();
    sessionStorage.clear();
    await router.navigate('/plans');
  });

  afterEach(() => {
    fakeServer.uninstall();
  });

  it('个人管理：保存 Key（不回显）、测试连通、清除配置', { timeout: 30000 }, async () => {
    const { userId } = loginAt('me@example.com');
    await openAppAt('/account');

    await waitFor(() => expect(screen.getByTestId('account-page')).toBeTruthy(), { timeout: 8000 });
    await waitFor(() => expect(screen.getByTestId('my-ai-base-url')).toBeTruthy(), { timeout: 8000 });
    expect(screen.getByTestId('current-user').getAttribute('href')).toBe('/account');
    expect(screen.getByTestId('my-ai-status').textContent).toContain('尚未配置 AI 服务');

    fireEvent.change(screen.getByTestId('my-ai-base-url'), { target: { value: 'https://api.example.com/v1' } });
    fireEvent.change(screen.getByTestId('my-ai-model'), { target: { value: 'my-model' } });
    fireEvent.change(screen.getByTestId('my-ai-api-key'), { target: { value: 'sk-my-secret-12345678' } });
    fireEvent.click(screen.getByTestId('my-ai-enabled'));
    fireEvent.click(screen.getByTestId('my-ai-save'));

    await waitFor(() => expect(screen.getByTestId('my-ai-notice').textContent).toContain('已保存'), { timeout: 8000 });
    const personal = fakeServer.state.userAiConfigs.get(userId)?.[0];
    expect(personal?.api_key).toBe('sk-my-secret-12345678');
    expect(personal?.base_url).toBe('https://api.example.com/v1');
    expect(personal?.enabled).toBe(true);
    // 明文不回显：Key 输入框被清空、页面正文不含完整 Key。
    expect((screen.getByTestId('my-ai-api-key') as HTMLInputElement).value).toBe('');
    expect(document.body.textContent ?? '').not.toContain('sk-my-secret-12345678');
    expect(screen.getByTestId('my-ai-status').textContent).toContain('已启用');
    expect(screen.getByTestId('my-ai-status').textContent).toContain('••••5678');

    // 留空 Key 测试：使用已保存 Key。
    fireEvent.click(screen.getByTestId('my-ai-test'));
    await waitFor(() => expect(screen.getByTestId('my-ai-test-result').textContent).toContain('连接成功'), {
      timeout: 8000,
    });
    const testCall = fakeServer.requests.filter((req) => req.path === '/api/me/ai-config/test').at(-1);
    expect(testCall?.body).not.toHaveProperty('api_key');
    expect(testCall?.body).toHaveProperty('config_id');
    expect(fakeServer.state.userAiConfigs.get(userId)?.[0]?.last_test_ok).toBe(true);

    // 用未保存的坏 Key 测试：不覆盖已保存 Key。
    fireEvent.change(screen.getByTestId('my-ai-api-key'), { target: { value: 'bad-key-000000' } });
    fireEvent.click(screen.getByTestId('my-ai-test'));
    await waitFor(() => expect(screen.getByTestId('my-ai-test-result').textContent).toContain('鉴权失败'), {
      timeout: 8000,
    });
    expect(fakeServer.state.userAiConfigs.get(userId)?.[0]?.api_key).toBe('sk-my-secret-12345678');

    fireEvent.click(screen.getByTestId('my-ai-remove'));
    await waitFor(() => expect(screen.getByTestId('my-ai-remove-confirm')).toBeTruthy());
    fireEvent.click(screen.getByTestId('my-ai-remove-confirm'));
    await waitFor(() => expect(screen.getByTestId('my-ai-status').textContent).toContain('尚未配置 AI 服务'), {
      timeout: 8000,
    });
    expect(fakeServer.state.userAiConfigs.get(userId) ?? []).toHaveLength(0);

    // 删除走多配置端点（没有假成功）。
    expect(
      fakeServer.requests.some((req) => req.method === 'DELETE' && req.path.startsWith('/api/me/ai-configs/')),
    ).toBe(true);
  });

  it('管理员：平台管理里配置全局 AI、连通测试，Key 不回显', { timeout: 30000 }, async () => {
    loginAt('admin@example.com', true);
    await openAppAt('/admin');

    await waitFor(() => expect(screen.getByRole('heading', { name: '平台管理' })).toBeTruthy(), { timeout: 8000 });
    fireEvent.click(screen.getByRole('tab', { name: 'AI 配置' }));
    await waitFor(() => expect(screen.getByTestId('admin-ai-settings')).toBeTruthy(), { timeout: 8000 });
    expect(screen.getByTestId('admin-ai-status').textContent).toContain('尚未配置 AI 服务');

    fireEvent.change(screen.getByTestId('admin-ai-base-url'), { target: { value: 'https://api.example.com/v1' } });
    fireEvent.change(screen.getByTestId('admin-ai-model'), { target: { value: 'platform-model' } });
    fireEvent.change(screen.getByTestId('admin-ai-api-key'), { target: { value: 'sk-platform-secret-9876' } });
    fireEvent.change(screen.getByTestId('admin-ai-daily-limit'), { target: { value: '2' } });
    fireEvent.click(screen.getByTestId('admin-ai-save-quota'));
    await waitFor(() => expect(fakeServer.state.platformAiSettings.daily_limit).toBe(2), {
      timeout: 8000,
    });
    fireEvent.click(screen.getByTestId('admin-ai-enabled'));
    fireEvent.click(screen.getByTestId('admin-ai-save'));

    await waitFor(() => expect(screen.getByTestId('admin-ai-notice').textContent).toContain('启用'), {
      timeout: 8000,
    });
    const saved = fakeServer.state.platformAiProfiles[0];
    expect(saved?.enabled).toBe(true);
    expect(fakeServer.state.platformAiSettings.daily_limit).toBe(2);
    expect(saved?.api_key).toBe('sk-platform-secret-9876');
    expect((screen.getByTestId('admin-ai-api-key') as HTMLInputElement).value).toBe('');
    expect(document.body.textContent ?? '').not.toContain('sk-platform-secret-9876');
    expect(screen.getByTestId('admin-ai-status').textContent).toContain('已启用');
    // 与个人管理一致：状态行只展示已保存 Key 的末四位提示，不回显明文。
    expect(screen.getByTestId('admin-ai-status').textContent).toContain('Key ••••9876');

    fireEvent.click(screen.getByTestId('admin-ai-test'));
    await waitFor(() => expect(screen.getByTestId('admin-ai-test-result').textContent).toContain('连接成功'), {
      timeout: 8000,
    });
    const testCall = fakeServer.requests.filter((req) => req.path === '/api/admin/ai-config/test').at(-1);
    expect(testCall?.body).not.toHaveProperty('api_key');
    expect(testCall?.body).toHaveProperty('config_id');
  });

  it('主动提交失败时滚到错误；移开操作区后再次失败不拉回视口', { timeout: 30000 }, async () => {
    const { userId } = loginAt('owner@example.com');
    seedPlan(userId);
    fakeServer.state.userAiConfigs.set(userId, [{
      id: 'personal', name: '个人配置', enabled: true, protocol: 'openai_chat',
      base_url: 'https://api.example.com/v1', model: 'my-model', api_key: 'fixture',
    }]);
    await openAppAt('/templates?planId=plan_ai');
    const submit = await screen.findByTestId('platform-ai-submit', {}, { timeout: 10000 });
    const previous = HTMLElement.prototype.scrollIntoView;
    const scroll = vi.fn();
    HTMLElement.prototype.scrollIntoView = scroll;
    try {
      for (const top of [300, 1200]) {
        submit.getBoundingClientRect = () => new DOMRect(20, top, 80, 44);
        fakeServer.failNext(
          ({ method, path }) => method === 'POST' && path === '/api/plans/plan_ai/ai-generations',
          { status: 500, code: 'INTERNAL_ERROR', message: `生成服务不可用 ${top}` },
        );
        scroll.mockClear();
        fireEvent.click(submit);
        const error = await screen.findByText(`生成服务不可用 ${top}`);
        expect(error.getAttribute('role')).toBe('alert');
        expect(document.activeElement).not.toBe(error);
        expect(scroll.mock.contexts.includes(error)).toBe(top === 300);
      }
    } finally {
      HTMLElement.prototype.scrollIntoView = previous;
    }
  });

  it('平台内生成：个人来源 → 轮询 → 待应用草稿（首版）→ 进入草稿工作台', { timeout: 40000 }, async () => {
    const { userId } = loginAt('owner@example.com');
    const { plan } = seedPlan(userId);
    fakeServer.state.userAiConfigs.set(userId, [{
      id: 'aiconf_u_1',
      name: '默认配置',
      enabled: true,
      protocol: 'openai_chat',
      base_url: 'https://api.example.com/v1',
      model: 'my-model',
      api_key: 'sk-my-secret-12345678',
    }]);
    await openAppAt('/plans/plan_ai/itinerary');

    // 空行程通过「生成行程」入口进入，带上当前计划。
    await waitFor(() => expect(screen.getByTestId('empty-generate-button')).toBeTruthy(), { timeout: 10000 });
    fireEvent.click(screen.getByTestId('empty-generate-button'));

    await waitFor(() => expect(screen.getByTestId('platform-ai-panel')).toBeTruthy(), { timeout: 10000 });
    await waitFor(
      () => expect(screen.getByTestId('platform-ai-plan-summary').textContent).toContain('2031-05-01'),
      { timeout: 10000 },
    );
    // 默认个人来源；两个来源的说明里不出现“平台已开放”误导。
    await waitFor(
      () => expect((screen.getByTestId('platform-ai-source-personal') as HTMLInputElement).checked).toBe(true),
      { timeout: 10000 },
    );
    expect(screen.getByTestId('platform-ai-source-note').textContent).toContain('我的 AI 配置');
    expect(screen.getByTestId('platform-ai-source-note').textContent).toContain('my-model');

    fireEvent.change(screen.getByTestId('platform-ai-extra'), { target: { value: '节奏慢一点' } });
    fireEvent.click(screen.getByTestId('platform-ai-submit'));

    await waitFor(() => expect(screen.getByTestId('platform-ai-job')).toBeTruthy(), { timeout: 8000 });
    const submitReq = fakeServer.requests.find((req) => req.method === 'POST' && req.path === '/api/plans/plan_ai/ai-generations');
    const submitBody = submitReq?.body as Record<string, unknown> | undefined;
    expect(submitBody).toMatchObject({ source: 'personal', extra_requirements: '节奏慢一点' });
    expect(String(submitBody?.['client_mutation_id'] ?? '')).not.toBe('');

    // 生成成功 → 自动进入草稿工作台，默认展示可直接编辑的行程。
    await waitFor(() => expect(screen.getByTestId('draft-workspace')).toBeTruthy(), { timeout: 10000 });
    expect(screen.getByTestId('draft-mode-itinerary').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('draft-itinerary-pane')).toBeTruthy();
    expect(screen.getByTestId('draft-workspace-status').textContent).toBe('待应用');
    // 草稿可见范围由同步状态异步解析（初始为本机，账号生效后变为「仅自己可见」）。
    // 背景草稿分区保活后也会渲染同名提示，这里限定在当前草稿工作台内。
    const draftPane = within(screen.getByTestId('draft-workspace'));
    await waitFor(() =>
      expect(draftPane.getByTestId('draft-privacy-hint').textContent).toContain('仅自己可见'),
    );
    const actions = await waitFor(() => {
      const dock = screen.getByTestId('draft-workspace-actions');
      expect(dock.querySelector('[data-testid="draft-apply-open"]')).not.toBeNull();
      return dock;
    }, { timeout: 10000 });
    expect(actions.querySelector('[data-testid="draft-ai-rework"]')).not.toBeNull();
    expect(actions.querySelector('[data-testid="draft-discard"]')).not.toBeNull();
    // 应用前真源没有版本。
    expect(fakeServer.state.versions).toHaveLength(0);
    expect(fakeServer.state.drafts).toHaveLength(1);
    expect(fakeServer.state.drafts[0]?.base_version_id).toBeNull();
    expect(fakeServer.state.drafts[0]?.base_version_no).toBe(0);
    expect(plan.id).toBe('plan_ai');
  });

  it('另一页面已发起的生成任务会自动显示为生成中，并跟随完成后进入草稿工作台', { timeout: 45000 }, async () => {
    const { userId, token } = loginAt('owner@example.com');
    seedPlan(userId);
    fakeServer.state.userAiConfigs.set(userId, [{
      id: 'aiconf_u_1',
      name: '默认配置',
      enabled: true,
      protocol: 'openai_chat',
      base_url: 'https://api.example.com/v1',
      model: 'my-model',
      api_key: 'sk-my-secret-12345678',
    }]);
    fakeServer.setAiJobDelay(4000);
    const created = await fetch('/api/plans/plan_ai/ai-generations', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ source: 'personal', client_mutation_id: 'mut_other_page', extra_requirements: '' }),
    });
    expect(created.status).toBe(202);
    const createdBody = (await created.json()) as { job?: { status: string }; status?: string };
    expect(createdBody.status).toBe('queued');

    await openAppAt('/templates?mode=platform&plan=plan_ai');
    await waitFor(() => expect(screen.getByTestId('platform-ai-panel')).toBeTruthy(), { timeout: 10000 });
    // 未在本页点击生成，也应自动发现同一账号在该计划上已进行中的任务。
    await waitFor(() => expect(screen.getByTestId('platform-ai-job')).toBeTruthy(), { timeout: 8000 });
    expect(screen.getByTestId('platform-ai-job').textContent).toContain('正在生成行程');
    const submitCalls = fakeServer.requests.filter(
      (req) => req.method === 'POST' && req.path === '/api/plans/plan_ai/ai-generations',
    );
    expect(submitCalls).toHaveLength(1);
    expect(
      fakeServer.requests.some(
        (req) => req.method === 'GET' && req.path === '/api/plans/plan_ai/ai-generations/active',
      ),
    ).toBe(true);

    await waitFor(() => expect(screen.getByTestId('draft-workspace')).toBeTruthy(), { timeout: 15000 });
    expect(screen.getByTestId('draft-mode-itinerary').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('draft-itinerary-pane')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('draft-workspace-status').textContent).toBe('待应用'));
    expect(fakeServer.state.aiJobs[0]?.status).toBe('succeeded');
  });

  it('个人与平台来源都不可用时，生成页给出配置引导且不能提交', { timeout: 40000 }, async () => {
    const { userId } = loginAt('platform-user@example.com');
    seedPlan(userId);
    await openAppAt('/templates?mode=platform&plan=plan_ai');

    await waitFor(() => expect(screen.getByTestId('platform-ai-panel')).toBeTruthy(), { timeout: 10000 });
    await waitFor(() => expect(screen.getByTestId('platform-ai-no-source')).toBeTruthy(), { timeout: 10000 });
    expect(screen.getByTestId('platform-ai-submit').hasAttribute('disabled')).toBe(true);
  });
});
