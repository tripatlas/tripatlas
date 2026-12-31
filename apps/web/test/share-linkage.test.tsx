import { withTestServices } from './support/webHarness';
/**
 * 分享页的联动与 App 内 / 完整渲染页面 必须一致：
 * 费用筛选 → 明细 + 地图；看点 / 交通 → 地图；地图点击看板可用。
 * 分享页仍只读、只含行程域，且不再出现预算估算看板。
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

import { SharePage as SharedSharePage } from '@tripatlas/ui/online';
const SharePage = withTestServices(SharedSharePage);
import { getPublicPlan } from '../src/services/http/onlineApi';
import { buildReferenceTrip } from './support/data/referenceTrip';
import type { PublicPlanDTO } from '@tripatlas/ui/online';
import type { TripData } from '@tripatlas/core/types';

/** 由行程数据构造公开 DTO 字面量（分享 DTO 现由服务端产出，这里仅测试用）。 */
function dtoOf(trip: TripData): PublicPlanDTO {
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
      title: trip.title,      meta: trip.meta,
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
    budget_items: trip.budget_items,
    public_meta: {
      share_id: 'tok',
      generated_at: '2031-01-01T00:00:00.000Z',
      includes_budget: true,
      show_members: false,
      include_notes: true,
      renderer_version: trip.renderer_version,
      contract_version: trip.contract_version,
      read_only: true,
    },
  };
}

vi.mock('../src/services/http/onlineApi', async () => {
  const actual = await vi.importActual<typeof import('../src/services/http/onlineApi')>(
    '../src/services/http/onlineApi',
  );
  return { ...actual, getPublicPlan: vi.fn() };
});

/** 渲染分享路由。 */
function renderShare(): ReturnType<typeof render> {
  return render(
    <MemoryRouter initialEntries={['/share/tok']}>
      <Routes>
        <Route path="/share/:token" element={<SharePage />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('分享页同源联动', () => {
  it('费用/看点/交通都联动地图，且不显示预算估算看板', async () => {
    const trip = buildReferenceTrip();
    const dto = dtoOf(trip);
    vi.mocked(getPublicPlan).mockResolvedValue(dto);

    const view = renderShare();
    expect(await screen.findByText('你正在查看只读分享视图')).toBeTruthy();
    expect(screen.queryByText(/行程预算估算/)).toBeNull();

    // 每次现查，避免拿到尚未 portal 完成的 #map 引用。
    const lineCount = (): number =>
      view.container.querySelectorAll('#map .ta-sketch__canvas line').length;
    await waitFor(() => expect(lineCount()).toBeGreaterThan(1), { timeout: 5000 });
    const host = view.container.querySelector<HTMLElement>('.trip-render-host')!;
    const allLines = lineCount();

    fireEvent.click(host.querySelector<HTMLInputElement>('input[data-tab-key="tab-cost"]')!);
    const category = host.querySelector<HTMLButtonElement>(
      '#costtypebar button[data-ctype]:not([data-ctype=""])',
    )!;
    const beforeRows = host.querySelectorAll('#costdetail .costitem').length;
    fireEvent.click(category);
    await waitFor(() => {
      expect(host.querySelectorAll('#costdetail .costitem').length).toBeLessThan(
        beforeRows,
      );
      expect(lineCount()).toBeLessThan(allLines);
    }, { timeout: 5000 });

    fireEvent.click(host.querySelector<HTMLInputElement>('input[data-tab-key="tab-trip"]')!);
    expect(lineCount()).toBe(allLines);
    fireEvent.click(host.querySelector<HTMLButtonElement>('#daybar button[data-day="1"]')!);
    const spot = host.querySelector<HTMLElement>('.spot[data-key]')!;
    fireEvent.click(spot);
    expect(await screen.findByTestId('map-info-card')).toBeTruthy();

    const mini = host.querySelector<HTMLElement>('.mini[data-segment-id]')!;
    fireEvent.click(mini);
    await waitFor(() => {
      expect(lineCount()).toBeGreaterThan(0);
      expect(lineCount()).toBeLessThan(allLines);
    }, { timeout: 5000 });
  });
});
