/**
 * 草稿工作台核心行为：
 * - 头部信息 / 操作、默认仅查看、点「编辑」进入显式编辑会话（保存 / 取消 / 撤销重做，未保存离开确认）；
 * - 未编辑隐藏行程字段和坐标编辑入口；坐标确认后独立自动保存；
 * - 对比默认基准行程、可切当前行程、逐项「去修改」回可编辑模式；
 * - 基准只在对比页顶部选择一次、无基准草稿、过期/已处理/无权限只读；
 * - 草稿地图入口、丢弃确认与读取失败重试；草稿内不出现记一笔/分享/存档与版本号。
 */
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import {
  DraftWorkspacePage as SharedDraftWorkspacePage,
  OnlineAuthProvider,
  SessionProvider,
  TEXT_INPUT_TESTID,
  createLocalAuthPort,
} from '@tripatlas/ui/online';
import { compileStoredTrip } from '@tripatlas/core/trip';
import { TestServices } from './support/webHarness';
import { draftsApi, type DraftView } from '../src/services/http/drafts';
import {
  getActiveItinerary,
  getPlan,
  getVersionDetail,
  listMembers,
  listVersions,
} from '../src/services/http/onlineApi';
import type { ItineraryVersionDetail, Member, Plan } from '@tripatlas/ui/online';
import type { Trip, TripData } from '@tripatlas/core';

vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

vi.mock('../src/services/http/drafts', () => ({
  draftsApi: {
    get: vi.fn(),
    adopt: vi.fn(),
    reject: vi.fn(),
    discard: vi.fn(),
    create: vi.fn(),
    list: vi.fn(async () => []),
    update: vi.fn(),
    applyPreview: vi.fn(),
    apply: vi.fn(),
    geocode: vi.fn(),
  },
}));

vi.mock('../src/services/http/onlineApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/http/onlineApi')>();
  return {
    ...actual,
    getPlan: vi.fn(),
    getActiveItinerary: vi.fn(),
    getVersionDetail: vi.fn(),
    listMembers: vi.fn(),
    listVersions: vi.fn(),
    adoptDraft: vi.fn(),
    saveItineraryVersion: vi.fn(),
    restoreItineraryVersion: vi.fn(),
  };
});

vi.mock('../src/services/http/archives', () => ({
  archivesApi: {
    list: vi.fn(async () => []),
    create: vi.fn(),
    restore: vi.fn(),
    promote: vi.fn(),
    delete: vi.fn(),
  },
}));

const localAuth = createLocalAuthPort();

const PLAN: Plan = {
  id: 'plan_1',
  owner_user_id: 'local-owner',
  title: '云岭计划',
  origin: '杭州',
  destinations: ['云岭'],
  date_from: '2031-05-01',
  date_to: '2031-05-01',
  travelers: 2,
  preferences: [],
  accommodation_standard: '中档',
  member_roles: [],
  notes: '',
  created_at: '2031-05-01T00:00:00.000Z',
  updated_at: '2031-05-01T00:00:00.000Z',
};

function makeTrip(): Trip {
  return {
    v: 1,
    title: '云岭行程',
    places: {
      home: { name: '杭州', type: 'city', city: '杭州' },
      yunling: { name: '云岭古城', type: 'spot', city: '云岭' },
    },
    days: [
      {
        title: '杭州往返云岭',
        steps: [
          {
            id: 'd1-1',
            place: 'yunling',
            slot: 'morning',
            do: '游览云岭古城',
            move: { mode: 'rail', how: '高铁 杭州→云岭' },
          },
          {
            id: 'd1-2',
            place: 'home',
            slot: 'evening',
            do: '返回杭州',
            move: { mode: 'rail', how: '高铁 云岭→杭州' },
          },
        ],
      },
    ],
    reminders: [{ category: '订票时机', text: '提前订票' }],
  };
}

function draftTrip(): Trip {
  const trip = makeTrip();
  trip.title = '云岭慢游';
  trip.days[0]!.steps[0]!.do = '游览云岭古城墙';
  trip.reminders = [{ category: '穿衣', text: '带外套' }];
  return trip;
}

function compileView(trip: Trip): TripData {
  return compileStoredTrip(trip, PLAN).view;
}

function makeVersion(id: string, versionNo: number, trip: Trip): ItineraryVersionDetail {
  return {
    id,
    plan_id: 'plan_1',
    version_no: versionNo,
    data: compileView(trip),
    trip,
    phases: [],
    created_at: '2031-05-01T00:00:00.000Z',
    source: 'manual',
    is_active: true,
  };
}

function makeDraft(overrides: Partial<DraftView> = {}): DraftView {
  const trip = overrides.trip ?? draftTrip();
  return {
    id: 'draft_1',
    plan_id: 'plan_1',
    title: trip.title,
    base_version_id: 'iv_5',
    base_version_no: 5,
    status: 'pending',
    source_channel: 'platform_ai',
    created_at: '2031-05-01T00:00:00.000Z',
    updated_at: '2031-05-01T00:00:00.000Z',
    expires_at: '2099-12-31T00:00:00.000Z',
    expired: false,
    adopted_version_id: null,
    issues_count: 0,
    payload: compileView(trip),
    trip,
    issues: [],
    reply: null,
    created_by: 'local-owner',
    conflict: null,
    diff: null,
    conflict_diff: null,
    ...overrides,
  };
}

function ownerMember(): Member {
  return {
    id: 'mem_1',
    plan_id: 'plan_1',
    user_id: 'local-owner',
    display_name: '我',
    role: 'owner',
    contact: 'none',
    joined_at: '2031-05-01T00:00:00.000Z',
    status: 'active',
    seq: 1,
  };
}

function Providers({ children }: { children: ReactNode }): JSX.Element {
  return (
    <OnlineAuthProvider auth={localAuth}>
      <SessionProvider>
        <TestServices>{children}</TestServices>
      </SessionProvider>
    </OnlineAuthProvider>
  );
}

const DraftWorkspacePage = SharedDraftWorkspacePage;

type Entry = string | { pathname: string; state?: Record<string, unknown> };

function renderWorkspace(
  entry: Entry | Entry[] = '/plans/plan_1/drafts/draft_1',
  initialDraft?: DraftView,
): ReturnType<typeof render> {
  const initialEntries = Array.isArray(entry) ? entry : [entry];
  const initialData = initialDraft ? {
    initialPlan: PLAN,
    initialMembers: [ownerMember()],
    initialDraft,
    initialCurrentDetail: makeVersion('iv_7', 7, draftTrip()),
  } : {};
  return render(
    <Providers>
      <MemoryRouter initialEntries={initialEntries}>
        <Routes>
          <Route path="/plans/:planId/drafts/:draftId" element={<DraftWorkspacePage {...initialData} />} />
          <Route
            path="/plans/:planId/drafts"
            element={<div data-testid="drafts-list-placeholder">草稿列表占位</div>}
          />
        </Routes>
      </MemoryRouter>
    </Providers>,
  );
}

