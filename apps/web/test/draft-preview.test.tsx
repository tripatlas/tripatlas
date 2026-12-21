import { withTestServices } from './support/webHarness';
/**
 * 草稿完整预览页（`/plans/:planId/drafts/:draftId/preview`）测试。
 * ---------------------------------------------------------------
 * 覆盖：
 * 1. 草稿评审页页头「完整预览」入口跳转，预览页读取草稿最新内容并可返回评审页；
 * 2. 直接打开 / 刷新预览页时按草稿最新 payload 渲染只读交互式行程（非静态预览）；
 * 3. 不含实际记账、编辑、记一笔、采纳或打回，也不读取版本列表与改前内容；
 * 4. 地图按钮通过渲染器操作条打开全屏地图浮层，不产生第二个地图实例；
 * 5. 读取失败可重试；无来源历史时返回该草稿评审页。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import {
  DraftPreviewPage as SharedDraftPreviewPage,
  DraftReviewPage as SharedDraftReviewPage,
} from '@tripatlas/ui/online';
import { draftsApi, type DraftView } from '../src/services/http/drafts';
import { getVersionDetail, listVersions } from '../src/services/http/onlineApi';
import type { TripData } from '@tripatlas/core/types';
import type { Trip } from '@tripatlas/core';

const DraftPreviewPage = withTestServices(SharedDraftPreviewPage);
const DraftReviewPage = withTestServices(SharedDraftReviewPage);

const captured = vi.hoisted(() => ({ enableMap: false }));

vi.mock('../../../packages/ui/src/online/components/MapView', () => ({
  MapView: (props: { enableMap?: boolean }) => {
    captured.enableMap = props.enableMap ?? true;
    return <div data-testid="mock-map" />;
  },
}));

vi.mock('../src/services/http/onlineApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/http/onlineApi')>();
  return { ...actual, listVersions: vi.fn(), getVersionDetail: vi.fn() };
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

type PreviewEntry = string | { pathname: string; state?: Record<string, unknown> };

function renderRoutes(
  initialEntry: PreviewEntry | PreviewEntry[] = '/plans/plan_1/drafts/draft_1/preview',
): ReturnType<typeof render> {
  const initialEntries = Array.isArray(initialEntry) ? initialEntry : [initialEntry];
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <Routes>
        <Route path="/plans/:planId/drafts/:draftId/preview" element={<DraftPreviewPage />} />
        <Route path="/plans/:planId/drafts/:draftId" element={<DraftReviewPage />} />
        <Route path="/plans/:planId/drafts" element={<div>草稿列表占位</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  captured.enableMap = false;
  vi.mocked(draftsApi.get).mockResolvedValue(makeDraft());
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('草稿完整预览入口', () => {
  it('评审页点「完整预览」读取草稿最新内容，并可返回评审页', async () => {
    const reviewDraft = makeDraft({ payload: buildTrip(3, '评审页旧的草稿标题') });
    const latestDraft = makeDraft({ payload: buildTrip(3, '草稿最新预览行程') });
    vi.mocked(draftsApi.get).mockResolvedValue(reviewDraft);
    vi.mocked(draftsApi.get)
      .mockResolvedValueOnce(reviewDraft)
      .mockResolvedValueOnce(latestDraft);

    renderRoutes('/plans/plan_1/drafts/draft_1');
    const open = await screen.findByTestId('draft-preview-open');
    expect(open.textContent).toContain('完整预览');
    fireEvent.click(open);

    await waitFor(() => {
      expect(
        screen.getByTestId('draft-preview-page').querySelector('.ta-page-header__title')?.textContent,
      ).toBe('草稿最新预览行程');
    });
    expect(vi.mocked(draftsApi.get)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(draftsApi.get)).toHaveBeenNthCalledWith(2, 'draft_1');
    await screen.findByTestId('mock-map');

    fireEvent.click(screen.getByTestId('draft-preview-back'));
    await waitFor(() => expect(screen.queryByTestId('draft-preview-page')).toBeNull());
    expect(await screen.findByTestId('draft-review')).toBeTruthy();
  });

  it('过期首版草稿同样提供「完整预览」入口', async () => {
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
    const open = screen.getByTestId('draft-preview-open');
    expect(open.textContent).toContain('完整预览');
    fireEvent.click(open);
    await screen.findByTestId('draft-preview-page');
    await waitFor(() => {
      expect(
        screen.getByTestId('draft-preview-page').querySelector('.ta-page-header__title')?.textContent,
      ).toBe('首版过期草稿');
    });
  });
});

describe('草稿完整预览页内容与只读边界', () => {
  it('直接打开时用交互式共享渲染器挂载草稿最新 payload：启用页内地图、不带实际记账和编辑操作', async () => {
    vi.mocked(draftsApi.get).mockResolvedValue(
      makeDraft({ payload: buildTrip(3, '草稿最新预览行程') }),
    );
    const { container } = renderRoutes();

    const page = await screen.findByTestId('draft-preview-page');
    await waitFor(() => expect(container.querySelector('.trip-render-host')).toBeTruthy());
    const host = container.querySelector('.trip-render-host') as HTMLElement;

    expect(page.querySelector('.ta-page-header__title')?.textContent).toBe('草稿最新预览行程');
    expect(page.querySelector('.ta-page-header__subtitle')?.textContent).toContain('只读预览');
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

    // 只读：无实际记账、无编辑 / 记一笔 / 采纳 / 打回
    expect(screen.queryByText('实际记账')).toBeNull();
    expect(container.querySelector('.ta-rec__act')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-toggle')).toBeNull();
    expect(screen.queryByTestId('draft-review-adopt')).toBeNull();
    expect(screen.queryByTestId('draft-review-reject')).toBeNull();

    // 不读取版本列表或改前内容
    expect(vi.mocked(listVersions)).not.toHaveBeenCalled();
    expect(vi.mocked(getVersionDetail)).not.toHaveBeenCalled();
  });

  it('地图按钮打开全屏地图浮层，页内不产生第二个地图实例', async () => {
    vi.mocked(draftsApi.get).mockResolvedValue(
      makeDraft({ payload: buildTrip(3, '草稿地图预览') }),
    );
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
});

describe('草稿完整预览页错误与返回', () => {
  it('读取失败可重试；直接打开时返回该草稿评审页', async () => {
    vi.mocked(draftsApi.get).mockRejectedValueOnce(new Error('网络中断'));
    renderRoutes();

    const error = await screen.findByTestId('draft-preview-load-error');
    expect(error.textContent).toContain('网络中断');

    vi.mocked(draftsApi.get).mockResolvedValue(
      makeDraft({ payload: buildTrip(2, '重试成功的草稿') }),
    );
    fireEvent.click(screen.getByTestId('draft-preview-reload'));
    await waitFor(() => {
      expect(
        screen.getByTestId('draft-preview-page').querySelector('.ta-page-header__title')?.textContent,
      ).toBe('重试成功的草稿');
    });

    fireEvent.click(screen.getByTestId('draft-preview-back'));
    await waitFor(() => expect(screen.queryByTestId('draft-preview-page')).toBeNull());
    expect(await screen.findByTestId('draft-review')).toBeTruthy();
  });
});
