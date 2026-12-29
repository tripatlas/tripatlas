// @vitest-environment jsdom
/**
 * 坐标编辑交互测试：
 * - 静态 TripSurface（无地图）：卡片图标回退手工输入弹层，二次确认后保存；
 * - 我的计划（桌面端）：卡片图标 → 页内地图拾取 → 确认条二次确认 → 写入 manual 坐标；
 *   取消 / Esc 不写入；无地图凭证时回退手工输入弹层；
 * - 我的计划（手机端）：卡片不渲染坐标图标；地图抽屉条目用共享 CoordinateStatus 图标，
 *   点图标 → 地图拾取 → 抽屉内确认条 → 写入 manual 坐标；
 * - 进入编辑态才显示行内编辑与坐标入口；仅查看 / 只读不显示坐标入口。
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  compileTrip,
  normalizeTrip,
  tripPlanContextFromPlan,
  type Trip,
} from '@tripatlas/core';
import type { TripData } from '@tripatlas/core/types';
import {
  ItineraryTab,
  OnlineServicesProvider,
  TripSurface,
  type CapabilityId,
  type ItineraryVersionDetail,
  type OnlineServices,
  type Permissions,
  type Plan,
  type TripShell,
  type TripShellState,
} from '../src/online/index.js';
import { registerMapAdapter, setMapAdapter } from '../src/online/lib/mapAdapter.js';
import { createStubServices } from './support/serviceStubs.js';
import { createNoMapAdapter, createPickMapStub } from './support/mapPickAdapter.js';

const pickMap = createPickMapStub('overlay-pick-map');
const noMap = createNoMapAdapter('overlay-no-map');
const originalMatchMedia = window.matchMedia;

/** 切换视口宽度替身（≤768px = 手机端）。 */
function mockViewport(narrow: boolean): void {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: narrow,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
}

afterEach(() => {
  cleanup();
  window.matchMedia = originalMatchMedia;
});