function textHostOfEid(root: ParentNode, eid: string): HTMLElement {
  const anchor = root.querySelector<HTMLElement>(`[data-eid="${eid}"]`);
  if (!anchor) throw new Error(`找不到锚点：${eid}`);
  if (anchor.tagName === 'LI') {
    const paragraph = anchor.querySelector<HTMLElement>('p');
    if (!paragraph) throw new Error(`锚点内没有正文：${eid}`);
    return paragraph;
  }
  return anchor;
}

async function waitEditable(container: HTMLElement): Promise<HTMLElement> {
  await waitFor(() => {
    expect(container.querySelector('[data-eid="day:1:slot:morning"]')).not.toBeNull();
  });
  const toggle = screen.queryByTestId('draft-edit-toggle');
  if (toggle) fireEvent.click(toggle);
  await waitFor(() => {
    const host = container.querySelector<HTMLElement>('.trip-render-host');
    expect(host?.getAttribute('data-ta-editing')).toBe('1');
    expect(container.querySelector('[data-eid="day:1:slot:morning"]')).not.toBeNull();
  });
  return textHostOfEid(container, 'day:1:slot:morning');
}

function editSlot(host: HTMLElement, text: string): void {
  fireEvent.click(host);
  fireEvent.click(screen.getByTestId('ti-inline-edit-trigger'));
  const input = screen.getByTestId(TEXT_INPUT_TESTID) as HTMLInputElement;
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: 'Enter' });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getPlan).mockResolvedValue(PLAN);
  vi.mocked(listMembers).mockResolvedValue([ownerMember()]);
  vi.mocked(getActiveItinerary).mockResolvedValue(makeVersion('iv_7', 7, draftTrip()));
  vi.mocked(getVersionDetail).mockResolvedValue(makeVersion('iv_5', 5, makeTrip()));
  vi.mocked(listVersions).mockResolvedValue([]);
  vi.mocked(draftsApi.list).mockResolvedValue([]);
  vi.mocked(draftsApi.get).mockResolvedValue(makeDraft());
  vi.mocked(draftsApi.update).mockImplementation(async (_draftId, trip) => ({
    ...makeDraft(),
    trip,
    payload: compileView(trip),
    updated_at: '2031-05-02T00:00:00.000Z',
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('草稿工作台 · 头部与编辑行程', () => {
  it('显示返回/标题/隐私提示/状态/过期与底部操作；默认仅查看，点编辑进入编辑且不出现记一笔、分享、存档与版本号', async () => {
    const { container } = renderWorkspace();
    await screen.findByTestId('draft-workspace');
    await screen.findByTestId('draft-apply-open');

    const back = screen.getByTestId('draft-workspace-back');
    expect(back.getAttribute('aria-label')).toBe('返回草稿列表');
    expect(back.textContent).toBe('');
    expect(screen.getByTestId('draft-workspace-title').textContent).toBe('云岭计划 · 草稿');
    expect(screen.getByTestId('draft-privacy-hint').textContent).toContain('仅自己可见');
    expect(screen.getByTestId('draft-workspace-status').textContent).toBe('待应用');
    const expiry = screen.getByTestId('draft-workspace-expiry');
    expect(expiry.textContent).toContain('将于 2099-12-31 过期');
    expect(expiry.textContent).toContain('仅在编辑或应用后顺延');

    // 默认行程模式、仅查看：编辑/坐标入口不显影，保存状态也不占位。
    expect(screen.getByTestId('draft-mode-itinerary').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('draft-mode-compare').getAttribute('aria-selected')).toBe('false');
    expect(screen.getByTestId('draft-itinerary-pane')).toBeTruthy();
    expect(screen.queryByTestId('draft-compare-pane')).toBeNull();
    const canvas = screen.getByTestId('itinerary-canvas');
    expect(canvas.getAttribute('data-can-edit')).toBe('0');
    const editToggle = screen.getByTestId('draft-edit-toggle');
    expect(editToggle.getAttribute('aria-label')).toBe('开启编辑');
    expect(editToggle.getAttribute('aria-pressed')).toBe('false');
    expect(editToggle.querySelector('svg')).toBeTruthy();
    expect(screen.getByTestId('draft-only-view-hint').textContent).toContain('仅查看模式');
    expect(screen.queryByTestId('draft-save-status')).toBeNull();
    await waitFor(() =>
      expect(container.querySelector('.trip-render-host')?.getAttribute('data-ta-editing')).toBeNull(),
    );
    expect(container.querySelector('[data-testid="ti-edit-row-edit"]')).toBeNull();
    expect(container.querySelector('[data-coord-overlay]')).toBeNull();

    fireEvent.click(editToggle);
    await waitEditable(container);
    expect(container.querySelector('[data-coord-overlay]')).not.toBeNull();
    // 与行程页共用同一套编辑工具栏：无「编辑/完成」切换，改为撤销重做图标 + 取消/保存文字按钮。
    expect(screen.queryByTestId('draft-edit-toggle')).toBeNull();
    expect(screen.queryByTestId('draft-edit-undo')).toBeNull();
    expect(screen.getByTestId('draft-edit-cancel').textContent).toBe('取消');
    expect(screen.getByTestId('draft-edit-save').textContent).toBe('保存');
    expect((screen.getByTestId('draft-edit-save') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('itinerary-canvas').getAttribute('data-can-edit')).toBe('1');
    // 进入编辑但尚未修改时不应提示「已保存」。
    expect(screen.queryByTestId('draft-save-status')).toBeNull();
    expect(container.querySelector('[data-testid="ti-edit-row-edit"]')).not.toBeNull();

    // 操作位于底部流程 dock，不在页头
    const actions = screen.getByTestId('draft-workspace-actions');
    expect(actions.className).toContain('ta-workspace__dock');
    expect(actions.className).not.toContain('--flow');
    expect(actions.closest('.ta-workspace__head')).toBeNull();
    expect(within(actions).getByTestId('draft-ai-rework').textContent).toBe('让 AI 再改');
    expect(within(actions).getByTestId('draft-discard').textContent).toBe('丢弃草稿');
    expect(within(actions).getByTestId('draft-apply-open').textContent).toBe('应用到当前行程');

    // 草稿里没有记一笔 / 分享 / 存档入口
    expect(container.querySelector('[data-testid="record-button"]')).toBeNull();
    expect(container.querySelector('[data-testid="record-panel"]')).toBeNull();
    expect(screen.queryByRole('button', { name: /记一笔|分享|存档/ })).toBeNull();

    // 不展示版本号
    expect(screen.getByTestId('draft-workspace').textContent).not.toMatch(/v\d+/);
  });

  it('修改正文只进入工作副本，不自动保存；显式点保存才调用 updateDraft，支持撤销/重做', async () => {
    const { container } = renderWorkspace();
    await screen.findByTestId('draft-workspace');
    const host = await waitEditable(container);
    await screen.findByTestId('draft-apply-open');

    editSlot(host, '清早游览云岭古城');
    // 不再有 450ms 自动保存：等待超过旧防抖时间也不落库，也不出现「保存中」。
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(draftsApi.update).not.toHaveBeenCalled();
    expect(screen.queryByTestId('draft-save-status')).toBeNull();
    expect((screen.getByTestId('draft-edit-save') as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByTestId('draft-edit-undo')).toBeTruthy();

    // 撤销 / 重做只改工作副本，不落库。
    fireEvent.click(screen.getByTestId('draft-edit-undo'));
    expect(screen.getByTestId('draft-edit-redo')).toBeTruthy();
    expect((screen.getByTestId('draft-edit-save') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('draft-edit-redo'));
    expect((screen.getByTestId('draft-edit-save') as HTMLButtonElement).disabled).toBe(false);
    expect(draftsApi.update).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('draft-edit-save'));
    await waitFor(() => expect(draftsApi.update).toHaveBeenCalledTimes(1));
    const [draftId, trip] = vi.mocked(draftsApi.update).mock.calls[0]!;
    expect(draftId).toBe('draft_1');
    expect(trip.days[0]?.slot_overviews?.morning).toBe('清早游览云岭古城');
    expect(trip.days[0]?.steps[0]?.do).toBe('游览云岭古城墙');
    await waitFor(() =>
      expect(screen.getByTestId('draft-save-status').textContent).toContain('已保存'),
    );
    expect((screen.getByTestId('draft-edit-save') as HTMLButtonElement).disabled).toBe(true);
  });

  it.each([399, 400])('草稿保存于 %i ms 落定：仅慢请求显示进度，成功提示持续 1800 ms', async (duration) => {
    const { container } = renderWorkspace();
    await screen.findByTestId('draft-workspace');
    const host = await waitEditable(container);
    await screen.findByTestId('draft-apply-open');
    editSlot(host, '检验草稿保存反馈');

    let finishSave: (() => void) | undefined;
    vi.mocked(draftsApi.update).mockImplementationOnce((_draftId, trip) =>
      new Promise((resolve) => {
        finishSave = () => resolve({ ...makeDraft(), trip, payload: compileView(trip) });
      }),
    );
    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(screen.getByTestId('draft-edit-save'));
    });
    expect(draftsApi.update).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(399));
    expect(screen.queryByTestId('draft-save-status')).toBeNull();
    if (duration === 400) {
      act(() => vi.advanceTimersByTime(1));
      expect(screen.getByTestId('draft-save-status').textContent).toContain('草稿保存中…');
    }

    await act(async () => finishSave?.());
    expect(screen.getByTestId('draft-save-status').textContent).toContain('草稿已保存');
    act(() => vi.advanceTimersByTime(1_799));
    expect(screen.getByTestId('draft-save-status').textContent).toContain('草稿已保存');
    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByTestId('draft-save-status')).toBeNull();
  });

  it('保存失败显示错误与重试，重试成功后恢复已保存', async () => {
    vi.mocked(draftsApi.update)
      .mockRejectedValueOnce(new Error('网络中断'))
      .mockImplementation(async (_draftId, trip) => ({
        ...makeDraft(),
        trip,
        payload: compileView(trip),
      }));
    const { container } = renderWorkspace();
    await screen.findByTestId('draft-workspace');
    const host = await waitEditable(container);
    await screen.findByTestId('draft-apply-open');

    editSlot(host, '保存失败后重试');
    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(screen.getByTestId('draft-edit-save'));
    });
    expect(screen.getByTestId('draft-save-status').textContent).toContain('保存失败');
    act(() => vi.advanceTimersByTime(60_000));
    expect(screen.getByTestId('draft-save-error').textContent).toContain('网络中断');
    // 失败后未保存内容仍在编辑会话里，保存按钮可再次点击。
    expect((screen.getByTestId('draft-edit-save') as HTMLButtonElement).disabled).toBe(false);

    await act(async () => {
      fireEvent.click(screen.getByTestId('draft-save-retry'));
    });
    expect(screen.getByTestId('draft-save-status').textContent).toContain('已保存');
    expect(draftsApi.update).toHaveBeenCalledTimes(2);
    const retriedTrip = vi.mocked(draftsApi.update).mock.calls[1]![1];
    expect(retriedTrip.days[0]?.slot_overviews?.morning).toBe('保存失败后重试');
    expect(retriedTrip.days[0]?.steps[0]?.do).toBe('游览云岭古城墙');
  });

  it('取消编辑：无未保存修改直接退出；有未保存修改先确认放弃，不落库', async () => {
    const { container } = renderWorkspace();
    await screen.findByTestId('draft-workspace');
    await waitEditable(container);
    await screen.findByTestId('draft-apply-open');

    fireEvent.click(screen.getByTestId('draft-edit-cancel'));
    expect(screen.getByTestId('draft-edit-toggle').getAttribute('aria-label')).toBe('开启编辑');
    expect(screen.getByTestId('draft-only-view-hint').textContent).toContain('仅查看模式');
    expect(screen.getByTestId('itinerary-canvas').getAttribute('data-can-edit')).toBe('0');
    await waitFor(() =>
      expect(container.querySelector('.trip-render-host')?.getAttribute('data-ta-editing')).toBeNull(),
    );
    fireEvent.click(textHostOfEid(container, 'day:1:slot:morning'));
    expect(screen.queryByTestId('ti-inline-edit-trigger')).toBeNull();
    expect(screen.queryByTestId(TEXT_INPUT_TESTID)).toBeNull();

    await waitEditable(container);
    editSlot(textHostOfEid(container, 'day:1:slot:morning'), '不会保存的修改');
    fireEvent.click(screen.getByTestId('draft-edit-cancel'));
    expect(await screen.findByTestId('draft-discard-edit-dialog')).toBeTruthy();
    fireEvent.click(screen.getByTestId('draft-discard-edit-cancel'));
    expect(screen.getByTestId('itinerary-canvas').getAttribute('data-can-edit')).toBe('1');

    fireEvent.click(screen.getByTestId('draft-edit-cancel'));
    fireEvent.click(await screen.findByTestId('draft-discard-edit-confirm'));
    expect(screen.getByTestId('draft-edit-toggle')).toBeTruthy();
    expect(screen.getByTestId('itinerary-canvas').getAttribute('data-can-edit')).toBe('0');
    expect(draftsApi.update).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('不会保存的修改');
  });
});

