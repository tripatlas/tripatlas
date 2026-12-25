// @vitest-environment jsdom
/**
 * 补充计划资料页：字段级保存与显式并发冲突。
 * - 只提交改动字段，并只携带改动寄存器的加载时令牌；
 * - 服务端 409 CONFLICT 时保留本地表单，由用户选择「使用最新资料」或「用我的修改覆盖」。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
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

function makeServices(plan: OnlinePlanDetail) {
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
    plans: { ...base.plans, getPlan, updatePlan, getPlanSyncBaseline },
    members: { ...base.members, listMembers: vi.fn(async () => [OWNER_MEMBER]) },
  };
  return { services, getPlan, updatePlan, getPlanSyncBaseline };
}

async function renderPage(services: OnlineServices): Promise<void> {
  render(
    <OnlineAuthProvider auth={createLocalAuthPort()}>
      <SessionProvider>
        <OnlineServicesProvider services={services}>
          <MemoryRouter initialEntries={['/plans/plan-1/profile']}>
            <Routes>
              <Route path="/plans/:planId/profile" element={<PlanProfilePage />} />
            </Routes>
          </MemoryRouter>
        </OnlineServicesProvider>
      </SessionProvider>
    </OnlineAuthProvider>,
  );
  await screen.findByTestId('profile-title');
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
    await waitFor(() => expect(state.updatePlan).toHaveBeenCalledTimes(1));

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
