// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TripData } from '@tripatlas/core';

const leafletMock = vi.hoisted(() => {
  const state: {
    tiles: null | { on: (event: string, cb: () => void) => void; fire: (event: string) => void };
    removed: boolean;
  } = { tiles: null, removed: false };
  const handlers = new Map<string, () => void>();
  const tiles = {
    on(event: string, cb: () => void) {
      handlers.set(event, cb);
    },
    fire(event: string) {
      handlers.get(event)?.();
    },
    addTo() {
      return tiles;
    },
  };
  const map = {
    setView() { return map; },
    fitBounds() { return map; },
    remove() { state.removed = true; },
  };
  const marker = {
    addTo() { return marker; },
    bindTooltip() { return marker; },
  };
  return {
    state,
    reset() {
      handlers.clear();
      state.tiles = null;
      state.removed = false;
    },
    api: {
      map: () => {
        state.tiles = tiles;
        return map;
      },
      tileLayer: () => tiles,
      polyline: () => ({ addTo: () => undefined }),
      circleMarker: () => marker,
      latLngBounds: () => ({}),
    },
  };
});

vi.mock('leaflet', () => ({ default: leafletMock.api }));

import { TripMap, collectMapPoints } from '../src/local/TripMap.js';

afterEach(() => {
  cleanup();
  leafletMock.reset();
});

const trip = {
  days: [
    { day_no: 1, title: 'D1', place_keys: ['p2', 'p1'] },
    { day_no: 2, title: 'D2', place_keys: ['p1', 'p3'] },
  ],
  places: [
    { key: 'p1', name: '宽窄巷子', lat: 30.6696, lng: 104.0557, type: 'spot' },
    { key: 'p2', name: '天府机场', lat: 30.319, lng: 104.445, type: 'city' },
    { key: 'p3', name: '无坐标地点', type: 'spot' },
  ],
} as unknown as TripData;

describe('TripMap', () => {
  it('orders unique places by day sequence and converts GCJ-02 coordinates to WGS-84 for OSM', () => {
    const points = collectMapPoints(trip);
    expect(points.map((point) => point.key)).toEqual(['p2', 'p1']);
    expect(points[0]!.name).toBe('天府机场');
    expect(points[0]!.lat).not.toBe(30.319);
    expect(Math.abs(points[0]!.lat - 30.319)).toBeLessThan(0.01);
    expect(Math.abs(points[1]!.lng - 104.0557)).toBeLessThan(0.01);
  });

  it('renders a map with place order and degrades to a status notice when tiles fail', () => {
    render(<TripMap data={trip} />);
    expect(screen.getByText('行程地图（2 个地点）')).toBeTruthy();
    expect(screen.getByText(/地点顺序：天府机场 → 宽窄巷子/)).toBeTruthy();
    expect(screen.getByText('地图瓦片加载中…')).toBeTruthy();
    act(() => {
      leafletMock.state.tiles?.fire('tileerror');
    });
    expect(screen.getByRole('status').textContent).toContain('地图瓦片加载失败');
    expect(screen.getByRole('status').textContent).toContain('不影响本地数据');
    expect(screen.getByRole('application', { name: '行程地点在线地图' })).toBeTruthy();
    expect(screen.getByText(/地点顺序：天府机场 → 宽窄巷子/)).toBeTruthy();
    act(() => {
      leafletMock.state.tiles?.fire('tileload');
    });
    expect(screen.getByRole('status').textContent).toContain('地图瓦片已加载');
  });

  it('shows a text-only notice when the trip has no usable coordinates', () => {
    const noCoords = {
      days: [{ day_no: 1, title: 'D1', place_keys: ['p1'] }],
      places: [{ key: 'p1', name: '某地', type: 'spot' }],
    } as unknown as TripData;
    render(<TripMap data={noCoords} />);
    expect(screen.getByText(/当前行程没有可用地点坐标/)).toBeTruthy();
  });
});
