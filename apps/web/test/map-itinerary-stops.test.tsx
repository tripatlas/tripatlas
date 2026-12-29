import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { buildMapPayload, type MapPayload } from '@tripatlas/core/renderer';
import { MapView, registerMapAdapter, setMapAdapter, type MapAdapter } from '@tripatlas/ui/online';
import { TripMapOverlay } from '../../../packages/ui/src/online/components/TripMapOverlay';
import { buildReferenceTrip } from './support/data/referenceTrip';
import { buildEditTrip } from './support/editHarness';

const days = [{ day_no: 1, place_keys: ['a', 'b', 'c', 'd', 'e'] }];
const longName = '山间小路'.repeat(35);
const payload: MapPayload = {
  ...buildMapPayload(buildReferenceTrip()),
  places: [
    { key: 'a', name: '南门', type: 'spot', lat: 25, lng: 102 },
    { key: 'b', name: '北门', type: 'spot', lat: 25, lng: 102.1 },
    { key: 'c', name: '东门', type: 'spot', lat: 25, lng: 102.2 },
    { key: 'd', name: '北门', type: 'spot', lat: 25, lng: 102.1 },
    { key: 'e', name: longName, type: 'spot' },
  ],
  segments: ['ab', 'bc', 'cd'].map((id) => ({
    id, day_no: 1, mode: 'walk', from_key: id[0]!, to_key: id[1]!, from: {}, to: {},
  })),
};

afterEach(() => {
  cleanup();
  setMapAdapter('tencent');
  vi.restoreAllMocks();
  window.history.replaceState({}, '');
});

function setup(enableMap = false) {
  const view = vi.fn();
  const back = vi.fn();
  const pick = vi.fn();
  function Controlled() {
    const [spot, setSpot] = useState('');
    return <MapView payload={payload} itineraryDays={days} enableMap={enableMap} spotKey={spot}
      onSelectPlace={setSpot} onClearSpot={() => setSpot('')} onViewStop={view} onReturnToTrip={back} onPickPoint={pick} />;
  }
  const { container } = render(<Controlled />);
  const active = () => Array.from(container.querySelectorAll('[data-line-active=true]'), (el) => el.getAttribute('data-line-id'));
  return { active, view, back, pick, container };
}

const button = (name: RegExp | string) => screen.getByRole('button', { name });

