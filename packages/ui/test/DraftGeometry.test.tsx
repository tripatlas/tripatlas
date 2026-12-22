// @vitest-environment jsdom
/**
 * 坐标能力界面测试：共享坐标组件（状态图标 / 手工输入弹层 / 确认条）、地点详情栏、
 * 草稿坐标面板、草稿工作台联动（含完整预览的桌面内联地图拾取）。
 *
 * 流程约定：地图选点 / 手输 → 二次确认 → 「确认保存」才写入；取消 / 返回 / Esc 不写入。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Trip } from '@tripatlas/core';
import type { PlaceAttrsPatch } from '@tripatlas/core/edit';
import type { Place, TripData } from '@tripatlas/core/types';
import {
  CoordinatePickerDialog,
  DraftWorkspacePage,
  OnlineServicesProvider,
  PlaceDetailPanel,
  coordinateSourceLabel,
  type DraftView,
  type OnlineServices,
} from '../src/online/index.js';
import { DraftGeometryPanel } from '../src/online/components/DraftGeometryPanel.js';
import type {
  DraftGeometryOutcome,
  DraftGeometryReport,
  DraftGeometryResult,
} from '../src/online/types/drafts.js';
import {
  registerMapAdapter,
  setMapAdapter,
} from '../src/online/lib/mapAdapter.js';
import { createStubServices } from './support/serviceStubs.js';
import { createNoMapAdapter, createPickMapStub } from './support/mapPickAdapter.js';

const pickMap = createPickMapStub('test-pick-map');
const noMap = createNoMapAdapter('test-no-map');

beforeAll(() => {
  registerMapAdapter(pickMap.adapter);
  registerMapAdapter(noMap);
  setMapAdapter('test-pick-map');
});

afterAll(() => {
  setMapAdapter('test-pick-map');
});

afterEach(() => {
  cleanup();
  pickMap.reset();
  setMapAdapter('test-pick-map');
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
        timeline: [
          { key: 'd1-place-mao-residence', kind: 'place', slot: 'morning', ref: 'place:mao-residence' },
          { key: 'd1-place-shaoshan-area', kind: 'place', slot: 'evening', ref: 'place:shaoshan-area' },
        ],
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

function renderDetailPanel(
  place: Place | null,
  onAttrsChange: (patch: PlaceAttrsPatch) => void,
): ReturnType<typeof render> {
  return render(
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
}

describe('坐标来源文案', () => {
  it('五种来源各有统一中文文案', () => {
    expect(coordinateSourceLabel('manual')).toBe('手动标点');
    expect(coordinateSourceLabel('ai')).toBe('AI 估算');
    expect(coordinateSourceLabel('provider')).toBe('在线解析');
    expect(coordinateSourceLabel('offline_admin')).toBe('离线近似');
    expect(coordinateSourceLabel('import')).toBe('导入');
    expect(coordinateSourceLabel('')).toBe('');
  });
});

describe('地点详情栏 · 共享坐标图标与手工输入弹层', () => {
  it('未定位显示灰色图标按钮；手工输入 → 下一步二次确认 → 返回修改不写入 → 确认后写入 manual 坐标', async () => {
    const onAttrsChange = vi.fn<(patch: PlaceAttrsPatch) => void>();
    renderDetailPanel({ key: 'mao-residence', name: '毛泽东同志故居', type: 'spot' }, onAttrsChange);

    const status = screen.getByTestId('place-geo-status');
    expect(status.getAttribute('data-geo-status')).toBe('unresolved');
    expect(status.getAttribute('aria-label')).toBe('补全坐标');
    expect(status.textContent).toContain('未定位');
    // 列表内只保留坐标图标入口：不渲染长文本坐标状态与内联经纬度输入
    expect(screen.queryByText(/坐标状态：/)).toBeNull();
    expect(screen.queryByTestId('place-attr-lat')).toBeNull();
    expect(screen.queryByTestId('place-attr-lng')).toBeNull();

    fireEvent.click(status);
    const dialog = await screen.findByTestId('coord-dialog');
    expect(dialog.className).toContain('ta-coord-dialog');
    expect(dialog.getAttribute('data-coord-step')).toBe('pick');
    expect(screen.getByTestId('coord-current').textContent).toContain('当前未定位');
    expect(screen.getByTestId('coord-manual-hint').textContent).toContain('经纬度');
    // 弹层不内嵌地图选点
    expect(screen.queryByTestId('coordinate-picker')).toBeNull();

    fireEvent.change(screen.getByTestId('coord-lat'), { target: { value: '27.9105' } });
    fireEvent.change(screen.getByTestId('coord-lng'), { target: { value: '112.5266' } });
    fireEvent.click(screen.getByTestId('coord-next'));
    expect(dialog.getAttribute('data-coord-step')).toBe('confirm');
    expect(screen.getByTestId('coord-confirm-place').textContent).toBe('毛泽东同志故居');
    expect(screen.getByTestId('coord-old').textContent).toBe('未定位');
    expect(screen.getByTestId('coord-new').textContent).toBe('27.910500, 112.526600');
    expect(screen.getByTestId('coord-source').textContent).toBe('手动标点');
    expect(onAttrsChange).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('coord-back'));
    expect(dialog.getAttribute('data-coord-step')).toBe('pick');

    fireEvent.click(screen.getByTestId('coord-next'));
    fireEvent.click(screen.getByTestId('coord-confirm'));
    expect(onAttrsChange).toHaveBeenCalledTimes(1);
    expect(onAttrsChange).toHaveBeenCalledWith({ lat: 27.9105, lng: 112.5266 });
    expect(screen.queryByTestId('coord-dialog')).toBeNull();
  });

  it('校验经纬度范围，取消不写入', async () => {
    const onAttrsChange = vi.fn<(patch: PlaceAttrsPatch) => void>();
    renderDetailPanel({ key: 'mao-residence', name: '毛泽东同志故居', type: 'spot' }, onAttrsChange);
    fireEvent.click(screen.getByTestId('place-geo-status'));
    expect(await screen.findByTestId('coord-dialog')).toBeTruthy();

    fireEvent.change(screen.getByTestId('coord-lat'), { target: { value: '95' } });
    fireEvent.change(screen.getByTestId('coord-lng'), { target: { value: '112' } });
    fireEvent.click(screen.getByTestId('coord-next'));
    expect(screen.getByTestId('coord-error').textContent).toContain('-90 到 90');
    expect(screen.getByTestId('coord-dialog').getAttribute('data-coord-step')).toBe('pick');
    expect(onAttrsChange).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('coord-cancel'));
    expect(screen.queryByTestId('coord-dialog')).toBeNull();
    expect(onAttrsChange).not.toHaveBeenCalled();
  });

  it('已有 AI 坐标覆盖前提示改记为手动标点；无地图凭证时弹层仍可手输', async () => {
    setMapAdapter('test-no-map');
    const onAttrsChange = vi.fn<(patch: PlaceAttrsPatch) => void>();
    const aiPlace = {
      key: 'tianmen',
      name: '天门山',
      type: 'spot',
      lat: 29.117,
      lng: 110.479,
      geo_status: 'exact',
      source: 'ai',
    } as Place;
    renderDetailPanel(aiPlace, onAttrsChange);
    const status = screen.getByTestId('place-geo-status');
    expect(status.getAttribute('data-geo-status')).toBe('exact');
    expect(status.getAttribute('aria-label')).toBe('修改坐标');
    expect(status.textContent).toContain('AI 估算');

    fireEvent.click(status);
    expect(await screen.findByTestId('coord-manual-hint').then((el) => el.textContent)).toContain(
      '经纬度',
    );
    expect(screen.getByTestId('coord-current').textContent).toContain('AI 估算');

    fireEvent.change(screen.getByTestId('coord-lat'), { target: { value: '29.12' } });
    fireEvent.change(screen.getByTestId('coord-lng'), { target: { value: '110.48' } });
    fireEvent.click(screen.getByTestId('coord-next'));
    expect(screen.getByTestId('coord-overwrite-note').textContent).toContain('改记为手动标点');
    expect(screen.getByTestId('coord-old').textContent).toContain('AI 估算');
    fireEvent.click(screen.getByTestId('coord-confirm'));
    expect(onAttrsChange).toHaveBeenCalledWith({ lat: 29.12, lng: 110.48 });
    expect(screen.queryByTestId('coord-dialog')).toBeNull();
  });

  it('已有坐标可清空，同样经二次确认后写入清除 patch', async () => {
    const onAttrsChange = vi.fn<(patch: PlaceAttrsPatch) => void>();
    const manualPlace: Place = {
      key: 'tianmen',
      name: '天门山',
      type: 'spot',
      lat: 29.117,
      lng: 110.479,
      geo_status: 'exact',
    };
    renderDetailPanel(manualPlace, onAttrsChange);
    fireEvent.click(screen.getByTestId('place-geo-status'));
    expect(await screen.findByTestId('coord-dialog')).toBeTruthy();
    expect(screen.queryByTestId('coord-overwrite-note')).toBeNull();

    fireEvent.click(screen.getByTestId('coord-clear'));
    expect(screen.getByTestId('coord-dialog').getAttribute('data-coord-step')).toBe('confirm');
    expect(screen.getByTestId('coord-new').textContent).toContain('清除坐标');
    expect(onAttrsChange).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('coord-confirm'));
    expect(onAttrsChange).toHaveBeenCalledWith({ lat: undefined, lng: undefined });
    expect(screen.queryByTestId('coord-dialog')).toBeNull();
  });

  it('只读弹层不提供可编辑输入与下一步 / 保存 / 清空入口', () => {
    const onConfirm = vi.fn();
    const onClear = vi.fn();
    render(
      <CoordinatePickerDialog
        open
        readOnly
        targets={[
          {
            key: 'mao-residence',
            name: '毛泽东同志故居',
            coords: { lat: 27.9, lng: 112.5 },
            source: 'manual',
          },
        ]}
        initialKey="mao-residence"
        onClose={vi.fn()}
        onConfirm={onConfirm}
        onClear={onClear}
      />,
    );
    expect((screen.getByTestId('coord-lat') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByTestId('coord-lng') as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByTestId('coord-next')).toBeNull();
    expect(screen.queryByTestId('coord-clear')).toBeNull();
    expect(screen.queryByTestId('coord-confirm')).toBeNull();
    expect(screen.getByTestId('coord-cancel').textContent).toBe('关闭');
  });
});

describe('草稿坐标面板', () => {
  it('统计用 chip 展示，未定位行默认折叠，展开后提供在线解析（单点）与手动标点；未启用时禁用并提示', () => {
    const onResolve = vi.fn();
    const onResolvePlace = vi.fn();
    const onPickPlace = vi.fn();
    const draft = makeDraft();
    const { rerender } = render(
      <DraftGeometryPanel
        draft={draft}
        geocodingEnabled
        busy={false}
        onResolve={onResolve}
        onResolvePlace={onResolvePlace}
        onPickPlace={onPickPlace}
      />,
    );
    const summary = screen.getByTestId('draft-geometry-summary');
    expect(summary.textContent).toContain('精确 0');
    expect(summary.textContent).toContain('近似 0');
    expect(summary.textContent).toContain('未定位 2');
    // 默认折叠：未定位明细不占用首屏篇幅
    expect(screen.queryByTestId('draft-geo-unresolved-list')).toBeNull();
    fireEvent.click(screen.getByTestId('draft-geo-toggle'));
    const rows = screen
      .getByTestId('draft-geo-unresolved-list')
      .querySelectorAll('[data-unresolved-place]');
    expect(rows).toHaveLength(2);

    fireEvent.click(screen.getByTestId('draft-geo-resolve'));
    expect(onResolve).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getAllByTestId('draft-geo-resolve-one')[0]!);
    expect(onResolvePlace).toHaveBeenCalledWith('mao-residence');
    fireEvent.click(screen.getAllByTestId('draft-geo-pick')[0]!);
    expect(onPickPlace).toHaveBeenCalledWith('mao-residence');
    expect(screen.queryByTestId('draft-geo-disabled')).toBeNull();

    rerender(
      <DraftGeometryPanel
        draft={draft}
        geocodingEnabled={false}
        busy={false}
        onResolve={onResolve}
        onResolvePlace={onResolvePlace}
        onPickPlace={onPickPlace}
      />,
    );
    expect((screen.getByTestId('draft-geo-resolve') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getAllByTestId('draft-geo-resolve-one')[0] as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('draft-geo-disabled').textContent).toContain('GEOCODING_AMAP_KEY');
  });

  it('全部定位后显示轻量完成提示；已定位地点折叠为小计', () => {
    const draft = makeDraft(
      buildPayload([
        { lat: 27.9, lng: 112.5, geo_status: 'exact' },
        { lat: 27.92, lng: 112.53, geo_status: 'approximate' },
      ]),
      [],
    );
    render(
      <DraftGeometryPanel
        draft={draft}
        geocodingEnabled
        busy={false}
        onResolve={vi.fn()}
        onResolvePlace={vi.fn()}
        onPickPlace={vi.fn()}
      />,
    );
    const summary = screen.getByTestId('draft-geometry-summary');
    expect(summary.textContent).toContain('精确 1');
    expect(summary.textContent).toContain('近似 1');
    expect(summary.textContent).toContain('未定位 0');
    fireEvent.click(screen.getByTestId('draft-geo-toggle'));
    expect(screen.getByTestId('draft-geo-all-resolved').textContent).toContain('全部地点已有坐标');
    expect(screen.queryByTestId('draft-geo-unresolved-list')).toBeNull();
    expect((screen.getByTestId('draft-geo-resolve') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('draft-geo-located').textContent).toContain('已定位 2 个');
  });

  it('不展示编译产生的合成地点（如 __origin），避免不属于草稿的地点报错', () => {
    const payload = buildPayload([
      { lat: 28.228304, lng: 112.938882, geo_status: 'approximate' },
      { lat: 27.92, lng: 112.53, geo_status: 'exact' },
    ]);
    payload.places.push({
      key: '__origin',
      name: '长沙',
      type: 'city',
      place_type: 'city',
      geo_status: 'unresolved',
    });
    const draft = makeDraft(payload, []);
    render(
      <DraftGeometryPanel
        draft={draft}
        geocodingEnabled
        busy={false}
        onResolve={vi.fn()}
        onResolvePlace={vi.fn()}
        onPickPlace={vi.fn()}
      />,
    );
    const summary = screen.getByTestId('draft-geometry-summary');
    expect(summary.textContent).toContain('未定位 0');
    fireEvent.click(screen.getByTestId('draft-geo-toggle'));
    expect(screen.queryByText('__origin')).toBeNull();
    expect(screen.getByTestId('draft-geo-located').textContent).not.toContain('长沙');
  });

  it('只读时只显示待补全状态，不提供解析或标点按钮', () => {
    render(
      <DraftGeometryPanel
        draft={makeDraft()}
        geocodingEnabled
        busy={false}
        readOnly
        onResolve={vi.fn()}
        onResolvePlace={vi.fn()}
        onPickPlace={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('draft-geo-resolve')).toBeNull();
    fireEvent.click(screen.getByTestId('draft-geo-toggle'));
    expect(screen.queryByTestId('draft-geo-resolve-one')).toBeNull();
    expect(screen.queryByTestId('draft-geo-pick')).toBeNull();
    expect(screen.getAllByTestId('draft-geo-pending')).toHaveLength(2);
  });
});

type GeoInput = Parameters<OnlineServices['drafts']['geocodeDraft']>[1] & {
  action: string;
  place_key?: string;
  lat?: number;
  lng?: number;
};

function deriveGeometryReport(
  input: GeoInput,
  draft: DraftView,
): DraftGeometryReport {
  const places = draft.payload.places
    .filter((place) => !place.key.startsWith('__'))
    .map((place) => {
      const resolved = typeof place.lat === 'number' && place.geo_status !== 'unresolved';
      const isTarget =
        input.action === 'resolve' ||
        ('place_key' in input && input.place_key === place.key);
      let outcome: DraftGeometryOutcome = 'kept';
      let attempted = false;
      if (input.action === 'set_coords' && isTarget) outcome = 'manual';
      else if (input.action === 'clear_coords' && isTarget) outcome = 'cleared';
      else if (input.action === 'resolve_place' && isTarget) {
        attempted = place.source !== 'manual' && place.source !== 'import';
        outcome = resolved
          ? place.geo_status === 'approximate'
            ? 'approximate'
            : 'resolved'
          : 'unresolved';
      } else if (input.action === 'resolve') {
        attempted = true;
        outcome = resolved
          ? place.geo_status === 'approximate'
            ? 'approximate'
            : 'resolved'
          : 'unresolved';
      }
      return {
        place_key: place.key,
        place_name: place.name,
        outcome,
        attempted,
        ...(resolved ? { lat: place.lat, lng: place.lng } : {}),
      };
    });
  const summary: Record<DraftGeometryOutcome, number> = {
    resolved: 0,
    approximate: 0,
    unresolved: 0,
    ambiguous: 0,
    failed: 0,
    kept: 0,
    manual: 0,
    cleared: 0,
  };
  for (const place of places) summary[place.outcome] += 1;
  return {
    action: input.action,
    ...(input.action === 'resolve' ? {} : { place_key: input.place_key ?? '' }),
    places,
    summary,
  };
}

function makeWorkspaceServices(options: {
  enabled: boolean;
  onGeocode: (input: GeoInput) => DraftView | DraftGeometryResult;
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
      geocodeDraft: vi.fn(async (_draftId, input) => {
        const result = options.onGeocode(input as GeoInput);
        if ('geometry_report' in result) return result;
        return {
          ...result,
          geometry_report: deriveGeometryReport(input as GeoInput, result),
        };
      }),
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

function renderWorkspace(
  services: OnlineServices,
  path = '/plans/plan-1/drafts/draft-1',
): ReturnType<typeof render> {
  return render(
    <OnlineServicesProvider services={services}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/plans/:planId/drafts/:draftId" element={<DraftWorkspacePage />} />
          <Route path="/plans/:planId/drafts/:draftId/preview" element={<DraftWorkspacePage />} />
        </Routes>
      </MemoryRouter>
    </OnlineServicesProvider>,
  );
}

/** 展开默认折叠的坐标明细。 */
function expandGeoPanel(): void {
  const toggle = screen.getByTestId('draft-geo-toggle');
  if (toggle.getAttribute('aria-expanded') === 'false') fireEvent.click(toggle);
}

