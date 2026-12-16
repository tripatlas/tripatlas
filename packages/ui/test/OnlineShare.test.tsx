// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrateLegacyToTripData, type LegacyBundle } from '@tripatlas/shared/migrate';
import type { TripData } from '@tripatlas/shared/types';
import legacyFixture from '../../shared/src/__fixtures__/reference-sample.json';
import {
  OnlineApiError,
  OnlineServicesProvider,
  SharePage,
  type OnlinePublicPlanDTO,
  type OnlineServices,
} from '../src/online/index.js';

afterEach(cleanup);

function makeTrip(): TripData {
  return migrateLegacyToTripData(legacyFixture as unknown as LegacyBundle, { travelers: 3 }).data;
}

function makeDto(trip: TripData, showMap = true): OnlinePublicPlanDTO {
  return {
    plan_public: {
      title: trip.title,
      subtitle: trip.subtitle,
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
      subtitle: trip.subtitle,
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
    budget_items: trip.budget_items,
    public_meta: {
      share_id: 'share-1',
      generated_at: '2031-01-01T00:00:00.000Z',
      includes_budget: true,
      show_members: false,
      include_notes: true,
      show_map: showMap,
      renderer_version: trip.renderer_version,
      contract_version: trip.contract_version,
      read_only: true,
    },
  };
}

function makeServices(share: Partial<OnlineServices['share']>): OnlineServices {
  const fail = vi.fn(async (): Promise<never> => {
    throw new Error('not mocked');
  });
  return {
    plans: { createPlan: fail, listPlans: fail, getPlan: fail, updatePlan: fail, deletePlan: fail, restorePlan: fail },
    members: { acceptInvitation: fail },
    admin: { planDetail: fail },
    share: {
      getPublicPlan: fail,
      setSharePassword: vi.fn(),
      ...share,
    },
    ai: { getMyAiConfig: fail, saveMyAiConfig: fail, removeMyAiConfig: fail, testMyAiConfig: fail, listMyAiModels: fail },
    mcp: { getMcpAccess: fail, rotateMcpToken: fail, revokeMcpToken: fail },
  };
}

function renderShare(services: OnlineServices): void {
  render(
    <OnlineServicesProvider services={services}>
      <MemoryRouter initialEntries={['/s/token-1']}>
        <Routes>
          <Route path="/s/:token" element={<SharePage />} />
        </Routes>
      </MemoryRouter>
    </OnlineServicesProvider>,
  );
}

describe('共享在线页面 · 公开分享', () => {
  it('通过注入服务拉取公开分享并渲染同源行程（可关闭地图区域）', async () => {
    const trip = makeTrip();
    const getPublicPlan = vi.fn(async () => makeDto(trip, false));
    renderShare(makeServices({ getPublicPlan }));

    expect(await screen.findByText('你正在查看只读分享视图')).toBeTruthy();
    expect(screen.getAllByText(trip.title).length).toBeGreaterThan(0);
    expect(getPublicPlan).toHaveBeenCalledWith('token-1');
    expect(document.querySelector('[data-testid="trip-render-host"]')).toBeTruthy();
    expect(screen.queryByTestId('map-sketch')).toBeNull();
  });

  it('需要密码时锁定并提交访问密码后重新加载', async () => {
    const trip = makeTrip();
    const getPublicPlan = vi
      .fn<OnlineServices['share']['getPublicPlan']>()
      .mockRejectedValueOnce(new OnlineApiError(401, '需要访问密码'))
      .mockResolvedValueOnce(makeDto(trip));
    const setSharePassword = vi.fn();
    renderShare(makeServices({ getPublicPlan, setSharePassword }));

    expect(await screen.findByText('该链接需要访问密码。')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('访问密码'), { target: { value: 'secret' } });
    fireEvent.click(screen.getByRole('button', { name: '查看' }));

    await waitFor(() => expect(setSharePassword).toHaveBeenCalledWith('secret'));
    expect(await screen.findAllByText(trip.title)).not.toHaveLength(0);
    expect(screen.getByTestId('trip-render-host')).toBeTruthy();
  });

  it('链接不存在或已撤销时展示错误提示', async () => {
    renderShare(makeServices({ getPublicPlan: vi.fn(async () => null) }));
    expect(await screen.findByText('链接不存在、已撤销或已过期。')).toBeTruthy();
  });

  it('其他错误展示错误消息', async () => {
    renderShare(
      makeServices({
        getPublicPlan: vi.fn(async () => {
          throw new OnlineApiError(500, '服务暂时不可用');
        }),
      }),
    );
    expect(await screen.findByText('服务暂时不可用')).toBeTruthy();
  });
});
