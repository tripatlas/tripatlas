/**
 * 计划页「草稿」Tab：
 * - 待应用与折叠的「已处理」分组、状态文案、基准文案与摘要；
 * - 从当前行程创建草稿（已有待应用草稿时确认替换）；
 * - 替换前先读取并校验当前行程，读取/校验失败不丢弃旧草稿，丢弃失败不创建新草稿；
 * - 丢弃确认、空状态与进入草稿工作台。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useParams } from 'react-router-dom';
import { DraftsTab } from '@tripatlas/ui/online';
import { TestServices } from './support/webHarness';
import { draftsApi } from '../src/services/http/drafts';
import { getActiveItinerary } from '../src/services/http/onlineApi';
import type { DraftSummary } from '../src/services/http/drafts';
import type { ItineraryVersionDetail } from '@tripatlas/ui/online';
import type { Trip } from '@tripatlas/core';

vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

vi.mock('../src/services/http/drafts', () => ({
  draftsApi: {
    list: vi.fn(),
    discard: vi.fn(),
    get: vi.fn(),
    adopt: vi.fn(),
    create: vi.fn(),
    reject: vi.fn(),
    geocode: vi.fn(),
    update: vi.fn(),
    applyPreview: vi.fn(),
    apply: vi.fn(),
  },
}));

vi.mock('../src/services/http/onlineApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/http/onlineApi')>();
  return { ...actual, getActiveItinerary: vi.fn() };
});

const TRIP: Trip = {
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
};

function activeVersion(): ItineraryVersionDetail {
  return {
    id: 'iv_5',
    plan_id: 'plan_1',
    version_no: 5,
    data: {} as ItineraryVersionDetail['data'],
    trip: TRIP,
    phases: [],
    created_at: '2031-05-01T00:00:00.000Z',
    source: 'manual',
    is_active: true,
  };
}

function summary(overrides: Partial<DraftSummary>): DraftSummary {
  return {
    id: 'draft_1',
    plan_id: 'plan_1',
    title: '云岭行程',
    base_version_id: 'iv_5',
    base_version_no: 5,
    status: 'pending',
    source_channel: 'manual',
    created_at: '2031-05-01T10:00:00.000Z',
    expires_at: '2099-05-31T10:00:00.000Z',
    expired: false,
    adopted_version_id: null,
    issues_count: 0,
    trip_summary: { days: 2, places: 3, budget_items: 1 },
    ...overrides,
  };
}

function RouteProbe({ testId, label }: { testId: string; label: string }): JSX.Element {
  const location = useLocation();
  const params = useParams();
  return (
    <div
      data-testid={testId}
      data-state={JSON.stringify(location.state)}
      data-search={location.search}
      data-draft-id={params.draftId ?? ''}
    >
      {label}
    </div>
  );
}

function renderTab(onPendingCountChange?: (count: number) => void): void {
  render(
    <MemoryRouter initialEntries={['/plans/plan_1/drafts']}>
      <TestServices>
        <Routes>
          <Route
            path="/plans/:planId/drafts"
            element={<DraftsTab planId="plan_1" onPendingCountChange={onPendingCountChange} />}
          />
          <Route
            path="/plans/:planId/drafts/:draftId"
            element={<RouteProbe testId="draft-detail-route" label="草稿详情占位" />}
          />
          <Route
            path="/templates"
            element={<RouteProbe testId="template-route" label="生成行程页占位" />}
          />
        </Routes>
      </TestServices>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(draftsApi.list).mockResolvedValue([]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('草稿 Tab', () => {
  const rows: DraftSummary[] = [
    summary({ id: 'draft_pending', title: '待应用草稿', status: 'pending' }),
    summary({
      id: 'draft_first',
      title: '首次草稿',
      status: 'pending',
      source_channel: 'platform_ai',
      base_version_id: null,
      base_version_no: 0,
    }),
    summary({
      id: 'draft_pending_expired',
      title: '过期待应用',
      status: 'pending',
      expired: true,
    }),
    summary({ id: 'draft_expired', title: '过期草稿', status: 'expired', expired: true }),
    summary({
      id: 'draft_rejected',
      title: '旧版已处理',
      status: 'rejected',
      source_channel: 'ai_mcp',
      issues_count: 2,
    }),
    summary({
      id: 'draft_adopted',
      title: '已应用草稿',
      status: 'adopted',
      adopted_version_id: 'iv_9',
    }),
    summary({ id: 'draft_discarded', title: '已丢弃草稿', status: 'discarded' }),
  ];

  it('待应用置顶、已处理折叠；状态/基准/摘要正确且不出现版本号', async () => {
    vi.mocked(draftsApi.list).mockResolvedValue(rows);
    const onCount = vi.fn();
    renderTab(onCount);

    await screen.findByTestId('drafts-section-pending');
    expect(draftsApi.list).toHaveBeenCalledWith('plan_1', 'all');

    const pending = screen.getByTestId('drafts-section-pending');
    expect(pending.textContent).toContain('待应用草稿');
    expect(pending.textContent).toContain('首次草稿');
    expect(pending.textContent).not.toContain('过期草稿');
    expect(pending.textContent).not.toContain('已应用草稿');

    const handled = screen.getByTestId('drafts-section-handled');
    expect(handled.tagName).toBe('DETAILS');
    expect((handled as HTMLDetailsElement).open).toBe(false);
    expect(handled.textContent).toContain('已应用草稿');
    expect(handled.textContent).toContain('已丢弃草稿');
    expect(handled.textContent).toContain('过期草稿');
    expect(handled.textContent).toContain('旧版已处理');
    expect(handled.textContent).toContain('过期待应用');

    // 状态文案：待应用 / 已应用 / 已丢弃 / 已过期 / legacy rejected → 已处理
    expect(screen.getByTestId('draft-status-draft_pending').textContent).toBe('待应用');
    expect(screen.getByTestId('draft-status-draft_first').textContent).toBe('待应用');
    expect(screen.getByTestId('draft-status-draft_pending_expired').textContent).toBe('已过期');
    expect(screen.getByTestId('draft-status-draft_expired').textContent).toBe('已过期');
    expect(screen.getByTestId('draft-status-draft_rejected').textContent).toBe('已处理');
    expect(screen.getByTestId('draft-status-draft_adopted').textContent).toBe('已应用');
    expect(screen.getByTestId('draft-status-draft_discarded').textContent).toBe('已丢弃');

    // 基准只写「首次生成 / 基于创建时的当前行程」，不展示 vN
    expect(screen.getByTestId('draft-card-draft_pending').textContent).toContain('基于创建时的当前行程');
    expect(screen.getByTestId('draft-card-draft_first').textContent).toContain('首次生成');
    expect(screen.getByTestId('draft-card-draft_pending').textContent).toContain(
      '2 天 · 3 个地点 · 1 条预算',
    );
    expect(screen.getByTestId('drafts-tab').textContent).not.toMatch(/v\d+/);

    // 过期时间只在待应用卡片上展示
    expect(screen.getByTestId('draft-expiry-draft_pending').textContent).toMatch(/将在 .* 过期/);
    expect(screen.getByTestId('draft-card-draft_expired').textContent).toContain('已过期');

    // 丢弃只对待应用的草稿开放；已处理（含已过期）不显示
    expect(screen.getByTestId('draft-discard-draft_pending')).toBeTruthy();
    expect(screen.getByTestId('draft-discard-draft_first')).toBeTruthy();
    expect(screen.queryByTestId('draft-discard-draft_pending_expired')).toBeNull();
    expect(screen.queryByTestId('draft-discard-draft_expired')).toBeNull();
    expect(screen.queryByTestId('draft-discard-draft_rejected')).toBeNull();
    expect(screen.queryByTestId('draft-discard-draft_adopted')).toBeNull();
    expect(screen.queryByTestId('draft-discard-draft_discarded')).toBeNull();

    expect(screen.getByTestId('draft-open-draft_pending').textContent).toBe('打开');
    expect(screen.getByTestId('draft-open-draft_adopted').textContent).toBe('查看');

    expect(onCount).toHaveBeenLastCalledWith(2);
    expect(document.querySelector('.ta-drafts-stats')).toBeNull();
  });

  it('点击打开进入对应草稿页，并带上来源供返回', async () => {
    vi.mocked(draftsApi.list).mockResolvedValue(rows);
    renderTab();
    await screen.findByTestId('drafts-section-pending');
    fireEvent.click(screen.getByTestId('draft-open-draft_pending'));
    const route = await screen.findByTestId('draft-detail-route');
    expect(route.textContent).toContain('草稿详情占位');
    expect(route.getAttribute('data-draft-id')).toBe('draft_pending');
    expect(String(route.getAttribute('data-state'))).toContain('"returnTo":"/plans/plan_1/drafts"');
    expect(String(route.getAttribute('data-state'))).toContain('"returnKey"');
  });

  it('从当前行程创建草稿：无待应用草稿时直接创建并进入工作台', async () => {
    let listed: DraftSummary[] = [];
    vi.mocked(draftsApi.list).mockImplementation(async () => listed);
    vi.mocked(getActiveItinerary).mockResolvedValue(activeVersion());
    vi.mocked(draftsApi.create).mockImplementation(async (_planId, body) => {
      const created = summary({
        id: 'draft_new',
        title: body.trip.title,
        status: 'pending',
        base_version_id: body.base_version_id ?? null,
      });
      listed = [created];
      return created as never;
    });
    renderTab();
    await screen.findByTestId('drafts-empty');
    fireEvent.click(screen.getByTestId('drafts-create-from-current'));

    await waitFor(() => expect(draftsApi.create).toHaveBeenCalledTimes(1));
    expect(getActiveItinerary).toHaveBeenCalledWith('plan_1');
    expect(draftsApi.create).toHaveBeenCalledWith('plan_1', {
      trip: TRIP,
      source_channel: 'manual',
      base_version_id: 'iv_5',
    });
    const route = await screen.findByTestId('draft-detail-route');
    expect(route.getAttribute('data-draft-id')).toBe('draft_new');
    expect(String(route.getAttribute('data-state'))).toContain('"returnTo":"/plans/plan_1/drafts"');
    expect(String(route.getAttribute('data-state'))).toContain('"returnKey"');
    expect(vi.mocked(draftsApi.list).mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('已有待应用草稿时创建需确认替换：取消不动作，确认后先校验当前行程再丢弃并创建', async () => {
    vi.mocked(draftsApi.list).mockResolvedValue([
      summary({ id: 'draft_pending', title: '待应用草稿' }),
    ]);
    vi.mocked(getActiveItinerary).mockResolvedValue(activeVersion());
    vi.mocked(draftsApi.discard).mockResolvedValue(
      summary({ id: 'draft_pending', status: 'discarded' }) as never,
    );
    vi.mocked(draftsApi.create).mockResolvedValue(
      summary({ id: 'draft_new', title: '云岭行程' }) as never,
    );
    renderTab();
    await screen.findByTestId('drafts-section-pending');

    fireEvent.click(screen.getByTestId('drafts-create-from-current'));
    expect(await screen.findByTestId('draft-replace-confirm-dialog')).toBeTruthy();
    fireEvent.click(screen.getByTestId('draft-replace-cancel'));
    await waitFor(() => expect(screen.queryByTestId('draft-replace-confirm-dialog')).toBeNull());
    expect(draftsApi.discard).not.toHaveBeenCalled();
    expect(draftsApi.create).not.toHaveBeenCalled();
    expect(getActiveItinerary).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('drafts-create-from-current'));
    fireEvent.click(await screen.findByTestId('draft-replace-confirm'));
    await waitFor(() => expect(draftsApi.discard).toHaveBeenCalledWith('draft_pending'));
    await waitFor(() => expect(draftsApi.create).toHaveBeenCalledTimes(1));
    const readOrder = vi.mocked(getActiveItinerary).mock.invocationCallOrder[0] ?? 0;
    const discardOrder = vi.mocked(draftsApi.discard).mock.invocationCallOrder[0] ?? 0;
    const createOrder = vi.mocked(draftsApi.create).mock.invocationCallOrder[0] ?? 0;
    expect(readOrder).toBeLessThan(discardOrder);
    expect(discardOrder).toBeLessThan(createOrder);
    expect(draftsApi.create).toHaveBeenCalledWith('plan_1', {
      trip: TRIP,
      source_channel: 'manual',
      base_version_id: 'iv_5',
    });
    const route = await screen.findByTestId('draft-detail-route');
    expect(route.getAttribute('data-draft-id')).toBe('draft_new');
  });

  it('读取当前行程失败时旧草稿保留，不丢弃也不创建', async () => {
    vi.mocked(draftsApi.list).mockResolvedValue([
      summary({ id: 'draft_pending', title: '待应用草稿' }),
    ]);
    vi.mocked(getActiveItinerary).mockRejectedValue(new Error('网络中断'));
    renderTab();
    await screen.findByTestId('drafts-section-pending');

    fireEvent.click(screen.getByTestId('drafts-create-from-current'));
    fireEvent.click(await screen.findByTestId('draft-replace-confirm'));

    const error = await screen.findByTestId('drafts-error');
    expect(error.textContent).toContain('读取当前行程失败');
    expect(error.textContent).toContain('网络中断');
    expect(draftsApi.discard).not.toHaveBeenCalled();
    expect(draftsApi.create).not.toHaveBeenCalled();
    expect(
      within(screen.getByTestId('drafts-section-pending')).getByTestId('draft-card-draft_pending'),
    ).toBeTruthy();
    expect(screen.queryByTestId('draft-detail-route')).toBeNull();
  });

  it('当前行程内容校验失败时旧草稿保留，不丢弃也不创建', async () => {
    vi.mocked(draftsApi.list).mockResolvedValue([
      summary({ id: 'draft_pending', title: '待应用草稿' }),
    ]);
    vi.mocked(getActiveItinerary).mockResolvedValue({
      ...activeVersion(),
      trip: { ...TRIP, title: '' } as Trip,
    });
    renderTab();
    await screen.findByTestId('drafts-section-pending');

    fireEvent.click(screen.getByTestId('drafts-create-from-current'));
    fireEvent.click(await screen.findByTestId('draft-replace-confirm'));

    const error = await screen.findByTestId('drafts-error');
    expect(error.textContent).toContain('当前行程内容校验未通过');
    expect(error.textContent).toContain('无法创建草稿');
    expect(draftsApi.discard).not.toHaveBeenCalled();
    expect(draftsApi.create).not.toHaveBeenCalled();
    expect(
      within(screen.getByTestId('drafts-section-pending')).getByTestId('draft-card-draft_pending'),
    ).toBeTruthy();
  });

  it('丢弃旧草稿失败时保留旧草稿、不创建新草稿并提示错误', async () => {
    vi.mocked(draftsApi.list).mockResolvedValue([
      summary({ id: 'draft_pending', title: '待应用草稿' }),
    ]);
    vi.mocked(getActiveItinerary).mockResolvedValue(activeVersion());
    vi.mocked(draftsApi.discard).mockRejectedValue(new Error('丢弃接口失败'));
    renderTab();
    await screen.findByTestId('drafts-section-pending');

    fireEvent.click(screen.getByTestId('drafts-create-from-current'));
    fireEvent.click(await screen.findByTestId('draft-replace-confirm'));

    const error = await screen.findByTestId('drafts-error');
    expect(error.textContent).toContain('丢弃草稿失败');
    expect(error.textContent).toContain('丢弃接口失败');
    expect(draftsApi.discard).toHaveBeenCalledWith('draft_pending');
    expect(draftsApi.create).not.toHaveBeenCalled();
    expect(
      within(screen.getByTestId('drafts-section-pending')).getByTestId('draft-card-draft_pending'),
    ).toBeTruthy();
    expect(screen.queryByTestId('draft-detail-route')).toBeNull();
  });

  it('当前行程为空时创建草稿给出错误且不写入', async () => {
    vi.mocked(draftsApi.list).mockResolvedValue([]);
    vi.mocked(getActiveItinerary).mockResolvedValue(null);
    renderTab();
    await screen.findByTestId('drafts-empty');
    fireEvent.click(screen.getByTestId('drafts-create-from-current'));
    const error = await screen.findByTestId('drafts-error');
    expect(error.textContent).toContain('当前行程还没有内容，无法创建草稿');
    expect(draftsApi.create).not.toHaveBeenCalled();
    expect(screen.queryByTestId('draft-detail-route')).toBeNull();
  });

  it('丢弃草稿：确认框取消不调用；确认后调用接口并刷新列表与角标', async () => {
    const initial = [
      summary({ id: 'draft_pending', title: '待应用草稿' }),
      summary({ id: 'draft_adopted', title: '已应用草稿', status: 'adopted' }),
    ];
    let current = initial;
    vi.mocked(draftsApi.list).mockImplementation(async () => current);
    vi.mocked(draftsApi.discard).mockImplementation(async (id: string) => {
      current = current.map((row) =>
        row.id === id ? { ...row, status: 'discarded' as const } : row,
      );
      return { id, status: 'discarded' } as never;
    });
    const onCount = vi.fn();
    renderTab(onCount);
    await screen.findByTestId('drafts-section-pending');

    fireEvent.click(screen.getByTestId('draft-discard-draft_pending'));
    expect(await screen.findByTestId('draft-list-discard-dialog')).toBeTruthy();
    fireEvent.click(screen.getByTestId('draft-list-discard-cancel'));
    await waitFor(() => expect(screen.queryByTestId('draft-list-discard-dialog')).toBeNull());
    expect(draftsApi.discard).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('draft-discard-draft_pending'));
    fireEvent.click(await screen.findByTestId('draft-list-discard-confirm'));
    await waitFor(() => expect(draftsApi.discard).toHaveBeenCalledWith('draft_pending'));
    await waitFor(() =>
      expect(screen.getByTestId('drafts-section-pending').textContent).toContain('没有待应用的草稿'),
    );
    expect(
      within(screen.getByTestId('drafts-section-pending')).queryByTestId('draft-card-draft_pending'),
    ).toBeNull();
    expect(
      within(screen.getByTestId('drafts-section-handled')).getByTestId('draft-card-draft_pending'),
    ).toBeTruthy();
    expect(screen.getByTestId('draft-status-draft_pending').textContent).toBe('已丢弃');
    expect(onCount).toHaveBeenLastCalledWith(0);
  });

  it('空状态：提示还没有草稿并给出生成入口', async () => {
    vi.mocked(draftsApi.list).mockResolvedValue([]);
    renderTab();
    expect(await screen.findByTestId('drafts-empty')).toBeTruthy();
    const empty = screen.getByTestId('drafts-empty');
    expect(empty.textContent).toContain('还没有草稿');
    expect(empty.textContent).toContain('草稿仅自己可见');
    fireEvent.click(screen.getByTestId('drafts-empty-generate'));
    const route = await screen.findByTestId('template-route');
    expect(route.textContent).toContain('生成行程页占位');
    expect(String(route.getAttribute('data-search'))).toContain('plan=plan_1');
  });
});
