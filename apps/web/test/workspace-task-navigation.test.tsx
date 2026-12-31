/**
 * 任务页导航契约：生成行程页 URL 同步、路由外表单恢复与来源返回。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import {
  OnlineAuthProvider,
  OnlineServicesProvider,
  SessionProvider,
  TemplatePage,
  createLocalAuthPort,
  type OnlineServices,
} from '@tripatlas/ui/online';
import { createStubServices } from '../../../packages/ui/test/support/serviceStubs';
import { makePlan } from './support/editHarness';

vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

const AUTH = createLocalAuthPort();

function makeServices(): OnlineServices {
  const plan = { ...makePlan(), id: 'plan_edit', owner_user_id: 'local-owner', title: '模板计划' };
  const fail = vi.fn(async (): Promise<never> => {
    throw new Error('not mocked');
  });
  const base = createStubServices(fail);
  return {
    ...base,
    plans: {
      ...base.plans,
      listPlans: vi.fn(async () => [plan as never]),
      getPlan: vi.fn(async () => plan as never),
    },
    members: {
      ...base.members,
      listMembers: vi.fn(async () => []),
    },
  } as unknown as OnlineServices;
}

function LocationProbe(): JSX.Element {
  const location = useLocation();
  return (
    <output data-testid="task-location" data-search={location.search}>
      {location.pathname}
    </output>
  );
}

function renderTemplate(entry: string | { pathname: string; search?: string; state?: unknown }): ReturnType<typeof render> {
  return render(
    <OnlineAuthProvider auth={AUTH}>
      <SessionProvider>
        <OnlineServicesProvider services={makeServices()}>
          <MemoryRouter initialEntries={[entry]}>
            <Routes>
              <Route path="/templates" element={<TemplatePage />} />
              <Route path="/plans/:planId/itinerary" element={<div data-testid="itinerary-target" />} />
              <Route path="/plans" element={<div data-testid="plans-target" />} />
            </Routes>
            <LocationProbe />
          </MemoryRouter>
        </OnlineServicesProvider>
      </SessionProvider>
    </OnlineAuthProvider>,
  );
}

afterEach(() => {
  cleanup();
});

describe('TemplatePage 任务页状态与 URL', () => {
  it('模式/计划/补充要求写入 URL，并在卸载重进后由路由外 store 恢复', async () => {
    const view = renderTemplate('/templates');
    await waitFor(() =>
      expect(screen.getByTestId('task-location').dataset.search).toContain('plan=plan_edit'),
    );

    fireEvent.click(await screen.findByTestId('generate-mode-template'));
    await waitFor(() =>
      expect(screen.getByTestId('task-location').dataset.search).toContain('mode=template'),
    );
    const extra = await screen.findByTestId('template-extra');
    fireEvent.change(extra, { target: { value: '看日落' } });
    await waitFor(() =>
      expect(screen.getByTestId('task-location').dataset.search).toContain(
        `extra=${encodeURIComponent('看日落')}`,
      ),
    );
    view.unmount();

    renderTemplate('/templates');
    const restoredExtra = await screen.findByTestId('template-extra');
    await waitFor(() => expect((restoredExtra as HTMLInputElement).value).toBe('看日落'));
    await waitFor(() => {
      const search = screen.getByTestId('task-location').dataset.search ?? '';
      expect(search).toContain('mode=template');
      expect(search).toContain('plan=plan_edit');
    });
  });

  it('从计划任务进入时只有一个标明来源的页头返回按钮，点击回到来源行程', async () => {
    renderTemplate({
      pathname: '/templates',
      search: '?plan=plan_edit',
      state: { returnTo: '/plans/plan_edit/itinerary', returnKey: 'return-key-1' },
    });
    await screen.findByRole('heading', { name: '生成行程' });
    const back = screen.getByRole('button', { name: /^返回/ });
    expect(back.getAttribute('aria-label')).toBe('返回行程');
    fireEvent.click(back);
    await waitFor(() =>
      expect(screen.getByTestId('task-location').textContent).toBe('/plans/plan_edit/itinerary'),
    );
    expect(screen.getByTestId('itinerary-target')).toBeTruthy();
  });

  it('直接打开 /templates 时页头返回回到计划列表', async () => {
    renderTemplate('/templates');
    await waitFor(() => expect(screen.getByTestId('task-location').dataset.search).toContain('plan='));
    fireEvent.click(screen.getByTestId('template-back'));
    await waitFor(() => expect(screen.getByTestId('plans-target')).toBeTruthy());
  });
});
