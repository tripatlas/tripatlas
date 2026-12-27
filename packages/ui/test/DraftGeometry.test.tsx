// @vitest-environment jsdom
/**
 * 坐标能力界面测试：共享坐标组件（状态图标 / 手工输入弹层 / 确认条）、地点详情栏，
 * 以及当前草稿工作台里经画布 / 地点详情栏编辑坐标并自动保存。
 *
 * 流程约定：地图选点 / 手输 → 二次确认 → 「确认保存」才写入；取消 / 返回 / Esc 不写入。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Trip } from '@tripatlas/core';
import { compileStoredTrip } from '@tripatlas/core/trip';
import type { PlaceAttrsPatch } from '@tripatlas/core/edit';
import type { Place, TripData } from '@tripatlas/core/types';
import {
  CoordinatePickerDialog,
  DraftWorkspacePage,
  OnlineAuthProvider,
  OnlineServicesProvider,
  PlaceDetailPanel,
  SessionProvider,
  coordinateSourceLabel,
  createLocalAuthPort,
  type DraftView,
  type ItineraryVersionDetail,
  type Member,
  type OnlineServices,
  type Plan,
} from '../src/online/index.js';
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

const WORK_PLAN: Plan = {
  id: 'plan-1',
  owner_user_id: 'local-owner',
  title: '韶山计划',
  origin: '长沙',
  destinations: ['韶山'],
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

const WORK_TRIP: Trip = {
  v: 1,
  title: '韶山两日',
  places: {
    changsha: { name: '长沙', type: 'city', city: '长沙' },
    'mao-residence': { name: '毛泽东同志故居', type: 'spot', city: '湘潭' },
  },
  days: [
    {
      title: '抵达韶山',
      steps: [
        {
          id: 'd1-1',
          place: 'changsha',
          slot: 'morning',
          do: '从长沙出发',
          move: { mode: 'rail', how: '高铁 长沙→韶山' },
        },
        { id: 'd1-2', place: 'mao-residence', slot: 'afternoon', do: '参观故居' },
        {
          id: 'd1-3',
          place: 'changsha',
          slot: 'evening',
          do: '返回长沙',
          move: { mode: 'rail', how: '高铁 韶山→长沙' },
        },
      ],
    },
  ],
};

function workView(trip: Trip = WORK_TRIP): TripData {
  return compileStoredTrip(trip, WORK_PLAN).view;
}

function makeWorkVersion(): ItineraryVersionDetail {
  return {
    id: 'iv_5',
    plan_id: 'plan-1',
    version_no: 5,
    data: workView(),
    trip: WORK_TRIP,
    phases: [],
    created_at: '2031-05-01T00:00:00.000Z',
    source: 'manual',
    is_active: true,
  };
}

function makeWorkDraft(overrides: Partial<DraftView> = {}): DraftView {
  return {
    id: 'draft-1',
    plan_id: 'plan-1',
    title: '韶山两日',
    base_version_id: 'iv_5',
    base_version_no: 5,
    status: 'pending',
    source_channel: 'platform_ai',
    created_at: '2031-05-01T00:00:00.000Z',
    expires_at: '2099-01-01T00:00:00.000Z',
    expired: false,
    adopted_version_id: null,
    issues_count: 0,
    trip_summary: { days: 1, places: 2, budget_items: 0 },
    payload: workView(),
    trip: WORK_TRIP,
    issues: [],
    reply: null,
    created_by: 'local-owner',
    conflict: null,
    diff: null,
    conflict_diff: null,
    ...overrides,
  };
}

function ownerMember(): Member {
  return {
    id: 'mem_1',
    plan_id: 'plan-1',
    user_id: 'local-owner',
    display_name: '我',
    role: 'owner',
    contact: 'none',
    joined_at: '2031-05-01T00:00:00.000Z',
    status: 'active',
    seq: 1,
  };
}

function makeWorkServices(overrides: Partial<DraftView> = {}): OnlineServices {
  const fail = vi.fn(async (): Promise<never> => {
    throw new Error('not mocked');
  });
  const base = createStubServices(fail);
  const draft = makeWorkDraft(overrides);
  const version = makeWorkVersion();
  return {
    ...base,
    plans: {
      ...base.plans,
      getPlanRecord: vi.fn(async () => WORK_PLAN),
    },
    members: {
      ...base.members,
      listMembers: vi.fn(async () => [ownerMember()]),
    },
    itinerary: {
      ...base.itinerary,
      getActiveItinerary: vi.fn(async () => version),
      getVersionDetail: vi.fn(async () => version),
    },
    drafts: {
      ...base.drafts,
      getDraft: vi.fn(async () => draft),
      updateDraft: vi.fn(async (_draftId, trip) => ({
        ...draft,
        trip,
        payload: compileStoredTrip(trip, WORK_PLAN).view,
      })),
    },
  };
}

const localAuth = createLocalAuthPort();

function renderWorkbench(
  services: OnlineServices,
  path = '/plans/plan-1/drafts/draft-1',
): ReturnType<typeof render> {
  return render(
    <OnlineAuthProvider auth={localAuth}>
      <SessionProvider>
        <OnlineServicesProvider services={services}>
          <MemoryRouter initialEntries={[path]}>
            <Routes>
              <Route path="/plans/:planId/drafts/:draftId" element={<DraftWorkspacePage />} />
            </Routes>
          </MemoryRouter>
        </OnlineServicesProvider>
      </SessionProvider>
    </OnlineAuthProvider>,
  );
}

describe('草稿工作台 · 当前草稿可编辑坐标', () => {
  it('默认仅查看，点编辑后行程可编辑：点地点打开详情栏，手工补全坐标经二次确认写入并触发草稿保存', async () => {
    const services = makeWorkServices();
    const { container } = renderWorkbench(services);
    await screen.findByTestId('draft-workspace');
    await waitFor(() => {
      expect(container.querySelector('.spot[data-key="mao-residence"]')).not.toBeNull();
    });
    expect(container.querySelector<HTMLElement>('.trip-render-host')?.getAttribute('data-ta-editing')).not.toBe('1');

    fireEvent.click(screen.getByTestId('draft-edit-toggle'));
    await waitFor(() => {
      const host = container.querySelector<HTMLElement>('.trip-render-host');
      expect(host?.getAttribute('data-ta-editing')).toBe('1');
    });

    const spot = container.querySelector<HTMLElement>('.spot[data-key="mao-residence"]')!;
    fireEvent.click(spot);
    expect(screen.queryByTestId('place-detail-panel')).toBeNull();
    const editButton = spot
      .closest('.livenode[data-kind="spot"]')
      ?.querySelector<HTMLElement>('[data-testid="ti-edit-row-edit"]');
    expect(editButton).not.toBeNull();
    fireEvent.click(editButton!);
    const panel = await screen.findByTestId('place-detail-panel');
    expect(panel.textContent).toContain('地点详情');
    expect((screen.getByTestId('place-attr-name') as HTMLInputElement).value).toBe('毛泽东同志故居');

    const status = screen.getByTestId('place-geo-status');
    expect(status.getAttribute('data-geo-status')).toBe('unresolved');
    expect(status.getAttribute('aria-label')).toBe('补全坐标');

    fireEvent.click(status);
    const dialog = await screen.findByTestId('coord-dialog');
    expect(dialog.getAttribute('aria-label')).toContain('毛泽东同志故居');
    expect(screen.queryByTestId('coordinate-picker')).toBeNull();

    fireEvent.change(screen.getByTestId('coord-lat'), { target: { value: '27.9105' } });
    fireEvent.change(screen.getByTestId('coord-lng'), { target: { value: '112.5266' } });
    fireEvent.click(screen.getByTestId('coord-next'));
    fireEvent.click(screen.getByTestId('coord-confirm'));
    await waitFor(() => expect(screen.queryByTestId('coord-dialog')).toBeNull());

    // 行程视图立即反映手动坐标；普通字段与详情栏坐标仍只在显式点「保存」时写入草稿。
    await waitFor(() =>
      expect(screen.getByTestId('place-geo-status').getAttribute('data-geo-status')).toBe('exact'),
    );
    expect(screen.getByTestId('place-geo-status').textContent).toContain('手动标点');
    expect(services.drafts.updateDraft).not.toHaveBeenCalled();
    expect((screen.getByTestId('draft-edit-save') as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByTestId('draft-edit-save'));
    await waitFor(() => expect(services.drafts.updateDraft).toHaveBeenCalledTimes(1));
    const [draftId, savedTrip] = vi.mocked(services.drafts.updateDraft).mock.calls[0]!;
    expect(draftId).toBe('draft-1');
    const place = (savedTrip as Trip).places['mao-residence'];
    expect(place?.coords).toMatchObject({ lat: 27.9105, lng: 112.5266 });
    await waitFor(() =>
      expect(screen.getByTestId('draft-save-status').textContent).toContain('已保存'),
    );
  });

  it('只读草稿不挂编辑层：点地点不打开详情栏，也没有坐标补全弹层', async () => {
    const services = makeWorkServices({
      expired: true,
      expires_at: '2020-01-01T00:00:00.000Z',
    });
    const { container } = renderWorkbench(services);
    await screen.findByTestId('draft-workspace');
    await waitFor(() =>
      expect(container.querySelector('.spot[data-key="mao-residence"]')).not.toBeNull(),
    );
    expect(screen.getByTestId('itinerary-canvas').getAttribute('data-can-edit')).toBe('0');
    expect(container.querySelector('.trip-render-host')?.getAttribute('data-ta-editing')).toBeNull();

    fireEvent.click(container.querySelector('.spot[data-key="mao-residence"]')!);
    expect(screen.queryByTestId('place-detail-panel')).toBeNull();
    expect(screen.queryByTestId('coord-dialog')).toBeNull();
    expect(services.drafts.updateDraft).not.toHaveBeenCalled();
  });
});
