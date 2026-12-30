// @vitest-environment jsdom
/**
 * 补充计划资料页：字段级保存与显式并发冲突。
 * - 只提交改动字段，并只携带改动寄存器的加载时令牌；
 * - 服务端 409 CONFLICT 时保留本地表单，由用户选择「使用最新资料」或「用我的修改覆盖」。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  OnlineAuthProvider,
  OnlineServicesProvider,
  PlanProfilePage,
  SessionProvider,
  createLocalAuthPort,
  type OnlinePlanDetail,
  type OnlinePlanSyncBaseline,
  type OnlineServices,
} from '../src/online/index.js';

const OWNER_MEMBER = {
  id: 'm-owner',
  user_id: 'local-owner',
  plan_id: 'plan-1',
  display_name: '我',
  role: 'owner',
  contact: { type: 'none' },
  joined_at: '2026-01-01T00:00:00Z',
  status: 'active',
} as never;
import { createStubServices } from './support/serviceStubs.js';

afterEach(cleanup);
vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

const basePlan: OnlinePlanDetail = {
  id: 'plan-1',
  title: '初始标题',
  origin: '杭州',
  destinations: ['婺源'],
  travelers: 2,
  preferences: [],
  accommodation_standard: '',
  member_roles: [],
  notes: '初始备注',
  sync_bound: true,
  revision: 3,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeServices(plan: OnlinePlanDetail, withTokens = true) {
  const fail = vi.fn(async (): Promise<never> => {
    throw new Error('not mocked');
  });
  const base = createStubServices(fail);
  const getPlan = vi.fn(async () => plan);
  const updatePlan = vi.fn(async () => undefined);
  const getPlanSyncBaseline = vi.fn(async (): Promise<OnlinePlanSyncBaseline | null> => ({
    revision: 3,
    tokens: { 'plan/title': 't1', 'plan/origin': 'o1', 'plan/notes': 'n1' },
  }));
  const services: OnlineServices = {
    ...base,
    plans: { ...base.plans, getPlan, updatePlan, ...(withTokens ? { getPlanSyncBaseline } : {}) },
    members: { ...base.members, listMembers: vi.fn(async () => [OWNER_MEMBER]) },
  };
  return { services, getPlan, updatePlan, getPlanSyncBaseline };
}

async function renderPage(services: OnlineServices) {
  const returnTo = '/plans/plan-1/team';
  const router = createMemoryRouter([
    { path: '/plans/:planId/profile', element: <PlanProfilePage /> },
    { path: '/plans/:planId/team', element: <h1>团队分区</h1> },
  ], {
    initialEntries: [returnTo, { pathname: '/plans/plan-1/profile', state: { returnTo } }],
  });
  render(
    <OnlineAuthProvider auth={createLocalAuthPort()}>
      <SessionProvider>
        <OnlineServicesProvider services={services}>
          <RouterProvider router={router} />
        </OnlineServicesProvider>
      </SessionProvider>
    </OnlineAuthProvider>,
  );
  await screen.findByTestId('profile-title');
  return router;
}

describe('PlanProfilePage · 字段级并发保护', () => {
  it('只提交改动字段与对应加载时令牌；保存后未编辑字段仍保留加载时令牌', async () => {
    const state = makeServices(basePlan);
    await renderPage(state.services);
    await waitFor(() => expect(state.getPlanSyncBaseline).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByTestId('profile-title'), { target: { value: '只改标题' } });
    state.getPlanSyncBaseline.mockResolvedValueOnce({
      revision: 4,
      tokens: { 'plan/title': 't2', 'plan/origin': 'o2', 'plan/notes': 'n2' },
    });
    fireEvent.click(screen.getByRole('button', { name: '仅保存' }));
    await screen.findByTestId('profile-saved-notice');
    expect(state.updatePlan).toHaveBeenCalledTimes(1);

    const [planId, payload, options] = state.updatePlan.mock.calls[0] as unknown as [
      string,
      Record<string, unknown>,
      { baseRevision?: string; baseTokens?: Record<string, string> },
    ];
    expect(planId).toBe('plan-1');
    expect(payload).toEqual({ title: '只改标题' });
    expect(options.baseRevision).toBe('3');
    expect(options.baseTokens).toEqual({ 'plan/title': 't1' });

    // 再改备注：使用新 revision，但备注令牌仍是打开页面时的 n1（而非刚刷新的 n2），远端改过备注时能被 409 拦住。
    fireEvent.change(screen.getByLabelText('备注 / 特别要求'), { target: { value: '只改备注' } });
    fireEvent.click(screen.getByRole('button', { name: '仅保存' }));
    await waitFor(() => expect(state.updatePlan).toHaveBeenCalledTimes(2));
    const [, payload2, options2] = state.updatePlan.mock.calls[1] as unknown as [
      string,
      Record<string, unknown>,
      { baseRevision?: string; baseTokens?: Record<string, string> },
    ];
    expect(payload2).toEqual({ notes: '只改备注' });
    expect(options2.baseRevision).toBe('4');
    expect(options2.baseTokens).toEqual({ 'plan/notes': 'n1' });
  });

  it('409 冲突后保留本地表单，选择「用我的修改覆盖」才以最新基线与最新令牌重发', async () => {
    const state = makeServices(basePlan);
    await renderPage(state.services);
    await waitFor(() => expect(state.getPlanSyncBaseline).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByTestId('profile-title'), { target: { value: '本地标题' } });
    state.updatePlan.mockRejectedValueOnce(
      Object.assign(new Error('基线令牌已过期，请刷新后重试'), {
        code: 'CONFLICT',
        status: 409,
        details: { reason: 'baseline_token_mismatch', register: 'plan/title' },
      }),
    );
    state.getPlan.mockResolvedValueOnce({ ...basePlan, title: '远端标题', revision: 5 });
    state.getPlanSyncBaseline.mockResolvedValueOnce({
      revision: 5,
      tokens: { 'plan/title': 't-remote', 'plan/origin': 'o-remote', 'plan/notes': 'n-remote' },
    });
    fireEvent.click(screen.getByRole('button', { name: '仅保存' }));

    expect(await screen.findByTestId('profile-conflict')).toBeTruthy();
    expect((screen.getByTestId('profile-title') as HTMLInputElement).value).toBe('本地标题');
    expect(state.updatePlan).toHaveBeenCalledTimes(1);

    state.updatePlan.mockResolvedValueOnce(undefined);
    state.getPlanSyncBaseline.mockResolvedValueOnce({
      revision: 6,
      tokens: { 'plan/title': 't-new', 'plan/origin': 'o-remote', 'plan/notes': 'n-remote' },
    });
    fireEvent.click(screen.getByTestId('profile-keep-local'));
    await waitFor(() => expect(state.updatePlan).toHaveBeenCalledTimes(2));

    const [, payload2, options2] = state.updatePlan.mock.calls[1] as unknown as [
      string,
      Record<string, unknown>,
      { baseRevision?: string; baseTokens?: Record<string, string> },
    ];
    expect(payload2).toEqual({ title: '本地标题' });
    expect(options2.baseRevision).toBe('5');
    expect(options2.baseTokens).toEqual({ 'plan/title': 't-remote' });
    await waitFor(() => expect(screen.queryByTestId('profile-conflict')).toBeNull());
  });
});

describe.each([
  { label: '有令牌', withTokens: true },
  { label: '无令牌', withTokens: false },
])('PlanProfilePage · 延迟保存（$label）', ({ withTokens }) => {
  it('仅保存期间禁用全部编辑入口，完成后留在资料页并恢复编辑', async () => {
    const state = makeServices({ ...basePlan, sync_bound: withTokens }, withTokens);
    const update = deferred<undefined>();
    state.updatePlan.mockReturnValueOnce(update.promise);
    const refresh = deferred<OnlinePlanSyncBaseline>();
    const latest = deferred<OnlinePlanDetail>();
    const router = await renderPage(state.services);
    if (withTokens) state.getPlanSyncBaseline.mockReturnValueOnce(refresh.promise);
    else state.getPlan.mockReturnValueOnce(latest.promise);

    const title = screen.getByTestId<HTMLInputElement>('profile-title');
    const fields = [
      title,
      ...['origin', 'destinations', 'travelers', 'budget-min', 'budget-max', 'date-from', 'date-to']
        .map((id) => screen.getByTestId<HTMLInputElement>(`profile-${id}`)),
      screen.getByRole<HTMLTextAreaElement>('textbox', { name: '备注 / 特别要求' }),
      ...screen.getAllByRole<HTMLButtonElement>('button', { name: /选择日期/ }),
    ];
    const accommodation = screen.getByRole('combobox', { name: '住宿标准' });
    const tag = screen.getByRole('button', { name: '自然' });
    fireEvent.change(title, { target: { value: '标题 A' } });
    fireEvent.click(screen.getByRole('button', { name: '仅保存' }));

    expect(fields.every((field) => field.disabled)).toBe(true);
    expect(accommodation.getAttribute('aria-disabled')).toBe('true');
    expect(tag.getAttribute('aria-disabled')).toBe('true');
    fireEvent.change(title, { target: { value: '标题 B' } });
    fireEvent.click(tag);
    expect(title.value).toBe('标题 A');
    expect(tag.getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByTestId('profile-saved-notice')).toBeNull();

    await act(async () => { await router.navigate(-1); });
    expect(router.state.location.pathname).toBe('/plans/plan-1/profile');
    expect(screen.queryByRole('dialog', { name: '资料尚未保存' })).toBeNull();
    if (!withTokens) {
      expect(state.updatePlan).not.toHaveBeenCalled();
      latest.resolve({ ...basePlan, origin: '上海' });
    }
    await waitFor(() => expect(state.updatePlan).toHaveBeenCalledOnce());
    expect(state.updatePlan.mock.calls[0]).toEqual(withTokens
      ? ['plan-1', { title: '标题 A' }, { baseRevision: '3', baseTokens: { 'plan/title': 't1' } }]
      : ['plan-1', { title: '标题 A' }]);

    await act(async () => { update.resolve(undefined); });
    if (withTokens) {
      expect(title.disabled).toBe(true);
      expect(screen.queryByTestId('profile-saved-notice')).toBeNull();
      refresh.resolve({ revision: 4, tokens: { 'plan/title': 't2' } });
    }
    expect(await screen.findByTestId('profile-saved-notice')).toBeTruthy();
    expect(router.state.location.pathname).toBe('/plans/plan-1/profile');
    expect(fields.every((field) => !field.disabled)).toBe(true);
    expect(accommodation.getAttribute('aria-disabled')).not.toBe('true');
    expect(tag.getAttribute('aria-disabled')).not.toBe('true');
    if (!withTokens) expect(screen.getByTestId<HTMLInputElement>('profile-origin').value).toBe('上海');
    fireEvent.change(title, { target: { value: '标题 B' } });
    expect(title.value).toBe('标题 B');
    expect(screen.queryByTestId('profile-saved-notice')).toBeNull();
  });

  it('保存并离开失败时保留编辑内容并解锁，重试成功后才返回原分区', async () => {
    const state = makeServices({ ...basePlan, sync_bound: withTokens }, withTokens);
    const first = deferred<undefined>();
    const retry = deferred<undefined>();
    state.updatePlan.mockReturnValueOnce(first.promise).mockReturnValueOnce(retry.promise);
    await renderPage(state.services);

    const title = screen.getByTestId<HTMLInputElement>('profile-title');
    const back = screen.getByRole<HTMLButtonElement>('button', { name: '返回团队' });
    fireEvent.change(title, { target: { value: '标题 A' } });
    fireEvent.click(back);
    fireEvent.click(await screen.findByRole('button', { name: '保存并离开' }));
    await waitFor(() => expect(state.updatePlan).toHaveBeenCalledOnce());
    expect(title.disabled).toBe(true);
    expect(back.disabled).toBe(true);
    expect(screen.queryByRole('heading', { name: '团队分区' })).toBeNull();

    first.reject(new Error('网络暂不可用'));
    expect((await screen.findByTestId('profile-error')).textContent).toBe('网络暂不可用');
    expect(title.value).toBe('标题 A');
    expect(title.disabled).toBe(false);
    expect(screen.queryByTestId('profile-saved-notice')).toBeNull();
    fireEvent.change(title, { target: { value: '标题 B' } });
    fireEvent.click(back);
    fireEvent.click(await screen.findByRole('button', { name: '保存并离开' }));
    await waitFor(() => expect(state.updatePlan).toHaveBeenCalledTimes(2));
    expect(state.updatePlan.mock.calls[1]).toEqual(withTokens
      ? ['plan-1', { title: '标题 B' }, { baseRevision: '3', baseTokens: { 'plan/title': 't1' } }]
      : ['plan-1', { title: '标题 B' }]);
    expect(screen.queryByRole('heading', { name: '团队分区' })).toBeNull();
    retry.resolve(undefined);
    expect(await screen.findByRole('heading', { name: '团队分区' })).toBeTruthy();
    expect(screen.queryByTestId('profile-title')).toBeNull();
  });
});
