/**
 * MapView 载荷稳定性：编辑地点文字（名称 / 类型）不重建地图实例。
 * ---------------------------------------------------------------
 * 地图实例只关心落点坐标与线段几何；地点改名、改类型、改贴士等不应触发
 * `createMap`（底图瓦片与缩放视野被重置）。只有坐标 / 线段 / 配色变化才重建。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import type { MapPayload } from '@tripatlas/core/renderer';
import { MapView } from '@tripatlas/ui/online';
import {
  registerMapAdapter,
  setMapAdapter,
  type MapAdapter,
  type MapInstance,
} from '@tripatlas/ui/online';

const PAYLOAD: MapPayload = {
  coordinate_system: 'GCJ-02',
  places: [
    { key: 'hgh', name: '杭州东站', lat: 30.291, lng: 120.213, type: 'rail' },
    { key: 'xihu', name: '西湖', lat: 30.246, lng: 120.149, type: 'spot' },
  ],
  segments: [
    {
      id: 'seg-1',
      day_no: 1,
      mode: 'road',
      from_key: 'hgh',
      to_key: 'xihu',
      from: { lat: 30.291, lng: 120.213 },
      to: { lat: 30.246, lng: 120.149 },
    },
  ],
  mode_colors: {
    air: '#2563eb',
    road: '#0f766e',
    city: '#b45309',
    walk: '#64748b',
    within: '#7c3aed',
  },
};

function fakeInstance(): MapInstance {
  return {
    focus: vi.fn(),
    applyFilter: vi.fn(),
    destroy: vi.fn(),
  };
}

afterEach(() => {
  cleanup();
  setMapAdapter('tencent');
});

describe('MapView 载荷稳定性', () => {
  it('名称 / 类型变化不重建地图实例；坐标变化才重建并拿到新载荷', async () => {
    const createMap = vi.fn<MapAdapter['createMap']>(async () => fakeInstance());
    registerMapAdapter({
      id: 'qa-stable',
      displayName: 'QA 稳定适配器',
      isConfigured: () => true,
      createMap,
    });
    setMapAdapter('qa-stable');

    const { rerender } = render(<MapView payload={PAYLOAD} />);
    await waitFor(() => expect(createMap).toHaveBeenCalledTimes(1));

    // 改名称 / 类型：几何完全一致 → 复用现有实例，底图不重载。
    const renamed: MapPayload = {
      ...PAYLOAD,
      places: PAYLOAD.places.map((place) =>
        place.key === 'xihu' ? { ...place, name: '西湖风景名胜区', type: 'food' } : place,
      ),
    };
    rerender(<MapView payload={renamed} />);
    expect(createMap).toHaveBeenCalledTimes(1);

    // 改坐标：几何变化 → 重建一次，并传入最新载荷。
    const moved: MapPayload = {
      ...renamed,
      places: renamed.places.map((place) =>
        place.key === 'xihu' ? { ...place, lat: 30.25, lng: 120.15 } : place,
      ),
    };
    rerender(<MapView payload={moved} />);
    await waitFor(() => expect(createMap).toHaveBeenCalledTimes(2));
    expect(createMap.mock.calls[1]?.[1]).toEqual(moved);
  });
});
