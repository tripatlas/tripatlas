// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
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
      listDeletedPlans: vi.fn(async () => []),
      getPlan: vi.fn(async () => undefined),
      updatePlan: vi.fn(async () => undefined),
      deletePlan: vi.fn(async () => undefined),
      restorePlan: vi.fn(async () => undefined),
      ...overrides.plans,
    },
    members: {
      ...base.members,
      previewInvitation: vi.fn(async () => ({ plan_title: '成都四日', role: 'participant' as const })),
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

function renderInvitation(services: OnlineServices) {
  return render(
    <OnlineServicesProvider services={services}>
      <MemoryRouter initialEntries={['/invite/tok_123']}>
        <Link to="/invite/invitation-b">前往邀请 B</Link>
        <Routes>
          <Route path="/invite/:token" element={<InviteAcceptPage />} />
        </Routes>
      </MemoryRouter>
    </OnlineServicesProvider>,
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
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

  it('先预览再手动接受邀请，成功后展示计划入口', async () => {
    const ok = makeServices();
    renderInvitation(ok);
    expect(screen.getByRole('status').textContent).toContain('加载');
    expect(screen.queryByTestId('invite-accept')).toBeNull();
    expect(await screen.findByText('成都四日')).toBeTruthy();
    expect(screen.getByText('参与')).toBeTruthy();
    expect(ok.members.previewInvitation).toHaveBeenCalledExactlyOnceWith('tok_123');
    expect(ok.members.acceptInvitation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('invite-accept'));
    expect(await screen.findByTestId('invite-accepted')).toBeTruthy();
    expect(ok.members.acceptInvitation).toHaveBeenCalledWith('tok_123');
    expect(screen.getByTestId('invite-open-plan').getAttribute('href')).toBe('/plans/plan-9');

  });

  it('接受邀请成功后等本地副本，失败保留已加入状态，重试同步不再次接受', async () => {
    const firstSync = deferred<boolean>();
    const retrySync = deferred<boolean>();
    const prepareInvitedPlan = vi.fn<(planId: string) => Promise<boolean>>()
      .mockReturnValueOnce(firstSync.promise)
      .mockReturnValueOnce(retrySync.promise);
    const services = makeServices({ members: { prepareInvitedPlan } });
    renderInvitation(services);
    fireEvent.click(await screen.findByTestId('invite-accept'));
    const accepted = await screen.findByTestId('invite-accepted');
    expect(accepted.textContent).toContain('已加入计划');
    expect(accepted.textContent).toContain('正在同步计划');
    expect(screen.queryByTestId('invite-open-plan')).toBeNull();
    expect(prepareInvitedPlan).toHaveBeenCalledExactlyOnceWith('plan-9');

    await act(async () => firstSync.reject(new Error('网络断开')));
    expect(screen.getByRole('alert').textContent).toContain('无需再次接受邀请');
    expect(screen.queryByTestId('invite-error')).toBeNull();
    expect(screen.queryByTestId('invite-accept')).toBeNull();
    expect(screen.queryByTestId('invite-open-plan')).toBeNull();
    const retry = screen.getByRole('button', { name: '重试同步' });
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(prepareInvitedPlan).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('invite-open-plan')).toBeNull();
    await act(async () => retrySync.resolve(true));
    expect(screen.getByTestId('invite-open-plan').getAttribute('href')).toBe('/plans/plan-9');
    expect(services.members.acceptInvitation).toHaveBeenCalledExactlyOnceWith('tok_123');
    expect(services.members.previewInvitation).toHaveBeenCalledTimes(1);
  });

  it('切换邀请后，旧副本同步结果不会替换当前确认页', async () => {
    const pending = deferred<boolean>();
    const prepareInvitedPlan = vi.fn(() => pending.promise);
    const services = makeServices({ members: { prepareInvitedPlan } });
    renderInvitation(services);
    fireEvent.click(await screen.findByTestId('invite-accept'));
    expect(await screen.findByText(/正在同步计划/)).toBeTruthy();
    fireEvent.click(screen.getByRole('link', { name: '前往邀请 B' }));
    expect(await screen.findByTestId('invite-accept')).toBeTruthy();
    await act(async () => pending.resolve(false));
    expect(screen.getByTestId('invite-accept')).toBeTruthy();
    expect(screen.queryByTestId('invite-accepted')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(services.members.acceptInvitation).toHaveBeenCalledExactlyOnceWith('tok_123');
  });

  it.each([
    [410, 'LINK_EXPIRED', '邀请链接已过期或已失效'],
    [404, 'NOT_FOUND', '联系邀请发起人'],
    [409, 'CONFLICT', '邀请名额已用完'],
  ] as const)('预览成功后接受被拒绝，清除计划信息和加入入口：%s %s', async (status, code, hint) => {
    const expired = makeServices({
      members: {
        acceptInvitation: vi.fn(async () => {
          throw new OnlineApiError(status, '邀请不可用', code);
        }),
      },
    });
    renderInvitation(expired);
    fireEvent.click(await screen.findByTestId('invite-accept'));
    const error = await screen.findByTestId('invite-error');
    expect(error.textContent).toContain(hint);
    expect(screen.queryByText('成都四日')).toBeNull();
    expect(screen.queryByTestId('invite-accept')).toBeNull();
  });

  it.each([
    [new OnlineApiError(404, '内部信息', 'LINK_NOT_FOUND'), '联系邀请发起人'],
    [new OnlineApiError(410, '内部信息', 'LINK_EXPIRED'), '联系邀请发起人'],
    [new OnlineApiError(409, '内部信息', 'CONFLICT'), '联系邀请发起人'],
    [new OnlineApiError(404, '内部信息', 'INVITATION_PREVIEW_UNSUPPORTED'), '升级服务端'],
    [new OnlineApiError(404, '内部信息'), '升级服务端'],
  ] as const)('预览被拒绝时不展示内部信息或加入入口：%s', async (cause, hint) => {
    const services = makeServices();
    vi.mocked(services.members.previewInvitation).mockRejectedValue(cause);
    renderInvitation(services);
    expect((await screen.findByRole('alert')).textContent).toContain(hint);
    expect(screen.queryByText(/内部信息/)).toBeNull();
    expect(screen.queryByTestId('invite-preview')).toBeNull();
    expect(screen.queryByTestId('invite-accept')).toBeNull();
    expect(services.members.acceptInvitation).not.toHaveBeenCalled();
  });

  it('空标题不能作为有效预览', async () => {
    const services = makeServices();
    vi.mocked(services.members.previewInvitation).mockResolvedValue({ plan_title: ' ', role: 'admin' });
    renderInvitation(services);
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByTestId('invite-accept')).toBeNull();
  });

  it('离线和暂时失败可重试；接受失败后重新预览，不自动重发加入请求', async () => {
    const services = makeServices();
    const title = '无空格长计划名称' + 'Trip'.repeat(40);
    vi.mocked(services.members.previewInvitation)
      .mockRejectedValueOnce(new OnlineApiError(0, 'network'))
      .mockRejectedValueOnce(new Error('failed'))
      .mockResolvedValueOnce({ plan_title: title, role: 'admin' });
    vi.mocked(services.members.acceptInvitation).mockRejectedValueOnce(new Error('failed'));
    renderInvitation(services);
    expect((await screen.findByRole('alert')).textContent).toContain('网络不可用');
    fireEvent.click(screen.getByText('重试预览'));
    expect((await screen.findByRole('alert')).textContent).toContain('无法加载');
    fireEvent.click(screen.getByText('重试预览'));
    expect(await screen.findByText(title)).toBeTruthy();
    expect(screen.getByText('管理')).toBeTruthy();
    expect(services.members.acceptInvitation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('invite-accept'));
    fireEvent.click(await screen.findByText('重试预览'));
    expect(await screen.findByText('成都四日')).toBeTruthy();
    expect(services.members.acceptInvitation).toHaveBeenCalledTimes(1);
  });

  it('切换链接后迟到的预览不会替换当前计划和角色', async () => {
    const services = makeServices();
    let finish!: () => void;
    vi.mocked(services.members.previewInvitation).mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ plan_title: '旧计划', role: 'admin' });
    }));
    renderInvitation(services);
    fireEvent.click(screen.getByText('前往邀请 B'));
    expect(await screen.findByText('成都四日')).toBeTruthy();
    await act(async () => finish());
    expect(screen.queryByText('旧计划')).toBeNull();
    expect(screen.getByText('参与')).toBeTruthy();
    expect(services.members.previewInvitation).toHaveBeenLastCalledWith('invitation-b');
  });

  it.each(['先成功', '延迟成功', '延迟失败'] as const)('同路由切换邀请：A %s不影响 B 的手动确认', async (outcome) => {
    const memberA = { id: 'mem-a', plan_id: 'plan-a', display_name: '成员甲', role: 'participant' as const };
    const memberB = { id: 'mem-b', plan_id: 'plan-b', display_name: '成员乙', role: 'participant' as const };
    let resolveA!: (member: typeof memberA) => void;
    let rejectA!: (cause: Error) => void;
    const pendingA = new Promise<typeof memberA>((resolve, reject) => {
      resolveA = resolve;
      rejectA = reject;
    });
    const acceptInvitation = vi.fn((token: string) => token === 'invitation-a' ? pendingA : Promise.resolve(memberB));
    render(
      <OnlineServicesProvider services={makeServices({ members: { acceptInvitation } })}>
        <MemoryRouter initialEntries={['/invite/invitation-a']}>
          <Link to="/invite/invitation-b">前往邀请 B</Link>
          <Routes>
            <Route path="/invite/:token" element={<InviteAcceptPage />} />
          </Routes>
        </MemoryRouter>
      </OnlineServicesProvider>,
    );
    const acceptA = await screen.findByRole('button', { name: '接受邀请' });
    fireEvent.click(acceptA);
    expect((acceptA as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(acceptA);
    expect(acceptInvitation).toHaveBeenCalledExactlyOnceWith('invitation-a');
    if (outcome === '先成功') {
      resolveA(memberA);
      expect((await screen.findByTestId('invite-open-plan')).getAttribute('href')).toBe('/plans/plan-a');
    }

    fireEvent.click(screen.getByRole('link', { name: '前往邀请 B' }));
    const acceptB = await screen.findByRole('button', { name: '接受邀请' }) as HTMLButtonElement;
    expect(acceptB.disabled).toBe(false);
    expect(screen.queryByTestId('invite-open-plan')).toBeNull();

    await act(async () => {
      if (outcome === '延迟成功') resolveA(memberA);
      if (outcome === '延迟失败') rejectA(new Error('邀请 A 处理失败'));
    });
    expect(screen.queryByTestId('invite-open-plan')).toBeNull();
    expect(screen.queryByTestId('invite-error')).toBeNull();
    expect(acceptInvitation).toHaveBeenCalledTimes(1);

    fireEvent.click(acceptB);
    expect((await screen.findByTestId('invite-open-plan')).getAttribute('href')).toBe('/plans/plan-b');
    expect(acceptInvitation).toHaveBeenNthCalledWith(2, 'invitation-b');
  });

  it('删除后打开回收站即清除提示，恢复计划并关闭后不再重放', async () => {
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
      plans: {
        listPlans: vi.fn().mockResolvedValueOnce([plan]).mockResolvedValueOnce([]).mockResolvedValue([plan]),
        listDeletedPlans: vi.fn(async () => [{ id: plan.id, title: plan.title, deleted_at: '2026-05-01T00:00:00.000Z' }]),
      },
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
    expect(await screen.findByText('已移入回收站')).toBeTruthy();
    expect(screen.queryByTestId('plan-card-p1')).toBeNull();
    fireEvent.click(screen.getByTestId('plan-recycle-bin'));
    expect(screen.queryByText('已移入回收站')).toBeNull();
    fireEvent.click(await screen.findByTestId('recycle-restore-p1'));
    await waitFor(() => expect(services.plans.restorePlan).toHaveBeenCalledWith('p1'));
    fireEvent.click(screen.getByTestId('recycle-bin-close'));
    expect(await screen.findByTestId('plan-card-p1')).toBeTruthy();
    expect(screen.queryByText('已移入回收站')).toBeNull();
  });

  it('计划列表快速加载时不闪骨架，慢加载时延迟展示骨架', async () => {
    let resolvePlans: ((plans: []) => void) | undefined;
    const services = makeServices({
      plans: {
        listPlans: vi.fn(() => new Promise<[]>((resolve) => {
          resolvePlans = resolve;
        })),
      },
    });
    render(
      <OnlineServicesProvider services={services}>
        <MemoryRouter initialEntries={['/plans']}>
          <Routes>
            <Route path="/plans" element={<PlanListPage />} />
          </Routes>
        </MemoryRouter>
      </OnlineServicesProvider>,
    );

    expect(screen.queryByTestId('plan-list-loading')).toBeNull();
    await act(async () => new Promise((resolve) => window.setTimeout(resolve, 220)));
    expect(screen.getByTestId('plan-list-loading')).toBeTruthy();

    await act(async () => resolvePlans?.([]));
    expect(await screen.findByText('还没有旅行计划')).toBeTruthy();
    expect(screen.queryByTestId('plan-list-loading')).toBeNull();
  });

  it('首次读取失败时不显示新建空态，并可重试成功', async () => {
    const plan = {
      id: 'p1',
      title: '成都四日',
      origin: '上海',
      destinations: ['成都'],
      date_from: '2026-05-01',
      date_to: '2026-05-04',
      travelers: 2,
      my_role: 'owner' as const,
      latest_version_no: 1,
      expense_total_cents: 0,
      budget_estimate_yuan: 0,
    };
    const listPlans = vi.fn()
      .mockRejectedValueOnce(new Error('网络暂不可用'))
      .mockResolvedValueOnce([plan]);
    const services = makeServices({ plans: { listPlans } });
    render(
      <OnlineServicesProvider services={services}>
        <MemoryRouter initialEntries={['/plans']}>
          <Routes>
            <Route path="/plans" element={<PlanListPage />} />
          </Routes>
        </MemoryRouter>
      </OnlineServicesProvider>,
    );

    expect((await screen.findByTestId('plan-list-error')).textContent).toContain('网络暂不可用');
    expect(screen.getAllByText(/重试/)).toEqual([screen.getByTestId('plan-list-retry')]);
    expect(screen.queryByText('还没有旅行计划')).toBeNull();
    expect(screen.queryByText('创建一个计划，开始规划旅程')).toBeNull();
    fireEvent.click(screen.getByTestId('plan-list-retry'));
    expect(await screen.findByTestId('plan-card-p1')).toBeTruthy();
    expect(listPlans).toHaveBeenCalledTimes(2);
  });

  it('后台刷新失败时保留旧列表并提供重试', async () => {
    const plan = {
      id: 'p1',
      title: '成都四日',
      origin: '上海',
      destinations: ['成都'],
      date_from: '2026-05-01',
      date_to: '2026-05-04',
      travelers: 2,
      my_role: 'owner' as const,
      latest_version_no: 1,
      expense_total_cents: 0,
      budget_estimate_yuan: 0,
    };
    const listPlans = vi.fn()
      .mockResolvedValueOnce([plan, { ...plan, id: 'p2' }])
      .mockRejectedValueOnce(new Error('刷新失败'))
      .mockResolvedValueOnce([]);
    const services = makeServices({ plans: { listPlans } });
    render(
      <OnlineServicesProvider services={services}>
        <MemoryRouter initialEntries={['/plans']}>
          <Routes>
            <Route path="/plans" element={<PlanListPage />} />
          </Routes>
        </MemoryRouter>
      </OnlineServicesProvider>,
    );

    expect(await screen.findByTestId('plan-card-p1')).toBeTruthy();
    fireEvent.change(screen.getByTestId('plan-sort'), { target: { value: 'start_date' } });
    const refreshButton = await screen.findByTestId('plan-list-refresh-retry');
    expect(refreshButton).toBeTruthy();
    expect(screen.getByTestId('plan-card-p1')).toBeTruthy();
    fireEvent.click(refreshButton);
    expect(await screen.findByText('还没有旅行计划')).toBeTruthy();
    expect(screen.queryByTestId('plan-sort')).toBeNull();
    expect(screen.getByTestId('plan-recycle-bin')).toBeTruthy();
  });

  it('删除提示两秒后消失，回收站恢复失败仍可重试并恢复计划', async () => {
    vi.useFakeTimers();
    try {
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
      const deletePlan = vi.fn(async () => undefined);
      const restorePlan = vi.fn(async () => undefined).mockRejectedValueOnce(new Error('暂时无法恢复'));
      const services = makeServices({
        plans: { listPlans: vi.fn(async () => [plan]), deletePlan, restorePlan,
          listDeletedPlans: vi.fn(async () => [{ id: plan.id, title: plan.title, deleted_at: '2026-05-01T00:00:00.000Z' }]),
        },
      });
      render(
        <OnlineServicesProvider services={services}>
          <MemoryRouter initialEntries={['/plans']}>
            <Routes>
              <Route path="/plans" element={<PlanListPage />} />
            </Routes>
          </MemoryRouter>
        </OnlineServicesProvider>,
      );
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.getByTestId('plan-card-p1')).toBeTruthy();
      fireEvent.click(screen.getByTestId('plan-more'));
      fireEvent.click(screen.getByTestId('plan-delete'));
      fireEvent.click(screen.getByTestId('plan-delete-confirm'));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(deletePlan).toHaveBeenCalledWith('p1');
      const notice = screen.getByText('已移入回收站').closest<HTMLElement>('[role="status"]')!;
      expect(document.getElementById('ta-floating-layer')?.contains(notice)).toBe(true);

      expect(within(notice).queryByRole('button', { name: '撤销' })).toBeNull();
      act(() => vi.advanceTimersByTime(1999));
      expect(screen.getByText('已移入回收站')).toBeTruthy();
      act(() => vi.advanceTimersByTime(1));
      expect(screen.queryByText('已移入回收站')).toBeNull();
      expect(restorePlan).not.toHaveBeenCalled();
      await act(async () => { fireEvent.click(screen.getByTestId('plan-recycle-bin')); });
      await act(async () => {
        fireEvent.click(screen.getByTestId('recycle-restore-p1'));
      });
      expect(restorePlan).toHaveBeenCalledWith('p1');
      expect(screen.getByRole('alert').textContent).toContain('暂时无法恢复');
      act(() => vi.advanceTimersByTime(60_000));
      expect(screen.getByRole('alert').textContent).toContain('暂时无法恢复');
      await act(async () => {
        fireEvent.click(screen.getByTestId('recycle-restore-p1'));
      });
      expect(restorePlan).toHaveBeenCalledTimes(2);
      expect(screen.queryByText('暂时无法恢复')).toBeNull();
      expect(screen.getByTestId('recycle-bin-empty')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('单计划收起排序，回收站恢复后刷新列表并保留排序偏好', async () => {
    const plans = [
      {
        id: 'p1',
        title: '成都四日',
        origin: '上海',
        destinations: ['成都'],
        travelers: 2,
        my_role: 'owner' as const,
        latest_version_no: 1,
        expense_total_cents: 0,
        budget_estimate_yuan: 0,
      },
    ];
    const pair = [...plans, { ...plans[0], id: 'p-old', title: '旧计划' }];
    const listPlans = vi.fn().mockResolvedValueOnce(pair).mockResolvedValueOnce(plans).mockResolvedValue(pair);
    const listDeletedPlans = vi.fn(async () => [
      { id: 'p-old', title: '旧计划', deleted_at: '2026-05-01T00:00:00.000Z' },
    ]);
    const restorePlan = vi.fn(async () => undefined);
    const services = makeServices({ plans: { listPlans, listDeletedPlans, restorePlan } });
    render(
      <OnlineServicesProvider services={services}>
        <MemoryRouter initialEntries={['/plans']}>
          <Routes>
            <Route path="/plans" element={<PlanListPage />} />
          </Routes>
        </MemoryRouter>
      </OnlineServicesProvider>,
    );
    await screen.findByTestId('plan-card-p1');
    fireEvent.change(screen.getByTestId('plan-sort'), { target: { value: 'start_date' } });
    await waitFor(() => expect(screen.queryByTestId('plan-sort')).toBeNull());
    expect(screen.getByTestId('plan-card-p1')).toBeTruthy();
    fireEvent.click(screen.getByTestId('plan-recycle-bin'));
    const dialog = await screen.findByTestId('recycle-bin-dialog');
    expect(await within(dialog).findByText('旧计划')).toBeTruthy();
    fireEvent.click(within(dialog).getByTestId('recycle-restore-p-old'));
    await waitFor(() => expect(restorePlan).toHaveBeenCalledWith('p-old'));
    await waitFor(() => expect(within(dialog).queryByText('旧计划')).toBeNull());
    expect((await screen.findByTestId('plan-sort') as HTMLInputElement).value).toBe('start_date');
    expect(listPlans).toHaveBeenCalledTimes(3);
    expect(listPlans).toHaveBeenLastCalledWith('start_date');
  });

  it('回收站为空时显示空态', async () => {
    const services = makeServices();
    render(
      <OnlineServicesProvider services={services}>
        <MemoryRouter initialEntries={['/plans']}>
          <Routes>
            <Route path="/plans" element={<PlanListPage />} />
          </Routes>
        </MemoryRouter>
      </OnlineServicesProvider>,
    );
    fireEvent.click(await screen.findByTestId('plan-recycle-bin'));
    expect(await screen.findByTestId('recycle-bin-empty')).toBeTruthy();
    expect(services.plans.listDeletedPlans).toHaveBeenCalledTimes(1);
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
