// @vitest-environment jsdom
/**
 * 补充计划资料页：日期字段走平台日历控件，选择结果按 `YYYY-MM-DD` 保存。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import dayjs from 'dayjs';
import {
  OnlineAuthProvider,
  OnlineServicesProvider,
  PlanProfilePage,
  SessionProvider,
  createLocalAuthPort,
  type OnlinePlanDetail,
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
  title: '十二月出行',
  origin: '杭州',
  destinations: ['婺源'],
  travelers: 2,
  preferences: [],
  accommodation_standard: '',
  member_roles: [],
  notes: '',
};

function makeServices(plan: OnlinePlanDetail): {
  services: OnlineServices;
  getPlan: ReturnType<typeof vi.fn>;
  updatePlan: ReturnType<typeof vi.fn>;
} {
  const fail = vi.fn(async (): Promise<never> => {
    throw new Error('not mocked');
  });
  const base = createStubServices(fail);
  const getPlan = vi.fn(async () => plan);
  const updatePlan = vi.fn(async () => undefined);
  return {
    services: {
      ...base,
      plans: {
        ...base.plans,
        getPlan,
        updatePlan,
      },
      members: {
        ...base.members,
        listMembers: vi.fn(async () => [OWNER_MEMBER]),
      },
    },
    getPlan,
    updatePlan,
  };
}

/** 渲染资料页并等待表单出现。 */
async function renderProfile(plan: OnlinePlanDetail) {
  const state = makeServices(plan);
  render(
    <OnlineAuthProvider auth={createLocalAuthPort()}>
      <SessionProvider>
        <OnlineServicesProvider services={state.services}>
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
  return state;
}

describe('PlanProfilePage · 软键盘', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it.each([true, false])('仅窄屏随可视区移动操作栏并滚动到备注，收键盘后还原（窄屏：%s）', async (narrow) => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: narrow && query === '(max-width: 768px)',
      addListener: vi.fn(), removeListener: vi.fn(),
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    }));
    vi.stubGlobal('innerHeight', 923);
    const viewport = Object.assign(new EventTarget(), { height: 923, offsetTop: 0, scale: 1 });
    vi.stubGlobal('visualViewport', viewport);
    await renderProfile(basePlan);
    const notes = screen.getByRole('textbox', { name: /特别要求/ });
    const dialog = screen.getByRole('dialog');
    expect(dialog.contains(screen.getByRole('button', { name: '仅保存' }))).toBe(true);
    notes.scrollIntoView = vi.fn();
    notes.focus();
    viewport.height = 587;
    viewport.dispatchEvent(new Event('resize'));
    expect(dialog.style.height).toBe(narrow ? '587px' : '');
    if (narrow) expect(notes.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
    else expect(notes.scrollIntoView).not.toHaveBeenCalled();
    viewport.offsetTop = 24;
    viewport.dispatchEvent(new Event('scroll'));
    expect(dialog.style.top).toBe(narrow ? '24px' : '');
    viewport.offsetTop = 0;
    vi.stubGlobal('innerHeight', 587);
    notes.scrollIntoView = vi.fn();
    viewport.dispatchEvent(new Event('resize'));
    expect(dialog.style.height).toBe('');
    expect(notes.scrollIntoView).toHaveBeenCalledTimes(narrow ? 1 : 0);
    vi.stubGlobal('innerHeight', 923);
    viewport.height = 923;
    viewport.dispatchEvent(new Event('resize'));
    expect(dialog.style.height).toBe('');
    expect(dialog.style.top).toBe('');
  });
});

