// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  InviteAcceptPage,
  OnlineApiError,
  OnlineServicesProvider,
  PlanFormPage,
  type OnlineServices,
} from '../src/online/index.js';

afterEach(cleanup);

function makeServices(overrides: Partial<OnlineServices['plans'] & OnlineServices['members']> = {}): OnlineServices {
  return {
    plans: {
      createPlan: vi.fn(async () => ({ id: 'plan-1' })),
    },
    members: {
      acceptInvitation: vi.fn(async () => ({
        id: 'mem-1',
        plan_id: 'plan-9',
        display_name: '同行成员',
        role: 'participant',
      })),
      ...(overrides.acceptInvitation ? { acceptInvitation: overrides.acceptInvitation } : {}),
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
      acceptInvitation: vi.fn(async () => {
        throw new OnlineApiError(410, '邀请已过期', 'LINK_EXPIRED');
      }),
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
