/**
 * 在线地图适配器（高德 / 腾讯）：线路点击选中、按段 id 高亮与方向箭头。
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { MapPayload } from '@tripatlas/core/renderer';
import {
  amapAdapter,
  type MapInstance,
  setMapCredentialProvider,
  tencentAdapter,
} from '@tripatlas/ui/online';

const PAYLOAD: MapPayload = {
  coordinate_system: 'GCJ-02',
  places: [
    { key: 'a', name: '甲地', type: 'spot', lat: 25, lng: 102.7 },
    { key: 'b', name: '乙地', type: 'spot', lat: 25.2, lng: 102.9 },
  ],
  segments: [
    {
      id: 'seg-air',
      day_no: 1,
      mode: 'air',
      from_key: 'a',
      to_key: 'b',
      from: { lat: 25, lng: 102.7 },
      to: { lat: 25.2, lng: 102.9 },
    },
    {
      id: 'seg-walk',
      day_no: 2,
      mode: 'walk',
      from_key: 'a',
      to_key: 'b',
      from: { lat: 25, lng: 102.7 },
      to: { lat: 25.2, lng: 102.9 },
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

function mapEvents() {
  const listeners = new Set<() => void>();
  return {
    on(event: string, handler: () => void) { if (event === 'click') listeners.add(handler); },
    off(event: string, handler: () => void) { if (event === 'click') listeners.delete(handler); },
    click() { listeners.forEach(listener => listener()); },
  };
}

interface FakeAmapOverlay {
  kind: 'marker' | 'polyline';
  options: Record<string, unknown>;
  map: unknown;
  handlers: Record<string, () => void>;
  setMap: (map: unknown) => void;
  setOptions: (options: Record<string, unknown>) => void;
  setContent: (content: string) => void;
  on: (event: string, handler: () => void) => void;
  fire: (event: string) => void;
}

function createFakeAmap(): {
  events: ReturnType<typeof mapEvents>;
  sdk: Record<string, unknown>;
  map: { overlays: FakeAmapOverlay[] };
  fits: string[][];
} {
  const events = mapEvents();
  const created: FakeAmapOverlay[] = [];
  const fits: string[][] = [];
  const makeOverlay = (kind: 'marker' | 'polyline', options: Record<string, unknown>) => {
    const overlay: FakeAmapOverlay = {
      kind,
      options: { ...options },
      map: null,
      handlers: {},
      setMap(map) {
        this.map = map;
      },
      setOptions(next) {
        this.options = { ...this.options, ...next };
      },
      setContent(content) {
        this.options.content = content;
      },
      on(event, handler) {
        this.handlers[event] = handler;
      },
      fire(event) {
        this.handlers[event]?.();
      },
    };
    created.push(overlay);
    return overlay;
  };
  class Marker {
    constructor(options: Record<string, unknown>) {
      return makeOverlay('marker', options);
    }
  }
  class Polyline {
    constructor(options: Record<string, unknown>) {
      return makeOverlay('polyline', options);
    }
  }
  class Map {
    overlays = created;
    constructor(_host: HTMLElement, _options: Record<string, unknown>) {}
    add(overlay: FakeAmapOverlay) {
      overlay.map = this;
    }
    setFitView(markers: FakeAmapOverlay[]) { fits.push(markers.map(marker => String(marker.options.title))); }
    destroy() {}
    on = events.on;
    off = events.off;
  }
  class LngLat {
    constructor(
      public lng: number,
      public lat: number,
    ) {}
  }
  return {
    sdk: { Map, Marker, Polyline, LngLat },
    events,
    map: { overlays: created },
    fits,
  };
}

function createFakeTencent(): {
  events: ReturnType<typeof mapEvents>;
  clickMarker: () => void;
  markerIds: () => string[];
  fits: unknown[];
  sdk: Record<string, unknown>;
  lineLayers: Array<{
    styles: Record<string, Record<string, unknown>>;
    geometries: Array<{ id: string; styleId: string; paths: unknown[] }>;
    handlers: Record<string, (event: { geometry?: { id?: string } }) => void>;
    setGeometries: (items: Array<{ id: string; styleId: string; paths: unknown[] }>) => void;
  }>;
} {
  const events = mapEvents();
  const markers: MultiMarker[] = [];
  const fits: unknown[] = [];
  class LatLng {
    constructor(
      public lat: number,
      public lng: number,
    ) {}
  }
  class LatLngBounds {
    constructor(
      public sw: unknown,
      public ne: unknown,
    ) {}
  }
  class MarkerStyle {
    constructor(public options: Record<string, unknown>) {}
  }
  class PolylineStyle {
    constructor(public options: Record<string, unknown>) {}
  }
  class MultiMarker {
    geometries: { id: string }[];
    handlers: Record<string, (event: { geometry: { id: string } }) => void> = {};
    constructor(options: Record<string, unknown>) {
      this.geometries = options.geometries as { id: string }[];
      markers.push(this);
    }
    setGeometries(geometries: { id: string }[]) { this.geometries = geometries; }
    on(event: string, handler: (event: { geometry: { id: string } }) => void) {
      this.handlers[event] = handler;
    }
  }
  const lineLayers: Array<{
    styles: Record<string, Record<string, unknown>>;
    geometries: Array<{ id: string; styleId: string; paths: unknown[] }>;
    handlers: Record<string, (event: { geometry?: { id?: string } }) => void>;
    setGeometries: (items: Array<{ id: string; styleId: string; paths: unknown[] }>) => void;
  }> = [];
  class MultiPolyline {
    styles: Record<string, Record<string, unknown>>;
    geometries: Array<{ id: string; styleId: string; paths: unknown[] }>;
    handlers: Record<string, (event: { geometry?: { id?: string } }) => void> = {};
    constructor(options: Record<string, unknown>) {
      this.styles = options.styles as Record<string, Record<string, unknown>>;
      this.geometries = options.geometries as Array<{
        id: string;
        styleId: string;
        paths: unknown[];
      }>;
      lineLayers.push(this);
    }
    setGeometries(items: Array<{ id: string; styleId: string; paths: unknown[] }>) {
      this.geometries = items;
    }
    on(event: string, handler: (event: { geometry?: { id?: string } }) => void) {
      this.handlers[event] = handler;
    }
  }
  class Map {
    constructor(_host: HTMLElement, _options: Record<string, unknown>) {}
    fitBounds(bounds: unknown) { fits.push(bounds); }
    on = events.on;
    off = events.off;
    destroy() {}
  }
  return {
    sdk: { Map, LatLng, LatLngBounds, MultiMarker, MarkerStyle, PolylineStyle, MultiPolyline },
    events,
    clickMarker: () => markers[0]!.handlers.click?.({ geometry: { id: 'a' } }),
    markerIds: () => markers[0]!.geometries.map(item => item.id),
    fits,
    lineLayers,
  };
}

afterEach(() => {
  delete (window as unknown as { AMap?: unknown }).AMap;
  delete (window as unknown as { TMap?: unknown }).TMap;
});

/** 模拟 SDK 先派发覆盖物、或先派发底图两种顺序。 */
async function checkBackgroundClicks(
  instance: MapInstance,
  selected: string[], events: ReturnType<typeof mapEvents>, clickMarker: () => void, clickLine: () => void,
) {
  const dispatch = () => new Promise(resolve => setTimeout(resolve, 0));
  selected.length = 0;
  clickMarker();
  events.click();
  await dispatch();
  expect(selected).toEqual(['a']);
  events.click();
  clickLine();
  await dispatch();
  expect(selected).toEqual(['a', 'seg-air']);
  const pick = instance.setPickMode!({ onPick: () => undefined });
  events.click();
  await dispatch();
  expect(selected).toEqual(['a', 'seg-air']);
  pick!.close();
  events.click();
  await dispatch();
  expect(selected).toEqual(['a', 'seg-air', '']);
  events.click();
  instance.destroy();
  events.click();
  await dispatch();
  expect(selected).toHaveLength(3);
}