describe('行程地图站序', () => {
  it('示意图按站序区分重名叠点；预览只高亮，查看才改变阅读目标，无坐标也能返回', () => {
    const { active, view, back, pick, container } = setup();
    expect(screen.getByTestId('map-sketch').textContent).toContain('仅示意顺序');
    const second = button(/第2站 北门/);
    const fourth = button(/第4站 北门/);
    fireEvent.mouseEnter(second);
    expect(active()).toEqual(['ab', 'bc']);
    expect(second.getAttribute('aria-pressed')).toBe('false');
    fireEvent.mouseLeave(second);
    expect(active()).toEqual([]);
    fireEvent.click(container.querySelector('circle[data-key="b"]')!);
    expect(second.getAttribute('aria-pressed')).toBe('true');
    fireEvent.focus(fourth);
    expect(active()).toEqual(['cd']);
    fireEvent.blur(fourth);
    expect(active()).toEqual(['ab', 'bc']);
    fireEvent.click(fourth);
    expect(view).not.toHaveBeenCalled();
    fireEvent.click(button('跳到 D1 · 第 4 站'));
    expect(view).toHaveBeenCalledWith(1, 'd');
    fireEvent.click(button(/第5站 山间小路/));
    expect(container.querySelector('[aria-live]')?.textContent).toContain(`${longName} · 暂无坐标`);
    expect(button('跳到 D1 · 第 5 站')).toBeTruthy();
    fireEvent.click(button('返回原阅读位置'));
    expect(back).toHaveBeenCalledOnce();
    expect(view).toHaveBeenCalledOnce();
    fireEvent.click(button('看全程'));
    expect(screen.queryByRole('button', { name: /^跳到 D/ })).toBeNull();
    expect(pick).not.toHaveBeenCalled();
  });

  it('全部日期下按天选择同一地点，展开地点详情后仍可回到选中站', () => {
    const view = vi.fn();
    render(<MapView payload={payload} itineraryDays={[...days, { day_no: 2, place_keys: ['b'] }]}
      enableMap={false} spotKey="b" onSelectPlace={vi.fn()} onViewStop={view} onClearSpot={vi.fn()}
      placeCard={{ title: '北门', typeLabel: '景点', badges: [], fields: [
        { key: 'tips', label: '集合', group: 'tips', value: '请在路口等候' },
      ] }} />);
    fireEvent.click(button(/第2天 第1站 北门/));
    fireEvent.click(button('地点详情'));
    expect(screen.getByTestId('map-info-card').textContent).toContain('请在路口等候');
    fireEvent.click(button('关闭看板'));
    expect(screen.queryByTestId('map-info-card')).toBeNull();
    fireEvent.click(button('跳到 D2 · 第 1 站'));
    expect(view).toHaveBeenCalledWith(2, 'b');
  });

  it('在线落点悬停不移动镜头，点击固定；复位可重复使用且不重建地图', async () => {
    const focus = vi.fn();
    const setActiveSegment = vi.fn();
    const createMap = vi.fn<MapAdapter['createMap']>(async () => ({ focus, setActiveSegment, destroy: vi.fn() }));
    registerMapAdapter({ id: 'route-test', displayName: '路线', isConfigured: () => true, createMap });
    setMapAdapter('route-test');
    setup(true);
    await waitFor(() => expect(focus).toHaveBeenCalled());
    focus.mockClear();
    const [, , select, , preview] = createMap.mock.calls[0]!;
    act(() => preview!('b'));
    expect(setActiveSegment).toHaveBeenLastCalledWith(null, ['ab', 'bc']);
    expect(focus).not.toHaveBeenCalled();
    act(() => { preview!(''); select!('b'); });
    expect(focus).toHaveBeenLastCalledWith(['b']);
    fireEvent.click(button('看全程'));
    expect(focus).toHaveBeenLastCalledWith([]);
    focus.mockClear();
    fireEvent.click(button('看全程'));
    expect(focus).toHaveBeenCalledWith([]);
    expect(createMap).toHaveBeenCalledOnce();
  });

  it('无行程站序的坐标目录也只选中一次到访，未定位地点仍禁用', () => {
    const data = buildEditTrip();
    const hotel = data.places.find(place => place.key === 'p2')!;
    Object.assign(hotel, { lat: 25.7, lng: 100.1, geo_status: 'exact' });
    const onSelectPlace = vi.fn();
    render(<TripMapOverlay data={data} payload={buildMapPayload(data)} spotKey="p2"
      filter={{ day_no: 1 }} focusKeys={[]} empty={false} enableMap={false}
      onClose={vi.fn()} onSelectPlace={onSelectPlace} onSelectSegment={vi.fn()} onClearSpot={vi.fn()} />);
    expect(screen.queryByLabelText('行程站点')).toBeNull();
    const spots = screen.getAllByTestId('map-directory-item').filter(item => item.dataset.entryKind === 'spot');
    const hotels = spots.filter(item => item.textContent === '听松客栈');
    expect(hotels).toHaveLength(2);
    const selected = () => spots.filter(item => item.getAttribute('aria-pressed') === 'true');
    expect(selected()).toEqual([hotels[0]]);
    fireEvent.click(hotels[1]!);
    expect(selected()).toEqual([hotels[1]]);
    const unlocated = spots.find(item => item.dataset.geoStatus === 'unresolved')!;
    expect(unlocated.hasAttribute('disabled')).toBe(true);
    fireEvent.click(unlocated);
    expect(onSelectPlace.mock.calls).toEqual([['p2']]);
  });

  it.each(['跳转', '返回原位'])('浮层%s先记录目标再经历史退出', (label) => {
    const data = buildReferenceTrip();
    const day = data.days.find((item) => item.place_keys.length)!;
    const key = day.place_keys[0]!;
    const events: string[] = [];
    vi.spyOn(window.history, 'back').mockImplementation(() => {
      events.push('back');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    render(<TripMapOverlay data={data} payload={buildMapPayload(data)} itineraryDays={data.days}
      filter={{ day_no: day.day_no }} focusKeys={day.place_keys} empty={false} enableMap={false}
      onClose={() => events.push('close')} onSelectPlace={vi.fn()} onSelectSegment={vi.fn()} onClearSpot={vi.fn()}
      spotKey={key} onViewStop={(d, k) => events.push(`${d}:${k}`)} onReturnToTrip={() => events.push('return')} />);
    fireEvent.click(button(label === '跳转' ? `跳到 D${day.day_no} · 第 1 站` : label));
    expect(events).toEqual([label === '跳转' ? `${day.day_no}:${key}` : 'return', 'back', 'close']);
  });
});
