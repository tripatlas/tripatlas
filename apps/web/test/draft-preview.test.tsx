/**
 * 草稿工作台 · 应用流程：
 * - 打开应用弹层前先刷写待保存编辑；预览展示合并摘要；
 * - 冲突逐项选择（未解决禁用应用）、显式覆盖确认、无基准确认、相同内容禁用；
 * - 应用成功提示（工作台内联提示）+ 撤销 + 查看存档；无自动存档时不显示撤销；
 * - 预览读取失败重试（只有一次初始预览请求）与应用失败提示。
 */
import type { ReactNode } from 'react';
import { useMemo } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useRoutes } from 'react-router-dom';
import {
  DraftWorkspacePage as SharedDraftWorkspacePage,
  OnlineAuthProvider,
  SessionProvider,
  TEXT_INPUT_TESTID,
  createLocalAuthPort,
  createOnlineRoutes,
  usePlanUiStore,
} from '@tripatlas/ui/online';
import type {
  DraftApplyPreview,
  DraftApplyResult,
  DraftMergeConflict,
} from '@tripatlas/ui/online';
import { compileStoredTrip } from '@tripatlas/core/trip';
import { TestServices } from './support/webHarness';
import { draftsApi, type DraftView } from '../src/services/http/drafts';
import { archivesApi } from '../src/services/http/archives';
import {
  applyDraft,
  getActiveItinerary,
  getPlan,
  getVersionDetail,
  listMembers,
  restoreArchive,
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
    applyDraft: vi.fn(),
    restoreArchive: vi.fn(),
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

function makeVersion(
  id: string,
  versionNo: number,
  trip: Trip,
  data?: TripData,
): ItineraryVersionDetail {
  return {
    id,
    plan_id: 'plan_1',
    version_no: versionNo,
    data: data ?? compileView(trip),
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

const CONFLICT: DraftMergeConflict = {
  path: 'days.0.steps.0.do',
  entity: 'step',
  label: '第 1 天 · 「游览云岭古城」· 安排内容',
  base: '游览云岭古城',
  current: '游览云岭古城',
  draft: '游览云岭古城墙',
};

function makePreview(overrides: Partial<DraftApplyPreview> = {}): DraftApplyPreview {
  return {
    draft_id: 'draft_1',
    base_version_id: 'iv_5',
    current_version_id: 'iv_7',
    merged_trip: draftTrip(),
    identical_to_current: false,
    conflicts: [],
    unresolved_paths: [],
    no_base: false,
    ...overrides,
  };
}

function makeApplyResult(overrides: Partial<DraftApplyResult> = {}): DraftApplyResult {
  return {
    draft: makeDraft({ status: 'adopted', adopted_version_id: 'iv_8' }),
    version: makeVersion('iv_8', 8, draftTrip()),
    auto_archive_id: 'arch_auto_1',
    conflicts: [],
    identical_to_current: false,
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

/** 轻量当前行程路由：只暴露跳转位置与工作区通知 store 中的应用提示。 */
function ItineraryDestination(): JSX.Element {
  const location = useLocation();
  const store = usePlanUiStore();
  const notices = (store.notices[`${store.identity}::plan_1`] ?? []).filter(
    (item) => item.testId === 'itinerary-apply-notice',
  );
  const notice = notices[0];
  const routeNotice = (
    location.state as { itineraryNotice?: unknown } | null
  )?.itineraryNotice;
  return (
    <div
      data-testid="itinerary-destination"
      data-pathname={location.pathname}
      data-notice-count={notices.length}
      data-has-route-notice={routeNotice === undefined ? 'false' : 'true'}
      data-undo-auto-archive-id={notice?.undoAutoArchiveId ?? ''}
    >
      <span data-testid="itinerary-destination-notice">{notice?.text ?? ''}</span>
      {notice?.undoAutoArchiveId ? (
        <span data-testid="itinerary-destination-undo-id">{notice.undoAutoArchiveId}</span>
      ) : null}
    </div>
  );
}

async function expectItineraryNotice(undoAutoArchiveId: string): Promise<void> {
  const destination = await screen.findByTestId('itinerary-destination');
  expect(destination.getAttribute('data-pathname')).toBe('/plans/plan_1/itinerary');
  expect(destination.getAttribute('data-has-route-notice')).toBe('false');
  await waitFor(() =>
    expect(destination.getAttribute('data-notice-count')).toBe('1'),
  );
  expect(screen.getByTestId('itinerary-destination-notice').textContent).toBe(
    undoAutoArchiveId ? '已应用到当前行程 · 已自动存档应用前内容' : '已应用到当前行程',
  );
  expect(destination.getAttribute('data-undo-auto-archive-id')).toBe(undoAutoArchiveId);
  if (undoAutoArchiveId) {
    expect(screen.getByTestId('itinerary-destination-undo-id').textContent).toBe(undoAutoArchiveId);
  } else {
    expect(screen.queryByTestId('itinerary-destination-undo-id')).toBeNull();
  }
  expect(screen.queryByTestId('draft-workspace')).toBeNull();
}

function renderWorkspace(): ReturnType<typeof render> {
  return render(
    <Providers>
      <MemoryRouter initialEntries={['/plans/plan_1/drafts/draft_1']}>
        <Routes>
          <Route path="/plans/:planId/drafts/:draftId" element={<DraftWorkspacePage />} />
          <Route path="/plans/:planId/itinerary" element={<ItineraryDestination />} />
          <Route
            path="/plans/:planId/drafts"
            element={<div data-testid="drafts-list-placeholder">草稿列表占位</div>}
          />
        </Routes>
      </MemoryRouter>
    </Providers>,
  );
}

const REAL_WORKSPACE_ROUTES = createOnlineRoutes();
function RealWorkspaceRoutes(): JSX.Element | null {
  const routes = useMemo(() => REAL_WORKSPACE_ROUTES, []);
  return useRoutes(routes);
}

function renderRealWorkspace(): ReturnType<typeof render> {
  return render(
    <Providers>
      <MemoryRouter initialEntries={['/plans/plan_1/drafts/draft_1']}>
        <RealWorkspaceRoutes />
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

async function openApplyDialog(): Promise<void> {
  const button = await screen.findByTestId('draft-apply-open');
  // 先让挂载阶段的状态重置与权限加载收尾，避免在挂载 effect 尚未完成时点击。
  await act(async () => {});
  fireEvent.click(button);
  await screen.findByTestId('draft-apply-dialog');
}

async function waitPreviewReady(): Promise<void> {
  await waitFor(() =>
    expect(screen.getByTestId('draft-apply-summary-text').textContent).toContain('第 1 天有改动'),
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getPlan).mockResolvedValue(PLAN);
  vi.mocked(listMembers).mockResolvedValue([ownerMember()]);
  vi.mocked(getActiveItinerary).mockResolvedValue(makeVersion('iv_7', 7, makeTrip()));
  vi.mocked(getVersionDetail).mockResolvedValue(makeVersion('iv_5', 5, makeTrip()));
  vi.mocked(draftsApi.list).mockResolvedValue([]);
  vi.mocked(draftsApi.get).mockResolvedValue(makeDraft());
  vi.mocked(draftsApi.update).mockImplementation(async (_draftId, trip) => ({
    ...makeDraft(),
    trip,
    payload: compileView(trip),
  }));
  vi.mocked(draftsApi.applyPreview).mockResolvedValue(makePreview());
  vi.mocked(draftsApi.apply).mockResolvedValue(makeApplyResult());
  vi.mocked(applyDraft).mockImplementation((draftId, input) => draftsApi.apply(draftId, input));
  vi.mocked(archivesApi.list).mockResolvedValue([]);
  vi.mocked(restoreArchive).mockResolvedValue({
    version: makeVersion('iv_9', 9, makeTrip()),
    auto_archive_id: null,
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('应用草稿 · 预览与提交', () => {
  it('打开弹层显示应用后变化摘要与合并提示，取消不应用；初始预览只请求一次', async () => {
    renderWorkspace();
    await openApplyDialog();
    await waitPreviewReady();

    expect(screen.getByTestId('draft-apply-merge-hint').textContent).toContain('自动合并');
    expect(screen.getByTestId('draft-apply-summary').textContent).toContain('共 4 处变化');
    expect(vi.mocked(draftsApi.applyPreview)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(draftsApi.applyPreview)).toHaveBeenCalledWith('draft_1', {});
    expect((screen.getByTestId('draft-apply-confirm') as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByTestId('draft-apply-cancel'));
    await waitFor(() => expect(screen.queryByTestId('draft-apply-dialog')).toBeNull());
    expect(draftsApi.apply).not.toHaveBeenCalled();
  });

  it('有未保存编辑时打开应用先确认保存；保存后才打开应用弹窗，不自动保存', async () => {
    const { container } = renderWorkspace();
    await screen.findByTestId('draft-workspace');
    await waitFor(() => {
      expect(container.querySelector('[data-eid="day:1:slot:morning"]')).not.toBeNull();
    });
    fireEvent.click(screen.getByTestId('draft-edit-toggle'));
    await waitFor(() => {
      const host = container.querySelector<HTMLElement>('.trip-render-host');
      expect(host?.getAttribute('data-ta-editing')).toBe('1');
      expect(container.querySelector('[data-eid="day:1:slot:morning"]')).not.toBeNull();
    });
    await screen.findByTestId('draft-apply-open');

    const host = textHostOfEid(container, 'day:1:slot:morning');
    fireEvent.click(host);
    fireEvent.click(screen.getByTestId('ti-inline-edit-trigger'));
    const input = screen.getByTestId(TEXT_INPUT_TESTID) as HTMLInputElement;
    fireEvent.change(input, { target: { value: '应用前刚改的行程' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    // 普通字段编辑不会自动保存，也不出现保存中状态。
    expect(screen.queryByTestId('draft-save-status')).toBeNull();
    expect(draftsApi.update).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('draft-apply-open'));
    // 先弹未保存确认；未确认前不会打开应用弹窗，也不会落库。
    expect(await screen.findByTestId('draft-unsaved-dialog')).toBeTruthy();
    expect(screen.queryByTestId('draft-apply-dialog')).toBeNull();
    expect(draftsApi.update).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('draft-unsaved-save'));
    await screen.findByTestId('draft-apply-dialog');
    await waitPreviewReady();

    expect(draftsApi.update).toHaveBeenCalledTimes(1);
    const flushedTrip = vi.mocked(draftsApi.update).mock.calls[0]![1];
    expect(flushedTrip.days[0]?.slot_overviews?.morning).toBe('应用前刚改的行程');
    expect(flushedTrip.days[0]?.steps[0]?.do).toBe('游览云岭古城墙');
  });

  it('冲突未选择前禁用应用；选择用草稿后预览与提交都带上 resolutions', async () => {
    vi.mocked(draftsApi.applyPreview).mockImplementation(async (_draftId, input) => {
      const resolved = Boolean(input?.resolutions?.[CONFLICT.path]);
      return makePreview({
        conflicts: [CONFLICT],
        unresolved_paths: resolved ? [] : [CONFLICT.path],
      });
    });
    renderWorkspace();
    await openApplyDialog();
    await screen.findByTestId('draft-apply-conflicts');

    const row = screen.getByTestId('draft-apply-conflict-0');
    expect(row.textContent).toContain(CONFLICT.label);
    expect(row.textContent).toContain('当前：游览云岭古城');
    expect(row.textContent).toContain('草稿：游览云岭古城墙');
    expect(row.textContent).toContain('基线：游览云岭古城');
    expect(screen.getByTestId('draft-apply-resolve-current-0')).toBeTruthy();
    expect((screen.getByTestId('draft-apply-confirm') as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByTestId('draft-apply-resolve-draft-0'));
    await waitFor(() =>
      expect(draftsApi.applyPreview).toHaveBeenCalledWith('draft_1', {
        resolutions: { [CONFLICT.path]: 'draft' },
      }),
    );
    await waitFor(() =>
      expect((screen.getByTestId('draft-apply-confirm') as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(screen.getByTestId('draft-apply-confirm'));
    await waitFor(() =>
      expect(draftsApi.apply).toHaveBeenCalledWith('draft_1', {
        resolutions: { [CONFLICT.path]: 'draft' },
      }),
    );
    await expectItineraryNotice('arch_auto_1');
  });

  it('草稿与当前行程没有差异时提示无需应用并禁用提交', async () => {
    vi.mocked(draftsApi.applyPreview).mockResolvedValue(
      makePreview({ merged_trip: makeTrip(), identical_to_current: true }),
    );
    renderWorkspace();
    await openApplyDialog();
    expect(await screen.findByTestId('draft-apply-unchanged')).toBeTruthy();
    expect(screen.getByTestId('draft-apply-unchanged').textContent).toContain(
      '草稿与当前行程没有差异，无需应用',
    );
    expect((screen.getByTestId('draft-apply-confirm') as HTMLButtonElement).disabled).toBe(true);
    expect(draftsApi.apply).not.toHaveBeenCalled();
  });

  it('显式覆盖需二次确认：取消不改模式；确认后预览与提交带 overwrite', async () => {
    renderWorkspace();
    await openApplyDialog();
    await waitPreviewReady();

    fireEvent.click(screen.getByTestId('draft-apply-overwrite'));
    expect(await screen.findByTestId('draft-overwrite-dialog')).toBeTruthy();
    fireEvent.click(screen.getByTestId('draft-overwrite-cancel'));
    await waitFor(() => expect(screen.queryByTestId('draft-overwrite-dialog')).toBeNull());
    expect(screen.queryByTestId('draft-apply-overwrite-mode')).toBeNull();
    expect(
      vi.mocked(draftsApi.applyPreview).mock.calls.some((call) => call[1]?.overwrite === true),
    ).toBe(false);

    fireEvent.click(screen.getByTestId('draft-apply-overwrite'));
    fireEvent.click(await screen.findByTestId('draft-overwrite-confirm'));
    expect(await screen.findByTestId('draft-apply-overwrite-mode')).toBeTruthy();
    await waitFor(() =>
      expect(draftsApi.applyPreview).toHaveBeenCalledWith('draft_1', { overwrite: true }),
    );
    expect((screen.getByTestId('draft-apply-confirm') as HTMLButtonElement).textContent).toBe(
      '覆盖当前行程并应用',
    );

    // 可改回按字段合并
    fireEvent.click(screen.getByTestId('draft-apply-merge-mode'));
    await waitFor(() => expect(screen.queryByTestId('draft-apply-overwrite-mode')).toBeNull());
    await waitFor(() =>
      expect(vi.mocked(draftsApi.applyPreview).mock.calls.at(-1)).toEqual(['draft_1', {}]),
    );

    // 再次进入覆盖并应用
    fireEvent.click(screen.getByTestId('draft-apply-overwrite'));
    fireEvent.click(await screen.findByTestId('draft-overwrite-confirm'));
    await screen.findByTestId('draft-apply-overwrite-mode');
    fireEvent.click(screen.getByTestId('draft-apply-confirm'));
    await waitFor(() =>
      expect(draftsApi.apply).toHaveBeenCalledWith('draft_1', { overwrite: true }),
    );
    await expectItineraryNotice('arch_auto_1');
  });

  it('无基准草稿：需勾选确认整份替换后才能应用，提交带 overwrite', async () => {
    vi.mocked(draftsApi.applyPreview).mockResolvedValue(
      makePreview({ base_version_id: null, no_base: true }),
    );
    renderWorkspace();
    await openApplyDialog();
    expect(await screen.findByTestId('draft-apply-no-base')).toBeTruthy();
    expect(screen.getByTestId('draft-apply-no-base').textContent).toContain('整份替换当前行程');
    expect(screen.queryByTestId('draft-apply-overwrite')).toBeNull();
    expect((screen.getByTestId('draft-apply-confirm') as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByTestId('draft-apply-no-base-confirm'));
    await waitFor(() =>
      expect((screen.getByTestId('draft-apply-confirm') as HTMLButtonElement).disabled).toBe(false),
    );
    expect((screen.getByTestId('draft-apply-confirm') as HTMLButtonElement).textContent).toBe(
      '覆盖当前行程并应用',
    );
    fireEvent.click(screen.getByTestId('draft-apply-confirm'));
    await waitFor(() =>
      expect(draftsApi.apply).toHaveBeenCalledWith('draft_1', { overwrite: true }),
    );
    await expectItineraryNotice('arch_auto_1');
  });

  it('首次生成且当前行程为空：提示第一份行程，无需勾选即可覆盖应用并提交 overwrite', async () => {
    // 首次生成前的当前行程尚无地点与日期；该空行程无法通过编译校验，直接构造视图数据。
    const emptyTrip: Trip = {
      v: 1,
      title: '',
      places: {},
      days: [],
      reminders: [],
    };
    const emptyData: TripData = {
      ...compileView(makeTrip()),
      title: '',
      days: [],
      places: [],
      reminders: [],
    };
    vi.mocked(getActiveItinerary).mockResolvedValue(
      makeVersion('iv_1', 1, emptyTrip, emptyData),
    );
    vi.mocked(draftsApi.applyPreview).mockResolvedValue(
      makePreview({ base_version_id: null, no_base: true }),
    );
    renderWorkspace();
    await openApplyDialog();

    const first = await screen.findByTestId('draft-apply-first');
    expect(first.textContent).toContain('这是第一份行程');
    expect(screen.queryByTestId('draft-apply-no-base')).toBeNull();
    expect(screen.queryByTestId('draft-apply-no-base-confirm')).toBeNull();
    await waitFor(() =>
      expect((screen.getByTestId('draft-apply-confirm') as HTMLButtonElement).disabled).toBe(false),
    );
    expect((screen.getByTestId('draft-apply-confirm') as HTMLButtonElement).textContent).toBe(
      '覆盖当前行程并应用',
    );

    fireEvent.click(screen.getByTestId('draft-apply-confirm'));
    await waitFor(() =>
      expect(draftsApi.apply).toHaveBeenCalledWith('draft_1', { overwrite: true }),
    );
    await expectItineraryNotice('arch_auto_1');
  });

  it('应用失败展示错误并保持弹层，可重试成功', async () => {
    vi.mocked(draftsApi.apply)
      .mockRejectedValueOnce(new Error('合并失败，请重试'))
      .mockResolvedValue(makeApplyResult());
    renderWorkspace();
    await openApplyDialog();
    await waitPreviewReady();

    fireEvent.click(screen.getByTestId('draft-apply-confirm'));
    const error = await screen.findByTestId('draft-apply-error');
    expect(error.textContent).toContain('合并失败，请重试');
    expect(screen.getByTestId('draft-apply-dialog')).toBeTruthy();
    await waitFor(() =>
      expect((screen.getByTestId('draft-apply-confirm') as HTMLButtonElement).disabled).toBe(false),
    );

    fireEvent.click(screen.getByTestId('draft-apply-confirm'));
    await expectItineraryNotice('arch_auto_1');
    expect(draftsApi.apply).toHaveBeenCalledTimes(2);
  });

  it('预览读取失败可重试', async () => {
    let failPreview = true;
    vi.mocked(draftsApi.applyPreview).mockImplementation(async () => {
      if (failPreview) throw new Error('预览失败');
      return makePreview();
    });
    renderWorkspace();
    await openApplyDialog();
    const error = await screen.findByTestId('draft-apply-load-error');
    expect(error.textContent).toContain('预览失败');

    failPreview = false;
    fireEvent.click(await screen.findByTestId('draft-apply-load-retry'));
    await waitPreviewReady();
    expect(vi.mocked(draftsApi.applyPreview).mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});

describe('应用草稿 · 成功跳转、提示与撤销', () => {
  it('应用成功跳转到当前行程，并通过路由状态提示已自动存档且可撤销、查看存档', async () => {
    renderWorkspace();
    await openApplyDialog();
    await waitPreviewReady();
    fireEvent.click(screen.getByTestId('draft-apply-confirm'));

    await expectItineraryNotice('arch_auto_1');
    expect(draftsApi.apply).toHaveBeenCalledWith('draft_1', {});
    expect(screen.queryByTestId('draft-apply-dialog')).toBeNull();
    expect(screen.queryByTestId('draft-apply-open')).toBeNull();
  });

  it('应用结果没有自动存档时提示仍在但不可撤销', async () => {
    vi.mocked(draftsApi.apply).mockResolvedValue(makeApplyResult({ auto_archive_id: null }));
    renderWorkspace();
    await openApplyDialog();
    await waitPreviewReady();
    fireEvent.click(screen.getByTestId('draft-apply-confirm'));

    await expectItineraryNotice('');
    expect(draftsApi.apply).toHaveBeenCalledWith('draft_1', {});
  });

  it('提交时才发现内容一致，退出草稿工作台后仍显示无需更新且不提供撤销', async () => {
    vi.mocked(draftsApi.apply).mockResolvedValue(makeApplyResult({ auto_archive_id: null, identical_to_current: true }));
    renderRealWorkspace();
    await openApplyDialog();
    await waitPreviewReady();
    fireEvent.click(screen.getByTestId('draft-apply-confirm'));
    await waitFor(() => expect(screen.queryByTestId('draft-workspace')).toBeNull());
    await screen.findByTestId('archives-open');
    expect(await screen.findByText('草稿与当前行程一致，无需更新')).toBeTruthy();
    expect(screen.queryByTestId('itinerary-apply-undo')).toBeNull();
  });

  it('真实计划工作区中应用草稿回到行程后只显示一个相同提示框', async () => {
    renderRealWorkspace();
    await openApplyDialog();
    await waitPreviewReady();
    fireEvent.click(screen.getByTestId('draft-apply-confirm'));

    await waitFor(() => expect(draftsApi.apply).toHaveBeenCalledWith('draft_1', {}));
    await waitFor(() => expect(screen.queryByTestId('draft-workspace')).toBeNull());
    expect(await screen.findAllByTestId('itinerary-apply-notice')).toHaveLength(1);
    expect(screen.getAllByTestId('itinerary-apply-undo')).toHaveLength(1);
    expect(screen.getByTestId('itinerary-apply-notice').textContent).toContain(
      '已应用到当前行程 · 已自动存档应用前内容',
    );
    fireEvent.click(screen.getByTestId('itinerary-apply-undo'));
    expect(await screen.findByText('已撤销应用，当前行程已恢复到应用前内容')).toBeTruthy();
    expect(restoreArchive).toHaveBeenCalledWith(PLAN.id, 'arch_auto_1');
  });

  it.each(['面板', '预览', '同内容预览'])('应用草稿后从%s恢复存档，工作区只撤销最近的有效变更', async (entry) => {
    const archive = { ...makeVersion('arc_named', 1, makeTrip()), archive_kind: 'named' as const, archive_name: '初稿' };
    vi.mocked(archivesApi.list).mockResolvedValue([archive]);
    vi.mocked(getVersionDetail).mockResolvedValue(archive);
    const identical = entry === '同内容预览';
    vi.mocked(restoreArchive).mockResolvedValueOnce({ version: archive, auto_archive_id: identical ? null : 'before_restore' });
    renderRealWorkspace();
    await openApplyDialog();
    await waitPreviewReady();
    fireEvent.click(screen.getByTestId('draft-apply-confirm'));
    fireEvent.click(await screen.findByTestId('itinerary-apply-view-archives'));
    if (entry === '面板') {
      fireEvent.click(await screen.findByTestId('archive-restore-arc_named'));
      fireEvent.click(await screen.findByTestId('archive-restore-confirm'));
      await screen.findByTestId('archives-undo-restore');
      expect(screen.queryByTestId('itinerary-apply-undo')).toBeNull();
      fireEvent.click(screen.getByTestId('archives-close'));
    } else {
      fireEvent.click(await screen.findByTestId('archive-view-arc_named'));
      fireEvent.click(await screen.findByTestId('archive-preview-restore'));
      fireEvent.click(await screen.findByTestId('archive-preview-restore-confirm'));
      await waitFor(() => expect(screen.queryByTestId('archive-preview-page')).toBeNull());
      await screen.findByTestId('archives-open');
    }
    if (identical) expect(await screen.findByText('当前行程与该存档一致，无需恢复')).toBeTruthy();
    expect((await screen.findByTestId('itinerary-apply-notice')).textContent).toContain(
      identical ? '已应用到当前行程' : '已恢复为存档「初稿」',
    );
    fireEvent.click(screen.getByTestId('itinerary-apply-undo'));
    expect(await screen.findByText(identical ? '已撤销应用，当前行程已恢复到应用前内容' : '已撤销恢复，回到操作前的当前行程')).toBeTruthy();
    expect(vi.mocked(restoreArchive).mock.calls).toEqual([[PLAN.id, 'arc_named'], [PLAN.id, identical ? 'arch_auto_1' : 'before_restore']]);
  });
});