describe('在线地图适配器选中态与方向', () => {
  it('高德：线段和箭头选中后加粗置顶并淡化其余线段，底图空白才取消', async () => {
    const fake = createFakeAmap();
    (window as unknown as { AMap?: unknown }).AMap = fake.sdk;
    setMapCredentialProvider(() => ({ amapKey: 'test-key' }));
    const selected: string[] = [];
    const container = document.createElement('div');
    document.body.appendChild(container);

    const instance = await amapAdapter.createMap(
      container,
      PAYLOAD,
      (key) => selected.push(key),
      (segmentId) => selected.push(segmentId),
    );
    expect(instance).not.toBeNull();

    const lines = fake.map.overlays.filter(
      (overlay) => overlay.kind === 'polyline' && overlay.options.strokeColor !== '#ffffff',
    );
    expect(lines).toHaveLength(2);
    const arrows = fake.map.overlays.filter((overlay) => overlay.kind === 'marker');
    // 两个地点圆点 + 两条方向箭头。
    expect(arrows).toHaveLength(4);
    expect(String(arrows[2]!.options.content)).toContain('rotate(');
    expect(String(arrows[2]!.options.content)).toContain('M10 1.5');

    lines[0]!.fire('click');
    expect(selected).toEqual(['seg-air']);
    arrows[2]!.fire('click');
    fake.events.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(selected).toEqual(['seg-air', 'seg-air']);

    instance!.setActiveSegment?.('seg-air');
    expect(lines[0]!.options.strokeWeight).toBe(7);
    expect(lines[0]!.options.strokeOpacity).toBe(1);
    expect(lines[0]!.options.zIndex).toBe(52);
    expect(lines[1]!.options.strokeWeight).toBe(4);
    expect(lines[1]!.options.strokeOpacity).toBe(0.2);
    expect(String(arrows[2]!.options.content)).toContain('width="22"');
    expect(String(arrows[3]!.options.content)).toContain('opacity:0.25');

    instance!.applyFilter?.({ day_no: 1 });
    expect(lines[1]!.map).toBeNull();
    expect(arrows[3]!.map).toBeNull();
    expect(lines[0]!.map).not.toBeNull();

    instance!.setActiveSegment?.(null);
    expect(lines[0]!.options.strokeWeight).toBe(4);
    expect(lines[0]!.options.strokeOpacity).toBe(0.85);
    instance!.applyFilter?.({ day_no: 1 }, ['a']);
    instance!.focus([]);
    expect(fake.fits.at(-1)).toEqual(['甲地']);
    expect(arrows[1]!.map).toBeNull();
    expect(lines.every(line => !line.map)).toBe(true);
    const fitCount = fake.fits.length;
    instance!.applyFilter?.({ days: [] }, []);
    instance!.focus([]);
    expect(arrows.every(marker => !marker.map)).toBe(true);
    expect(fake.fits).toHaveLength(fitCount);
    instance!.applyFilter?.(null);
    await checkBackgroundClicks(instance!, selected, fake.events, () => arrows[0]!.fire('click'), () => lines[0]!.fire('click'));
    container.remove();
  });

  it('腾讯：线路选中后加粗描边置顶，筛选隐藏时不高亮其他段，底图空白才取消', async () => {
    const fake = createFakeTencent();
    (window as unknown as { TMap?: unknown }).TMap = fake.sdk;
    setMapCredentialProvider(() => ({ tencentKey: 'test-key' }));
    const selected: string[] = [];
    const container = document.createElement('div');
    document.body.appendChild(container);

    const instance = await tencentAdapter.createMap(
      container,
      PAYLOAD,
      (key) => selected.push(key),
      (segmentId) => selected.push(segmentId),
    );
    expect(instance).not.toBeNull();
    expect(fake.lineLayers).toHaveLength(1);
    const layer = fake.lineLayers[0]!;
    expect(layer.styles['air:active']).toMatchObject({
      options: {
        width: 7,
        showArrow: true,
        borderColor: '#ffffff',
      },
    });
    expect(layer.styles['air:dim']).toBeDefined();

    layer.handlers.click?.({ geometry: { id: 'seg-walk' } });
    expect(selected).toEqual(['seg-walk']);

    instance!.setActiveSegment?.('seg-walk');
    expect(layer.geometries.map((item) => item.id)).toEqual(['seg-air', 'seg-walk']);
    expect(layer.geometries[0]!.styleId).toBe('air:dim');
    expect(layer.geometries[1]!.styleId).toBe('walk:active');

    // 选中段被筛选隐藏时，可见段恢复普通样式而不是继续淡化。
    instance!.applyFilter?.({ day_no: 1 });
    expect(layer.geometries.map((item) => item.id)).toEqual(['seg-air']);
    expect(layer.geometries[0]!.styleId).toBe('air');

    instance!.applyFilter?.({ day_no: 1 }, ['a']);
    expect(fake.markerIds()).toEqual(['a']);
    expect(layer.geometries).toHaveLength(0);
    instance!.focus([]);
    expect(fake.fits.at(-1)).toMatchObject({ sw: { lat: 25, lng: 102.7 }, ne: { lat: 25, lng: 102.7 } });
    const fitCount = fake.fits.length;
    instance!.applyFilter?.({ days: [] }, []);
    instance!.focus([]);
    expect(fake.markerIds()).toEqual([]);
    expect(fake.fits).toHaveLength(fitCount);

    instance!.applyFilter?.(null);
    expect(layer.geometries.map((item) => item.styleId)).toEqual(['air', 'walk']);
    await checkBackgroundClicks(instance!, selected, fake.events, fake.clickMarker,
      () => layer.handlers.click?.({ geometry: { id: 'seg-air' } }));
    container.remove();
  });
});