describe('草稿工作台 · 对比', () => {
  it('列表预加载后立即刷新，切换到当前行程再返回仍能查看创建时差异', async () => {
    renderWorkspace(undefined, makeDraft());
    fireEvent.click(await screen.findByTestId('draft-mode-compare'));
    await screen.findByTestId('draft-compare-result');
    fireEvent.click(screen.getByTestId('draft-compare-current'));
    await screen.findByTestId('draft-compare-unchanged');
    fireEvent.click(screen.getByTestId('draft-compare-base'));
    expect(await screen.findByTestId('draft-compare-result')).toBeTruthy();
  });

  it('预加载后基准迟到不切走当前对比，返回创建时可查看差异', async () => {
    let finishBase!: () => void;
    vi.mocked(getVersionDetail).mockReturnValueOnce(new Promise((resolve) => {
      finishBase = () => resolve(makeVersion('iv_5', 5, makeTrip()));
    }));
    renderWorkspace(undefined, makeDraft());
    fireEvent.click(await screen.findByTestId('draft-mode-compare'));
    await screen.findByTestId('draft-compare-loading');
    fireEvent.click(screen.getByTestId('draft-compare-current'));
    await screen.findByTestId('draft-compare-unchanged');
    await act(async () => finishBase());
    expect(screen.getByTestId('draft-compare-unchanged')).toBeTruthy();
    fireEvent.click(screen.getByTestId('draft-compare-base'));
    await screen.findByTestId('draft-compare-result');
  });

  it('预加载后基准读取失败仍可原位重试', async () => {
    vi.mocked(getVersionDetail).mockRejectedValueOnce(new Error('暂时离线'));
    renderWorkspace(undefined, makeDraft());
    fireEvent.click(await screen.findByTestId('draft-mode-compare'));
    expect((await screen.findByTestId('draft-compare-error')).textContent).toContain('暂时离线');
    fireEvent.click(screen.getByTestId('draft-compare-retry'));
    await screen.findByTestId('draft-compare-result');
    expect(screen.queryByTestId('draft-compare-error')).toBeNull();
  });

  it('默认对比创建时行程：展示新增/删除/修改计数、逐日差异与去修改', async () => {
    renderWorkspace();
    await screen.findByTestId('draft-workspace');
    await screen.findByTestId('draft-apply-open');

    fireEvent.click(screen.getByTestId('draft-mode-compare'));
    await screen.findByTestId('draft-compare-pane');
    await screen.findByTestId('draft-compare-result');

    expect(screen.getByTestId('draft-review')).toBeTruthy();
    expect(screen.getByTestId('draft-geometry-panel')).toBeTruthy();
    expect(screen.getByTestId('draft-compare-base').textContent).toBe('创建时行程');
    expect(screen.getByTestId('draft-compare-base').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('draft-compare-current').getAttribute('aria-pressed')).toBe('false');
    expect(getVersionDetail).toHaveBeenCalledWith('plan_1', 'iv_5');
    expect(listVersions).not.toHaveBeenCalled();

    const summary = screen.getByTestId('draft-compare-summary');
    expect(summary.textContent).toContain('新增 1');
    expect(summary.textContent).toContain('删除 1');
    expect(summary.textContent).toContain('修改 2');
    expect(summary.textContent).toContain('第 1 天有改动');
    expect(summary.textContent).toContain('共 4 处变化');
    expect(screen.getByTestId('draft-compare-jump-edit').textContent).toBe('去修改');

    expect(screen.getByTestId('draft-tab-changes').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('draft-tab-itinerary').getAttribute('aria-selected')).toBe('false');
    expect(screen.getByTestId('draft-change-list').textContent).toContain('共 4 处变化');
    expect(screen.getByTestId('change-day-1').textContent).toContain('第 1 天');
    const dayLine = within(screen.getByTestId('change-day-group-1')).getByTestId('change-line');
    expect(dayLine.textContent).toContain('游览云岭古城');
    expect(dayLine.textContent).toContain('游览云岭古城墙');
    const jump = screen.getByTestId('change-jump-day-1-0');
    expect(jump.textContent).toContain('定位');
    // 非按天的区块差异也展示（提醒新增 / 删除与标题修改）
    expect(screen.getByTestId('change-section-reminders').textContent).toContain('新增');
    expect(screen.getByTestId('change-section-reminders').textContent).toContain('删除');
    const metaSection = screen.getByTestId('change-section-meta').textContent ?? '';
    expect(metaSection).toContain('云岭行程');
    expect(metaSection).toContain('云岭慢游');

    // 页面不展示版本号
    expect(screen.getByTestId('draft-workspace').textContent).not.toMatch(/v\d+/);
  });

  it('改动清单点「定位」切到逐日对比并显示改前/改后视图', async () => {
    renderWorkspace();
    await screen.findByTestId('draft-workspace');
    await screen.findByTestId('draft-apply-open');

    fireEvent.click(screen.getByTestId('draft-mode-compare'));
    await screen.findByTestId('draft-compare-result');

    fireEvent.click(screen.getByTestId('change-jump-day-1-0'));
    expect(screen.getByTestId('draft-tab-itinerary').getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByTestId('draft-change-list')).toBeNull();
    expect(screen.queryByTestId('draft-compare-jump-edit-foot')).toBeNull();

    const preview = await screen.findByTestId('preview-pane');
    expect(preview.getAttribute('data-view')).toBe('after');
    expect(screen.getByTestId('preview-view-after')).toBeTruthy();
    expect(screen.getByTestId('preview-view-before')).toBeTruthy();
    // 逐日对比只保留「草稿 / 当前所选基准」两个滑动选项，基准由上方的对比基准选择决定。
    expect(screen.queryByTestId('preview-view-current')).toBeNull();
    expect(screen.getByTestId('preview-view-before').textContent).toContain('创建时行程');
    expect(screen.getByTestId('day-jump-1')).toBeTruthy();
    expect(preview.textContent).toContain('云岭慢游');

    fireEvent.click(screen.getByTestId('preview-view-before'));
    await waitFor(() =>
      expect(screen.getByTestId('preview-pane').getAttribute('data-view')).toBe('before'),
    );
    expect(await screen.findByTestId('preview-before')).toBeTruthy();
    expect(screen.getByTestId('preview-pane').textContent).toContain('云岭行程');
  });

  it('定位改动清单后可从逐日对比切回：保留收起状态、滚动位置与定位标记', async () => {
    renderWorkspace();
    await screen.findByTestId('draft-workspace');
    await screen.findByTestId('draft-apply-open');
    fireEvent.click(screen.getByTestId('draft-mode-compare'));
    await screen.findByTestId('draft-compare-result');

    // 收起一个分组，稍后验证切到逐日对比再回来不会被重置。
    fireEvent.click(screen.getByTestId('change-toggle-section-reminders'));
    expect(
      screen.getByTestId('change-toggle-section-reminders').getAttribute('aria-expanded'),
    ).toBe('false');

    const pane = screen.getByTestId('draft-compare-pane');
    pane.scrollTop = 180;
    fireEvent.click(screen.getByTestId('change-jump-day-1-0'));
    expect(screen.getByTestId('draft-tab-itinerary').getAttribute('aria-selected')).toBe('true');
    await screen.findByTestId('preview-pane');

    // 从逐日对比直接切回清单：滚动位置、分组收起状态和刚才定位的条目都保留。
    fireEvent.click(screen.getByTestId('draft-tab-changes'));
    expect(screen.getByTestId('draft-tab-changes').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('draft-change-list')).toBeTruthy();
    expect(pane.scrollTop).toBe(180);
    expect(
      screen.getByTestId('change-toggle-section-reminders').getAttribute('aria-expanded'),
    ).toBe('false');
    const locatedJump = screen.getByTestId('change-jump-day-1-0');
    expect(locatedJump.closest('li')?.getAttribute('data-located')).toBe('true');
    expect(locatedJump.closest('li')?.getAttribute('aria-current')).toBe('location');
    expect(
      screen.getByTestId('change-day-group-1').classList.contains('ta-change-group--located'),
    ).toBe(true);

    // 手动切换页签时两个视图各自记住滚动位置，再次进入逐日对比不跳回顶部。
    fireEvent.click(screen.getByTestId('draft-tab-itinerary'));
    await screen.findByTestId('preview-pane');
    pane.scrollTop = 260;
    fireEvent.click(screen.getByTestId('draft-tab-changes'));
    expect(pane.scrollTop).toBe(180);
    fireEvent.click(screen.getByTestId('draft-tab-itinerary'));
    await screen.findByTestId('preview-pane');
    expect(pane.scrollTop).toBe(260);
  });

  it.each([
    { entry: '改动清单', clear: false, shape: '多行' },
    { entry: '改动清单', clear: true, shape: '长单行' },
    { entry: '逐处审阅', clear: false, shape: '长单行' },
    { entry: '逐处审阅', clear: true, shape: '多行' },
  ])('$entry 定位首日备注（$shape，清空：$clear）时展开有原文的一侧，并可返回原位', async ({ entry, clear, shape }) => {
    const noteText = shape === '多行'
      ? '集合后先核对车票。\n返回时留意末班车。'
      : '集合后先核对车票，再沿着古城墙步行到北门，请留足时间在北门附近休息并补充饮水，下午返程前别忘了到游客中心取回早上寄存的行李。';
    const base = makeTrip();
    base.days[0]!.note = clear ? noteText : '携带雨具。';
    const trip = makeTrip();
    trip.days[0]!.note = clear ? '' : noteText;
    vi.mocked(getVersionDetail).mockResolvedValue(makeVersion('iv_5', 5, base));
    vi.mocked(draftsApi.get).mockResolvedValue(makeDraft({ trip }));

    renderWorkspace();
    await screen.findByTestId('draft-apply-open');
    fireEvent.click(screen.getByTestId('draft-mode-compare'));
    await screen.findByTestId('draft-compare-result');

    const walking = entry === '逐处审阅';
    if (walking) fireEvent.click(screen.getByRole('button', { name: '逐处审阅' }));
    const locateName = walking ? '查看这一天' : '在完整行程中定位：备注';
    const pane = screen.getByTestId('draft-compare-pane');
    pane.scrollTop = 180;
    fireEvent.click(screen.getByRole('button', { name: locateName }));

    const preview = await screen.findByTestId(clear ? 'preview-before' : 'preview-after');
    expect(screen.getByTestId('preview-pane').getAttribute('data-view')).toBe(clear ? 'before' : 'after');
    const note = preview.querySelector('[data-d="1"] [data-day-note]');
    expect(note?.textContent).toBe(noteText);
    expect(note?.closest('details')?.hasAttribute('open')).toBe(true);
    expect(preview.querySelector('.ta-draft-changed')).toBe(note);

    pane.scrollTop = 260;
    if (walking) {
      fireEvent.click(screen.getByRole('button', { name: '返回第 1 处变化' }));
      expect(screen.getByText('第 1 / 1 处 · 已看 0 处')).toBeTruthy();
      expect(document.activeElement).toBe(screen.getByRole('button', { name: locateName }));
    } else {
      fireEvent.click(screen.getByTestId('draft-tab-changes'));
      expect(screen.getByRole('button', { name: locateName }).closest('li')?.getAttribute('aria-current')).toBe('location');
    }
    expect(pane.scrollTop).toBe(180);
  });

  it('改动清单天分组标题点「看行程」进入逐日对比并定位该天，返回时标记该天分组', async () => {
    renderWorkspace();
    await screen.findByTestId('draft-workspace');
    await screen.findByTestId('draft-apply-open');
    fireEvent.click(screen.getByTestId('draft-mode-compare'));
    await screen.findByTestId('draft-compare-result');

    fireEvent.click(screen.getByTestId('change-day-1'));
    expect(screen.getByTestId('draft-tab-itinerary').getAttribute('aria-selected')).toBe('true');
    await screen.findByTestId('preview-pane');
    expect(screen.getByTestId('day-jump-1').getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(screen.getByTestId('draft-tab-changes'));
    const group = screen.getByTestId('change-day-group-1');
    expect(group.classList.contains('ta-change-group--located')).toBe(true);
    expect(group.classList.contains('ta-change-group--active')).toBe(true);
  });

  it('逐处审阅期间修改草稿正文，回到对比时不沿用旧进度，也不自动保存', async () => {
    const { container } = renderWorkspace();
    await screen.findByTestId('draft-apply-open');
    fireEvent.click(screen.getByTestId('draft-mode-compare'));
    fireEvent.click(await screen.findByRole('button', { name: '逐处审阅' }));
    fireEvent.click(screen.getByRole('button', { name: '下一处' }));
    expect(screen.getByText(/第 2 \/ .*已看 1 处/)).toBeTruthy();
    fireEvent.click(screen.getByTestId('draft-mode-itinerary'));
    editSlot(await waitEditable(container), '审阅过程中修改的上午安排');
    expect(draftsApi.update).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('draft-edit-save'));
    await waitFor(() => expect(screen.getByTestId('draft-save-status').textContent).toContain('已保存'));
    fireEvent.click(screen.getByTestId('draft-mode-compare'));
    expect(await screen.findByText('对比内容已更新，审阅进度已重新计算。')).toBeTruthy();
    expect(screen.getByText(/第 1 \/ .*已看 0 处/)).toBeTruthy();
    expect(draftsApi.update).toHaveBeenCalledTimes(1);
  });

  it('逐处审阅按基准隔离：重复选择保留进度，切换到相同内容的另一版本仍重算', async () => {
    vi.mocked(getActiveItinerary).mockResolvedValue(makeVersion('iv_7', 7, makeTrip()));
    renderWorkspace();
    await screen.findByTestId('draft-apply-open');
    fireEvent.click(screen.getByTestId('draft-mode-compare'));
    fireEvent.click(await screen.findByRole('button', { name: '逐处审阅' }));
    fireEvent.click(screen.getByRole('button', { name: '下一处' }));
    fireEvent.click(screen.getByTestId('draft-compare-base'));
    expect(screen.getByText(/第 2 \/ .*已看 1 处/)).toBeTruthy();
    fireEvent.click(screen.getByTestId('draft-compare-current'));
    expect(await screen.findByText('对比内容已更新，审阅进度已重新计算。')).toBeTruthy();
    expect(screen.getByText(/第 1 \/ .*已看 0 处/)).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('combobox', { name: /审阅范围/ }));
  });

  it('切换到当前行程对比：差异按当前行程计算，无差异时提示一致', async () => {
    renderWorkspace();
    await screen.findByTestId('draft-workspace');
    await screen.findByTestId('draft-apply-open');
    fireEvent.click(screen.getByTestId('draft-mode-compare'));
    await screen.findByTestId('draft-compare-result');

    fireEvent.click(screen.getByTestId('draft-compare-current'));
    expect(await screen.findByTestId('draft-compare-unchanged')).toBeTruthy();
    expect(screen.getByTestId('draft-compare-current').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('draft-compare-base').getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByTestId('draft-compare-unchanged').textContent).toContain(
      '草稿与「当前行程」没有差异',
    );
    expect(screen.queryByTestId('draft-compare-result')).toBeNull();
  });

  it('点「去修改」回到可编辑行程模式，并自动开启编辑', async () => {
    renderWorkspace();
    await screen.findByTestId('draft-workspace');
    await screen.findByTestId('draft-apply-open');
    expect(screen.getByTestId('draft-edit-toggle').getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(screen.getByTestId('draft-mode-compare'));
    await screen.findByTestId('draft-compare-result');

    fireEvent.click(screen.getByTestId('draft-compare-jump-edit'));
    expect(await screen.findByTestId('draft-itinerary-pane')).toBeTruthy();
    expect(screen.queryByTestId('draft-compare-pane')).toBeNull();
    expect(screen.getByTestId('draft-mode-itinerary').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('draft-edit-cancel')).toBeTruthy();
    expect(screen.getByTestId('draft-edit-save')).toBeTruthy();
    expect(screen.getByTestId('itinerary-canvas').getAttribute('data-can-edit')).toBe('1');
  });

  it('当前行程在草稿创建后有更新：不再弹漂移横幅，基准只在对比页顶部选择', async () => {
    renderWorkspace();
    await screen.findByTestId('draft-workspace');
    await screen.findByTestId('draft-apply-open');
    expect(screen.queryByTestId('draft-drift-banner')).toBeNull();
    expect(screen.queryByText(/当前行程在草稿创建后已有更新/)).toBeNull();

    fireEvent.click(screen.getByTestId('draft-mode-compare'));
    await screen.findByTestId('draft-compare-result');
    expect(screen.queryByTestId('draft-review-conflict')).toBeNull();
    expect(screen.queryByTestId('compare-target-current')).toBeNull();
    expect(screen.queryByTestId('compare-target-base')).toBeNull();
    expect(screen.getByTestId('draft-compare-base').getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(screen.getByTestId('draft-compare-current'));
    expect(screen.getByTestId('draft-compare-current').getAttribute('aria-pressed')).toBe('true');
    expect(await screen.findByTestId('draft-compare-unchanged')).toBeTruthy();
  });

  it('当前行程与基准版本一致时也不显示漂移横幅，对比页不出现第二组基准按钮', async () => {
    vi.mocked(getActiveItinerary).mockResolvedValue(makeVersion('iv_5', 5, makeTrip()));
    renderWorkspace();
    await screen.findByTestId('draft-workspace');
    await screen.findByTestId('draft-apply-open');
    expect(screen.queryByTestId('draft-drift-banner')).toBeNull();

    fireEvent.click(screen.getByTestId('draft-mode-compare'));
    await screen.findByTestId('draft-compare-result');
    expect(screen.queryByTestId('draft-review-conflict')).toBeNull();
    expect(screen.queryByTestId('compare-target-current')).toBeNull();
    expect(screen.queryByTestId('compare-target-base')).toBeNull();
    expect(screen.getByTestId('draft-compare-base').textContent).toBe('创建时行程');
    expect(screen.getByTestId('draft-compare-current').textContent).toBe('当前行程');
  });

  it('无基准草稿：只对比当前行程、基准按钮禁用，无当前行程时给出提示', async () => {
    vi.mocked(draftsApi.get).mockResolvedValue(
      makeDraft({ base_version_id: null, base_version_no: 0 }),
    );
    vi.mocked(getActiveItinerary).mockResolvedValue(null);
    renderWorkspace();
    await screen.findByTestId('draft-workspace');
    await screen.findByTestId('draft-apply-open');

    expect(screen.queryByTestId('draft-review-conflict')).toBeNull();
    fireEvent.click(screen.getByTestId('draft-mode-compare'));
    await screen.findByTestId('draft-compare-pane');

    expect((screen.getByTestId('draft-compare-base') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('draft-compare-current').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('draft-compare-no-current').textContent).toContain(
      '当前行程为空或暂未读取',
    );
    expect(getVersionDetail).not.toHaveBeenCalled();
  });
});

describe('草稿工作台 · 地图', () => {
  it('手机从草稿地点的定位按钮打开当前草稿地图，返回时恢复焦点且保留未保存编辑', async () => {
    vi.stubGlobal('matchMedia', (media: string) => ({
      media, matches: media.includes('max-width'), addEventListener() {}, removeEventListener() {},
      addListener() {}, removeListener() {},
    }));
    const trip = draftTrip();
    trip.places.yunling!.name = '草稿专属古城';
    trip.places.yunling!.coords = { lat: 30.4, lng: 119.5, crs: 'gcj02' };
    vi.mocked(draftsApi.get).mockResolvedValue(makeDraft({ trip }));
    const { container } = renderWorkspace();
    await screen.findByTestId('draft-workspace');
    editSlot(await waitEditable(container), '草稿未保存的游览安排');
    const locate = await screen.findByRole('button', { name: '在地图上查看草稿专属古城' });
    const row = locate.closest<HTMLElement>('.nodebody')!;
    expect(row.querySelector('[data-place-type]')).toBeTruthy();
    const edit = within(row).getByRole('button', { name: '编辑地点' });
    expect(locate.parentElement).toBe(edit.closest('.ta-row-actions'));
    fireEvent.click(row.querySelector('.spot')!);
    expect(screen.queryByTestId('trip-map-overlay')).toBeNull();
    fireEvent.click(locate);
    const map = await screen.findByTestId('trip-map-overlay');
    expect(within(map).getByRole('button', { name: 'D1' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(map).getByLabelText('行程站点').textContent).toContain('草稿专属古城');
    expect(within(map).queryByText('云岭古城')).toBeNull();
    fireEvent.click(within(map).getByRole('button', { name: '关闭地图' }));
    await waitFor(() => expect(screen.queryByTestId('trip-map-overlay')).toBeNull());
    expect(document.activeElement).toBe(locate);
    expect((screen.getByTestId('draft-edit-save') as HTMLButtonElement).disabled).toBe(false);
    expect(container.textContent).toContain('草稿未保存的游览安排');
    expect(draftsApi.update).not.toHaveBeenCalled();
  });

  it('草稿地图入口默认关闭，点击打开全屏地图浮层，切到对比时自动关闭', async () => {
    renderWorkspace();
    await screen.findByTestId('draft-workspace');
    await screen.findByTestId('draft-apply-open');

    const toggle = await screen.findByTestId('draft-map-toggle');
    expect(screen.queryByTestId('trip-map-overlay')).toBeNull();

    fireEvent.click(toggle);
    expect(await screen.findByTestId('trip-map-overlay')).toBeTruthy();

    fireEvent.click(screen.getByTestId('draft-mode-compare'));
    await screen.findByTestId('draft-compare-pane');
    await waitFor(() => expect(screen.queryByTestId('trip-map-overlay')).toBeNull());
  });
});

describe('草稿工作台 · 只读状态与权限', () => {
  it('过期草稿只读：状态明确标为已过期且不显示编辑/应用/丢弃操作，不再弹冗余只读提示', async () => {
    vi.mocked(draftsApi.get).mockResolvedValue(
      makeDraft({ expired: true, expires_at: '2020-01-01T00:00:00.000Z' }),
    );
    const { container } = renderWorkspace();
    await screen.findByTestId('draft-workspace');

    expect(screen.getByTestId('draft-workspace-status').textContent).toBe('已过期');
    expect(screen.queryByTestId('draft-inactive-notice')).toBeNull();
    expect(screen.queryByTestId('draft-workspace-actions')).toBeNull();
    expect(screen.queryByTestId('draft-apply-open')).toBeNull();
    expect(screen.queryByTestId('draft-ai-rework')).toBeNull();
    expect(screen.queryByTestId('draft-discard')).toBeNull();
    expect(screen.queryByTestId('draft-edit-toggle')).toBeNull();
    expect(screen.getByTestId('itinerary-canvas').getAttribute('data-can-edit')).toBe('0');
    await waitFor(() =>
      expect(container.querySelector('.trip-render-host')?.getAttribute('data-ta-editing')).toBeNull(),
    );
    // 仍可查看对比
    fireEvent.click(screen.getByTestId('draft-mode-compare'));
    await screen.findByTestId('draft-compare-result');
  });

  it('已应用草稿只读留档：状态为已应用且隐藏操作', async () => {
    vi.mocked(draftsApi.get).mockResolvedValue(
      makeDraft({ status: 'adopted', adopted_version_id: 'iv_8' }),
    );
    renderWorkspace();
    await screen.findByTestId('draft-workspace');
    expect(screen.getByTestId('draft-workspace-status').textContent).toBe('已应用');
    expect(screen.queryByTestId('draft-inactive-notice')).toBeNull();
    expect(screen.queryByTestId('draft-workspace-actions')).toBeNull();
    expect(screen.queryByTestId('draft-apply-open')).toBeNull();
    expect(screen.queryByTestId('draft-discard')).toBeNull();
    expect(screen.getByTestId('itinerary-canvas').getAttribute('data-can-edit')).toBe('0');
  });

  it('没有 itinerary:write 权限：只读并提示无写权限，不显示编辑/应用入口', async () => {
    vi.mocked(listMembers).mockResolvedValue([
      { ...ownerMember(), id: 'mem_2', role: 'participant' },
    ]);
    const { container } = renderWorkspace();
    await screen.findByTestId('draft-workspace');
    const notice = await screen.findByTestId('draft-no-write-notice');
    expect(notice.textContent).toContain('没有编辑或应用到当前行程的权限');
    expect(screen.queryByTestId('draft-workspace-actions')).toBeNull();
    expect(screen.queryByTestId('draft-apply-open')).toBeNull();
    expect(screen.queryByTestId('draft-ai-rework')).toBeNull();
    expect(screen.queryByTestId('draft-discard')).toBeNull();
    expect(screen.queryByTestId('draft-edit-toggle')).toBeNull();
    expect(screen.getByTestId('itinerary-canvas').getAttribute('data-can-edit')).toBe('0');
    await waitFor(() =>
      expect(container.querySelector('.trip-render-host')?.getAttribute('data-ta-editing')).toBeNull(),
    );
  });
});

describe('草稿工作台 · 丢弃、错误与返回', () => {
  it('丢弃草稿需确认：取消不调用；失败提示错误；确认后调用 discardDraft 并变为只读', async () => {
    vi.mocked(draftsApi.discard)
      .mockRejectedValueOnce(new Error('网络中断'))
      .mockResolvedValue(makeDraft({ status: 'discarded' }));
    const { container } = renderWorkspace();
    await screen.findByTestId('draft-workspace');
    await screen.findByTestId('draft-apply-open');

    fireEvent.click(screen.getByTestId('draft-discard'));
    expect(await screen.findByTestId('draft-discard-dialog')).toBeTruthy();
    fireEvent.click(screen.getByTestId('draft-discard-cancel'));
    await waitFor(() => expect(screen.queryByTestId('draft-discard-dialog')).toBeNull());
    expect(draftsApi.discard).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('draft-discard'));
    fireEvent.click(await screen.findByTestId('draft-discard-confirm'));
    expect((await screen.findByTestId('draft-discard-error')).textContent).toContain('网络中断');
    expect(screen.getByTestId('draft-discard-dialog')).toBeTruthy();

    fireEvent.click(screen.getByTestId('draft-discard-confirm'));
    await waitFor(() =>
      expect(screen.getByTestId('draft-workspace-notice').textContent).toContain(
        '草稿已丢弃，不会影响当前行程',
      ),
    );
    expect(draftsApi.discard).toHaveBeenCalledWith('draft_1');
    expect(screen.getByTestId('draft-workspace-status').textContent).toBe('已丢弃');
    expect(screen.queryByTestId('draft-inactive-notice')).toBeNull();
    expect(screen.queryByTestId('draft-workspace-actions')).toBeNull();
    expect(screen.queryByTestId('draft-apply-open')).toBeNull();
    expect(screen.getByTestId('itinerary-canvas').getAttribute('data-can-edit')).toBe('0');
    await waitFor(() =>
      expect(container.querySelector('.trip-render-host')?.getAttribute('data-ta-editing')).toBeNull(),
    );
  });

  it('读取失败可重试；直接打开时返回兜底草稿列表路径', async () => {
    vi.mocked(draftsApi.get).mockRejectedValueOnce(new Error('网络中断'));
    renderWorkspace();

    const error = await screen.findByTestId('draft-workspace-error');
    expect(error.textContent).toContain('网络中断');
    expect(screen.getByTestId('draft-workspace-back').getAttribute('aria-label')).toBe('返回草稿列表');
    expect(screen.getByTestId('draft-workspace-back-list').textContent).toBe('返回草稿列表');

    fireEvent.click(screen.getByTestId('draft-workspace-retry'));
    await screen.findByTestId('draft-workspace');
    expect(await screen.findByTestId('draft-workspace-status')).toBeTruthy();

    const back = screen.getByTestId('draft-workspace-back');
    expect(back.getAttribute('aria-label')).toBe('返回草稿列表');
    fireEvent.click(back);
    expect(await screen.findByTestId('drafts-list-placeholder')).toBeTruthy();
    expect(draftsApi.get).toHaveBeenCalledTimes(2);
  });

  it('有未保存修改时返回先确认：继续编辑留下，不保存返回草稿列表且不落库', async () => {
    renderWorkspace([
      '/plans/plan_1/drafts',
      { pathname: '/plans/plan_1/drafts/draft_1' },
    ]);
    await screen.findByTestId('draft-workspace');
    const host = await waitEditable(screen.getByTestId('draft-workspace'));
    editSlot(host, '返回前未保存的修改');

    fireEvent.click(screen.getByTestId('draft-workspace-back'));
    expect(await screen.findByTestId('draft-unsaved-dialog')).toBeTruthy();
    fireEvent.click(screen.getByTestId('draft-unsaved-cancel'));
    expect(screen.getByTestId('draft-workspace')).toBeTruthy();
    expect(screen.queryByTestId('drafts-list-placeholder')).toBeNull();

    fireEvent.click(screen.getByTestId('draft-workspace-back'));
    fireEvent.click(await screen.findByTestId('draft-unsaved-discard'));
    expect(await screen.findByTestId('drafts-list-placeholder')).toBeTruthy();
    expect(draftsApi.update).not.toHaveBeenCalled();
  });

  it('离开确认选「保存并继续」时先保存再返回，编辑内容不丢失', async () => {
    renderWorkspace([
      '/plans/plan_1/drafts',
      { pathname: '/plans/plan_1/drafts/draft_1' },
    ]);
    await screen.findByTestId('draft-workspace');
    const host = await waitEditable(screen.getByTestId('draft-workspace'));
    editSlot(host, '保存后再离开');

    fireEvent.click(screen.getByTestId('draft-workspace-back'));
    fireEvent.click(await screen.findByTestId('draft-unsaved-save'));
    expect(await screen.findByTestId('drafts-list-placeholder')).toBeTruthy();
    expect(draftsApi.update).toHaveBeenCalledTimes(1);
    expect(vi.mocked(draftsApi.update).mock.calls[0]![1].days[0]?.slot_overviews?.morning).toBe(
      '保存后再离开',
    );
  });

  it('保存失败时离开确认不丢修改：保存失败后留在当前页并显示错误', async () => {
    vi.mocked(draftsApi.update).mockRejectedValueOnce(new Error('网络中断'));
    renderWorkspace([
      '/plans/plan_1/drafts',
      { pathname: '/plans/plan_1/drafts/draft_1' },
    ]);
    await screen.findByTestId('draft-workspace');
    const host = await waitEditable(screen.getByTestId('draft-workspace'));
    editSlot(host, '保存失败也要留下');

    fireEvent.click(screen.getByTestId('draft-workspace-back'));
    fireEvent.click(await screen.findByTestId('draft-unsaved-save'));
    await waitFor(() =>
      expect(screen.getByTestId('draft-save-status').textContent).toContain('保存失败'),
    );
    expect(screen.getByTestId('draft-workspace')).toBeTruthy();
    expect(screen.queryByTestId('drafts-list-placeholder')).toBeNull();
    expect(screen.getByTestId('draft-save-error').textContent).toContain('网络中断');
  });

  it('带来源栈返回时按来源回退到上一页', async () => {
    renderWorkspace([
      '/plans/plan_1/drafts',
      {
        pathname: '/plans/plan_1/drafts/draft_1',
        state: { returnTo: '/plans/plan_1/drafts', returnKey: '/plans/plan_1/drafts' },
      },
    ]);
    await screen.findByTestId('draft-workspace');
    fireEvent.click(screen.getByTestId('draft-workspace-back'));
    expect(await screen.findByTestId('drafts-list-placeholder')).toBeTruthy();
  });
});
