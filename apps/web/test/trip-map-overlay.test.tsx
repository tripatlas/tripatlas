import { withTestServices } from './support/webHarness';
/**
 * 窄屏全屏地图浮层：跳转目录、选中同步、收起与退出；只读用户也保留地图入口。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { TripSurface } from '@tripatlas/ui/online';
import { buildReferenceTrip } from './support/data/referenceTrip';
import type { MapPayload } from '@tripatlas/core/renderer';

const captured = vi.hoisted(() => ({
  spotKey: '',
  activeSegmentId: '',
  filter: undefined as { day_no?: number; category?: string } | undefined,
  placeCardTitle: '',
}));

vi.mock('../../../packages/ui/src/online/components/MapView', () => ({
  MapView: (props: {
    spotKey?: string;
    activeSegmentId?: string;
    filter?: { day_no?: number; category?: string };
    placeCard?: { title?: string };
    payload: MapPayload | null;
  }) => {
    captured.spotKey = props.spotKey ?? '';
    captured.activeSegmentId = props.activeSegmentId ?? '';
    captured.filter = props.filter;
    captured.placeCardTitle = props.placeCard?.title ?? '';
    return <div data-testid="mock-map" />;
  },
}));

vi.mock('../src/services/http/onlineApi', () => ({
  listExpenses: vi.fn(async () => []),
  listExpensesAll: vi.fn(async () => []),
  listDrafts: vi.fn(async () => []),
  computeShares: vi.fn(() => []),
  createExpense: vi.fn(async () => undefined),
  sharesToRecord: vi.fn(() => ({})),
  listVersions: vi.fn(async () => []),
  listMembers: vi.fn(async () => []),
  saveItineraryVersion: vi.fn(async () => undefined),
  restoreItineraryVersion: vi.fn(async () => undefined),
}));

const { ItineraryTab: SharedItineraryTab } = await import('@tripatlas/ui/online');
const ItineraryTab = withTestServices(SharedItineraryTab);
const { buildEditTrip, makePermissions, makePlan, makeShell, makeVersion } =
  await import('./support/editHarness');

/** 受控挂载地图浮层（配合关闭回调）。 */
function renderOverlay(onClose: () => void): ReturnType<typeof render> {
  const trip = buildReferenceTrip();
  return render(
    <TripSurface data={trip} mapOpen onMapClose={onClose} />,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  window.history.replaceState({}, '');
});

