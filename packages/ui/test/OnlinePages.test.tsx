// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  InviteAcceptPage,
  OnlineApiError,
  OnlineServicesProvider,
  PlanFormPage,
  PlanListPage,
  type OnlineServices,
} from '../src/online/index.js';
import { createStubServices } from './support/serviceStubs.js';

afterEach(cleanup);

function makeServices(
  overrides: {
    plans?: Partial<OnlineServices['plans']>;
    members?: Partial<OnlineServices['members']>;
    admin?: Partial<OnlineServices['admin']>;
  } = {},
): OnlineServices {
  const fail = vi.fn(async (): Promise<never> => {
    throw new Error('not mocked');
  });
  const base = createStubServices(fail);
  return {
    ...base,
    plans: {
      ...base.plans,
      createPlan: vi.fn(async () => ({ id: 'plan-1' })),
      listPlans: vi.fn(async () => []),
      getPlan: vi.fn(async () => undefined),
      updatePlan: vi.fn(async () => undefined),
      deletePlan: vi.fn(async () => undefined),
      restorePlan: vi.fn(async () => undefined),
      ...overrides.plans,
    },
    members: {
      ...base.members,
      acceptInvitation: vi.fn(async () => ({
        id: 'mem-1',
        plan_id: 'plan-9',
        display_name: '同行成员',
        role: 'participant',
      })),
      ...overrides.members,
    },
    admin: {
      ...base.admin,
      ...overrides.admin,
    },
  };
}

describe('在线共享页面通过注入服务完成用例', () => {
  it('新建计划只输入名称即调用 plans.createPlan 并跳转资料页', async () => {
    const services = makeServices();
    render(
      <OnlineServicesProvider services={services}>
        <MemoryRouter initialEntries={['/plans/new']}>
          <Routes>
            <Route path="/plans/new" element={<PlanFormPage />} />
            <Route path="/plans/:planId/profile" element={<div>计划资料页</div>} />
          </Routes>
        </MemoryRouter>
      </OnlineServicesProvider>,
    );
    fireEvent.change(screen.getByTestId('wizard-title'), { target: { value: '  成都四日  ' } });
    fireEvent.click(screen.getByTestId('wizard-submit'));
    await waitFor(() => expect(screen.getByText('计划资料页')).toBeTruthy());
    expect(services.plans.createPlan).toHaveBeenCalledWith(
      expect.objectContaining({ title: '成都四日', travelers: 1, preferences: [], notes: '' }),
    );
  });

  it('新建计划提交期间忽略重复点击与回车，输入法组词回车不触发创建', async () => {
    let resolveCreate: ((plan: { id: string }) => void) | undefined;
    const createPlan = vi.fn(
      () =>
        new Promise<{ id: string }>((resolve) => {
          resolveCreate = resolve;
        }),
    );
    const services = makeServices({ plans: { createPlan } });
    render(
      <OnlineServicesProvider services={services}>
        <MemoryRouter initialEntries={['/plans/new']}>
          <Routes>
            <Route path="/plans/new" element={<PlanFormPage />} />
            <Route path="/plans/:planId/profile" element={<div>计划资料页</div>} />
          </Routes>
        </MemoryRouter>
      </OnlineServicesProvider>,
    );
    const input = screen.getByTestId('wizard-title');
    fireEvent.change(input, { target: { value: '苏州两日' } });

    // 输入法组词中的回车（isComposing）与兼容键码 229 都不应提交。
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    expect(createPlan).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('wizard-submit'));
    expect(createPlan).toHaveBeenCalledTimes(1);
    expect((screen.getByTestId('wizard-submit') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('wizard-submit').textContent).toContain('创建中');

    // 请求未返回时再次点击和回车都必须被同步锁挡住，不能重复创建计划。
    fireEvent.click(screen.getByTestId('wizard-submit'));
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 13 });
    expect(createPlan).toHaveBeenCalledTimes(1);

    resolveCreate?.({ id: 'plan-2' });
    await waitFor(() => expect(screen.getByText('计划资料页')).toBeTruthy());
    expect(createPlan).toHaveBeenCalledTimes(1);
  });

  it('接受邀请成功后展示计划入口；业务错误映射为友好提示', async () => {
    const ok = makeServices();
    render(
      <OnlineServicesProvider services={ok}>
        <MemoryRouter initialEntries={['/invite/tok_123']}>
          <Routes>
            <Route path="/invite/:token" element={<InviteAcceptPage />} />
          </Routes>
        </MemoryRouter>
      </OnlineServicesProvider>,
    );
    expect(ok.members.acceptInvitation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('invite-accept'));
    expect(await screen.findByTestId('invite-accepted')).toBeTruthy();
    expect(ok.members.acceptInvitation).toHaveBeenCalledWith('tok_123');
    expect(screen.getByTestId('invite-open-plan').getAttribute('href')).toBe('/plans/plan-9');

    cleanup();
    const expired = makeServices({
      members: {
        acceptInvitation: vi.fn(async () => {
          throw new OnlineApiError(410, '邀请已过期', 'LINK_EXPIRED');
        }),
      },
    });
    render(
      <OnlineServicesProvider services={expired}>
        <MemoryRouter initialEntries={['/invite/tok_old']}>
          <Routes>
            <Route path="/invite/:token" element={<InviteAcceptPage />} />
          </Routes>
        </MemoryRouter>
      </OnlineServicesProvider>,
    );
    fireEvent.click(screen.getByTestId('invite-accept'));
    const error = await screen.findByTestId('invite-error');
    expect(error.textContent).toContain('邀请链接已过期或已失效');
  });

  it('计划列表通过注入服务加载、删除后可撤销恢复', async () => {
    const plan = {
      id: 'p1',
      title: '成都四日',
      origin: '上海',
      destinations: ['成都'],
      date_from: '2026-05-01',
      date_to: '2026-05-04',
      travelers: 2,
      my_role: 'owner' as const,
      latest_version_no: 2,
      expense_total_cents: 12850,
      budget_estimate_yuan: 19350,
    };
    const services = makeServices({
      plans: { listPlans: vi.fn(async () => [plan]) },
    });
    render(
      <OnlineServicesProvider services={services}>
        <MemoryRouter initialEntries={['/plans']}>
          <Routes>
            <Route path="/plans" element={<PlanListPage />} />
            <Route path="/plans/new" element={<div>新建计划页</div>} />
          </Routes>
        </MemoryRouter>
      </OnlineServicesProvider>,
    );
    expect(await screen.findByTestId('plan-card-p1')).toBeTruthy();
    expect(screen.getByText('成都四日')).toBeTruthy();
    expect(services.plans.listPlans).toHaveBeenCalledWith('created_at');

    fireEvent.click(screen.getByTestId('plan-more'));
    fireEvent.click(await screen.findByTestId('plan-delete'));
    fireEvent.click(screen.getByTestId('plan-delete-confirm'));
    await waitFor(() => expect(services.plans.deletePlan).toHaveBeenCalledWith('p1'));
    fireEvent.click(await screen.findByText('撤销'));
    await waitFor(() => expect(services.plans.restorePlan).toHaveBeenCalledWith('p1'));
  });

  it('未注入在线服务时抛出明确错误', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() =>
      render(
        <MemoryRouter initialEntries={['/plans/new']}>
          <PlanFormPage />
        </MemoryRouter>,
      ),
    ).toThrow('在线页面缺少应用服务');
    spy.mockRestore();
  });
});