describe('PlanProfilePage · 日期控件', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('回显预设以外的偏好与住宿值，取消后可选回，修改标题不覆盖它们', async () => {
    const state = await renderProfile({ ...basePlan, preferences: ['自然风光', '美食'], accommodation_standard: '舒适型' });
    const tag = screen.getByRole('button', { name: '自然风光' });
    expect(screen.queryByRole('button', { name: '自然' })).toBeNull();
    expect(tag.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('舒适型')).toBeTruthy();
    fireEvent.click(tag);
    expect(tag.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(tag);
    fireEvent.change(screen.getByTestId('profile-title'), { target: { value: '新标题' } });
    fireEvent.click(screen.getByRole('button', { name: '仅保存' }));
    await waitFor(() => expect(state.updatePlan).toHaveBeenCalledOnce());
    const payload = state.updatePlan.mock.calls[0]![1];
    expect(payload).not.toHaveProperty('preferences');
    expect(payload).not.toHaveProperty('accommodation_standard');
  });

  it('偏好标签独立切换并向读屏报告选中状态', async () => {
    await renderProfile(basePlan);
    const nature = screen.getByRole('button', { name: '自然' });
    const food = screen.getByRole('button', { name: '美食' });
    const initial = nature.getAttribute('aria-pressed');
    const other = food.getAttribute('aria-pressed');
    fireEvent.click(nature);
    expect(nature.getAttribute('aria-pressed')).toBe(String(initial !== 'true'));
    expect(food.getAttribute('aria-pressed')).toBe(other);
    fireEvent.click(nature);
    expect(nature.getAttribute('aria-pressed')).toBe(initial);
  });

  it('通过日历选择出发 / 返回日期并保存为 YYYY-MM-DD', async () => {
    const state = await renderProfile(basePlan);
    const month = dayjs().format('YYYY-MM');

    const buttons = screen.getAllByRole('button', { name: /选择日期/ });
    fireEvent.click(buttons[0]!);
    fireEvent.click(screen.getByRole('gridcell', { name: '15' }));
    expect((screen.getByTestId('profile-date-from') as HTMLInputElement).value).toBe(
      `${dayjs().format('YYYY年MM月')}15日`,
    );

    // 返回日期不早于出发日期：15 日之前的日期不可选。
    // 注意：资料页自身现在是弹窗（role=dialog），不能用「页面上没有 dialog」判断日历已收起。
    await waitFor(() => expect(screen.queryByRole('gridcell', { name: '15' })).toBeNull());
    fireEvent.click(screen.getAllByRole('button', { name: /选择日期/ })[1]!);
    expect((screen.getByRole('gridcell', { name: '14' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('gridcell', { name: '20' }));
    expect((screen.getByTestId('profile-date-to') as HTMLInputElement).value).toBe(
      `${dayjs().format('YYYY年MM月')}20日`,
    );

    fireEvent.click(screen.getByRole('button', { name: '仅保存' }));
    await waitFor(() => expect(state.updatePlan).toHaveBeenCalled());
    expect(state.updatePlan).toHaveBeenCalledWith(
      'plan-1',
      expect.objectContaining({ date_from: `${month}-15`, date_to: `${month}-20` }),
    );
  });

  it('没有改动时不提交整张表单（避免用旧值覆盖其他端改动）', async () => {
    const state = await renderProfile(basePlan);
    fireEvent.click(screen.getByRole('button', { name: '仅保存' }));
    expect(await screen.findByText('已保存。')).toBeTruthy();
    expect(state.updatePlan).not.toHaveBeenCalled();
  });

  it('返回日期早于出发日期时保存仍给出校验提示', async () => {
    const state = await renderProfile({
      ...basePlan,
      date_from: '2026-12-16',
      date_to: '2026-12-10',
    });
    expect((screen.getByTestId('profile-date-from') as HTMLInputElement).value).toBe(
      '2026年12月16日',
    );
    expect((screen.getByTestId('profile-date-to') as HTMLInputElement).value).toBe(
      '2026年12月10日',
    );

    fireEvent.click(screen.getByRole('button', { name: '仅保存' }));
    expect(await screen.findByText('返回日期不能早于出发日期')).toBeTruthy();
    expect(state.updatePlan).not.toHaveBeenCalled();
  });
});
