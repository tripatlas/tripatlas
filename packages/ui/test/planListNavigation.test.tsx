// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { OnlineServicesProvider, PlanListPage, type OnlineServices } from '../src/online/index.js';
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

function planSummary(id: string, title: string): never {
  return {
    id,
    title,
    subtitle: '',
    origin: '上海',
    destinations: ['成都'],
    date_from: '2026-05-01',
    date_to: '2026-05-04',
    travelers: 2,
    my_role: 'owner',
    latest_version_no: 1,
    itinerary_version_count: 1,
    member_count: 2,
    expense_total_cents: 12850,
    budget_estimate_yuan: 19350,
    status: 'active',
    revision: 1,
    active_version_id: 'version-1',
    created_at: '2026-04-01T00:00:00.000Z',
    updated_at: '2026-04-01T00:00:00.000Z',
  } as never;
}

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}</div>;
}

function renderList(services: OnlineServices) {
  return render(
    <OnlineServicesProvider services={services}>
      <MemoryRouter initialEntries={['/plans']}>
        <Routes>
          <Route path="/plans" element={<PlanListPage />} />
          <Route path="*" element={<LocationProbe />} />
        </Routes>
      </MemoryRouter>
    </OnlineServicesProvider>,
  );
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

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('PlanListPage 预取与导航', () => {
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