function makePlan(): Plan {
  return {
    id: 'plan_coord',
    owner_user_id: 'u_owner',
    title: '坐标测试行程',
    origin: '杭州',
    destinations: ['大理'],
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
}

/** 行程作者态：p1 在线解析坐标，p2 / p3 未定位；s2 = p1→p2、s3 = p2→p3。 */
function buildTripV1(): Trip {
  return {
    v: 1,
    title: '坐标测试行程',
    places: {
      p1: {
        name: '长水机场',
        type: 'airport',
        city: '大理',
        coords: { lat: 25.6, lng: 100.1, crs: 'gcj02', precision: 'exact', source: 'provider' },
      },
      p2: { name: '听松客栈', type: 'hotel', city: '大理' },
      p3: { name: '洱海生态廊道', type: 'spot', city: '大理' },
    },
    days: [
      {
        title: '2/5 大理',
        steps: [
          {
            id: 's1',
            place: 'p1',
            slot: 'morning',
            do: '抵达机场',
            move: { mode: 'air', how: '飞机 杭州→大理' },
          },
          {
            id: 's2',
            place: 'p2',
            slot: 'afternoon',
            do: '入住客栈',
            move: { mode: 'taxi', how: '打车去客栈' },
          },
          {
            id: 's3',
            place: 'p3',
            slot: 'evening',
            do: '夜游洱海',
            move: { mode: 'taxi', how: '打车去洱海' },
          },
        ],
      },
    ],
  };
}

function compileVersion(): ItineraryVersionDetail {
  const plan = makePlan();
  const trip = buildTripV1();
  const context = tripPlanContextFromPlan(plan);
  const compiled = compileTrip(normalizeTrip(trip, context), context);
  return {
    id: 'iv_1',
    plan_id: plan.id,
    version_no: 1,
    trip,
    data: compiled.view,
    phases: compiled.phases,
    created_at: '2031-05-01T00:00:00.000Z',
    source: 'import',
    is_active: true,
  };
}

function makePermissions(allowed: boolean, role: Permissions['role'] = 'owner'): Permissions {
  const can = (id: CapabilityId): boolean => allowed && id === 'itinerary:write';
  return {
    role,
    isMember: role !== null,
    isOwner: role === 'owner',
    isAdmin: role === 'admin',
    isParticipant: role === 'participant',
    isSuperAdmin: false,
    capabilities: allowed ? ['itinerary:write'] : [],
    can,
    canEditExpense: () => false,
    canDeleteExpense: () => false,
    members: [],
    userId: 'user-owner',
    loading: false,
    error: null,
    ready: true,
    forbidden: false,
    refresh: async () => undefined,
  };
}

function makeShell(version: ItineraryVersionDetail): TripShell {
  const state: TripShellState = {
    versions: [version],
    version,
    versionId: version.id,
    activeVersion: version,
    isViewingHistory: false,
    restoring: false,
    dayFilter: null,
    collapsed: false,
    focusKeys: [],
    loading: false,
    detailLoading: false,
    error: null,
  };
  return {
    state,
    hostRef: { current: null },
    setDayFilter: () => undefined,
    resetFilters: () => undefined,
    setCollapsed: () => undefined,
    focusKeys: () => undefined,
    selectVersion: () => undefined,
    restoreCurrent: async () => null,
    reload: async () => undefined,
  };
}

function makeServices(): OnlineServices {
  const fail = vi.fn(async (): Promise<never> => {
    throw new Error('not mocked');
  });
  const base = createStubServices(fail);
  const plan = makePlan();
  const context = tripPlanContextFromPlan(plan);
  const saveItineraryVersion = vi.fn(async (input: { trip?: Trip }) => {
    if (!input.trip) throw new Error('missing trip');
    const nextTrip = normalizeTrip(input.trip, context);
    const compiled = compileTrip(nextTrip, context);
    return {
      ...compileVersion(),
      id: 'iv_saved',
      version_no: 2,
      trip: nextTrip,
      data: compiled.view,
      phases: compiled.phases,
    };
  });
  return {
    ...base,
    itinerary: {
      ...base.itinerary,
      saveItineraryVersion,
    },
    members: { ...base.members, listMembers: vi.fn(async () => []) },
    expenses: { ...base.expenses, listExpensesAll: vi.fn(async () => []) },
  };
}

function renderTab(canWrite: boolean, services = makeServices()): ReturnType<typeof render> {
  const plan = makePlan();
  const version = compileVersion();
  return render(
    <OnlineServicesProvider services={services}>
      <ItineraryTab
        planId={plan.id}
        plan={plan}
        permissions={makePermissions(canWrite, canWrite ? 'owner' : 'participant')}
        shell={makeShell(version)}
      />
    </OnlineServicesProvider>,
  );
}

async function savedMapButton(root: ParentNode, services: OnlineServices, key: string, name: string) {
  await waitFor(() => {
    const saved = vi.mocked(services.itinerary.saveItineraryVersion).mock.lastCall?.[0];
    expect(saved).toMatchObject({ trip: { places: {
      [key]: { coords: { precision: 'exact', source: 'manual' } },
    } } });
  });
  const button = await screen.findByRole('button', { name: `在地图上查看${name}` });
  expect(overlayButton(root, 'spot', key)).toBeNull();
  return button;
}

async function enterEditMode(): Promise<void> {
  fireEvent.click(await screen.findByTestId('itinerary-edit-toggle'));
}

function overlayButton(
  root: ParentNode,
  kind: 'spot' | 'segment',
  placeKey: string,
  segmentId?: string,
): HTMLElement | null {
  const segmentFilter = segmentId ? `[data-coord-segment="${segmentId}"]` : '';
  return root.querySelector<HTMLElement>(
    `[data-testid="coord-overlay-btn"][data-coord-kind="${kind}"][data-coord-place="${placeKey}"]${segmentFilter}`,
  );
}

async function waitOverlayButton(
  root: ParentNode,
  kind: 'spot' | 'segment',
  placeKey: string,
  segmentId?: string,
): Promise<HTMLElement> {
  return waitFor(() => {
    const hit = overlayButton(root, kind, placeKey, segmentId);
    expect(hit).not.toBeNull();
    return hit as HTMLElement;
  });
}

/** 等待最新的地图拾取会话（兼容异步建图）。 */
async function waitPickSession(overlay = false) {
  return waitFor(() => {
    const record = overlay ? pickMap.overlayCurrent() : pickMap.current();
    expect(record).not.toBeNull();
    return record!;
  });
}

function mapRow(root: ParentNode, entryId: string): HTMLElement {
  const row = root.querySelector<HTMLElement>(`.ta-map-sheet__row[data-entry-id="${entryId}"]`);
  if (!row) throw new Error(`找不到地图目录条目：${entryId}`);
  return row;
}

function mapRowIcon(row: HTMLElement): HTMLElement {
  const icon = row.querySelector<HTMLElement>('[data-testid="map-entry-geo-status"]');
  if (!icon) throw new Error('条目缺少坐标图标');
  return icon;
}

describe('CoordinateOverlay · TripSurface 静态卡片', () => {
  it('默认不注入图标；只读开关只显示不可点击的状态图标', async () => {
    const data: TripData = compileVersion().data;
    const plain = render(<TripSurface data={data} mode="static" />);
    await waitFor(() => expect(plain.container.querySelector('.livenode')).not.toBeNull());
    expect(plain.container.querySelector('[data-testid="coord-overlay-btn"]')).toBeNull();
    plain.unmount();

    const readOnly = render(<TripSurface data={data} mode="static" readOnlyCoords />);
    const icon = await waitOverlayButton(readOnly.container, 'spot', 'p2');
    expect(icon.tagName).toBe('SPAN');
    expect(icon.getAttribute('role')).toBe('img');
    expect(icon.getAttribute('aria-label')).toBe('未定位');
    fireEvent.click(icon);
    expect(screen.queryByTestId('coord-dialog')).toBeNull();
    expect(readOnly.container.querySelector('button[data-testid="coord-overlay-btn"]')).toBeNull();
  });

  it('可编辑时点击卡片图标回退手工输入弹层（无地图），二次确认后保存；取消不写入', async () => {
    const data: TripData = compileVersion().data;
    const onSave = vi.fn(() => true);
    const { container } = render(
      <TripSurface data={data} mode="static" onSaveCoords={onSave} />,
    );

    // 景点卡片：未定位的 p2 灰色图标可补全，p1 有坐标可修改
    const unresolvedSpot = await waitOverlayButton(container, 'spot', 'p2');
    expect(unresolvedSpot.tagName).toBe('BUTTON');
    expect(unresolvedSpot.getAttribute('aria-label')).toBe('补全坐标');
    expect(unresolvedSpot.getAttribute('title')).toBe('补全坐标');
    expect(unresolvedSpot.getAttribute('data-geo-status')).toBe('unresolved');
    expect(unresolvedSpot.getAttribute('data-ta-overlay')).toBe('coord');
    expect(unresolvedSpot.getAttribute('data-ti-edit')).toBe('coord');
    expect(unresolvedSpot.closest('.nodebody')).not.toBeNull();
    // 缺失坐标在卡片上直接带文字标识，不再只靠不可见的悬浮图标区分
    expect(unresolvedSpot.textContent).toBe('未定位');
    expect(unresolvedSpot.closest('.nodebody')?.classList.contains('ta-coord-card--labeled')).toBe(true);
    const locatedSpot = overlayButton(container, 'spot', 'p1');
    expect(locatedSpot?.getAttribute('aria-label')).toBe('修改坐标');
    expect(locatedSpot?.getAttribute('data-coord-source')).toBe('provider');
    expect(locatedSpot?.textContent).toBe('');

    // 点击：静态视图无地图 → 手工输入弹层（不出现地图确认条）
    fireEvent.click(unresolvedSpot);
    const dialog = await screen.findByTestId('coord-dialog');
    expect(dialog.getAttribute('aria-label')).toContain('听松客栈');
    expect(screen.getByTestId('coord-manual-hint').textContent).toContain('经纬度');
    expect(screen.queryByTestId('coord-pick-bar')).toBeNull();
    fireEvent.click(screen.getByTestId('coord-cancel'));
    expect(screen.queryByTestId('coord-dialog')).toBeNull();
    expect(onSave).not.toHaveBeenCalled();

    // 再次打开：手输经纬度 → 下一步 → 确认保存
    fireEvent.click(unresolvedSpot);
    await screen.findByTestId('coord-dialog');
    fireEvent.change(screen.getByTestId('coord-lat'), { target: { value: '25.61' } });
    fireEvent.change(screen.getByTestId('coord-lng'), { target: { value: '100.11' } });
    fireEvent.click(screen.getByTestId('coord-next'));
    expect(screen.getByTestId('coord-old').textContent).toBe('未定位');
    expect(screen.getByTestId('coord-new').textContent).toBe('25.610000, 100.110000');
    fireEvent.click(screen.getByTestId('coord-confirm'));
    expect(onSave).toHaveBeenCalledWith('p2', { lat: 25.61, lng: 100.11 });
    expect(screen.queryByTestId('coord-dialog')).toBeNull();

    // 交通卡片 s2：起点 p1 有坐标、终点 p2 未定位 → 图标代表缺坐标的终点，并可切换两端
    const segmentButton = await waitOverlayButton(container, 'segment', 'p2', 's2');
    expect(segmentButton.getAttribute('data-coord-related')).toBe('p1,p2');
    expect(segmentButton.getAttribute('data-coord-from')).toBe('p1');
    expect(segmentButton.getAttribute('data-coord-to')).toBe('p2');
    expect(segmentButton.closest('.mini')).not.toBeNull();
    fireEvent.click(segmentButton);
    await screen.findByTestId('coord-dialog');
    const tabs = screen.getAllByTestId('coord-tab');
    expect(tabs).toHaveLength(2);
    expect(tabs[0]!.textContent).toContain('起点');
    expect(tabs[0]!.textContent).toContain('长水机场');
    expect(tabs[1]!.textContent).toContain('终点');
    expect(tabs[1]!.textContent).toContain('听松客栈');
    expect(tabs[1]!.getAttribute('aria-selected')).toBe('true');
    fireEvent.click(tabs[0]!);
    expect((screen.getByTestId('coord-lat') as HTMLInputElement).value).toBe('25.6');
    fireEvent.click(screen.getByTestId('coord-cancel'));
  });
});

describe('ItineraryTab · 桌面端内联地图拾取', () => {
  afterEach(() => {
    window.matchMedia = originalMatchMedia;
    pickMap.reset();
  });

  it('点击未定位卡片图标 → 页内地图拾取 → 确认条二次确认 → 写入 manual 坐标；取消不写入', async () => {
    registerMapAdapter(pickMap.adapter);
    setMapAdapter('overlay-pick-map');
    const services = makeServices();
    const { container } = renderTab(true, services);
    await enterEditMode();
    const spotButton = await waitOverlayButton(container, 'spot', 'p2');
    expect(spotButton.getAttribute('aria-label')).toBe('补全坐标');
    expect(spotButton.getAttribute('data-geo-status')).toBe('unresolved');
    const instance = await waitFor(() => {
      const hit = pickMap.maps[pickMap.maps.length - 1];
      expect(hit).toBeDefined();
      return hit!.instance;
    });

    // 点击图标：进入地图拾取并出现确认条（不是地图选点弹窗）。
    // 目标未定位（地图上没有可聚焦的点）时不请求地图聚焦：否则适配器找不到 marker 会回退到全程视野，用户当前视角被重置。
    fireEvent.click(spotButton);
    const bar = await screen.findByTestId('coord-pick-bar');
    expect(bar.getAttribute('data-coord-variant')).toBe('floating');
    expect(screen.queryByTestId('coord-dialog')).toBeNull();
    expect(container.querySelector('.ta-mapview--picking')).not.toBeNull();
    expect(instance.focus).not.toHaveBeenCalledWith(['p2']);
    expect(screen.getByTestId('coord-pick-place').textContent).toContain('听松客栈');
    expect(screen.getByTestId('coord-pick-old').textContent).toBe('未定位');
    expect(screen.getByTestId('coord-pick-new').textContent).toBe('点击地图选择位置');
    expect((screen.getByTestId('coord-pick-confirm') as HTMLButtonElement).disabled).toBe(true);

    // 地图点击拾取：临时标记 + 新坐标 + 确认按钮可用
    const session = await waitPickSession();
    expect(session.options.marker ?? null).toBeNull();
    act(() => session.click({ lat: 25.61, lng: 100.11 }));
    await waitFor(() =>
      expect(screen.getByTestId('coord-pick-new').textContent).toBe('25.610000, 100.110000'),
    );
    expect((screen.getByTestId('coord-pick-confirm') as HTMLButtonElement).disabled).toBe(false);

    // 取消不写入
    fireEvent.click(screen.getByTestId('coord-pick-cancel'));
    await waitFor(() => expect(screen.queryByTestId('coord-pick-bar')).toBeNull());
    expect(screen.queryByTestId('coord-dialog')).toBeNull();
    expect(container.querySelector('.ta-mapview--picking')).toBeNull();
    expect(session.closed).toBe(true);
    expect(overlayButton(container, 'spot', 'p2')?.getAttribute('data-geo-status')).toBe('unresolved');
    // 取消不写入：未产生保存，不出现已保存 / 保存中 / 失败提示。
    expect(screen.queryByTestId('itinerary-edit-saved')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-saving')).toBeNull();

    // 再次进入并确认保存
    fireEvent.click(spotButton);
    await screen.findByTestId('coord-pick-bar');
    const nextSession = await waitFor(() => {
      const hit = pickMap.open()[pickMap.open().length - 1];
      expect(hit).toBeDefined();
      return hit!;
    });
    act(() => nextSession.click({ lat: 25.61, lng: 100.11 }));
    await waitFor(() =>
      expect((screen.getByTestId('coord-pick-confirm') as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(screen.getByTestId('coord-pick-confirm'));
    await waitFor(() => expect(screen.queryByTestId('coord-pick-bar')).toBeNull());
    fireEvent.click(await savedMapButton(container, services, 'p2', '听松客栈'));
    expect(await within(screen.getByLabelText('行程站点')).findByRole('button', { name: '修改坐标' })).toBeTruthy();
    // 地图内改坐标确认即自动保存，不依赖外部「保存」：落库后无未保存改动，保存按钮保持禁用。
    expect(screen.getByTestId('itinerary-edit-saved').textContent).toBe('已保存');
    expect(screen.queryByTestId('itinerary-edit-saving')).toBeNull();
    expect((screen.getByTestId('itinerary-edit-save') as HTMLButtonElement).disabled).toBe(true);
  });

  it('交通卡片两端都可补 / 改：缺失端优先，确认条可切换起点 / 终点', async () => {
    registerMapAdapter(pickMap.adapter);
    setMapAdapter('overlay-pick-map');
    const services = makeServices();
    const { container } = renderTab(true, services);
    await enterEditMode();
    const segmentButton = await waitOverlayButton(container, 'segment', 'p2', 's2');
    expect(segmentButton.getAttribute('data-coord-place')).toBe('p2');
    expect(segmentButton.getAttribute('aria-label')).toBe('补全坐标');

    fireEvent.click(segmentButton);
    const bar = await screen.findByTestId('coord-pick-bar');
    expect(bar.getAttribute('data-coord-variant')).toBe('floating');
    await waitPickSession();
    expect(container.querySelector('.ta-mapview--picking')).not.toBeNull();

    // 缺失端优先：默认停在终点 p2
    const targets = screen.getAllByTestId('coord-pick-target');
    expect(targets).toHaveLength(2);
    expect(targets[0]!.textContent).toContain('起点');
    expect(targets[0]!.textContent).toContain('长水机场');
    expect(targets[1]!.textContent).toContain('终点');
    expect(targets[1]!.textContent).toContain('听松客栈');
    expect(targets[1]!.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('coord-pick-place').textContent).toContain('终点 · 听松客栈');
    expect(screen.getByTestId('coord-pick-old').textContent).toBe('未定位');

    // 切到起点 p1（已有在线解析坐标）：候选清空、原坐标与覆盖提示更新
    fireEvent.click(targets[0]!);
    expect(screen.getByTestId('coord-pick-place').textContent).toContain('起点 · 长水机场');
    expect(screen.getByTestId('coord-pick-old').textContent).toContain('25.600000, 100.100000');
    expect(screen.getByTestId('coord-pick-old').textContent).toContain('在线解析');
    expect(screen.getByTestId('coord-pick-overwrite-note').textContent).toContain('改记为手动标点');
    expect((screen.getByTestId('coord-pick-confirm') as HTMLButtonElement).disabled).toBe(true);

    const session = await waitPickSession();
    act(() => session.click({ lat: 25.62, lng: 100.12 }));
    await waitFor(() =>
      expect(screen.getByTestId('coord-pick-new').textContent).toBe('25.620000, 100.120000'),
    );
    fireEvent.click(screen.getByTestId('coord-pick-confirm'));

    await waitFor(() => expect(screen.queryByTestId('coord-pick-bar')).toBeNull());
    fireEvent.click(await savedMapButton(container, services, 'p1', '长水机场'));

    // 再次打开起点确认坐标已更新，且再次进入时不再显示旧候选
    fireEvent.click(await within(screen.getByLabelText('行程站点')).findByRole('button', { name: '修改坐标' }));
    await screen.findByTestId('coord-pick-bar');
    expect(screen.getByTestId('coord-pick-old').textContent).toContain('25.620000, 100.120000');
    expect(screen.getByTestId('coord-pick-new').textContent).toBe('点击地图选择位置');
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('coord-pick-bar')).toBeNull());
  });

  it('无地图凭证时回退到手工输入弹层（不内嵌地图），二次确认后仍写入 manual 坐标', async () => {
    registerMapAdapter(noMap);
    setMapAdapter('overlay-no-map');
    const services = makeServices();
    const { container } = renderTab(true, services);
    await enterEditMode();
    const spotButton = await waitOverlayButton(container, 'spot', 'p2');
    fireEvent.click(spotButton);

    const dialog = await screen.findByTestId('coord-dialog');
    expect(container.querySelector('.ta-mapview--picking')).toBeNull();
    expect(screen.queryByTestId('coord-pick-bar')).toBeNull();
    expect(screen.queryByTestId('coordinate-picker')).toBeNull();
    expect(screen.getByTestId('coord-manual-hint').textContent).toContain('经纬度');

    fireEvent.change(screen.getByTestId('coord-lat'), { target: { value: '25.61' } });
    fireEvent.change(screen.getByTestId('coord-lng'), { target: { value: '100.11' } });
    fireEvent.click(screen.getByTestId('coord-next'));
    expect(dialog.getAttribute('data-coord-step')).toBe('confirm');
    fireEvent.click(screen.getByTestId('coord-confirm'));
    await waitFor(() => expect(screen.queryByTestId('coord-dialog')).toBeNull());
    await savedMapButton(container, services, 'p2', '听松客栈');
  });

  it('只读用户没有编辑开关，也不显示坐标入口', async () => {
    const { container } = renderTab(false);
    await waitFor(() => expect(container.querySelector('.livenode')).not.toBeNull());
    expect(container.querySelector('[data-testid="coord-overlay-btn"]')).toBeNull();
    expect(container.querySelector('[data-testid="itinerary-edit-toggle"]')).toBeNull();
    expect(screen.queryByTestId('coord-dialog')).toBeNull();
  });
});

describe('ItineraryTab · 手机端地图抽屉坐标编辑', () => {
  afterEach(() => {
    window.matchMedia = originalMatchMedia;
    pickMap.reset();
  });

  it('卡片不渲染坐标图标；地图抽屉用 CoordinateStatus 图标，点图标 → 地图拾取 → 抽屉内确认写入', async () => {
    mockViewport(true);
    registerMapAdapter(pickMap.adapter);
    setMapAdapter('overlay-pick-map');
    const { container } = renderTab(true);
    await enterEditMode();

    // 手机端卡片上不渲染 CoordinateOverlay 图标（未打开地图时保持干净）
    await waitFor(() => expect(container.querySelector('.livenode')).not.toBeNull());
    expect(container.querySelector('[data-testid="coord-overlay-btn"]')).toBeNull();
    expect(screen.queryByTestId('trip-map-overlay')).toBeNull();

    // 打开地图浮层
    fireEvent.click(screen.getByTestId('itinerary-map-toggle'));
    const overlay = await screen.findByTestId('trip-map-overlay');
    const sheet = await screen.findByTestId('trip-map-sheet');
    expect(overlay.querySelector('[data-testid="coord-overlay-btn"]')).toBeNull();

    // 旧文字标签与未定位列表已移除
    expect(screen.queryByTestId('map-unresolved-list')).toBeNull();
    expect(screen.queryByTestId('map-unresolved-edit')).toBeNull();
    expect(screen.queryByTestId('map-unresolved-pending')).toBeNull();
    expect(sheet.textContent).not.toContain('未定位地点');
    expect(sheet.textContent).not.toContain('待补全');
    expect(sheet.textContent).not.toContain('精确');

    // 条目右侧共享 CoordinateStatus 图标：已有坐标=修改，缺失=补全
    const unresolvedRow = mapRow(overlay, 'spot:p2');
    const unresolvedIcon = mapRowIcon(unresolvedRow);
    expect(unresolvedIcon.getAttribute('data-geo-status')).toBe('unresolved');
    expect(unresolvedIcon.getAttribute('aria-label')).toBe('补全坐标');
    expect(unresolvedIcon.tagName).toBe('BUTTON');
    expect(unresolvedIcon.getAttribute('data-coord-source')).toBeNull();
    expect(unresolvedIcon.textContent).toBe('未定位');
    const locatedRow = mapRow(overlay, 'spot:p1');
    const locatedIcon = mapRowIcon(locatedRow);
    expect(locatedIcon.getAttribute('data-geo-status')).toBe('exact');
    expect(locatedIcon.getAttribute('aria-label')).toBe('修改坐标');
    expect(locatedIcon.getAttribute('data-coord-source')).toBe('provider');
    expect(locatedIcon.textContent).toBe('');
    // 目录条目本身仍可点击定位（图标是兄弟元素，不嵌套在条目按钮里）
    expect(mapRow(overlay, 'spot:p1').querySelector('[data-testid="map-directory-item"]')).not.toBeNull();
    expect(unresolvedRow.querySelector('[data-testid="map-directory-item"]')).not.toBeNull();

    // 点图标：进入地图拾取模式，抽屉顶部出现二次确认条（不再把未定位条目设为当前聚焦点，避免地图回退全程视野）
    fireEvent.click(unresolvedIcon);
    const pickBar = await screen.findByTestId('coord-pick-bar');
    expect(pickBar.getAttribute('data-coord-variant')).toBe('inline');
    expect(screen.getByTestId('map-sheet-pick').contains(pickBar)).toBe(true);
    expect(screen.queryByTestId('coord-dialog')).toBeNull();
    expect(mapRow(overlay, 'spot:p2').getAttribute('data-active')).toBeNull();
    // 未定位时目录条目置灰，但坐标图标仍可点击补全
    expect(
      (mapRow(overlay, 'spot:p2').querySelector('[data-testid="map-directory-item"]') as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(screen.getByTestId('coord-pick-place').textContent).toContain('听松客栈');
    expect(screen.getByTestId('coord-pick-old').textContent).toBe('未定位');
    expect((screen.getByTestId('coord-pick-confirm') as HTMLButtonElement).disabled).toBe(true);

    const session = await waitPickSession(true);
    expect(overlay.querySelector('.ta-mapview--picking')).not.toBeNull();
    act(() => session.click({ lat: 25.63, lng: 100.13 }));
    await waitFor(() =>
      expect(screen.getByTestId('coord-pick-new').textContent).toBe('25.630000, 100.130000'),
    );
    expect((screen.getByTestId('coord-pick-confirm') as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByTestId('coord-pick-confirm'));
    await waitFor(() => expect(screen.queryByTestId('coord-pick-bar')).toBeNull());
    // 确认后条目图标变为「已有坐标可修改」且来源 manual
    await waitFor(() => {
      const icon = mapRowIcon(mapRow(overlay, 'spot:p2'));
      expect(icon.getAttribute('data-geo-status')).toBe('exact');
      expect(icon.getAttribute('data-coord-source')).toBe('manual');
      expect(icon.getAttribute('aria-label')).toBe('修改坐标');
    });
    // 手机全屏地图抽屉里确认坐标同样自动保存，不留在外部编辑缓冲等待保存。
    await waitFor(() => expect(screen.queryByTestId('itinerary-edit-saving')).toBeNull());
    expect((screen.getByTestId('itinerary-edit-save') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByTestId('coord-dialog')).toBeNull();
  });

  it('交通段条目图标：两端都可补 / 改，抽屉确认条可切换起点 / 终点', async () => {
    mockViewport(true);
    registerMapAdapter(pickMap.adapter);
    setMapAdapter('overlay-pick-map');
    const { container } = renderTab(true);
    await enterEditMode();
    await waitFor(() => expect(container.querySelector('.livenode')).not.toBeNull());
    fireEvent.click(screen.getByTestId('itinerary-map-toggle'));
    const overlay = await screen.findByTestId('trip-map-overlay');

    const segmentRow = mapRow(overlay, 'segment:s2');
    const segmentIcon = mapRowIcon(segmentRow);
    expect(segmentIcon.getAttribute('aria-label')).toBe('补全坐标');
    fireEvent.click(segmentIcon);

    await screen.findByTestId('coord-pick-bar');
    const targets = screen.getAllByTestId('coord-pick-target');
    expect(targets).toHaveLength(2);
    expect(targets[0]!.textContent).toContain('起点');
    expect(targets[1]!.textContent).toContain('终点');
    expect(targets[1]!.getAttribute('aria-selected')).toBe('true');
    expect(mapRow(overlay, 'segment:s2').getAttribute('data-active')).toBeNull();
    await waitPickSession(true);

    // 切到起点并拾取确认
    fireEvent.click(targets[0]!);
    expect(screen.getByTestId('coord-pick-old').textContent).toContain('在线解析');
    const session = await waitPickSession(true);
    act(() => session.click({ lat: 25.64, lng: 100.14 }));
    await waitFor(() =>
      expect((screen.getByTestId('coord-pick-confirm') as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(screen.getByTestId('coord-pick-confirm'));
    await waitFor(() => expect(screen.queryByTestId('coord-pick-bar')).toBeNull());
    await waitFor(() => {
      const icon = mapRowIcon(mapRow(overlay, 'spot:p1'));
      expect(icon.getAttribute('data-coord-source')).toBe('manual');
    });
  });
});