describe('草稿工作台 · 坐标补全与在线解析', () => {
  it('面板「手动标点」经二次确认保存后刷新草稿；取消不写入', async () => {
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
              { lat: input.lat ?? 0, lng: input.lng ?? 0, geo_status: 'exact' },
              {
                key: 'shaoshan-area',
                name: '韶山市区（清溪镇）',
                type: 'spot',
                place_type: 'spot',
                geo_status: 'unresolved',
              },
            ]),
            [],
          );
        }
        return resolved;
      },
    });
    renderWorkspace(services);

    expect(await screen.findByTestId('draft-geometry-panel')).toBeTruthy();
    expect(screen.getByTestId('draft-geometry-summary').textContent).toContain('未定位 2');
    expandGeoPanel();

    fireEvent.click(screen.getAllByTestId('draft-geo-pick')[0]!);
    expect(await screen.findByTestId('draft-geo-dialog')).toBeTruthy();
    fireEvent.click(screen.getByTestId('draft-geo-cancel'));
    expect(screen.queryByTestId('draft-geo-dialog')).toBeNull();
    expect(services.drafts.geocodeDraft).not.toHaveBeenCalled();

    fireEvent.click(screen.getAllByTestId('draft-geo-pick')[0]!);
    expect(await screen.findByTestId('draft-geo-dialog')).toBeTruthy();
    fireEvent.change(screen.getByTestId('draft-geo-lat'), { target: { value: '27.9105' } });
    fireEvent.change(screen.getByTestId('draft-geo-lng'), { target: { value: '112.5266' } });
    fireEvent.click(screen.getByTestId('draft-geo-next'));
    expect(screen.getByTestId('draft-geo-dialog').getAttribute('data-coord-step')).toBe('confirm');
    expect(screen.getByTestId('draft-geo-new').textContent).toBe('27.910500, 112.526600');
    fireEvent.click(screen.getByTestId('draft-geo-confirm'));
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
      expect(screen.getByTestId('draft-geometry-summary').textContent).toContain('未定位 1'),
    );
  });

  it('单点在线解析调用 resolve_place，只解析该地点', async () => {
    const services = makeWorkspaceServices({
      enabled: true,
      onGeocode: (input) => {
        if (input.action === 'resolve_place' && input.place_key === 'mao-residence') {
          return makeDraft(
            buildPayload([
              { lat: 27.9105, lng: 112.5266, geo_status: 'exact' },
              {
                key: 'shaoshan-area',
                name: '韶山市区（清溪镇）',
                type: 'spot',
                place_type: 'spot',
                geo_status: 'unresolved',
              },
            ]),
            [],
          );
        }
        return makeDraft();
      },
    });
    renderWorkspace(services);
    expect(await screen.findByTestId('draft-geometry-panel')).toBeTruthy();
    expandGeoPanel();

    fireEvent.click(screen.getAllByTestId('draft-geo-resolve-one')[0]!);
    await waitFor(() =>
      expect(services.drafts.geocodeDraft).toHaveBeenCalledWith('draft-1', {
        action: 'resolve_place',
        place_key: 'mao-residence',
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('draft-geometry-summary').textContent).toContain('未定位 1'),
    );
    expect(screen.queryByTestId('draft-geo-dialog')).toBeNull();
    expect(screen.queryByTestId('coord-pick-bar')).toBeNull();
  });

  it('整份在线解析调用 resolve；全部定位后显示完成提示', async () => {
    const resolved = makeDraft(
      buildPayload([
        { lat: 27.9105, lng: 112.5266, geo_status: 'exact' },
        { lat: 27.92, lng: 112.53, geo_status: 'exact' },
      ]),
      [],
    );
    const services = makeWorkspaceServices({ enabled: true, onGeocode: () => resolved });
    renderWorkspace(services);
    expect(await screen.findByTestId('draft-geometry-panel')).toBeTruthy();

    fireEvent.click(screen.getByTestId('draft-geo-resolve'));
    await waitFor(() =>
      expect(services.drafts.geocodeDraft).toHaveBeenCalledWith('draft-1', { action: 'resolve' }),
    );
    expandGeoPanel();
    await waitFor(() => expect(screen.getByTestId('draft-geo-all-resolved')).toBeTruthy());
    expect(screen.getByTestId('draft-geometry-summary').textContent).toContain('未定位 0');
    expect(screen.queryByTestId('draft-geometry-error')).toBeNull();
    expect(screen.getByTestId('draft-review-notice').textContent).toContain('已定位 2 个');
  });

  it('服务端未配置在线解析时禁用整份与单点解析并提示', async () => {
    const services = makeWorkspaceServices({ enabled: false, onGeocode: () => makeDraft() });
    renderWorkspace(services);
    expect(await screen.findByTestId('draft-geometry-panel')).toBeTruthy();
    await waitFor(() =>
      expect((screen.getByTestId('draft-geo-resolve') as HTMLButtonElement).disabled).toBe(true),
    );
    expandGeoPanel();
    expect((screen.getAllByTestId('draft-geo-resolve-one')[0] as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('draft-geo-disabled')).toBeTruthy();
    // 手动标点仍可用
    expect((screen.getAllByTestId('draft-geo-pick')[0] as HTMLButtonElement).disabled).toBe(false);
  });

  it('首版草稿的静态逐日内容：卡片坐标图标在无地图时回退手工输入弹层并二次确认保存', async () => {
    const services = makeWorkspaceServices({
      enabled: true,
      onGeocode: (input) => {
        if (input.action === 'set_coords') {
          return makeDraft(
            buildPayload([
              { lat: input.lat ?? 0, lng: input.lng ?? 0, geo_status: 'exact', source: 'manual' },
              {
                key: 'shaoshan-area',
                name: '韶山市区（清溪镇）',
                type: 'spot',
                place_type: 'spot',
                geo_status: 'unresolved',
              },
            ]),
            [],
          );
        }
        return makeDraft();
      },
    });
    const { container } = renderWorkspace(services);
    await screen.findByTestId('draft-geometry-panel');
    const overlayButton = await waitFor(() => {
      const hit = container.querySelector<HTMLElement>(
        '[data-testid="coord-overlay-btn"][data-coord-place="mao-residence"]',
      );
      expect(hit).not.toBeNull();
      return hit as HTMLElement;
    });
    expect(overlayButton.getAttribute('aria-label')).toBe('补全坐标');
    expect(overlayButton.getAttribute('data-geo-status')).toBe('unresolved');

    fireEvent.click(overlayButton);
    const dialog = await screen.findByTestId('coord-dialog');
    expect(dialog.getAttribute('aria-label')).toContain('毛泽东同志故居');
    expect(screen.getByTestId('coord-manual-hint').textContent).toContain('经纬度');
    expect(screen.queryByTestId('coordinate-picker')).toBeNull();

    fireEvent.change(screen.getByTestId('coord-lat'), { target: { value: '27.9105' } });
    fireEvent.change(screen.getByTestId('coord-lng'), { target: { value: '112.5266' } });
    fireEvent.click(screen.getByTestId('coord-next'));
    fireEvent.click(screen.getByTestId('coord-confirm'));
    await waitFor(() =>
      expect(services.drafts.geocodeDraft).toHaveBeenCalledWith('draft-1', {
        action: 'set_coords',
        place_key: 'mao-residence',
        lat: 27.9105,
        lng: 112.5266,
      }),
    );
    await waitFor(() => expect(screen.queryByTestId('coord-dialog')).toBeNull());
    await waitFor(() => {
      const button = container.querySelector<HTMLElement>(
        '[data-testid="coord-overlay-btn"][data-coord-place="mao-residence"]',
      );
      expect(button?.getAttribute('data-geo-status')).toBe('exact');
      expect(button?.getAttribute('data-coord-source')).toBe('manual');
    });
  });

  it('完整预览 · 桌面内联地图：点卡片图标进入地图拾取，确认条二次确认后写入 manual 坐标；取消不写入', async () => {
    const services = makeWorkspaceServices({
      enabled: true,
      onGeocode: (input) => {
        if (input.action === 'set_coords') {
          return makeDraft(
            buildPayload([
              { lat: input.lat ?? 0, lng: input.lng ?? 0, geo_status: 'exact', source: 'manual' },
              {
                key: 'shaoshan-area',
                name: '韶山市区（清溪镇）',
                type: 'spot',
                place_type: 'spot',
                geo_status: 'unresolved',
              },
            ]),
            [],
          );
        }
        return makeDraft();
      },
    });
    const { container } = renderWorkspace(services, '/plans/plan-1/drafts/draft-1/preview');
    await screen.findByTestId('draft-preview-view');
    const overlayButton = await waitFor(() => {
      const hit = container.querySelector<HTMLElement>(
        '[data-testid="coord-overlay-btn"][data-coord-place="mao-residence"]',
      );
      expect(hit).not.toBeNull();
      return hit as HTMLElement;
    });

    // 点击图标：不弹含地图的选点弹层，进入页内地图拾取并出现确认条
    fireEvent.click(overlayButton);
    const bar = await screen.findByTestId('coord-pick-bar');
    expect(bar.getAttribute('data-coord-variant')).toBe('floating');
    expect(screen.queryByTestId('coord-dialog')).toBeNull();
    expect(screen.queryByTestId('coord-pick-bar')).not.toBeNull();
    expect(screen.getByTestId('coord-pick-place').textContent).toContain('毛泽东同志故居');
    expect(screen.getByTestId('coord-pick-old').textContent).toBe('未定位');
    expect(screen.getByTestId('coord-pick-new').textContent).toBe('点击地图选择位置');
    expect((screen.getByTestId('coord-pick-confirm') as HTMLButtonElement).disabled).toBe(true);

    const session = await waitFor(() => {
      const current = pickMap.current();
      expect(current).not.toBeNull();
      return current!;
    });
    expect(container.querySelector('.ta-mapview--picking')).not.toBeNull();

    // 地图点击拾取：临时标记 + 新坐标 + 确认按钮可用
    act(() => session.click({ lat: 27.9105, lng: 112.5266 }));
    expect(session.marker).toEqual({ lat: 27.9105, lng: 112.5266 });
    await waitFor(() =>
      expect(screen.getByTestId('coord-pick-new').textContent).toBe('27.910500, 112.526600'),
    );
    expect((screen.getByTestId('coord-pick-confirm') as HTMLButtonElement).disabled).toBe(false);

    // 取消不写入
    fireEvent.click(screen.getByTestId('coord-pick-cancel'));
    await waitFor(() => expect(screen.queryByTestId('coord-pick-bar')).toBeNull());
    expect(screen.queryByTestId('coord-dialog')).toBeNull();
    expect(services.drafts.geocodeDraft).not.toHaveBeenCalled();
    expect(container.querySelector('.ta-mapview--picking')).toBeNull();
    expect(session.closed).toBe(true);

    // 再次进入：Esc 取消也不写入
    fireEvent.click(overlayButton);
    await screen.findByTestId('coord-pick-bar');
    const session2 = await waitFor(() => {
      const current = pickMap.open()[0];
      expect(current).toBeDefined();
      return current!;
    });
    act(() => session2.click({ lat: 27.92, lng: 112.53 }));
    await waitFor(() =>
      expect(screen.getByTestId('coord-pick-new').textContent).toBe('27.920000, 112.530000'),
    );
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('coord-pick-bar')).toBeNull());
    expect(services.drafts.geocodeDraft).not.toHaveBeenCalled();

    // 第三次：拾取后确认保存
    fireEvent.click(overlayButton);
    await screen.findByTestId('coord-pick-bar');
    const session3 = await waitFor(() => {
      const current = pickMap.open()[0];
      expect(current).toBeDefined();
      return current!;
    });
    act(() => session3.click({ lat: 27.9105, lng: 112.5266 }));
    await waitFor(() =>
      expect((screen.getByTestId('coord-pick-confirm') as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(screen.getByTestId('coord-pick-confirm'));
    await waitFor(() =>
      expect(services.drafts.geocodeDraft).toHaveBeenCalledWith('draft-1', {
        action: 'set_coords',
        place_key: 'mao-residence',
        lat: 27.9105,
        lng: 112.5266,
      }),
    );
    await waitFor(() => expect(screen.queryByTestId('coord-pick-bar')).toBeNull());
    await waitFor(() => {
      const button = container.querySelector<HTMLElement>(
        '[data-testid="coord-overlay-btn"][data-coord-place="mao-residence"]',
      );
      expect(button?.getAttribute('data-geo-status')).toBe('exact');
      expect(button?.getAttribute('data-coord-source')).toBe('manual');
    });
  });

  it('解析结果直接回显：多候选不再重复请求，点候选按手动坐标保存；关闭提示后消失', async () => {
    const ambiguous: DraftGeometryReport = {
      action: 'resolve_place',
      place_key: 'mao-residence',
      summary: {
        resolved: 0,
        approximate: 0,
        unresolved: 0,
        ambiguous: 1,
        failed: 0,
        kept: 1,
        manual: 0,
        cleared: 0,
      },
      places: [
        {
          place_key: 'mao-residence',
          place_name: '毛泽东同志故居',
          outcome: 'ambiguous',
          attempted: true,
          candidate_count: 2,
          candidates: [
            {
              name: '毛泽东同志故居',
              lat: 27.91,
              lng: 112.52,
              precision: 'exact',
              formatted_address: '湖南省湘潭市韶山市韶山冲',
            },
            {
              name: '毛泽东故居陈列馆',
              lat: 27.92,
              lng: 112.53,
              precision: 'exact',
              formatted_address: '湖南省湘潭市韶山市',
            },
          ],
        },
        {
          place_key: 'shaoshan-area',
          place_name: '韶山市区（清溪镇）',
          outcome: 'kept',
          attempted: false,
          lat: 27.92,
          lng: 112.53,
          precision: 'exact',
        },
      ],
    };
    const services = makeWorkspaceServices({
      enabled: true,
      onGeocode: (input) => {
        if (input.action === 'resolve_place') {
          return {
            ...makeDraft(
              buildPayload([
                { geo_status: 'unresolved' },
                { lat: 27.92, lng: 112.53, geo_status: 'exact' },
              ]),
              [],
            ),
            geometry_report: ambiguous,
          };
        }
        if (input.action === 'set_coords') {
          return makeDraft(
            buildPayload([
              {
                lat: input.lat ?? 0,
                lng: input.lng ?? 0,
                geo_status: 'exact',
                source: 'manual',
              },
              { lat: 27.92, lng: 112.53, geo_status: 'exact' },
            ]),
            [],
          );
        }
        return makeDraft();
      },
    });
    renderWorkspace(services);
    await screen.findByTestId('draft-geometry-panel');
    expect(screen.getByTestId('draft-geometry-summary').textContent).toContain('未定位 2');
    // 坐标类提醒不再重复出现在「需要留意」里
    expect(screen.queryByTestId('draft-review-issues')).toBeNull();
    expect(screen.getByTestId('draft-review-verdict').textContent).toContain('能采纳');
    expandGeoPanel();

    fireEvent.click(screen.getAllByTestId('draft-geo-resolve-one')[0]!);
    const result = await screen.findByTestId('draft-geo-result');
    await waitFor(() =>
      expect(screen.getByTestId('draft-geometry-summary').textContent).toContain('未定位 1'),
    );
    expect(result.textContent).toContain('有多个候选');
    expect(result.textContent).toContain('候选不唯一 1');
    expect(screen.getAllByTestId('draft-geo-candidate')).toHaveLength(2);
    // 已尝试地点不再允许重复解析（单点变「已尝试」，整份也因无新地点而禁用）
    const retry = screen.getAllByTestId('draft-geo-resolve-one')[0] as HTMLButtonElement;
    expect(retry.disabled).toBe(true);
    expect(retry.textContent).toContain('已尝试');
    expect((screen.getByTestId('draft-geo-resolve') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('draft-geo-attempted-hint')).toBeTruthy();
    expect(screen.getByTestId('draft-review-notice').textContent).toContain('有多个候选');

    fireEvent.click(screen.getAllByTestId('draft-geo-candidate')[0]!);
    await waitFor(() =>
      expect(services.drafts.geocodeDraft).toHaveBeenCalledWith('draft-1', {
        action: 'set_coords',
        place_key: 'mao-residence',
        lat: 27.91,
        lng: 112.52,
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('draft-geometry-summary').textContent).toContain('未定位 0'),
    );
    expect(screen.getByTestId('draft-review-notice').textContent).toContain('已保存手动坐标');

    fireEvent.click(screen.getByTestId('draft-review-notice-close'));
    expect(screen.queryByTestId('draft-review-notice')).toBeNull();
  });

  it('对比修改 · 地图选点：复用行程地图，点地图确认后按手动坐标保存并关闭浮层', async () => {
    const services = makeWorkspaceServices({
      enabled: true,
      onGeocode: (input) => {
        if (input.action === 'set_coords') {
          return makeDraft(
            buildPayload([
              {
                lat: input.lat ?? 0,
                lng: input.lng ?? 0,
                geo_status: 'exact',
                source: 'manual',
              },
              { lat: 27.92, lng: 112.53, geo_status: 'exact' },
            ]),
            [],
          );
        }
        return makeDraft();
      },
    });
    renderWorkspace(services);
    await screen.findByTestId('draft-geometry-panel');
    expandGeoPanel();

    fireEvent.click(screen.getAllByTestId('draft-geo-map')[0]!);
    expect(await screen.findByTestId('draft-geo-map-overlay')).toBeTruthy();
    expect(screen.getByTestId('draft-map-pick-bar')).toBeTruthy();
    const session = await waitFor(() => {
      const current = pickMap.current();
      expect(current).not.toBeNull();
      return current!;
    });
    act(() => session.click({ lat: 27.9105, lng: 112.5266 }));
    await waitFor(() =>
      expect(screen.getByTestId('draft-map-pick-new').textContent).toBe('27.910500, 112.526600'),
    );
    fireEvent.click(screen.getByTestId('draft-map-pick-confirm'));
    await waitFor(() =>
      expect(services.drafts.geocodeDraft).toHaveBeenCalledWith('draft-1', {
        action: 'set_coords',
        place_key: 'mao-residence',
        lat: 27.9105,
        lng: 112.5266,
      }),
    );
    await waitFor(() => expect(screen.queryByTestId('draft-geo-map-overlay')).toBeNull());
  });
});
