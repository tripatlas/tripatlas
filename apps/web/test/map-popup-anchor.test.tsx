import '../src/mapProvider';
/**
 * 地图信息卡定位与视野保持：
 * - 信息卡锚定在选中标记旁，贴边时翻转/夹在容器内；
 * - 地图移动时跟随标记更新；
 * - 用户关闭信息卡保留当前视野，筛选变化仍重新聚焦。
 */
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { MapPayload } from '@tripatlas/core/renderer';
import { MapView, positionMapPopup } from '@tripatlas/ui/online';
import { SketchMap, sketchAnchorPoint } from '@tripatlas/ui/online';
import {
  getMapAdapter,
  registerMapAdapter,
  setMapAdapter,
  type MapAnchor,
  type MapInstance,
} from '@tripatlas/ui/online';

const PAYLOAD: MapPayload = {
  coordinate_system: 'GCJ-02',
  places: [
    { key: 'a', name: '甲地', type: 'spot', lat: 25, lng: 102.7 },
    { key: 'b', name: '乙地', type: 'spot', lat: 25.2, lng: 102.9 },
  ],
  segments: [],
  mode_colors: {
    air: '#2563eb',
    road: '#0f766e',
    city: '#b45309',
    walk: '#64748b',
    within: '#7c3aed',
  },
};

const PLACE_CARD = {
  title: '甲地',
  typeLabel: '景点',
  badges: [{ key: 'verdict', label: '取舍', value: '必去' }],
  fields: [{ key: 'address', group: 'info' as const, label: '地址', value: '第一行' }],
};

/** 让 jsdom 中的容器与看板拥有可测量的尺寸。 */
function stubElementSizes(): () => void {
  const proto = HTMLElement.prototype;
  const originals = {
    clientWidth: Object.getOwnPropertyDescriptor(proto, 'clientWidth'),
    clientHeight: Object.getOwnPropertyDescriptor(proto, 'clientHeight'),
    offsetWidth: Object.getOwnPropertyDescriptor(proto, 'offsetWidth'),
    offsetHeight: Object.getOwnPropertyDescriptor(proto, 'offsetHeight'),
  };
  Object.defineProperty(proto, 'clientWidth', { configurable: true, get: () => 400 });
  Object.defineProperty(proto, 'clientHeight', { configurable: true, get: () => 300 });
  Object.defineProperty(proto, 'offsetWidth', { configurable: true, get: () => 200 });
  Object.defineProperty(proto, 'offsetHeight', { configurable: true, get: () => 80 });
  return () => {
    for (const [key, descriptor] of Object.entries(originals)) {
      if (descriptor) Object.defineProperty(proto, key, descriptor);
      else delete (proto as unknown as Record<string, unknown>)[key];
    }
  };
}

function useCustomAdapter(instance: Partial<MapInstance> & Pick<MapInstance, 'focus' | 'destroy'>): void {
  registerMapAdapter({
    id: 'test-map',
    displayName: '测试地图',
    isConfigured: () => true,
    createMap: async () => instance,
  });
  setMapAdapter('test-map');
}

