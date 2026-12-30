// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import {
  OnlineAuthProvider,
  OnlineServicesProvider,
  PlanListPage,
  SessionProvider,
  createLocalAuthPort,
  type OnlinePlanDetail,
  type OnlinePlanSummary,
  type OnlineServices,
} from '../src/online/index.js';
import { CapabilityProvider, CLOUD_CAPABILITIES } from '../src/online/appCapabilities.js';
import { patchPlanUiState, resetPlanUiStoreForTests } from '../src/online/lib/planUiStore.js';
import { createStubServices } from './support/serviceStubs.js';

interface Pending {
  promise: Promise<never>;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
}

function pending(): Pending {
  let resolveRaw!: (value: never) => void;
  let rejectRaw!: (reason?: unknown) => void;
  const promise = new Promise<never>((resolve, reject) => {
    resolveRaw = resolve;
    rejectRaw = reject;
  });
  return { promise, resolve: (value) => resolveRaw(value as never), reject: rejectRaw };
}

function makeServices(): OnlineServices {
  return createStubServices(async () => {
    throw new Error('not mocked');
  });
}

function planSummary(id: string, title: string, role: OnlinePlanSummary['my_role'] = 'owner'): OnlinePlanSummary {
  return {
    id,
    title,
    origin: '上海',
    destinations: ['成都'],
    date_from: '2026-05-01',
    date_to: '2026-05-04',
    travelers: 2,
    my_role: role,
    latest_version_no: 1,
    expense_total_cents: 12850,
    budget_estimate_yuan: 19350,
  };
}

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}</div>;
}

function renderList(services: OnlineServices, capabilities = CLOUD_CAPABILITIES) {
  return render(
    <OnlineAuthProvider auth={createLocalAuthPort()}>
      <SessionProvider>
        <OnlineServicesProvider services={services}>
          <MemoryRouter initialEntries={['/plans']}>
            <Routes>
              <Route path="/plans" element={
                <CapabilityProvider capabilities={capabilities}><PlanListPage /></CapabilityProvider>
              } />
              <Route path="*" element={<LocationProbe />} />
            </Routes>
          </MemoryRouter>
        </OnlineServicesProvider>
      </SessionProvider>
    </OnlineAuthProvider>,
  );
}

function planDetail(id: string, title: string): OnlinePlanDetail {
  return {
    id,
    title,
    origin: '上海',
    destinations: ['成都'],
    travelers: 2,
    date_from: '2026-05-01',
    date_to: '2026-05-04',
    preferences: [],
    accommodation_standard: '',
    member_roles: [],
    notes: '',
    revision: 1,
  };
}

function memberFor(planId: string) {
  return [{
    id: `${planId}-member`,
    plan_id: planId,
    user_id: 'local-owner',
    display_name: '测试用户',
    role: 'owner' as const,
    contact: 'none' as const,
    joined_at: '2026-04-01T00:00:00.000Z',
    status: 'active' as const,
  }];
}

function openProfile(planId: string): void {
  const card = screen.getByTestId(`plan-card-${planId}`);
  fireEvent.click(within(card).getByTestId('plan-more'));
  fireEvent.click(within(screen.getByRole('menu')).getByTestId('plan-edit-profile'));
}

function deferredByPlan() {
  const bundles = new Map<string, Pending>();
  const records = new Map<string, Pending>();
  const members = new Map<string, Pending>();
  const get = (map: Map<string, Pending>, planId: string): Pending => {
    let item = map.get(planId);
    if (!item) {
      item = pending();
      map.set(planId, item);
    }
    return item;
  };
  return {
    bundle: (planId: string) => get(bundles, planId).promise,
    record: (planId: string) => get(records, planId).promise,
    members: (planId: string) => get(members, planId).promise,
    resolve(planId: string) {
      get(bundles, planId).resolve({ planId });
      get(records, planId).resolve({ id: planId });
      get(members, planId).resolve([{ id: planId }]);
    },
  };
}

