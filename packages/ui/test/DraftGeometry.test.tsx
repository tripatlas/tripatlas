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
import { countDraftReviewIssues, type Trip } from '@tripatlas/core';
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
    issues_count: countDraftReviewIssues(issues),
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
  it('只统计日程引用地点，不计合成出发地与未列入日程的遗留地点', () => {
    const onOpenMap = vi.fn();
    const payload = buildPayload([
      { lat: 27.9, lng: 112.5, geo_status: 'exact' },
      { lat: 27.92, lng: 112.53, geo_status: 'approximate' },
    ]);
    payload.places.push(
      {
        key: '__origin',
        name: '长沙',
        type: 'city',
        place_type: 'city',
        geo_status: 'approximate',
        lat: 28.228304,
        lng: 112.938882,
      },
      {
        key: 'unused-area',
        name: '乌镇镇',
        type: 'spot',
        place_type: 'area',
        geo_status: 'approximate',
        lat: 30.745,
        lng: 120.485,
      },
    );
    render(<DraftGeometryPanel draft={makeDraft(payload, [])} busy={false} onOpenMap={onOpenMap} />);
    expect(screen.getByTestId('draft-geometry-summary').textContent).toBe('精确 1 · 近似 1 · 未定位 0');
    expect(screen.queryByTestId('draft-geo-resolve')).toBeNull();
    expect(screen.queryByTestId('draft-geo-result')).toBeNull();
    fireEvent.click(screen.getByTestId('draft-geo-map-open'));
    expect(onOpenMap).toHaveBeenCalledWith();
  });

  it('有未定位地点时汇总数量，解析操作全部移入地图选点', () => {
    render(<DraftGeometryPanel draft={makeDraft()} busy={false} onOpenMap={vi.fn()} />);
    expect(screen.getByTestId('draft-geometry-summary').textContent).toBe('精确 0 · 近似 0 · 未定位 2');
    expect(screen.queryByTestId('draft-geo-resolve')).toBeNull();
    expect(screen.getByTestId('draft-geometry-panel').textContent).toContain('地图选点');
  });

  it('只读时不提供地图选点，仅提示锁定', () => {
    render(<DraftGeometryPanel draft={makeDraft()} busy={false} readOnly onOpenMap={vi.fn()} />);
    expect(screen.queryByTestId('draft-geo-map-open')).toBeNull();
    expect(screen.getByTestId('draft-geometry-panel').textContent).toContain('仅可查看坐标概览');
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
        input.action === 'resolve_approximate' ||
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
      } else if (input.action === 'resolve_approximate' && isTarget) {
        attempted =
          place.geo_status === 'approximate' &&
          place.source !== 'manual' &&
          place.source !== 'import';
        outcome = attempted
          ? resolved
            ? place.geo_status === 'approximate'
              ? 'approximate'
              : 'resolved'
            : 'unresolved'
          : 'kept';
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
    ...(input.action === 'resolve' || input.action === 'resolve_approximate'
      ? {}
      : { place_key: input.place_key ?? '' }),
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

describe('草稿工作台 · 坐标补全与在线解析', () => {
  it('「地图选点」打开共享地图工作台：连续为多个地点选点保存后保持打开，关闭按钮才退出', async () => {
    const services = makeWorkspaceServices({
      enabled: true,
      onGeocode: (input) => {
        if (input.action === 'set_coords') {
          if (input.place_key === 'mao-residence') {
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
          return makeDraft(
            buildPayload([
              { lat: 27.9105, lng: 112.5266, geo_status: 'exact', source: 'manual' },
              { lat: input.lat ?? 0, lng: input.lng ?? 0, geo_status: 'exact', source: 'manual' },
            ]),
            [],
          );
        }
        return makeDraft();
      },
    });
    renderWorkspace(services);
    await screen.findByTestId('draft-geometry-panel');
    expect(screen.getByTestId('draft-geometry-summary').textContent).toBe('精确 0 · 近似 0 · 未定位 2');

    fireEvent.click(screen.getByTestId('draft-geo-map-open'));
    const mapOverlay = await screen.findByTestId('draft-geo-map-overlay');
    expect(mapOverlay.className).toContain('ta-map-overlay--side');
    // 与完整预览共用同一套地图抽屉（含折叠开关）；桌面侧栏布局由 CSS 隐藏折叠入口
    expect(screen.getByTestId('draft-geo-map-sheet-toggle')).toBeTruthy();
    expect(screen.getByTestId('draft-geo-map-sheet').textContent).toContain('选择地点坐标');
    // 不再展示「未列入日程的地点」；目录按日 + 时段（上午 / 下午 / 晚上）分组。
    expect(screen.queryByTestId('draft-geo-leftover')).toBeNull();
    expect(mapOverlay.querySelector('[data-slot-group="afternoon"]')).toBeNull();
    expect(
      [...mapOverlay.querySelectorAll<HTMLElement>('[data-slot-group]')].map((el) =>
        el.getAttribute('data-slot-group'),
      ),
    ).toEqual(['morning', 'evening']);
    expect(
      [...mapOverlay.querySelectorAll<HTMLElement>('[data-testid="draft-geo-map-directory"] [data-entry-slot]')].map(
        (el) => el.getAttribute('data-entry-slot'),
      ),
    ).toEqual(['morning', 'evening']);
    fireEvent.click(await screen.findByTestId('draft-geo-map-pick-mao-residence'));
    expect(await screen.findByTestId('draft-map-pick-bar')).toBeTruthy();
    const session1 = await waitFor(() => {
      const current = pickMap.overlayCurrent();
      expect(current).not.toBeNull();
      return current!;
    });
    act(() => session1.click({ lat: 27.9105, lng: 112.5266 }));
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
    // 保存成功后工作台保持打开，确认条收起，目录里仍可继续选下一个地点
    await waitFor(() => expect(screen.queryByTestId('draft-map-pick-bar')).toBeNull());
    expect(screen.getByTestId('draft-geo-map-overlay')).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByTestId('draft-geometry-summary').textContent).toBe('精确 1 · 近似 0 · 未定位 1'),
    );

    const nextCoord = await waitFor(() => {
      const hit = document.querySelector<HTMLElement>(
        '[data-coord-place="shaoshan-area"] [data-testid="map-entry-geo-status"]',
      );
      expect(hit).not.toBeNull();
      return hit!;
    });
    fireEvent.click(nextCoord);
    await screen.findByTestId('draft-map-pick-bar');
    const session2 = await waitFor(() => {
      const active = pickMap.open();
      expect(active).toHaveLength(1);
      expect(active[0]).not.toBe(session1);
      return active[0]!;
    });
    expect(screen.getByTestId('draft-map-pick-place').textContent).toContain('韶山市区（清溪镇）');
    act(() => session2.click({ lat: 27.93, lng: 112.54 }));
    fireEvent.click(screen.getByTestId('draft-map-pick-confirm'));
    await waitFor(() =>
      expect(services.drafts.geocodeDraft).toHaveBeenCalledWith('draft-1', {
        action: 'set_coords',
        place_key: 'shaoshan-area',
        lat: 27.93,
        lng: 112.54,
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('draft-geometry-summary').textContent).toBe('精确 2 · 近似 0 · 未定位 0'),
    );
    expect(screen.getByTestId('draft-geo-map-overlay')).toBeTruthy();
    expect(screen.queryByTestId('draft-map-pick-bar')).toBeNull();

    fireEvent.click(screen.getByTestId('draft-geo-map-close'));
    await waitFor(() => expect(screen.queryByTestId('draft-geo-map-overlay')).toBeNull());
  });

  it('未定位分组在线解析调用 resolve；全部定位后摘要更新并提示已定位数量', async () => {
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

    fireEvent.click(screen.getByTestId('draft-geo-map-open'));
    await screen.findByTestId('draft-geo-map-tasks');
    fireEvent.click(screen.getByTestId('draft-geo-resolve-missing'));
    await waitFor(() =>
      expect(services.drafts.geocodeDraft).toHaveBeenCalledWith('draft-1', { action: 'resolve' }),
    );
    await waitFor(() => expect(screen.queryByTestId('draft-geo-resolve-missing')).toBeNull());
    expect(screen.getByTestId('draft-geometry-summary').textContent).toBe('精确 2 · 近似 0 · 未定位 0');
    expect(screen.queryByTestId('draft-geometry-error')).toBeNull();
    expect(screen.getByTestId('draft-review-notice').textContent).toContain('已定位 2 个');
  });

  it('服务端未配置在线解析时禁用在线解析并提示；地图选点仍可用', async () => {
    const services = makeWorkspaceServices({ enabled: false, onGeocode: () => makeDraft() });
    renderWorkspace(services);
    expect(await screen.findByTestId('draft-geometry-panel')).toBeTruthy();
    expect((screen.getByTestId('draft-geo-map-open') as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByTestId('draft-geo-map-open'));
    expect(await screen.findByTestId('draft-geo-map-overlay')).toBeTruthy();
    const missingResolve = await screen.findByTestId('draft-geo-resolve-missing');
    expect((missingResolve as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('draft-geo-disabled').textContent).toContain('地理编码服务');
    expect(screen.getByTestId('draft-geo-disabled').textContent).not.toContain('GEOCODING_AMAP_KEY');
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

  it('在线解析结果直接回显：未定位不会重复请求，候选可选用，失败项去地图选点；提示可关闭', async () => {
    const ambiguousReport: DraftGeometryReport = {
      action: 'resolve',
      summary: {
        resolved: 0,
        approximate: 0,
        unresolved: 1,
        ambiguous: 1,
        failed: 0,
        kept: 0,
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
          outcome: 'unresolved',
          attempted: true,
          candidate_count: 0,
        },
      ],
    };
    const services = makeWorkspaceServices({
      enabled: true,
      onGeocode: (input) => {
        if (input.action === 'resolve') {
          return { ...makeDraft(), geometry_report: ambiguousReport };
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
              { geo_status: 'unresolved' },
            ]),
            [],
          );
        }
        return makeDraft();
      },
    });
    renderWorkspace(services);
    await screen.findByTestId('draft-geometry-panel');
    expect(screen.getByTestId('draft-geometry-summary').textContent).toBe('精确 0 · 近似 0 · 未定位 2');
    // 坐标类提醒不再重复出现在「需要留意」里
    expect(screen.queryByTestId('draft-review-issues')).toBeNull();
    expect(screen.getByTestId('draft-review-verdict').textContent).toContain('能采纳');

    fireEvent.click(screen.getByTestId('draft-geo-map-open'));
    await screen.findByTestId('draft-geo-map-tasks');
    fireEvent.click(screen.getByTestId('draft-geo-resolve-missing'));
    const result = await screen.findByTestId('draft-geo-result');
    expect(result.textContent).toContain('本批解析结果');
    expect(screen.getByTestId('draft-geo-result-summary').textContent).toContain('待选择 1');
    expect(screen.getByTestId('draft-geo-result-summary').textContent).toContain('未找到 1');
    expect((screen.getByTestId('draft-geo-resolve-missing') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('draft-geo-inline-candidates-mao-residence')).toBeTruthy();
    expect(screen.getAllByTestId('draft-geo-inline-candidate')).toHaveLength(2);
    expect(screen.getByTestId('draft-review-notice').textContent).toContain('仍有 2 个未定位');
    expect(screen.queryByTestId('draft-geo-result-manual')).toBeNull();

    // 待处理项直接在地点行内提供地图选点与候选，操作后不弹地点卡片
    fireEvent.click(screen.getByTestId('draft-geo-map-pick-mao-residence'));
    await screen.findByTestId('draft-map-pick-bar');
    expect(screen.getByTestId('draft-map-pick-place').textContent).toContain('毛泽东同志故居');
    fireEvent.click(screen.getByTestId('draft-map-pick-cancel'));
    await waitFor(() => expect(screen.queryByTestId('draft-map-pick-bar')).toBeNull());

    fireEvent.click(screen.getAllByTestId('draft-geo-inline-candidate')[0]!);
    await waitFor(() =>
      expect(services.drafts.geocodeDraft).toHaveBeenCalledWith('draft-1', {
        action: 'set_coords',
        place_key: 'mao-residence',
        lat: 27.91,
        lng: 112.52,
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('draft-geometry-summary').textContent).toBe('精确 1 · 近似 0 · 未定位 1'),
    );
    // 选中一个候选后，整批解析结果与其它待处理地点仍然保留，可继续处理。
    expect(screen.getByTestId('draft-geo-result')).toBeTruthy();
    expect(screen.getByTestId('draft-geo-result-summary').textContent).toContain('已更新 1');
    expect(screen.getByTestId('draft-geo-result-summary').textContent).toContain('未找到 1');
    expect(screen.queryByTestId('draft-geo-inline-candidates-mao-residence')).toBeNull();
    expect(screen.getByTestId('draft-geo-map-pick-shaoshan-area')).toBeTruthy();
    expect(screen.getByTestId('draft-review-notice').textContent).toContain('已保存');

    fireEvent.click(screen.getByTestId('draft-geo-map-close'));
    await waitFor(() => expect(screen.queryByTestId('draft-geo-map-overlay')).toBeNull());
    fireEvent.click(screen.getByTestId('draft-review-notice-close'));
    expect(screen.queryByTestId('draft-review-notice')).toBeNull();
  });

  it('批量解析后可以连续选择多个地点的候选，选中一个不会丢失其它待处理地点，也不会弹出地点卡片', async () => {
    const batchReport: DraftGeometryReport = {
      action: 'resolve',
      summary: {
        resolved: 0,
        approximate: 0,
        unresolved: 0,
        ambiguous: 2,
        failed: 0,
        kept: 0,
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
            { name: '毛泽东同志故居', lat: 27.91, lng: 112.52, precision: 'exact' },
            { name: '毛泽东故居陈列馆', lat: 27.92, lng: 112.53, precision: 'exact' },
          ],
        },
        {
          place_key: 'shaoshan-area',
          place_name: '韶山市区（清溪镇）',
          outcome: 'ambiguous',
          attempted: true,
          candidate_count: 2,
          candidates: [
            { name: '韶山市区', lat: 27.93, lng: 112.54, precision: 'exact' },
            { name: '清溪镇', lat: 27.94, lng: 112.55, precision: 'exact' },
          ],
        },
      ],
    };
    let maoSet = false;
    let shaoshanSet = false;
    const batchPayload = (): TripData =>
      buildPayload([
        {
          lat: maoSet ? 27.91 : 27.9,
          lng: maoSet ? 112.52 : 112.5,
          geo_status: maoSet ? 'exact' : 'approximate',
          source: maoSet ? 'manual' : 'ai',
        },
        {
          lat: shaoshanSet ? 27.93 : 27.95,
          lng: shaoshanSet ? 112.54 : 112.56,
          geo_status: shaoshanSet ? 'exact' : 'approximate',
          source: shaoshanSet ? 'manual' : 'ai',
        },
      ]);
    const services = makeWorkspaceServices({
      enabled: true,
      onGeocode: (input) => {
        if (input.action === 'resolve') {
          return { ...makeDraft(batchPayload(), []), geometry_report: batchReport };
        }
        if (input.action === 'set_coords') {
          if (input.place_key === 'mao-residence') maoSet = true;
          if (input.place_key === 'shaoshan-area') shaoshanSet = true;
          return makeDraft(batchPayload(), []);
        }
        return makeDraft();
      },
    });
    renderWorkspace(services);
    await screen.findByTestId('draft-geometry-panel');
    fireEvent.click(screen.getByTestId('draft-geo-map-open'));
    await screen.findByTestId('draft-geo-map-tasks');
    fireEvent.click(screen.getByTestId('draft-geo-resolve-missing'));
    await screen.findByTestId('draft-geo-inline-candidates-mao-residence');
    expect(screen.getByTestId('draft-geo-inline-candidates-shaoshan-area')).toBeTruthy();
    expect(screen.getByTestId('draft-geo-result-summary').textContent).toContain('待选择 2');

    fireEvent.click(
      screen.getAllByTestId('draft-geo-inline-candidate')[0]!,
    );
    await waitFor(() =>
      expect(screen.getByTestId('draft-geometry-summary').textContent).toBe('精确 1 · 近似 1 · 未定位 0'),
    );
    expect(screen.getByTestId('draft-geo-result-summary').textContent).toContain('已更新 1');
    expect(screen.getByTestId('draft-geo-result-summary').textContent).toContain('待选择 1');
    expect(screen.queryByTestId('draft-geo-inline-candidates-mao-residence')).toBeNull();
    expect(screen.getByTestId('draft-geo-inline-candidates-shaoshan-area')).toBeTruthy();
    expect(screen.queryByTestId('map-info-card')).toBeNull();

    const remainingCandidates = screen.getAllByTestId('draft-geo-inline-candidate');
    expect(remainingCandidates).toHaveLength(2);
    fireEvent.click(remainingCandidates[0]!);
    await waitFor(() =>
      expect(screen.getByTestId('draft-geometry-summary').textContent).toBe('精确 2 · 近似 0 · 未定位 0'),
    );
    await waitFor(() =>
      expect(screen.queryByTestId('draft-geo-inline-candidates-shaoshan-area')).toBeNull(),
    );
    expect(screen.getByTestId('draft-geo-result-summary').textContent).toContain('已更新 2');
    expect(screen.getByTestId('draft-geo-result-summary').textContent).not.toContain('待选择');
    expect(screen.queryByTestId('map-info-card')).toBeNull();
    expect(services.drafts.geocodeDraft).toHaveBeenCalledWith('draft-1', {
      action: 'set_coords',
      place_key: 'shaoshan-area',
      lat: 27.93,
      lng: 112.54,
    });
  });
});
