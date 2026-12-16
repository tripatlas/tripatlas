/**
 * 导入页 = 检查站（b）测试。
 * ---------------------------------------------------------------
 * 证明：
 * 1. 只给三档结论（能采纳 / 要确认 / 认不出），界面不出现内部术语；
 * 2. 「认不出」也不丢原文，能一键下载；
 * 3. 采用时**统一走草稿**（先建草稿再采纳，能采纳直通 / 要确认跳评审）；
 * 4. 拖入后立刻有「识别中」反馈。
 */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { SessionProvider } from '../src/hooks/useSession';
import { ImportPage } from '../src/pages/ImportPage';
import { draftsApi } from '../src/services/http/drafts';
import { getPlan } from '../src/services/http/onlineApi';
import type { TripData } from '@tripatlas/shared/types';

vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

/** 权限打桩：当前用户视为拥有者（隔离「是否登录/拥有者」维度）。 */
vi.mock('../../../packages/ui/src/online/hooks/usePermissions', () => ({
  usePermissions: () => ({
    role: 'owner',
    isMember: true,
    isOwner: true,
    isAdmin: false,
    isParticipant: false,
    isSuperAdmin: false,
    capabilities: [],
    can: () => true,
    canEditExpense: () => true,
    canDeleteExpense: () => true,
    members: [],
    loading: false,
    error: null,
    refresh: async () => undefined,
  }),
}));

vi.mock('../src/services/http/onlineApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/http/onlineApi')>();
  return {
    ...actual,
    getPlan: vi.fn(async () => ({
      id: 'plan_m4b',
      title: '样例计划',
      origin: '昆明',
      destinations: ['大理'],
      travelers: 2,
      date_from: '2031-05-01',
      date_to: '2031-05-03',
      preferences: [],
      accommodation_standard: '',
      member_roles: [],
      notes: '',
      owner_user_id: 'u1',
      created_at: '2031-01-01T00:00:00.000Z',
      updated_at: '2031-01-01T00:00:00.000Z',
    })),
  };
});

vi.mock('../src/services/http/drafts', () => ({
  draftsApi: {
    create: vi.fn(async () => ({ id: 'draft_1', base_version_no: 3, status: 'pending' })),
    adopt: vi.fn(async () => ({ draft: { id: 'draft_1' }, version: { id: 'iv_1', version_no: 4 } })),
    get: vi.fn(),
    list: vi.fn(async () => []),
    reject: vi.fn(),
  },
}));

/** 一份干净的小行程（能采纳档）。 */
function cleanTrip(): TripData {
  return {
    contract_version: '1.0',
    renderer_version: '1.1',
    title: '大理三日',
    subtitle: '昆明出发 · 3 天',
    meta: {
      travelers: 2,
      origin: '昆明',
      destinations: ['大理'],
      date_from: '',
      date_to: '',
      days: 1,
      nights: 0,
    },
    overview: { kpis: [], route: [], decisions: [] },
    stays: [],
    reminders: [],
    days: [
      {
        day_no: 1,
        title: '抵达大理',
        place_keys: [],
        slots: { morning: '集合', afternoon: '古城', evening: '夜游' },
      },
    ],
    places: [],
    place_infos: {},
    ratings: {},
    meals: {},
    segments: [],
    transit_details: {},
    budget_items: [],
  };
}