beforeEach(() => {
  vi.setSystemTime(new Date(2026, 3, 28, 12));
});

afterEach(() => {
  cleanup();
  resetPlanUiStoreForTests();
  vi.useRealTimers();
});

describe('PlanListPage 计划入口', () => {
  it('同时出行的计划按原顺序展示今天，只有已浏览的计划继续上次位置', async () => {
    vi.setSystemTime(new Date(2026, 4, 3, 12));
    patchPlanUiState('local-owner', 'b', { rendererDay: 4, rendererView: 'trip' });
    const services = makeServices();
    services.plans.listPlans = vi.fn(async () => [
      planSummary('b', '大理'), planSummary('a', '成都'),
      { ...planSummary('c', '未生成'), latest_version_no: 0 },
    ]);
    renderList(services);
    const cards = await screen.findAllByRole('article');
    expect(cards.map(card => within(card).getByTestId('open-itinerary').textContent))
      .toEqual(['继续看 D4', '查看今天', '打开行程']);
    expect(screen.getAllByText('今天 D3 / 4 · 5 月 3 日')).toHaveLength(2);
    expect(screen.getByRole('link', { name: '继续看 D4' }).getAttribute('href')).toBe('/plans/b/itinerary');
    expect(screen.getByRole('link', { name: '查看今天' }).getAttribute('href')).toBe('/plans/a/itinerary');
    expect(within(cards[2]!).getByText(/2026-05-01.*2026-05-04/)).toBeTruthy();
  });

  it('返回列表时刷新日历标记，不更改排序或重新请求计划', async () => {
    const services = makeServices();
    services.plans.listPlans = vi.fn(async () => [planSummary('a', '成都')]);
    renderList(services);
    expect(await screen.findByText('距出发 3 天 · 5 月 1 日出发')).toBeTruthy();
    expect(screen.getByText('上海 → 成都')).toBeTruthy();
    vi.setSystemTime(new Date(2026, 4, 5, 12));
    fireEvent.focus(window);
    expect(screen.getByText('5 月 1 日至 4 日 · 共 4 天')).toBeTruthy();
    expect(screen.getByRole('link', { name: '打开行程' })).toBeTruthy();
    expect(services.plans.listPlans).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('空列表只提供一次新建，按能力说明后续步骤（AI：%s）', async enabled => {
    const services = makeServices();
    services.plans.listPlans = vi.fn(async () => []);
    renderList(services, enabled ? CLOUD_CAPABILITIES : { mode: 'local', features: new Set() });
    const empty = await screen.findByTestId('empty-state');
    expect(empty.textContent).toContain('新建计划');
    expect(empty.textContent).toContain('先起个名字，接下来可粘贴行程');
    expect(empty.textContent?.includes('AI')).toBe(enabled);
    fireEvent.click(screen.getByRole('button', { name: '新建计划' }));
    expect(screen.getByTestId('location').textContent).toBe('/plans/new');
  });
});

describe('PlanListPage 预取与导航', () => {
  it('按计划角色区分团队支出与本人可见账单整笔总额', async () => {
    const services = makeServices();
    services.plans.listPlans = vi.fn(async () => [
      planSummary('team', '团队行程'), planSummary('self', '参与行程', 'participant'),
    ]);
    renderList(services);
    expect((await screen.findByTestId('plan-card-team')).textContent).toContain('团队支出 ¥128.5');
    const self = screen.getByTestId('plan-card-self');
    expect(self.textContent).toContain('我付款或参与的账单总额 ¥128.5');
    expect(self.textContent).not.toContain('团队支出');
  });

  it.each([
    ['打开行程', 'itinerary'],
    ['记账', 'expenses'],
    ['分享', 'team'],
  ])('点击「%s」后保持入口原样，不弹出等待提示', async (label, section) => {
    const services = makeServices();
    const requests = deferredByPlan();
    services.plans.listPlans = vi.fn(async () => [planSummary('plan-a', '成都四日')]);
    services.itinerary.getItineraryBundle = vi.fn((planId: string) => requests.bundle(planId));
    services.plans.getPlanRecord = vi.fn((planId: string) => requests.record(planId));
    services.members.listMembers = vi.fn((planId: string) => requests.members(planId));

    renderList(services);
    const card = await screen.findByTestId('plan-card-plan-a');
    const openLink = within(card).getByRole('link', { name: label });
    vi.useFakeTimers();
    fireEvent.click(openLink);

    act(() => vi.advanceTimersByTime(500));
    expect(within(card).getByRole('link', { name: label })).toBe(openLink);
    expect(openLink.getAttribute('aria-disabled')).toBeNull();
    expect(screen.queryByText(/正在打开/)).toBeNull();
    expect(screen.queryByTestId('location')).toBeNull();
    expect(services.plans.getPlanRecord).toHaveBeenCalledTimes(1);
    expect(services.members.listMembers).toHaveBeenCalledTimes(1);
    if (section === 'itinerary') expect(services.itinerary.getItineraryBundle).toHaveBeenCalledTimes(1);

    await act(async () => {
      requests.resolve('plan-a');
      await Promise.resolve();
    });
    expect(screen.getByTestId('location').textContent).toBe(`/plans/plan-a/${section}`);
  });

  it('等待期间仍允许 Ctrl / Cmd 点击走原生链接行为', async () => {
    const services = makeServices();
    const requests = deferredByPlan();
    services.plans.listPlans = vi.fn(async () => [planSummary('plan-a', '成都四日')]);
    services.itinerary.getItineraryBundle = vi.fn(requests.bundle);
    services.plans.getPlanRecord = vi.fn(requests.record);
    services.members.listMembers = vi.fn(requests.members);

    renderList(services);
    const openLink = await screen.findByRole('link', { name: '打开行程' });
    fireEvent.click(openLink);
    expect(screen.queryByTestId('location')).toBeNull();

    for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
      const wasPrevented = vi.fn();
      document.addEventListener('click', (event) => {
        wasPrevented(event.defaultPrevented);
        event.preventDefault(); // jsdom 不执行浏览器的新标签页导航。
      }, { once: true });
      fireEvent.click(openLink, modifier);
      expect(wasPrevented).toHaveBeenCalledWith(false);
    }
    await act(async () => requests.resolve('plan-a'));
    expect(screen.getByTestId('location').textContent).toBe('/plans/plan-a/itinerary');
  });

  it('快速依次点击两个计划时只导航到最后点击的计划', async () => {
    const services = makeServices();
    const requests = deferredByPlan();
    services.plans.listPlans = vi.fn(async () => [
      planSummary('plan-a', '成都四日'),
      planSummary('plan-b', '大理五日'),
    ]);
    services.itinerary.getItineraryBundle = vi.fn((planId: string) => requests.bundle(planId));
    services.plans.getPlanRecord = vi.fn((planId: string) => requests.record(planId));
    services.members.listMembers = vi.fn((planId: string) => requests.members(planId));

    renderList(services);
    const buttons = await screen.findAllByTestId('open-itinerary');
    expect(buttons).toHaveLength(2);

    fireEvent.click(buttons[0]!);
    fireEvent.click(buttons[1]!);

    await act(async () => {
      requests.resolve('plan-b');
      await Promise.resolve();
    });
    expect(screen.getByTestId('location').textContent).toBe('/plans/plan-b/itinerary');

    await act(async () => {
      requests.resolve('plan-a');
      await Promise.resolve();
    });
    expect(screen.getByTestId('location').textContent).toBe('/plans/plan-b/itinerary');
  });

  it('重复点击同一个入口不重置预取等待上限', async () => {
    const services = makeServices();
    const requests = deferredByPlan();
    services.plans.listPlans = vi.fn(async () => [planSummary('plan-a', '成都四日')]);
    services.itinerary.getItineraryBundle = vi.fn((planId: string) => requests.bundle(planId));
    services.plans.getPlanRecord = vi.fn((planId: string) => requests.record(planId));
    services.members.listMembers = vi.fn((planId: string) => requests.members(planId));

    renderList(services);
    const openButton = await screen.findByTestId('open-itinerary');
    vi.useFakeTimers();
    fireEvent.click(openButton);
    act(() => vi.advanceTimersByTime(500));
    fireEvent.click(openButton);
    expect(services.itinerary.getItineraryBundle).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(399));
    expect(screen.queryByTestId('location')).toBeNull();

    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(screen.getByTestId('location').textContent).toBe('/plans/plan-a/itinerary');
  });

  it('预取请求失败时仍正常进入工作区', async () => {
    const services = makeServices();
    services.plans.listPlans = vi.fn(async () => [planSummary('plan-a', '成都四日')]);
    services.itinerary.getItineraryBundle = vi.fn(async () => {
      throw new Error('bundle failed');
    });
    services.plans.getPlanRecord = vi.fn(async () => {
      throw new Error('record failed');
    });
    services.members.listMembers = vi.fn(async () => {
      throw new Error('members failed');
    });

    renderList(services);
    const openButton = await screen.findByTestId('open-itinerary');
    fireEvent.click(openButton);

    await waitFor(() => {
      expect(screen.getByTestId('location').textContent).toBe('/plans/plan-a/itinerary');
    });
  });

  it.each(['Escape', '取消', '确认删除'])('从第二张卡片的更多菜单进入删除确认：%s', async (action) => {
    const services = makeServices();
    const plans = [planSummary('a', '成都'), planSummary('b', '大理')];
    services.plans.listPlans = vi.fn(async () => [...plans]);
    services.plans.deletePlan = vi.fn(async () => { plans.pop(); });
    renderList(services);
    const more = within(await screen.findByTestId('plan-card-b')).getByTestId('plan-more');
    more.focus();
    fireEvent.click(more);
    fireEvent.keyDown(screen.getByTestId('plan-edit-profile'), { key: 'ArrowDown' });
    const remove = screen.getByTestId('plan-delete');
    expect(document.activeElement).toBe(remove);
    fireEvent.keyDown(remove, { key: 'Enter' });
    const cancel = await screen.findByRole('button', { name: '取消' });
    cancel.focus();
    await waitFor(() => expect(remove.isConnected).toBe(false));
    if (action === '确认删除') {
      const focus = vi.spyOn(more, 'focus');
      fireEvent.click(screen.getByTestId('plan-delete-confirm'));
      await waitFor(() => expect(more.isConnected).toBe(false));
      expect(focus).not.toHaveBeenCalled();
      return;
    }
    if (action === 'Escape') {
      fireEvent.keyDown(cancel, { key: 'Escape' });
      // WebView 可能在同一轮 Escape 事件结束前清除刚恢复的焦点。
      more.blur();
      fireEvent.keyUp(document.body, { key: 'Escape' });
    } else fireEvent.click(cancel);
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(more));
    expect(services.plans.deletePlan).not.toHaveBeenCalled();
  });

  it('更多菜单不再重复打开行程，主按钮保留原生链接与键盘触控路径', async () => {
    const services = makeServices();
    services.plans.listPlans = vi.fn(async () => [planSummary('plan-a', '成都四日')]);
    services.itinerary.getItineraryBundle = vi.fn(async (planId: string) => ({ planId }) as never);
    services.plans.getPlanRecord = vi.fn(async (planId: string) => ({ id: planId }) as never);
    services.members.listMembers = vi.fn(async (planId: string) => [{ id: planId }] as never);

    renderList(services);
    const openLink = await screen.findByTestId('open-itinerary');
    expect(openLink.tagName).toBe('A');
    expect(openLink.getAttribute('href')).toBe('/plans/plan-a/itinerary');
    expect(openLink.getAttribute('aria-disabled')).toBeNull();
    openLink.focus();
    expect(document.activeElement).toBe(openLink);

    fireEvent.click(screen.getByTestId('plan-more'));
    const menu = await screen.findByRole('menu');
    expect(within(menu).queryByRole('menuitem', { name: '打开行程' })).toBeNull();
    expect(within(menu).getByTestId('plan-edit-profile').textContent).toContain('补充资料');
    expect(within(menu).getByTestId('plan-delete').textContent).toContain('删除计划');
    fireEvent.keyDown(menu, { key: 'Escape' });

    fireEvent.click(openLink);
    await waitFor(() => {
      expect(screen.getByTestId('location').textContent).toBe('/plans/plan-a/itinerary');
    });
  });
});

