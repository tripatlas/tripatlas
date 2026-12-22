// @vitest-environment jsdom
/**
 * 坐标补全界面测试：地点详情栏地图选点、草稿坐标面板 / 弹层与工作台联动。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Trip } from '@tripatlas/core';
import type { PlaceAttrsPatch } from '@tripatlas/core/edit';
import type { TripData } from '@tripatlas/core/types';
import {
  DraftWorkspacePage,
  OnlineServicesProvider,
  PlaceDetailPanel,
  type DraftView,
  type OnlineServices,
} from '../src/online/index.js';
import { DraftGeometryDialog } from '../src/online/components/DraftGeometryDialog.js';
import { DraftGeometryPanel } from '../src/online/components/DraftGeometryPanel.js';
import {
  registerMapAdapter,
  setMapAdapter,
  type CoordinatePickerOptions,
  type MapAdapter,
} from '../src/online/lib/mapAdapter.js';
import { createStubServices } from './support/serviceStubs.js';

const captured = { picker: null as CoordinatePickerOptions | null };

const pickerAdapter: MapAdapter = {
  id: 'test-picker',
  displayName: '测试选点地图',
  isConfigured: () => true,
  createMap: async () => null,
  createPicker: async (_container, options) => {
    captured.picker = options;
    return { setMarker: vi.fn(), focus: vi.fn(), destroy: vi.fn() };
  },
};

const noMapAdapter: MapAdapter = {
  id: 'test-no-map',
  displayName: '无凭证地图',
  isConfigured: () => false,
  createMap: async () => null,
};

beforeAll(() => {
  registerMapAdapter(pickerAdapter);
  registerMapAdapter(noMapAdapter);
  setMapAdapter('test-picker');
});

afterAll(() => {
  setMapAdapter('test-picker');
});

afterEach(() => {
  cleanup();
  captured.picker = null;
  setMapAdapter('test-picker');
});

const SAMPLE_TRIP: Trip = {
  v: 1,
  title: '韶山两日',
  places: {
    'mao-residence': { name: '毛泽东同志故居', type: 'spot', city: '湘潭' },
    'shaoshan-area': { name: '韶山市区（清溪镇）', type: 'spot', city: '湘潭' },
  },
  days: [
    {
      title: '抵达韶山',
      steps: [
        { id: 'd1-1', place: 'mao-residence', slot: 'morning', do: '参观故居' },
        { id: 'd1-2', place: 'shaoshan-area', slot: 'evening', do: '入住休息' },
      ],
    },
  ],
};

function buildPayload(overrides: Partial<TripData['places'][number]>[] = []): TripData {
  const places: TripData['places'] = [
    {
      key: 'mao-residence',
      name: '毛泽东同志故居',
      type: 'spot',
      place_type: 'spot',
      geo_status: 'unresolved',
    },
    {
      key: 'shaoshan-area',
      name: '韶山市区（清溪镇）',
      type: 'spot',
      place_type: 'spot',
      geo_status: 'unresolved',
    },
  ];
  overrides.forEach((patch, index) => {
    if (places[index]) Object.assign(places[index], patch);
  });
  return {
    contract_version: '2.0',
    renderer_version: '1.5',
    title: '韶山两日',
    meta: {
      travelers: 2,
      origin: '长沙',
      destinations: ['韶山'],
      date_from: '2031-05-01',
      date_to: '2031-05-02',
      days: 1,
      nights: 0,
    },
    overview: { kpis: [], route: [], decisions: [] },
    stays: [],
    reminders: [],
    days: [
      {
        day_no: 1,
        date: '2031-05-01',
        title: 'D1 抵达韶山',
        place_keys: ['mao-residence', 'shaoshan-area'],
        slots: { morning: '参观故居', afternoon: '', evening: '入住休息' },
        timeline: [],
      },
    ],
    places,
    place_infos: {},
    ratings: {},
    meals: {},
    segments: [],
    transit_details: {},
    budget_items: [],
  };
}

function makeDraft(payload: TripData = buildPayload(), issues: DraftView['issues'] = [
  {
    severity: 'warn',
    code: 'TRIP_PLACE_UNRESOLVED',
    path: 'places.mao-residence',
    message: '地点未解析坐标',
  },
]): DraftView {
  return {
    id: 'draft-1',
    plan_id: 'plan-1',
    title: '韶山两日',
    base_version_id: null,
    base_version_no: 0,
    status: 'pending',
    source_channel: 'platform_ai',
    created_at: '2031-05-01T00:00:00.000Z',
    expires_at: '2099-01-01T00:00:00.000Z',
    expired: false,
    adopted_version_id: null,
    issues_count: issues.length,
    trip_summary: { days: 1, places: 2, budget_items: 0 },
    payload,
    trip: SAMPLE_TRIP,
    issues,
    reply: null,
    ai_reply: null,
    created_by: 'u1',
    conflict: null,
    diff: null,
    conflict_diff: null,
  };
}

describe('地点详情栏 · 地图选点', () => {
  it('选点确认后写入 manual 坐标，取消不写入', async () => {
    const onAttrsChange = vi.fn<(patch: PlaceAttrsPatch) => void>();
    const place = { key: 'mao-residence', name: '毛泽东同志故居', type: 'spot' as const, city: '湘潭' };
    render(
      <PlaceDetailPanel
        open
        dayNo={1}
        place={place}
        onClose={vi.fn()}
        onAttrsChange={onAttrsChange}
        onRatingChange={vi.fn()}
        onRemoveFromDay={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId('place-pick-on-map'));
    await waitFor(() => expect(captured.picker).not.toBeNull());
    act(() => captured.picker!.onPick({ lat: 27.9105, lng: 112.5266 }));
    expect(screen.getByTestId('place-pick-value').textContent).toContain('27.9105');
    fireEvent.click(screen.getByTestId('place-pick-cancel'));
    expect(onAttrsChange).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('place-pick-on-map'));
    await waitFor(() => expect(captured.picker).not.toBeNull());
    act(() => captured.picker!.onPick({ lat: 27.9105, lng: 112.5266 }));
    fireEvent.click(screen.getByTestId('place-pick-confirm'));
    expect(onAttrsChange).toHaveBeenCalledTimes(1);
    expect(onAttrsChange).toHaveBeenCalledWith({ lat: 27.9105, lng: 112.5266 });
    expect(screen.queryByTestId('place-pick-panel')).toBeNull();
  });

  it('没有地图凭证时提示直接填写经纬度', () => {
    setMapAdapter('test-no-map');
    render(
      <PlaceDetailPanel
        open
        dayNo={1}
        place={{ key: 'p1', name: '滴水洞景区', type: 'spot' }}
        onClose={vi.fn()}
        onAttrsChange={vi.fn()}
        onRatingChange={vi.fn()}
        onRemoveFromDay={vi.fn()}
      />,
    );
    expect(screen.getByTestId('place-pick-unavailable').textContent).toContain('经纬度');
    expect(screen.queryByTestId('place-pick-on-map')).toBeNull();
  });
});

describe('草稿坐标面板与补全弹层', () => {
  it('面板显示统计与未定位列表；未启用解析时禁用按钮并提示', () => {
    const onResolve = vi.fn();
    const onPickPlace = vi.fn();
    const draft = makeDraft();
    const { rerender } = render(
      <DraftGeometryPanel
        draft={draft}
        geocodingEnabled
        busy={false}
        onResolve={onResolve}
        onPickPlace={onPickPlace}
      />,
    );
    expect(screen.getByTestId('draft-geometry-summary').textContent).toBe('精确 0 · 近似 0 · 未定位 2');
    fireEvent.click(screen.getByTestId('draft-geo-resolve'));
    expect(onResolve).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getAllByTestId('draft-geo-pick')[0]!);
    expect(onPickPlace).toHaveBeenCalledWith('mao-residence');
    expect(screen.queryByTestId('draft-geo-disabled')).toBeNull();

    rerender(
      <DraftGeometryPanel
        draft={draft}
        geocodingEnabled={false}
        busy={false}
        onResolve={onResolve}
        onPickPlace={onPickPlace}
      />,
    );
    expect((screen.getByTestId('draft-geo-resolve') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('draft-geo-disabled').textContent).toContain('GEOCODING_AMAP_KEY');
  });

  it('弹层支持地图点选回填与手输经纬度，校验非法范围并支持清除', async () => {
    const onSaveCoords = vi.fn();
    const onClearCoords = vi.fn();
    const onClose = vi.fn();
    render(
      <DraftGeometryDialog
        open
        draft={makeDraft()}
        placeKey="mao-residence"
        onClose={onClose}
        onSaveCoords={onSaveCoords}
        onClearCoords={onClearCoords}
      />,
    );
    expect(screen.getByTestId('draft-geo-current').textContent).toContain('当前未定位');
    await waitFor(() => expect(captured.picker).not.toBeNull());
    act(() => captured.picker!.onPick({ lat: 27.91, lng: 112.52 }));
    fireEvent.click(screen.getByTestId('draft-geo-save'));
    expect(onSaveCoords).toHaveBeenCalledWith('mao-residence', { lat: 27.91, lng: 112.52 });

    onSaveCoords.mockClear();
    fireEvent.change(screen.getByTestId('draft-geo-lat'), { target: { value: '95' } });
    fireEvent.change(screen.getByTestId('draft-geo-lng'), { target: { value: '112' } });
    fireEvent.click(screen.getByTestId('draft-geo-save'));
    expect(onSaveCoords).not.toHaveBeenCalled();
    expect(screen.getByTestId('draft-geo-error').textContent).toContain('-90 到 90');

    fireEvent.change(screen.getByTestId('draft-geo-lat'), { target: { value: '27.92' } });
    fireEvent.change(screen.getByTestId('draft-geo-lng'), { target: { value: '112.53' } });
    fireEvent.click(screen.getByTestId('draft-geo-save'));
    expect(onSaveCoords).toHaveBeenCalledWith('mao-residence', { lat: 27.92, lng: 112.53 });

    const withCoordsDraft: DraftView = {
      ...makeDraft(buildPayload([{ lat: 27.92, lng: 112.53, geo_status: 'exact' }])),
      trip: {
        ...SAMPLE_TRIP,
        places: {
          ...SAMPLE_TRIP.places,
          'mao-residence': {
            ...SAMPLE_TRIP.places['mao-residence']!,
            coords: { lat: 27.92, lng: 112.53, crs: 'gcj02', precision: 'exact', source: 'manual' },
          },
        },
      },
    };
    cleanup();
    render(
      <DraftGeometryDialog
        open
        draft={withCoordsDraft}
        placeKey="mao-residence"
        onClose={onClose}
        onSaveCoords={onSaveCoords}
        onClearCoords={onClearCoords}
      />,
    );
    fireEvent.click(screen.getByTestId('draft-geo-clear'));
    expect(onClearCoords).toHaveBeenCalledWith('mao-residence');
  });

  it('无地图凭证时弹层仍可手输保存', () => {
    setMapAdapter('test-no-map');
    const onSaveCoords = vi.fn();
    render(
      <DraftGeometryDialog
        open
        draft={makeDraft()}
        placeKey="mao-residence"
        onClose={vi.fn()}
        onSaveCoords={onSaveCoords}
        onClearCoords={vi.fn()}
      />,
    );
    expect(screen.getByTestId('draft-geo-map-unavailable').textContent).toContain('填写经纬度');
    fireEvent.change(screen.getByTestId('draft-geo-lat'), { target: { value: '27.9' } });
    fireEvent.change(screen.getByTestId('draft-geo-lng'), { target: { value: '112.5' } });
    fireEvent.click(screen.getByTestId('draft-geo-save'));
    expect(onSaveCoords).toHaveBeenCalledWith('mao-residence', { lat: 27.9, lng: 112.5 });
  });
});

function makeWorkspaceServices(options: {
  enabled: boolean;
  onGeocode: (input: Parameters<OnlineServices['drafts']['geocodeDraft']>[1]) => DraftView;
}): OnlineServices {
  const fail = vi.fn(async (): Promise<never> => {
    throw new Error('not mocked');
  });
  const base = createStubServices(fail);
  const draft = makeDraft();
  return {
    ...base,
    drafts: {
      ...base.drafts,
      getDraft: vi.fn(async () => draft),
      geocodeDraft: vi.fn(async (_draftId, input) => options.onGeocode(input)),
    },
    ai: {
      ...base.ai,
      getGenerationOptions: vi.fn(async () => ({
        personal_configured: true,
        personal_model: 'test-model',
        platform_available: true,
        platform_remaining: 3,
        default_source: 'platform' as const,
        can_generate: true,
        max_days: 30,
        max_extra_requirements: 500,
        geocoding_enabled: options.enabled,
      })),
    },
  };
}

function renderWorkspace(services: OnlineServices): void {
  render(
    <OnlineServicesProvider services={services}>
      <MemoryRouter initialEntries={['/plans/plan-1/drafts/draft-1']}>
        <Routes>
          <Route path="/plans/:planId/drafts/:draftId" element={<DraftWorkspacePage />} />
        </Routes>
      </MemoryRouter>
    </OnlineServicesProvider>,
  );
}

describe('草稿工作台 · 坐标补全与重新解析', () => {
  it('手动标点保存后刷新草稿并清除未定位，重新解析调用 resolve', async () => {
    const resolved = makeDraft(
      buildPayload([
        { lat: 27.9105, lng: 112.5266, geo_status: 'exact' },
        { lat: 27.92, lng: 112.53, geo_status: 'exact' },
      ]),
      [],
    );
    const services = makeWorkspaceServices({
      enabled: true,
      onGeocode: (input) => {
        if (input.action === 'set_coords') {
          return makeDraft(
            buildPayload([
              { lat: input.lat, lng: input.lng, geo_status: 'exact' },
              { key: 'shaoshan-area', name: '韶山市区（清溪镇）', type: 'spot', place_type: 'spot', geo_status: 'unresolved' },
            ]),
            [],
          );
        }
        return resolved;
      },
    });
    renderWorkspace(services);

    expect(await screen.findByTestId('draft-geometry-panel')).toBeTruthy();
    expect(screen.getByTestId('draft-geometry-summary').textContent).toBe('精确 0 · 近似 0 · 未定位 2');

    fireEvent.click(screen.getAllByTestId('draft-geo-pick')[0]!);
    expect(await screen.findByTestId('draft-geo-dialog')).toBeTruthy();
    fireEvent.change(screen.getByTestId('draft-geo-lat'), { target: { value: '27.9105' } });
    fireEvent.change(screen.getByTestId('draft-geo-lng'), { target: { value: '112.5266' } });
    fireEvent.click(screen.getByTestId('draft-geo-save'));
    await waitFor(() =>
      expect(services.drafts.geocodeDraft).toHaveBeenCalledWith('draft-1', {
        action: 'set_coords',
        place_key: 'mao-residence',
        lat: 27.9105,
        lng: 112.5266,
      }),
    );
    await waitFor(() => expect(screen.queryByTestId('draft-geo-dialog')).toBeNull());
    await waitFor(() =>
      expect(screen.getByTestId('draft-geometry-summary').textContent).toBe('精确 1 · 近似 0 · 未定位 1'),
    );

    fireEvent.click(screen.getByTestId('draft-geo-resolve'));
    await waitFor(() =>
      expect(services.drafts.geocodeDraft).toHaveBeenCalledWith('draft-1', { action: 'resolve' }),
    );
    await waitFor(() => expect(screen.getByTestId('draft-geo-all-resolved')).toBeTruthy());
    expect(screen.getByTestId('draft-geometry-summary').textContent).toBe('精确 2 · 近似 0 · 未定位 0');
  });

  it('服务端未配置坐标解析时禁用重新解析并提示', async () => {
    const services = makeWorkspaceServices({ enabled: false, onGeocode: () => makeDraft() });
    renderWorkspace(services);
    expect(await screen.findByTestId('draft-geometry-panel')).toBeTruthy();
    await waitFor(() =>
      expect((screen.getByTestId('draft-geo-resolve') as HTMLButtonElement).disabled).toBe(true),
    );
    expect(screen.getByTestId('draft-geo-disabled')).toBeTruthy();
  });
});