/** 渲染导入页（带一个假的行程页作为跳转落点）。 */
function renderPage(): void {
  render(
    <MemoryRouter initialEntries={['/plans/plan_m4b/import']}>
      <SessionProvider>
        <Routes>
          <Route path="/plans/:planId/import" element={<ImportPage />} />
          <Route path="/plans/:planId/itinerary" element={<div>行程页落点</div>} />
          <Route path="/plans/:planId/drafts/:draftId" element={<div>评审页落点</div>} />
        </Routes>
      </SessionProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('检查站 · 三档结论', () => {
  it('干净的行程文件 → 能采纳，点「用这版」先建草稿再采纳并跳转', async () => {
    renderPage();
    const textarea = await screen.findByTestId('import-textarea');
    fireEvent.change(textarea, { target: { value: JSON.stringify({ trip: cleanTrip() }) } });

    await waitFor(() => expect(screen.getByTestId('inbox-tier').textContent).toBe('能采纳'));
    fireEvent.click(screen.getByTestId('inbox-adopt'));

    await waitFor(() => expect(draftsApi.create).toHaveBeenCalledTimes(1));
    const createArg = vi.mocked(draftsApi.create).mock.calls[0]?.[1];
    expect(createArg?.payload).toMatchObject({ title: '样例计划', days: expect.any(Array) });
    expect(createArg?.payload).not.toHaveProperty('trip');
    expect(draftsApi.adopt).toHaveBeenCalledWith('draft_1');
    await waitFor(() => expect(screen.getByText('行程页落点')).toBeTruthy());
    expect(getPlan).toHaveBeenCalledWith('plan_m4b');
  });

  it('散文 → 认不出，且原文可以一键下载', async () => {
    renderPage();
    const textarea = await screen.findByTestId('import-textarea');
    fireEvent.change(textarea, {
      target: { value: '今天天气不错，我们去吃了碗米线，回来路上买了点水果。' },
    });

    await waitFor(() => expect(screen.getByTestId('inbox-tier').textContent).toBe('认不出'));
    expect(screen.queryByTestId('inbox-adopt')).toBeNull();

    const createObjectUrl = vi.fn(() => 'blob:mock');
    const revokeObjectUrl = vi.fn();
    Object.assign(URL, { createObjectURL: createObjectUrl, revokeObjectURL: revokeObjectUrl });
    // jsdom 未实现真实导航：锚点 click 会触发 "Not implemented: navigation" 噪声，
    // 这里只观测「生成并点击下载锚点」的行为，屏蔽导航本身。
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);
    fireEvent.click(screen.getByTestId('inbox-download'));
    expect(createObjectUrl).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    clickSpy.mockRestore();
  });

  it('自然语言日程 → 要确认，并列出缺什么', async () => {
    renderPage();
    const textarea = await screen.findByTestId('import-textarea');
    fireEvent.change(textarea, { target: { value: 'D1 上午 昆明出发，下午到大理' } });

    await waitFor(() => expect(screen.getByTestId('inbox-tier').textContent).toBe('要确认'));
    expect(screen.getByTestId('inbox-issues').textContent).toContain('地点');
  });

  it('拖入文件后立刻出现「识别中」', async () => {
    renderPage();
    const drop = await screen.findByTestId('inbox-drop');
    const file = new File([JSON.stringify({ trip: cleanTrip() })], 'trip.json', {
      type: 'application/json',
    });
    Object.assign(file, { text: async () => JSON.stringify({ trip: cleanTrip() }) });

    fireEvent.dragOver(drop);
    fireEvent.drop(drop, { dataTransfer: { files: [file] } });
    expect(screen.getByTestId('inbox-recognizing')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('inbox-tier').textContent).toBe('能采纳'));
  });
});

describe('检查站 · 统一走草稿', () => {
  it('要确认档 → 只建草稿、不采纳，跳评审页', async () => {
    renderPage();
    const textarea = await screen.findByTestId('import-textarea');
    fireEvent.change(textarea, { target: { value: 'D1 上午 昆明出发，下午到大理' } });

    await waitFor(() => expect(screen.getByTestId('inbox-tier').textContent).toBe('要确认'));
    fireEvent.click(screen.getByTestId('inbox-review'));

    await waitFor(() => expect(draftsApi.create).toHaveBeenCalledTimes(1));
    expect(draftsApi.adopt).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByText('评审页落点')).toBeTruthy());
  });
});

describe('检查站 · 文案门禁', () => {
  it('页面上不出现内部术语', async () => {
    renderPage();
    const textarea = await screen.findByTestId('import-textarea');
    fireEvent.change(textarea, { target: { value: JSON.stringify({ trip: cleanTrip() }) } });
    await waitFor(() => expect(screen.getByTestId('inbox-tier')).toBeTruthy());

    const body = document.body.textContent ?? '';
    for (const word of ['P1', 'P2', 'P3', 'L0', 'L1', 'L2', 'L3', '降级通道', '契约包', '指纹', 'JSON Patch']) {
      expect(body).not.toContain(word);
    }
  });
});
