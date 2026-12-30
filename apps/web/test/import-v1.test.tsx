/**
 * 导入页（行程 JSON 唯一入口）Web 流程：
 * 粘贴/选择 JSON → 本地校验预览 → 无生效版本可直接采纳或先存草稿；已有行程只生成草稿进确认页；
 * 非法 JSON 与非 v1 载荷被明确拦截。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import { App, router } from '../src/App';
import { saveItineraryVersion } from '../src/services/http/onlineApi';
import { persistSession } from './support/data/session';
import { fakeServer, type FakeMember, type FakePlan } from './support/fakeServer';
import type { Trip } from '@tripatlas/core';

const PLAN_ID = 'plan_import';

const TRIP_V1: Trip = {
  v: 1,
  title: '婺源一日',
  places: {
    home: { name: '杭州', type: 'city', city: '杭州' },
    wuyuan: { name: '婺源', type: 'spot', city: '婺源' },
  },
  days: [
    {
      title: '杭州往返婺源',
      steps: [
        {
          id: 'd1-1',
          place: 'wuyuan',
          slot: 'morning',
          do: '游览婺源',
          move: { mode: 'rail', how: '高铁 杭州→婺源' },
        },
        {
          id: 'd1-2',
          place: 'home',
          slot: 'evening',
          do: '返回杭州',
          move: { mode: 'rail', how: '高铁 婺源→杭州' },
        },
      ],
    },
  ],
};

function loginAt(email: string): string {
  const { token, user } = fakeServer.loginAs(email);
  persistSession({ token, user });
  return user.id;
}

function seedPlan(userId: string): void {
  const plan: FakePlan = {
    id: PLAN_ID,
    owner_user_id: userId,
    name: '婺源计划',
    origin: '杭州',
    destinations: ['婺源'],
    headcount: 1,
    preferences: {},
    revision: 1,
    status: 'active',
    created_at: '2031-01-01T00:00:00.000Z',
    updated_at: '2031-01-01T00:00:00.000Z',
  };
  const member: FakeMember = {
    id: 'mem_import',
    plan_id: PLAN_ID,
    user_id: userId,
    display_name: '拥有者',
    role: 'owner',
    contact: 'none',
    joined_at: '2031-01-01T00:00:00.000Z',
    status: 'active',
    seq: 1,
  };
  fakeServer.seed({ plans: [plan], members: [member] });
}

async function openImportPage(): Promise<HTMLTextAreaElement> {
  render(<App />);
  await waitFor(() => expect(screen.getByText('我的旅行计划')).toBeTruthy(), { timeout: 10000 });
  await router.navigate(`/plans/${PLAN_ID}/import`);
  return (await screen.findByPlaceholderText(/粘贴完整行程 JSON/, {}, { timeout: 10000 })) as HTMLTextAreaElement;
}

describe('行程 JSON 导入页', () => {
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

  it('无生效版本：粘贴合法 v1 → 预览并「确认导入」直接采纳为 v1 版本', { timeout: 30000 }, async () => {
    const userId = loginAt('owner@example.com');
    seedPlan(userId);
    const textarea = await openImportPage();
    await waitFor(() => expect(textarea.placeholder).toContain('粘贴完整行程 JSON'));
    fireEvent.change(textarea, { target: { value: JSON.stringify(TRIP_V1) } });

    const result = await screen.findByTestId('import-result');
    expect(result.textContent).toContain('婺源一日');
    expect(result.textContent).toContain('行程校验通过：1 天 · 2 个地点');
    expect(document.body.textContent).toContain('当前计划尚无行程：可直接确认导入。');
    // 导入前完整只读预览（同源渲染器），而不是只看标题和校验摘要
    const preview = await screen.findByTestId('import-preview');
    expect(preview.textContent).toContain('行程预览');
    expect(preview.textContent).toContain('婺源');
    expect(preview.textContent).toContain('杭州往返婺源');
    expect(preview.querySelector('[data-testid="preview-after"]')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '确认导入' }));
    await waitFor(() => expect(fakeServer.state.versions).toHaveLength(1), { timeout: 10000 });
    const version = fakeServer.state.versions[0]!;
    expect(version.version_no).toBe(1);
    // 真源只存行程；展示视图由编译产出
    expect(version.trip?.v).toBe(1);
    expect(version.trip?.title).toBe('婺源一日');
    expect(version.data['title']).toBe('婺源一日');
    expect(Array.isArray(version.data['budget_items'])).toBe(true);
    expect(version.data['meta']).toMatchObject({ origin: '杭州', destinations: ['婺源'], days: 1 });
    expect(fakeServer.state.drafts[0]?.trip.v).toBe(1);
    expect(fakeServer.state.drafts[0]?.status).toBe('adopted');
  });

  it('已有生效版本：只允许「生成草稿并去确认」，草稿以当前版本为基准', { timeout: 30000 }, async () => {
    const userId = loginAt('owner@example.com');
    seedPlan(userId);
    const base = await saveItineraryVersion({ planId: PLAN_ID, trip: TRIP_V1, source: 'import' });

    const textarea = await openImportPage();
    await waitFor(() => expect(textarea.placeholder).toContain('粘贴完整行程 JSON'));
    await waitFor(() => expect(screen.getByText(/当前计划已有行程：导入会先生成草稿/)).toBeTruthy());
    fireEvent.change(textarea, {
      target: { value: JSON.stringify({ ...TRIP_V1, title: '婺源慢游', days: [{ ...TRIP_V1.days[0]!, title: '慢游婺源' }] }) },
    });

    const result = await screen.findByTestId('import-result');
    expect(result.textContent).toContain('婺源慢游');
    expect(screen.queryByRole('button', { name: '确认导入' })).toBeNull();

    fakeServer.failNext(
      ({ method, path }) => method === 'POST' && path === `/api/plans/${PLAN_ID}/drafts`,
      { status: 500, code: 'INTERNAL_ERROR', message: '创建草稿失败，请重试' },
    );
    const submit = screen.getByRole('button', { name: '生成草稿并去确认' });
    const input = textarea.value;
    fireEvent.click(submit);
    const failure = await screen.findByRole('alert');
    expect(document.activeElement).toBe(failure);
    expect(failure.textContent).toContain('创建草稿失败');
    expect(textarea.value).toBe(input);
    expect(fakeServer.state.drafts).toHaveLength(0);
    fireEvent.click(submit);
    await waitFor(() => expect(fakeServer.state.drafts).toHaveLength(1), { timeout: 10000 });
    expect(fakeServer.state.drafts[0]?.status).toBe('pending');
    expect(fakeServer.state.drafts[0]?.base_version_id).toBe(base.id);
    expect(fakeServer.state.drafts[0]?.trip.v).toBe(1);
    expect(fakeServer.state.drafts[0]?.trip.title).toBe('婺源慢游');
    expect(fakeServer.state.versions).toHaveLength(1);
    await waitFor(() => expect(screen.getByTestId('draft-workspace')).toBeTruthy(), { timeout: 10000 });
    // 新工作台默认仅查看；状态为待应用且不展示版本号
    expect(screen.getByTestId('draft-mode-itinerary').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('draft-itinerary-pane')).toBeTruthy();
    expect(screen.getByTestId('draft-workspace-status').textContent).toBe('待应用');
    expect(screen.getByTestId('draft-workspace').textContent).not.toMatch(/v\d+/);

    // 对比默认以创建草稿时的基准行程为对象
    fireEvent.click(screen.getByTestId('draft-mode-compare'));
    await waitFor(() => {
      const base = screen.getByTestId('draft-compare-base');
      expect(base.getAttribute('aria-pressed')).toBe('true');
      expect(base.textContent).toContain('创建时行程');
      expect(screen.getByTestId('draft-compare-current').getAttribute('aria-pressed')).toBe('false');
    });
    expect(await screen.findByTestId('draft-compare-summary')).toBeTruthy();
  });

  it('无生效版本选择「先存草稿」：落草稿不落版本，并进入确认页', { timeout: 30000 }, async () => {
    const userId = loginAt('owner@example.com');
    seedPlan(userId);
    const textarea = await openImportPage();
    await waitFor(() => expect(screen.getByText(/当前计划尚无行程/)).toBeTruthy());
    fireEvent.change(textarea, { target: { value: JSON.stringify(TRIP_V1) } });
    await screen.findByTestId('import-result');

    fireEvent.click(screen.getByRole('button', { name: '先存草稿' }));
    await waitFor(() => expect(fakeServer.state.drafts).toHaveLength(1), { timeout: 10000 });
    expect(fakeServer.state.drafts[0]?.status).toBe('pending');
    expect(fakeServer.state.drafts[0]?.base_version_id).toBeNull();
    expect(fakeServer.state.versions).toHaveLength(0);
    await waitFor(() => expect(screen.getByTestId('draft-workspace')).toBeTruthy(), { timeout: 10000 });
    expect(screen.getByTestId('draft-mode-itinerary').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('draft-itinerary-pane')).toBeTruthy();
    expect(screen.getByTestId('draft-workspace-status').textContent).toBe('待应用');

    // 首版草稿没有基准：对比只能对当前行程，且当前尚无行程时给出提示
    fireEvent.click(screen.getByTestId('draft-mode-compare'));
    await waitFor(() => {
      expect(screen.getByTestId('draft-compare-current').getAttribute('aria-pressed')).toBe('true');
    });
    expect((screen.getByTestId('draft-compare-base') as HTMLButtonElement).disabled).toBe(true);
    expect(await screen.findByTestId('draft-compare-no-current')).toBeTruthy();
  });

  it('非法 JSON、旧格式和校验失败时可定位错误，不能导入或存草稿', { timeout: 30000 }, async () => {
    function checkErrorAction() {
      expect(screen.queryByRole('button', { name: '确认导入' })).toBeNull();
      expect(screen.queryByRole('button', { name: '先存草稿' })).toBeNull();
      const action = screen.getByRole('button', { name: '查看错误' });
      action.focus();
      fireEvent.click(action);
      expect(document.activeElement?.id).toBe('import-validation-error');
      expect(fakeServer.state.drafts).toHaveLength(0);
      expect(fakeServer.state.versions).toHaveLength(0);
    }

    const userId = loginAt('owner@example.com');
    seedPlan(userId);
    const textarea = await openImportPage();
    await waitFor(() => expect(screen.getByText(/当前计划尚无行程/)).toBeTruthy());

    fireEvent.change(textarea, { target: { value: '不是 JSON' } });
    const result = await screen.findByTestId('import-result');
    expect(result.textContent).toContain('不是合法的 JSON');
    expect(screen.queryByTestId('import-preview')).toBeNull();
    checkErrorAction();

    // 旧版 TripData 视图（没有 v: 1）不是合法作者态
    fireEvent.change(textarea, {
      target: {
        value: JSON.stringify({
          contract_version: '2.0',
          title: '旧格式',
          meta: { origin: '杭州', destinations: ['婺源'], days: 1 },
          days: [{ day_no: 1, title: '旧', place_keys: [], slots: { morning: 'a', afternoon: 'b', evening: 'c' } }],
          places: [],
        }),
      },
    });
    await waitFor(() => expect(screen.getByTestId('import-result').textContent).toContain('不是有效的行程数据'));
    checkErrorAction();

    // 校验失败（末日没有返程交通）→ 展示具体校验信息，不能提交
    const broken: Trip = {
      ...TRIP_V1,
      days: [{ title: '没有返程', steps: [TRIP_V1.days[0]!.steps[0]!] }],
    };
    fireEvent.change(textarea, { target: { value: JSON.stringify(broken) } });
    await waitFor(() => expect(screen.getByTestId('import-result').textContent).toContain('校验未通过'));
    checkErrorAction();
  });
});

describe('导入页导航与返回来源', () => {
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

  it('导入页导航高亮归属生成行程，返回按钮按来源回到生成行程页', { timeout: 30000 }, async () => {
    const userId = loginAt('owner@example.com');
    seedPlan(userId);
    render(<App />);
    await waitFor(() => expect(document.querySelector('.ta-shell')).toBeTruthy(), { timeout: 10000 });
    await router.navigate('/templates?mode=template&plan=plan_import');
    await router.navigate(`/plans/${PLAN_ID}/import`, {
      state: { origin: ['/templates?mode=template&plan=plan_import'] },
    });
    expect(await screen.findByTestId('import-page')).toBeTruthy();
    const activeLinks = Array.from(document.querySelectorAll('a[aria-current="page"]'));
    expect(activeLinks.length).toBeGreaterThan(0);
    expect(activeLinks.every((link) => (link.textContent ?? '').includes('生成行程'))).toBe(true);
    fireEvent.click(screen.getByTestId('import-back'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/templates'), { timeout: 10000 });
    expect(router.state.location.search).toContain('plan=plan_import');
  });
});