describe('地图信息卡定位', () => {
  const initialAdapter = getMapAdapter().id;
  let restoreSizes: (() => void) | null = null;

  afterEach(() => {
    restoreSizes?.();
    restoreSizes = null;
    setMapAdapter(initialAdapter);
    vi.restoreAllMocks();
  });

  it('看板优先放在标记上方，顶部不够时翻到下方并水平夹在容器内', () => {
    const above = positionMapPopup({ x: 200, y: 180 }, { width: 400, height: 300 }, { width: 200, height: 80 });
    expect(above).toMatchObject({ left: 100, top: 84, placement: 'top', arrowX: 100 });

    const flipped = positionMapPopup({ x: 120, y: 100 }, { width: 400, height: 300 }, { width: 200, height: 80 });
    expect(flipped).toMatchObject({ left: 20, top: 116, placement: 'bottom', arrowX: 100 });

    const clamped = positionMapPopup({ x: 390, y: 250 }, { width: 400, height: 300 }, { width: 200, height: 80 });
    expect(clamped.left).toBe(192);
    expect(clamped.arrowX).toBe(188);
    expect(clamped.placement).toBe('top');
  });

  it('示意图坐标按等比缩放与居中留白换算到容器像素', () => {
    const anchor = sketchAnchorPoint(
      { x: 100, y: 50 },
      { w: 200, h: 100 },
      { left: 0, top: 40, width: 400, height: 200 },
      { left: 0, top: 0 },
    );
    // 画布 400x200，内容 200x100 等比放大 2 倍后刚好铺满。
    expect(anchor).toEqual({ x: 200, y: 140 });

    const letterboxed = sketchAnchorPoint(
      { x: 100, y: 50 },
      { w: 200, h: 100 },
      { left: 0, top: 0, width: 400, height: 300 },
      { left: 0, top: 0 },
    );
    // 高度更多时按宽度放大 2 倍，上下各留白 50px。
    expect(letterboxed).toEqual({ x: 200, y: 150 });
  });

  it('在线地图看板跟随标记定位，并在视野变化时更新', async () => {
    restoreSizes = stubElementSizes();
    let marker: MapAnchor = { x: 120, y: 100 };
    let viewListener: (() => void) | null = null;
    useCustomAdapter({
      focus: vi.fn(),
      destroy: vi.fn(),
      getAnchor: () => marker,
      watchView: (listener) => {
        viewListener = listener;
        return () => {
          viewListener = null;
        };
      },
    });

    render(
      <MapView payload={PAYLOAD} spotKey="a" placeCard={PLACE_CARD} onClearSpot={() => undefined} />,
    );

    const card = await screen.findByTestId('map-info-card');
    await waitFor(() => expect(card.style.left).toBe('20px'));
    expect(card.style.top).toBe('116px');
    expect(card.getAttribute('data-placement')).toBe('bottom');
    expect(card.className).not.toContain('ta-map-popup--docked');

    marker = { x: 390, y: 250 };
    act(() => viewListener?.());
    await waitFor(() => expect(card.style.left).toBe('192px'));
    expect(card.style.top).toBe('154px');
    expect(card.getAttribute('data-placement')).toBe('top');
  });

  it('关闭看板保留当前视野，筛选变化仍重新聚焦', async () => {
    const focus = vi.fn();
    useCustomAdapter({ focus, destroy: vi.fn(), getAnchor: () => ({ x: 100, y: 100 }) });

    function Harness(): JSX.Element {
      const [spot, setSpot] = useState('a');
      const [focusKeys, setFocusKeys] = useState(['a']);
      return (
        <>
          <button type="button" data-testid="change-filter" onClick={() => setFocusKeys(['a', 'b'])}>
            改变筛选
          </button>
          <MapView
            payload={PAYLOAD}
            spotKey={spot}
            focusKeys={focusKeys}
            placeCard={spot ? PLACE_CARD : undefined}
            onClearSpot={() => setSpot('')}
          />
        </>
      );
    }

    render(<Harness />);
    await waitFor(() => expect(focus).toHaveBeenCalledWith(['a']));
    focus.mockClear();

    fireEvent.click(await screen.findByLabelText('关闭看板'));
    await waitFor(() => expect(screen.queryByTestId('map-info-card')).toBeNull());
    expect(focus).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('change-filter'));
    await waitFor(() => expect(focus).toHaveBeenCalledWith(['a', 'b']));
  });

  it('筛选等外部状态清除看点时仍回到筛选视野', async () => {
    const focus = vi.fn();
    useCustomAdapter({ focus, destroy: vi.fn(), getAnchor: () => ({ x: 100, y: 100 }) });
    const view = render(<MapView payload={PAYLOAD} spotKey="a" focusKeys={['a', 'b']} placeCard={PLACE_CARD} />);
    await waitFor(() => expect(focus).toHaveBeenCalledWith(['a']));
    focus.mockClear();

    view.rerender(<MapView payload={PAYLOAD} spotKey="" focusKeys={['a', 'b']} />);
    await waitFor(() => expect(focus).toHaveBeenCalledWith(['a', 'b']));
  });
});

describe('示意图信息卡锚定', () => {
  const initialAdapter = getMapAdapter().id;
  let restoreSizes: (() => void) | null = null;

  afterEach(() => {
    restoreSizes?.();
    restoreSizes = null;
    setMapAdapter(initialAdapter);
    vi.restoreAllMocks();
  });

  it('示意图选中地点后按 SVG 坐标摆放看板', async () => {
    restoreSizes = stubElementSizes();
    const svgRect = Object.getOwnPropertyDescriptor(SVGElement.prototype, 'getBoundingClientRect');
    Object.defineProperty(SVGElement.prototype, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ left: 0, top: 40, width: 400, height: 240, right: 400, bottom: 280, x: 0, y: 40, toJSON: () => ({}) }),
    });

    try {
      const { container } = render(
        <MapView
          payload={PAYLOAD}
          enableMap={false}
          spotKey="a"
          placeCard={PLACE_CARD}
          onClearSpot={() => undefined}
        />,
      );
      expect(screen.getByTestId('map-sketch')).toBeTruthy();
      const card = await screen.findByTestId('map-info-card');
      await waitFor(() => expect(card.getAttribute('data-placement')).toBeTruthy());
      expect(card.className).not.toContain('ta-map-popup--docked');
      expect(card.style.left).toMatch(/px$/);
      expect(card.style.top).toMatch(/px$/);
      expect(container.querySelector('.ta-mapview')).not.toBeNull();
    } finally {
      if (svgRect) Object.defineProperty(SVGElement.prototype, 'getBoundingClientRect', svgRect);
      else delete (SVGElement.prototype as unknown as Record<string, unknown>).getBoundingClientRect;
    }
  });

  it('未选中地点时示意图不上报锚点', () => {
    const onAnchorChange = vi.fn();
    render(
      <SketchMap
        payload={PAYLOAD}
        spotKey=""
        onSelectPlace={() => undefined}
        onAnchorChange={onAnchorChange}
      />,
    );
    expect(onAnchorChange).toHaveBeenCalledWith(null);
  });
});
