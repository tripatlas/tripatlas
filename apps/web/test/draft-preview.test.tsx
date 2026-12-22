import { withTestServices } from './support/webHarness';
/**
 * 草稿工作台（对比修改 / 完整预览）测试。
 * ---------------------------------------------------------------
 * 覆盖：
 * 1. 对比模式与预览模式相互切换：共用同一份草稿数据、不重复请求、保留对比状态；
 * 2. 直接打开预览：交互式渲染器、无实际记账与编辑操作，但两个模式都保留采纳 / 打回；
 * 3. 预览卸载后重挂：重新绑定地图按钮并恢复滚动位置；
 * 4. 地图按钮打开全屏地图浮层，不产生第二个地图实例；
 * 5. 过期、冲突等提示在预览模式同样可见；
 * 6. 模式切换（replace）保留来源栈，直接打开时返回草稿列表；读取失败可重试。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { DraftWorkspacePage as SharedDraftWorkspacePage } from '@tripatlas/ui/online';
import { draftsApi, type DraftView } from '../src/services/http/drafts';
import { adoptDraft, getVersionDetail, listVersions } from '../src/services/http/onlineApi';
import type { TripData } from '@tripatlas/core/types';
import type { Trip } from '@tripatlas/core';
import type { TripDiff } from '@tripatlas/core/edit';

const DraftWorkspacePage = withTestServices(SharedDraftWorkspacePage);

const captured = vi.hoisted(() => ({ enableMap: false }));

vi.mock('../../../packages/ui/src/online/components/MapView', () => ({
  MapView: (props: { enableMap?: boolean }) => {
    captured.enableMap = props.enableMap ?? true;
    return <div data-testid="mock-map" />;
  },
}));

vi.mock('../src/services/http/onlineApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/http/onlineApi')>();
  return { ...actual, listVersions: vi.fn(), getVersionDetail: vi.fn(), adoptDraft: vi.fn() };
});

vi.mock('../src/services/http/drafts', () => ({
  draftsApi: {
    get: vi.fn(),
    adopt: vi.fn(),
    reject: vi.fn(),
    discard: vi.fn(),
    create: vi.fn(),
    list: vi.fn(async () => []),
  },
}));

/** 合法行程作者态（仅用于满足草稿视图的 trip 字段，渲染仍用 payload）。 */
const TRIP_V1: Trip = {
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

/** 3 天行程。 */
function buildTrip(days = 3, title = '云岭行程'): TripData {
  return {
    contract_version: '2.0',
    renderer_version: '1.5',
    title,
    meta: {
      travelers: 2,
      origin: '杭州',
      destinations: ['云岭'],
      date_from: '2031-05-01',
      date_to: `2031-05-0${days}`,
      days,
      nights: days - 1,
    },
    overview: { kpis: [], route: [], decisions: [] },
    stays: [],
    reminders: [],
    days: Array.from({ length: days }, (_, index) => ({
      day_no: index + 1,
      date: `2031-05-0${index + 1}`,
      title: `D${index + 1} 的安排`,
      place_keys: [],
      slots: { morning: '出发', afternoon: '游览', evening: '' },
    })),
    places: [],
    place_infos: {},
    ratings: {},
    meals: {},
    segments: [],
    transit_details: {},
    budget_items: [],
  };
}

function makeDraft(overrides: Partial<DraftView> = {}): DraftView {
  return {
    id: 'draft_1',
    plan_id: 'plan_1',
    base_version_id: 'iv_5',
    base_version_no: 5,
    status: 'pending',
    source_channel: 'ai_mcp',
    created_at: '2031-05-01T16:02:00.000Z',
    expires_at: '2031-06-01T00:00:00.000Z',
    expired: false,
    adopted_version_id: null,
    issues_count: 0,
    payload: buildTrip(3, '草稿最新预览行程'),
    trip: TRIP_V1,
    issues: [],
    reply: null,
    created_by: 'u1',
    conflict: null,
    diff: null,
    conflict_diff: null,
    ...overrides,
  };
}

const conflictDiff: TripDiff = {
  has_changes: true,
  changed_day_nos: [2],
  days: [{ day_no: 2, changed: true, added: false, removed: false, lines: [{ kind: 'value', label: '下午', before: '古城', after: '古镇' }] }],
  sections: [],
};

type WorkspaceEntry = string | { pathname: string; state?: Record<string, unknown> };

function renderRoutes(
  initialEntry: WorkspaceEntry | WorkspaceEntry[] = '/plans/plan_1/drafts/draft_1/preview',
): ReturnType<typeof render> {
  const initialEntries = Array.isArray(initialEntry) ? initialEntry : [initialEntry];
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <Routes>
        <Route path="/plans/:planId/drafts/:draftId" element={<DraftWorkspacePage />}>
          <Route index element={null} />
          <Route path="preview" element={null} />
        </Route>
        <Route path="/plans/:planId/drafts" element={<div>草稿列表占位</div>} />
        <Route path="/plans/:planId/import" element={<div>导入页占位</div>} />
        <Route path="/plans/:planId/itinerary" element={<div>行程页占位</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  captured.enableMap = false;
  vi.mocked(draftsApi.get).mockResolvedValue(makeDraft());
  vi.mocked(adoptDraft).mockResolvedValue({
    draft: makeDraft({ status: 'adopted' }),
    version: {
      id: 'iv_6',
      plan_id: 'plan_1',
      version_no: 6,
      data: buildTrip(),
      trip: TRIP_V1,
      phases: [],
      created_at: '2031-05-01T00:00:00.000Z',
      source: 'import',
      is_active: true,
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('对比修改与完整预览相互切换', () => {
  it('切换模式共用同一份草稿数据、不重复请求，并保留对比区的逐日对比状态', async () => {
    const { container } = renderRoutes('/plans/plan_1/drafts/draft_1');
    await screen.findByTestId('draft-compare-view');
    expect(screen.getByTestId('draft-workspace').getAttribute('data-mode')).toBe('compare');
    expect(screen.getByTestId('draft-mode-compare').getAttribute('aria-current')).toBe('page');
    expect(screen.getByTestId('draft-workspace-title').textContent).toBe('草稿最新预览行程');
    expect(vi.mocked(draftsApi.get)).toHaveBeenCalledTimes(1);

    // 在对比区切到「逐日对比」，切去预览再回来应保持
    fireEvent.click(screen.getByTestId('draft-tab-itinerary'));
    expect(await screen.findByTestId('preview-after')).toBeTruthy();
    expect(container.querySelector('.trip-render-host--static')).toBeTruthy();

    fireEvent.click(screen.getByTestId('draft-mode-preview'));
    await screen.findByTestId('draft-preview-view');
    expect(screen.getByTestId('draft-workspace').getAttribute('data-mode')).toBe('preview');
    expect(screen.getByTestId('draft-mode-preview').getAttribute('aria-current')).toBe('page');
    expect(screen.getByTestId('draft-workspace-title').textContent).toBe('草稿最新预览行程');
    expect(screen.queryByTestId('draft-compare-view')).toBeNull();
    await waitFor(() => expect(container.querySelector('.trip-render-host')).toBeTruthy());
    expect(container.querySelector('.trip-render-host--static')).toBeNull();
    expect(vi.mocked(draftsApi.get)).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('draft-mode-compare'));
    await screen.findByTestId('draft-compare-view');
    expect(screen.queryByTestId('draft-preview-view')).toBeNull();
    expect(container.querySelector('.trip-render-host:not(.trip-render-host--static)')).toBeNull();
    expect(screen.getByTestId('draft-tab-itinerary').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('preview-after')).toBeTruthy();
    expect(vi.mocked(draftsApi.get)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(listVersions)).not.toHaveBeenCalled();
    expect(vi.mocked(getVersionDetail)).not.toHaveBeenCalled();
  });

  it('过期首版草稿：对比标签为「首版内容」，切到预览后仍保留过期提示', async () => {
    vi.mocked(draftsApi.get).mockResolvedValue(
      makeDraft({
        base_version_id: null,
        base_version_no: 0,
        expired: true,
        payload: buildTrip(2, '首版过期草稿'),
      }),
    );
    renderRoutes('/plans/plan_1/drafts/draft_1');
    expect(await screen.findByTestId('draft-review-expired-banner')).toBeTruthy();
    expect(screen.getByTestId('draft-mode-compare').textContent).toBe('首版内容');
    expect(screen.getByTestId('draft-mode-preview').textContent).toBe('完整预览');
    expect(
      screen.getByTestId('draft-mode-compare').querySelector('.ta-workspace__mode-label')?.getAttribute('data-short'),
    ).toBe('对比');
    expect(
      screen.getByTestId('draft-mode-preview').querySelector('.ta-workspace__mode-label')?.getAttribute('data-short'),
    ).toBe('预览');

    fireEvent.click(screen.getByTestId('draft-mode-preview'));
    await screen.findByTestId('draft-preview-view');
    expect(screen.getByTestId('draft-workspace-title').textContent).toBe('首版过期草稿');
    expect(screen.getByTestId('draft-review-expired-banner')).toBeTruthy();
    expect((screen.getByTestId('draft-review-adopt') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('draft-review-reject') as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('完整预览模式内容与只读边界', () => {
  it('直接打开预览：交互式共享渲染器挂载草稿最新 payload，启用页内地图、不带实际记账和编辑操作，但保留采纳 / 打回', async () => {
    vi.mocked(draftsApi.get).mockResolvedValue(makeDraft({ payload: buildTrip(3, '草稿最新预览行程') }));
    const { container } = renderRoutes();

    await screen.findByTestId('draft-preview-view');
    await waitFor(() => expect(container.querySelector('.trip-render-host')).toBeTruthy());
    const host = container.querySelector('.trip-render-host') as HTMLElement;

    expect(screen.getByTestId('draft-workspace').getAttribute('data-mode')).toBe('preview');
    expect(screen.getByTestId('draft-workspace-title').textContent).toBe('草稿最新预览行程');
    expect(screen.getByTestId('draft-workspace-context').textContent).toBe('基于 v5');
    expect(screen.getByTestId('draft-workspace-status').textContent).toBe('待采纳');
    expect(screen.getByTestId('draft-workspace').textContent).not.toContain('只读预览');
    expect(host.classList.contains('trip-render-host--static')).toBe(false);
    expect(container.querySelector('.trip-render-host--static')).toBeNull();
    expect(host.querySelector('script#trip-renderer')).not.toBeNull();
    await waitFor(() => expect(container.querySelector('article.daycard')).toBeTruthy());

    // 地图启用并挂载到页内地图容器；地图按钮 Portal 到渲染器操作条
    const map = await screen.findByTestId('mock-map');
    expect(map.closest('#map')).not.toBeNull();
    expect(captured.enableMap).toBe(true);
    const bar = await screen.findByTestId('draft-preview-edit-bar');
    expect(bar.closest('#trip-actions')).not.toBeNull();
    expect([...bar.querySelectorAll('button')].map((button) => button.getAttribute('data-testid'))).toEqual([
      'draft-preview-map-toggle',
    ]);

    // 只读行程：无实际记账、无编辑 / 记一笔；但两个模式都有采纳 / 打回
    expect(screen.queryByText('实际记账')).toBeNull();
    expect(container.querySelector('.ta-rec__act')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-toggle')).toBeNull();
    expect(screen.getByTestId('draft-action-bar')).toBeTruthy();
    expect(screen.getByTestId('draft-review-adopt')).toBeTruthy();
    expect(screen.getByTestId('draft-review-reject')).toBeTruthy();

    // 不读取版本列表或改前内容
    expect(vi.mocked(listVersions)).not.toHaveBeenCalled();
    expect(vi.mocked(getVersionDetail)).not.toHaveBeenCalled();
  });

  it('地图按钮打开全屏地图浮层，页内不产生第二个地图实例', async () => {
    vi.mocked(draftsApi.get).mockResolvedValue(makeDraft({ payload: buildTrip(3, '草稿地图预览') }));
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    renderRoutes();

    fireEvent.click(await screen.findByTestId('draft-preview-map-toggle'));
    expect(await screen.findByTestId('trip-map-overlay')).toBeTruthy();
    expect(screen.getAllByTestId('mock-map')).toHaveLength(1);

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('trip-map-overlay')).toBeNull());
    expect(back).toHaveBeenCalledTimes(1);
    expect(screen.getAllByTestId('mock-map')).toHaveLength(1);
    expect(screen.getByTestId('mock-map').closest('#map')).not.toBeNull();
  });

  it('预览卸载后重新挂载：恢复滚动位置并重新把地图按钮 Portal 到新的操作条', async () => {
    renderRoutes('/plans/plan_1/drafts/draft_1');
    await screen.findByTestId('draft-compare-view');
    fireEvent.click(screen.getByTestId('draft-mode-preview'));

    const firstView = await screen.findByTestId('draft-preview-view');
    const firstHost = await waitFor(() => {
      const node = firstView.querySelector<HTMLElement>('.trip-render-host');
      expect(node).toBeTruthy();
      return node as HTMLElement;
    });
    const firstSide = firstHost.querySelector<HTMLElement>('#side');
    expect(firstSide).toBeTruthy();
    firstSide!.scrollTop = 240;
    firstSide!.dispatchEvent(new Event('scroll'));
    firstHost.scrollTop = 80;
    firstHost.dispatchEvent(new Event('scroll'));

    fireEvent.click(screen.getByTestId('draft-mode-compare'));
    await screen.findByTestId('draft-compare-view');
    expect(screen.queryByTestId('draft-preview-view')).toBeNull();

    fireEvent.click(screen.getByTestId('draft-mode-preview'));
    const secondView = await screen.findByTestId('draft-preview-view');
    const secondHost = await waitFor(() => {
      const node = secondView.querySelector<HTMLElement>('.trip-render-host');
      expect(node).toBeTruthy();
      return node as HTMLElement;
    });
    await waitFor(() => {
      expect(secondHost.querySelector<HTMLElement>('#side')?.scrollTop).toBe(240);
      expect(secondHost.scrollTop).toBe(80);
    });
    const bar = await screen.findByTestId('draft-preview-edit-bar');
    expect(bar.closest('#trip-actions')).not.toBeNull();
    expect(secondView.contains(bar.closest('#trip-actions'))).toBe(true);
  });

  it('预览模式可直接打回与采纳', async () => {
    renderRoutes();
    await screen.findByTestId('draft-preview-view');

    fireEvent.click(screen.getByTestId('draft-review-reject'));
    expect(await screen.findByTestId('draft-reject-modal')).toBeTruthy();
    fireEvent.click(screen.getByTestId('reject-close'));

    fireEvent.click(screen.getByTestId('draft-review-adopt'));
    await waitFor(() => expect(adoptDraft).toHaveBeenCalledWith('draft_1'));
    expect(await screen.findByText('行程页占位')).toBeTruthy();
  });

  it('预览模式打回后共享提示带说明结果，悬浮操作条只剩查看回话', async () => {
    vi.mocked(draftsApi.reject).mockImplementation(async (_id, reply) =>
      makeDraft({ status: 'rejected', reply: reply ?? null }),
    );
    renderRoutes('/plans/plan_1/drafts/draft_1/preview');
    await screen.findByTestId('draft-preview-view');

    fireEvent.click(screen.getByTestId('draft-review-reject'));
    fireEvent.click(await screen.findByTestId('reject-submit'));

    expect((await screen.findByTestId('draft-review-notice')).textContent).toContain('已打回并复制回话');
    expect(screen.getByTestId('draft-workspace-status').textContent).toContain('已打回');
    expect(screen.getByTestId('draft-preview-view')).toBeTruthy();
    expect(screen.getByTestId('draft-review-reject').textContent).toContain('查看回话');
    expect(screen.queryByTestId('draft-review-adopt')).toBeNull();
  });

  it('预览模式在页头元信息说明冲突与采纳版本号，切回对比后由概览卡展示冲突', async () => {
    vi.mocked(draftsApi.get).mockResolvedValue(
      makeDraft({
        conflict: { base_version_id: 'iv_5', current_version_id: 'iv_7', base_version_no: 5, current_version_no: 7 },
        conflict_diff: conflictDiff,
      }),
    );
    renderRoutes();
    await screen.findByTestId('draft-preview-view');

    const context = screen.getByTestId('draft-workspace-context');
    expect(context.textContent).toContain('基于 v5');
    expect(context.textContent).toContain('当前正式 v7');
    expect(context.textContent).toContain('采纳为 v8');
    expect(screen.queryByTestId('draft-conflict-preview-banner')).toBeNull();
    expect(screen.queryByTestId('draft-workspace-alerts')).toBeNull();
    expect(screen.queryByTestId('draft-review-conflict')).toBeNull();
    expect(screen.getByTestId('draft-review-adopt').textContent).toContain('采纳为 v8');

    fireEvent.click(screen.getByTestId('draft-mode-compare'));
    await screen.findByTestId('draft-compare-view');
    expect(screen.queryByTestId('draft-conflict-preview-banner')).toBeNull();
    expect(screen.getByTestId('draft-review-conflict')).toBeTruthy();
  });
});

describe('返回、来源栈与错误处理', () => {
  it('模式切换保留来源栈：预览切到对比后返回仍回到来源页', async () => {
    renderRoutes([
      { pathname: '/plans/plan_1/import' },
      {
        pathname: '/plans/plan_1/drafts/draft_1/preview',
        state: { origin: ['/plans/plan_1/import'] },
      },
    ]);
    await screen.findByTestId('draft-preview-view');
    fireEvent.click(screen.getByTestId('draft-mode-compare'));
    await screen.findByTestId('draft-compare-view');
    fireEvent.click(screen.getByTestId('draft-review-back'));
    expect(await screen.findByText('导入页占位')).toBeTruthy();
  });

  it('读取失败可重试；直接打开时返回草稿列表', async () => {
    vi.mocked(draftsApi.get).mockRejectedValueOnce(new Error('网络中断'));
    renderRoutes();

    const error = await screen.findByTestId('draft-review-load-error');
    expect(error.textContent).toContain('网络中断');

    vi.mocked(draftsApi.get).mockResolvedValue(makeDraft({ payload: buildTrip(2, '重试成功的草稿') }));
    fireEvent.click(screen.getByTestId('draft-review-reload'));
    await waitFor(() => {
      expect(screen.getByTestId('draft-workspace-title').textContent).toBe('重试成功的草稿');
    });
    expect(screen.getByTestId('draft-preview-view')).toBeTruthy();

    fireEvent.click(screen.getByTestId('draft-review-back'));
    expect(await screen.findByText('草稿列表占位')).toBeTruthy();
  });
});