describe('全屏地图浮层', () => {
  it('按天展示带标签的交通段与景点名称，点条目后地图聚焦', async () => {
    const trip = buildReferenceTrip();
    const onClose = vi.fn();
    render(<TripSurface data={trip} mapOpen onMapClose={onClose} />);

    const overlay = await screen.findByTestId('trip-map-overlay');
    expect(overlay.getAttribute('role')).toBe('dialog');
    const sheet = screen.getByTestId('trip-map-sheet');
    expect(sheet.textContent).toContain('行程跳转');

    const items = screen.getAllByTestId('map-directory-item');
    expect(items.length).toBeGreaterThan(0);

    const segment = items.find((item) => item.getAttribute('data-entry-kind') === 'segment');
    expect(segment).toBeDefined();
    expect(segment!.querySelector('.ta-map-sheet__tag')?.textContent).not.toBe('');
    expect(segment!.querySelector('.ta-map-sheet__tag')?.textContent).not.toBe('undefined');
    expect(segment!.textContent).toContain('→');

    const spot = items.find((item) => item.getAttribute('data-entry-kind') === 'spot');
    expect(spot).toBeDefined();

    fireEvent.click(segment!);
    expect(captured.spotKey).toBe('');
    expect(captured.activeSegmentId).toBe(
      (segment!.closest('[data-entry-id]')!.getAttribute('data-entry-id') ?? '').replace(/^segment:/, ''),
    );
    expect(captured.activeSegmentId).not.toBe('');
    expect(segment!.getAttribute('data-active')).toBe('true');
    expect(
      screen.getAllByTestId('map-directory-item').filter((item) => item.getAttribute('data-active') === 'true'),
    ).toHaveLength(1);

    fireEvent.click(spot!);
    expect(captured.spotKey).not.toBe('');
    expect(captured.activeSegmentId).toBe('');
    expect(spot!.getAttribute('data-active')).toBe('true');
    expect(captured.placeCardTitle).not.toBe('');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('浮层日期条只影响浮层：继承外层日期、不带入费用筛选、切天清选中且不回写外层', async () => {
    const trip = buildReferenceTrip();
    const { rerender } = render(<TripSurface data={trip} mapOpen={false} />);
    act(() => {
      document.dispatchEvent(
        new CustomEvent('trip:filter', { detail: { day_no: 1, category: '餐饮' } }),
      );
    });
    rerender(<TripSurface data={trip} mapOpen />);

    const days = await screen.findByTestId('trip-map-days');
    expect(days.querySelector<HTMLButtonElement>('[data-day-no="1"]')!.textContent).toBe('D1');
    expect(days.querySelector<HTMLButtonElement>('[data-day-no="1"]')!.getAttribute('aria-pressed')).toBe('true');
    // 浮层只继承日期，不带入费用类型筛选。
    expect(captured.filter).toEqual({ day_no: 1 });
    expect(
      screen.getAllByTestId('map-directory-item').every((item) => item.getAttribute('data-entry-day') === '1'),
    ).toBe(true);

    const segment = screen
      .getAllByTestId('map-directory-item')
      .find((item) => item.getAttribute('data-entry-kind') === 'segment')!;
    fireEvent.click(segment);
    expect(captured.activeSegmentId).not.toBe('');

    const filterEvents: Event[] = [];
    const onFilter = (event: Event): void => {
      filterEvents.push(event);
    };
    document.addEventListener('trip:filter', onFilter);
    try {
      fireEvent.click(days.querySelector<HTMLButtonElement>('[data-day-no="2"]')!);
      expect(captured.activeSegmentId).toBe('');
      expect(captured.filter).toEqual({ day_no: 2 });
      expect(
        screen.getAllByTestId('map-directory-item').every((item) => item.getAttribute('data-entry-day') === '2'),
      ).toBe(true);
      expect(filterEvents).toHaveLength(0);
    } finally {
      document.removeEventListener('trip:filter', onFilter);
    }

    // 关闭重开重新继承外层日期，证明浮层内的日期没有写回外层。
    rerender(<TripSurface data={trip} mapOpen={false} />);
    rerender(<TripSurface data={trip} mapOpen />);
    const reopened = await screen.findByTestId('trip-map-days');
    expect(reopened.querySelector<HTMLButtonElement>('[data-day-no="1"]')!.getAttribute('aria-pressed')).toBe('true');
    expect(captured.filter).toEqual({ day_no: 1 });
  });

  it('单日目录收起再展开保留筛选，切回全部能恢复完整目录，不关闭地图浮层', async () => {
    const onClose = vi.fn();
    renderOverlay(onClose);

    const body = await screen.findByTestId('trip-map-directory');
    expect(body.hasAttribute('hidden')).toBe(false);
    const total = screen.getAllByTestId('map-directory-item').length;
    const dayButton = (day: number) => screen.getByTestId('trip-map-days')
      .querySelector<HTMLButtonElement>(`[data-day-no="${day}"]`)!;
    fireEvent.click(dayButton(1));
    const filtered = screen.getAllByTestId('map-directory-item').length;
    expect(filtered).toBeLessThan(total);
    const toggle = screen.getByTestId('trip-map-sheet-toggle');
    fireEvent.click(toggle);
    expect(body.hasAttribute('hidden')).toBe(true);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    expect(body.hasAttribute('hidden')).toBe(false);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(dayButton(1).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getAllByTestId('map-directory-item')).toHaveLength(filtered);
    fireEvent.click(dayButton(0));
    expect(screen.getAllByTestId('map-directory-item')).toHaveLength(total);
    expect(screen.getByTestId('trip-map-overlay').getAttribute('data-collapsed')).toBe('false');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('关闭按钮与 Esc 通过历史返回退出浮层', async () => {
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    const onClose = vi.fn();
    renderOverlay(onClose);

    await screen.findByTestId('trip-map-overlay');
    fireEvent.click(screen.getByTestId('trip-map-close'));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(back).toHaveBeenCalledTimes(1);
    expect(window.history.state?.__taMapOverlay).toBe(true);
  });

  it('打开时聚焦浮层并让背景 inert，卸载后恢复背景与之前焦点', async () => {
    const trigger = document.createElement('button');
    trigger.textContent = '打开地图';
    document.body.appendChild(trigger);
    trigger.focus();
    const { container, unmount } = renderOverlay(vi.fn());
    const overlay = await screen.findByTestId('trip-map-overlay');
    await waitFor(() => expect(overlay.contains(document.activeElement)).toBe(true));
    expect(overlay.getAttribute('tabindex')).toBe('-1');
    expect(trigger.hasAttribute('inert')).toBe(true);
    expect(container.hasAttribute('inert')).toBe(true);

    unmount();
    expect(trigger.hasAttribute('inert')).toBe(false);
    expect(container.hasAttribute('inert')).toBe(false);
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it('外部卸载不调用 history.back，并原地清理当前历史的浮层标记', async () => {
    window.history.replaceState({ keep: true }, '');
    const back = vi.spyOn(window.history, 'back');
    const { rerender } = render(
      <TripSurface data={buildReferenceTrip()} mapOpen onMapClose={vi.fn()} />,
    );
    await screen.findByTestId('trip-map-overlay');
    expect(window.history.state?.__taMapOverlay).toBe(true);

    rerender(<TripSurface data={buildReferenceTrip()} mapOpen={false} onMapClose={vi.fn()} />);
    await waitFor(() => expect(screen.queryByTestId('trip-map-overlay')).toBeNull());
    expect(back).not.toHaveBeenCalled();
    expect(window.history.state).toMatchObject({ keep: true });
    expect(window.history.state?.__taMapOverlay).toBeUndefined();
  });

  it('没有坐标的条目置灰不可点击，条目右侧用 CoordinateStatus 图标表示未定位', async () => {
    const trip = buildReferenceTrip();
    trip.places = trip.places.map((place) => ({ ...place, lat: undefined, lng: undefined }));
    const targetKey = trip.days[0]!.place_keys[0]!;
    const target = trip.places.find((place) => place.key === targetKey)!;
    target.geo_status = 'unresolved';
    render(<TripSurface data={trip} mapOpen />);
    const items = await screen.findAllByTestId('map-directory-item');
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((item) => (item as HTMLButtonElement).disabled)).toBe(true);

    // 抽屉目录不再单列「未定位地点」清单：坐标状态改由条目右侧共享 CoordinateStatus 图标表示
    expect(screen.queryByTestId('map-unresolved-list')).toBeNull();
    expect(screen.queryByTestId('map-unresolved-edit')).toBeNull();
    expect(screen.queryByTestId('map-unresolved-pending')).toBeNull();
    const sheet = screen.getByTestId('trip-map-sheet');
    expect(sheet.textContent).not.toContain('未定位地点');
    expect(sheet.textContent).not.toContain('待补全');

    const icons = screen.getAllByTestId('map-entry-geo-status');
    expect(icons.length).toBeGreaterThan(0);
    expect(icons.every((el) => el.getAttribute('data-geo-status') === 'unresolved')).toBe(true);
    expect(icons.every((el) => el.getAttribute('aria-label') === '未定位')).toBe(true);
  });

  it('可编辑时点击条目坐标图标进入地图拾取，并在抽屉内显示二次确认条', async () => {
    const trip = buildReferenceTrip();
    const targetKey = trip.days[0]!.place_keys[0]!;
    const target = trip.places.find((place) => place.key === targetKey)!;
    target.lat = undefined;
    target.lng = undefined;
    target.geo_status = 'unresolved';
    const onSaveCoords = vi.fn(() => true);
    render(<TripSurface data={trip} mapOpen onSaveCoords={onSaveCoords} />);
    await screen.findAllByTestId('map-directory-item');

    const icon = document.querySelector<HTMLElement>(
      `.ta-map-sheet__coord[data-coord-place="${targetKey}"] [data-testid="map-entry-geo-status"]`,
    );
    expect(icon).not.toBeNull();
    expect(icon!.getAttribute('aria-label')).toBe('补全坐标');
    fireEvent.click(icon!);

    const bar = await screen.findByTestId('coord-pick-bar');
    expect(bar.getAttribute('data-coord-variant')).toBe('inline');
    expect(screen.getByTestId('map-sheet-pick').contains(bar)).toBe(true);
    expect(screen.getByTestId('coord-pick-place').textContent).toContain(target.name);
    expect(screen.getByTestId('coord-pick-old').textContent).toBe('未定位');
    expect(screen.queryByTestId('coord-dialog')).toBeNull();
    expect(onSaveCoords).not.toHaveBeenCalled();
  });
});

describe('行程操作条地图入口', () => {
  function renderTab(allowed: boolean, active = true) {
    const shell = makeShell(makeVersion(buildEditTrip()));
    return render(
      <ItineraryTab
        planId="plan_map"
        plan={makePlan()}
        permissions={makePermissions(allowed, allowed ? 'owner' : 'participant')}
        shell={shell}
        active={active}
      />,
    );
  }

  it('有编辑权限时地图与编辑开关同在行程操作槽；默认仅查看，点编辑后出现取消 / 保存且未修改不显示保存提示', async () => {
    const { container } = renderTab(true);
    const bar = container.querySelector('[data-testid="itinerary-map-bar"]');
    expect(bar).not.toBeNull();
    expect(bar!.querySelector('[data-testid="itinerary-map-toggle"]')).not.toBeNull();
    const toggle = bar!.querySelector<HTMLElement>('[data-testid="itinerary-edit-toggle"]');
    expect(toggle).not.toBeNull();
    expect(toggle!.getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByTestId('itinerary-save-bar')).toBeNull();

    fireEvent.click(toggle!);
    // 进入编辑态后工具栏改为取消 / 保存（「编辑」开关收起），保存按钮在无改动时禁用。
    expect(bar!.querySelector('[data-testid="itinerary-edit-toggle"]')).toBeNull();
    expect(bar!.querySelector('[data-testid="itinerary-map-toggle"]')).not.toBeNull();
    expect(screen.getByTestId('itinerary-edit-cancel')).toBeTruthy();
    expect((screen.getByTestId('itinerary-edit-save') as HTMLButtonElement).disabled).toBe(true);
    // 进入编辑但未修改时不常驻「已保存」提示。
    expect(screen.queryByTestId('itinerary-save-bar')).toBeNull();

    fireEvent.click(screen.getByTestId('itinerary-map-toggle'));
    expect(await screen.findByTestId('trip-map-overlay')).toBeTruthy();
    // 浮层打开时页内地图实例不挂载，避免双实例。
    expect(screen.queryAllByTestId('mock-map')).toHaveLength(1);
  });

  it('只读用户操作条只有地图按钮，没有任何编辑控件', () => {
    const { container } = renderTab(false);
    expect(container.querySelector('[data-testid="itinerary-map-toggle"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="itinerary-edit-toggle"]')).toBeNull();
    expect(container.querySelector('[data-testid="itinerary-edit-undo"]')).toBeNull();
    expect(container.querySelector('[data-testid="itinerary-save-bar"]')).toBeNull();
  });

  it('行程分区失活时关闭地图浮层并清理历史标记', async () => {
    window.history.replaceState({ from: 'itinerary' }, '');
    const shell = makeShell(makeVersion(buildEditTrip()));
    const props = {
      planId: 'plan_map',
      plan: makePlan(),
      permissions: makePermissions(true, 'owner'),
      shell,
    };
    const { rerender } = render(<ItineraryTab {...props} active />);
    fireEvent.click(screen.getByTestId('itinerary-map-toggle'));
    await screen.findByTestId('trip-map-overlay');
    expect(window.history.state?.__taMapOverlay).toBe(true);

    rerender(<ItineraryTab {...props} active={false} />);
    await waitFor(() => expect(screen.queryByTestId('trip-map-overlay')).toBeNull());
    expect(window.history.state).toMatchObject({ from: 'itinerary' });
    expect(window.history.state?.__taMapOverlay).toBeUndefined();
  });
});