describe('PlanListPage 计划资料弹窗', () => {
  it('等待资料加载时已移到其他入口，关闭弹窗不抢回焦点', async () => {
    const services = makeServices();
    const detail = pending();
    services.plans.listPlans = vi.fn(async () => [planSummary('a', '成都')]);
    services.plans.getPlan = vi.fn(() => detail.promise);
    services.members.listMembers = vi.fn(async () => memberFor('a'));
    renderList(services);
    const link = await screen.findByTestId('open-itinerary');
    openProfile('a');
    await waitFor(() => expect(screen.queryByTestId('plan-edit-profile')).toBeNull());
    link.focus();
    await act(async () => detail.resolve(planDetail('a', '成都')));
    fireEvent.click(screen.getByRole('button', { name: '关闭计划资料' }));
    await waitFor(() => expect(document.activeElement).toBe(link));
  });

  async function openTwoProfiles() {
    const services = makeServices();
    const planA = pending();
    const planB = pending();
    services.plans.listPlans = vi.fn(async () => [
      planSummary('plan-a', '成都四日'),
      planSummary('plan-b', '大理五日'),
    ]);
    services.plans.getPlan = vi.fn((planId: string) => planId === 'plan-a' ? planA.promise : planB.promise);
    services.members.listMembers = vi.fn(async (planId: string) => memberFor(planId));

    renderList(services);
    await screen.findByTestId('plan-card-plan-b');
    openProfile('plan-a');
    expect(screen.queryByTestId('profile-dialog')).toBeNull();
    openProfile('plan-b');
    expect(screen.queryByTestId('profile-dialog')).toBeNull();
    expect(services.plans.getPlan).toHaveBeenNthCalledWith(1, 'plan-a');
    expect(services.plans.getPlan).toHaveBeenNthCalledWith(2, 'plan-b');

    await act(async () => planB.resolve(planDetail('plan-b', '大理五日资料')));
    expect(profileTitle()).toBe('大理五日资料');
    return planA;
  }

  function profileTitle(): string {
    const dialog = screen.getByRole('dialog', { name: /^计划资料/ });
    return within(dialog).getByRole<HTMLInputElement>('textbox', { name: '计划名称' }).value;
  }

  it.each(['成功', '失败'])('B 先打开，A 迟到%s时不会覆盖 B 的资料', async (outcome) => {
    const planA = await openTwoProfiles();
    await act(async () => {
      if (outcome === '成功') planA.resolve(planDetail('plan-a', '成都四日资料'));
      else planA.reject(new Error('计划 A 加载失败'));
    });
    expect(profileTitle()).toBe('大理五日资料');
  });

  it('A 仍在加载时关闭已打开的 B，A 迟到的响应不会重新打开弹窗', async () => {
    const planA = await openTwoProfiles();
    const dialog = screen.getByRole('dialog', { name: /^计划资料/ });
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭计划资料' }));
    expect(screen.queryByTestId('profile-dialog')).toBeNull();
    const more = within(screen.getByTestId('plan-card-plan-b')).getByTestId('plan-more');
    await waitFor(() => expect(document.activeElement).toBe(more));

    await act(async () => planA.resolve(planDetail('plan-a', '成都四日资料')));
    expect(screen.queryByTestId('profile-dialog')).toBeNull();
  });
});
