import { withTestServices } from './support/webHarness';
/**
 * 分享页就绪态视口与窄屏地图入口。
 * ---------------------------------------------------------------
 * 分享页与草稿完整预览 / 行程页同构：
 * - 固定高度壳层让 `TripSurface` 吃掉剩余高度（而不是被内容撑高整页滚动）；
 * - 开启地图时操作条有「地图」按钮，点开全屏地图浮层且不产生第二个地图实例；
 * - 关闭地图时不渲染地图按钮，地图容器保持隐藏。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

import { SharePage as SharedSharePage } from '@tripatlas/ui/online';
const SharePage = withTestServices(SharedSharePage);
import { getPublicPlan } from '../src/services/http/onlineApi';
import { buildEditTrip } from './support/editHarness';
import type { PublicPlanDTO } from '@tripatlas/ui/online';

const captured = vi.hoisted(() => ({ enableMap: false }));

vi.mock('../../../packages/ui/src/online/components/MapView', () => ({
  MapView: (props: { enableMap?: boolean }) => {
    captured.enableMap = props.enableMap ?? true;
    return <div data-testid="share-mock-map" />;
  },
}));

vi.mock('../src/services/http/onlineApi', async () => {
  const actual = await vi.importActual<typeof import('../src/services/http/onlineApi')>(
    '../src/services/http/onlineApi',
  );
  return { ...actual, getPublicPlan: vi.fn() };
});

/** 公开 DTO 字面量（分享 DTO 由服务端产出，这里仅测试用）。 */
function makeDto(showMap: boolean): PublicPlanDTO {
  const trip = buildEditTrip();
  return {
    plan_public: {
      title: trip.title,
      subtitle: '测试副标题',
      meta: {
        headcount: trip.meta.travelers,
        origin: trip.meta.origin,
        destinations: trip.meta.destinations,
        start_date: trip.meta.date_from,
        end_date: trip.meta.date_to,
        days: trip.meta.days,
        nights: trip.meta.nights,
      },
    },
    itinerary: {
      contract_version: trip.contract_version,
      renderer_version: trip.renderer_version,
      title: trip.title,
      meta: trip.meta,
      overview: trip.overview,
      stays: trip.stays,
      reminders: trip.reminders,
      days: trip.days,
      places: trip.places,
      place_infos: trip.place_infos,
      ratings: trip.ratings,
      meals: trip.meals,
      segments: trip.segments,
      transit_details: trip.transit_details,
      phases: [],
    },
    public_meta: {
      share_id: 'sl_1',
      generated_at: '2031-01-01T00:00:00.000Z',
      includes_budget: false,
      show_members: false,
      include_notes: true,
      show_map: showMap,
      renderer_version: trip.renderer_version,
      contract_version: trip.contract_version,
      read_only: true,
    },
  };
}

function renderShare(): ReturnType<typeof render> {
  return render(
    <MemoryRouter initialEntries={['/s/tok_1']}>
      <Routes>
        <Route path="/s/:token" element={<SharePage />} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  captured.enableMap = false;
});

describe('分享页就绪态布局与地图入口', () => {
  it('行程容器位于定高壳层内，地图按钮 Portal 到操作条并可打开全屏地图浮层', async () => {
    vi.mocked(getPublicPlan).mockResolvedValue(makeDto(true));
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    const view = renderShare();

    expect(await screen.findByText('你正在查看只读分享视图')).toBeTruthy();
    const shell = view.container.querySelector('.ta-share-shell');
    expect(shell).not.toBeNull();
    const tripPane = shell!.querySelector('.ta-share-trip');
    expect(tripPane).not.toBeNull();
    await waitFor(() => expect(tripPane!.querySelector('.trip-render-host')).toBeTruthy(), {
      timeout: 10000,
    });
    expect(tripPane!.querySelector('.trip-render-host')!.getAttribute('style')).toContain('height');

    const bar = await screen.findByTestId('share-edit-bar');
    expect(bar.closest('#trip-actions')).not.toBeNull();
    const toggle = screen.getByTestId('share-map-toggle');
    expect(toggle.classList.contains('ta-trip-map-toggle')).toBe(true);
    expect(toggle.getAttribute('aria-label')).toBe('地图');
    expect(toggle.querySelector('.ta-action-label')?.textContent).toBe('地图');
    expect([...bar.querySelectorAll('button')].map((button) => button.getAttribute('data-testid'))).toEqual([
      'share-map-toggle',
    ]);

    await waitFor(() => expect(screen.getByTestId('share-mock-map').closest('#map')).not.toBeNull());
    expect(captured.enableMap).toBe(true);

    fireEvent.click(toggle);
    expect(await screen.findByTestId('trip-map-overlay')).toBeTruthy();
    expect(screen.getAllByTestId('share-mock-map')).toHaveLength(1);

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('trip-map-overlay')).toBeNull());
    expect(back).toHaveBeenCalledTimes(1);
    expect(screen.getAllByTestId('share-mock-map')).toHaveLength(1);
    expect(screen.getByTestId('share-mock-map').closest('#map')).not.toBeNull();
  });

  it('show_map = false：不渲染地图按钮，地图容器保持隐藏', async () => {
    vi.mocked(getPublicPlan).mockResolvedValue(makeDto(false));
    const view = renderShare();

    expect(await screen.findByText('你正在查看只读分享视图')).toBeTruthy();
    await waitFor(() => expect(view.container.querySelector('#app')).toBeTruthy(), { timeout: 10000 });

    expect(screen.queryByTestId('share-edit-bar')).toBeNull();
    expect(screen.queryByTestId('share-map-toggle')).toBeNull();
    expect(screen.queryByTestId('share-mock-map')).toBeNull();
    const mapEl = view.container.querySelector<HTMLElement>('#map');
    expect(mapEl?.style.display).toBe('none');
  });

  it('narrow share hides the inline map on first commit while keeping the map toggle in trip-actions', async () => {
    const previous = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes('max-width') || query.includes('pointer: fine'),
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;
    try {
      vi.mocked(getPublicPlan).mockResolvedValue(makeDto(true));
      const view = renderShare();
      await waitFor(() => expect(view.container.querySelector('#app')).toBeTruthy(), {
        timeout: 10000,
      });
      const mapEl = view.container.querySelector<HTMLElement>('#map');
      expect(mapEl).not.toBeNull();
      expect(mapEl!.style.display).toBe('none');
      expect(mapEl!.querySelector('.ta-mapview')).toBeNull();
      const bar = await screen.findByTestId('share-edit-bar');
      expect(bar.closest('#trip-actions')).not.toBeNull();
      expect(screen.getByTestId('share-map-toggle')).toBeTruthy();
    } finally {
      window.matchMedia = previous;
    }
  });
});
