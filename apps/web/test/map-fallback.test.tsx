import '../src/mapProvider';
/**
 * 地图降级路径测试（红线 2：地图可降级）。
 * ---------------------------------------------------------------
 * - 未配置地图凭证 → 降级为「自带示意图」（公开瓦片 + 纯 SVG），
 * **不报错、不阻断浏览**；降级形态**唯一**（不再有「看列表」第二视图）；
 * - 宿主显式关闭地图（`enableMap=false`）→ 同样不加载真实地图；
 * - 地图供应商可替换（适配器注册表）。
 */

import { afterEach, describe, expect, it } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import type { MapPayload } from '@tripatlas/core/renderer';
import { MapView } from '@tripatlas/ui/online';
import { filterSketchPayload } from '@tripatlas/ui/online';
import {
  amapAdapter,
  getMapAdapter,
  isMapConfigured,
  mapBackendLabel,
  registerMapAdapter,
  setMapAdapter,
  type MapInstance,
} from '@tripatlas/ui/online';

/** 构造一份地图载荷。 */
const PAYLOAD: MapPayload = {
  coordinate_system: 'GCJ-02',
  places: [
    { key: 'csx', name: '杭州萧山国际机场 T3/T4', lat: 28.18855, lng: 113.226041, type: 'air' },
    { key: 'gz', name: '云岭·听松客栈（住宿）', lat: 22.008005, lng: 100.822412, type: 'hotel' },
    { key: 'noxy', name: '无坐标景点', type: 'spot' },
  ],
  segments: [
    {
      id: 's1',
      day_no: 1,
      mode: 'air',
      from_key: 'csx',
      to_key: 'gz',
      from: { lat: 28.18855, lng: 113.226041 },
      to: { lat: 22.008005, lng: 100.822412 },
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

/**
 * 让当前适配器「永远建不出地图」。
 *
 * 【为什么用桩而不是真等 SDK】真等腾讯 SDK 在 jsdom 里不会加载成功，
 * 只能靠 8s 超时 —— 用例会又慢又脆。降级 UI 与「谁失败」无关，
 * 因此直接换一个返回 null 的适配器来验证。
 */
function useFailingAdapter(): void {
  registerMapAdapter({
    id: 'qa-fail',
    displayName: 'QA 失败适配器',
    isConfigured: () => true,
    createMap: async () => null,
  });
  setMapAdapter('qa-fail');
}

/** 每个用例后把「当前适配器」还原成默认值，避免用例之间互相污染。 */
afterEach(() => {
  setMapAdapter('tencent');
});

describe('降级示意图的筛选联动', () => {
  it('日期筛选只画相关线段与当天落点', () => {
    const visible = filterSketchPayload(PAYLOAD, { day_no: 1 }, ['csx', 'gz']);
    expect(visible.segments.map((segment) => segment.id)).toEqual(['s1']);
    expect(visible.places.map((place) => place.key)).toEqual(['csx', 'gz']);
  });

  it('方式筛选只保留该方式线段，落点随之收敛', () => {
    const visible = filterSketchPayload(
      { ...PAYLOAD, segments: [...PAYLOAD.segments, { ...PAYLOAD.segments[0]!, id: 's2', mode: 'within' }] },
      { mode: 'within' },
      ['csx', 'gz'],
    );
    expect(visible.segments.map((segment) => segment.id)).toEqual(['s2']);
  });

  it('无筛选时原样返回', () => {
    expect(filterSketchPayload(PAYLOAD, {}, ['csx'])).toBe(PAYLOAD);
  });

  it('单点 / 路段聚焦不改变筛选后的可见集，只用于高亮与镜头', () => {
    const payload: MapPayload = {
      ...PAYLOAD,
      segments: [
        ...PAYLOAD.segments,
        {
          id: 's2',
          day_no: 2,
          mode: 'walk',
          from_key: 'csx',
          to_key: 'noxy',
          from: { lat: 28.18855, lng: 113.226041 },
          to: {},
        },
      ],
    };
    const visible = filterSketchPayload(payload, undefined, ['csx', 'gz']);
    expect(visible).toBe(payload);
    expect(visible.segments.map((segment) => segment.id)).toEqual(['s1', 's2']);
  });

  it('筛选生效但交集为空时不回退成全量（地点清空 → 空态）', () => {
    const visible = filterSketchPayload(PAYLOAD, { days: [] }, []);
    expect(visible.places).toEqual([]);
    expect(visible.segments).toEqual([]);
  });
});

describe('地图降级', () => {
  it('没有凭证时两个在线底图都「未配置」→ 直接出示意图，且不存在「看列表」按钮', () => {
    // 没配高德 key → 默认挂腾讯；但腾讯没有安全配置（预览代理）时也不算可用
    expect(getMapAdapter().id).toBe('tencent');
    expect(getMapAdapter().isConfigured()).toBe(false);
    expect(amapAdapter.isConfigured()).toBe(false);
    // 统一判定口径
    expect(isMapConfigured()).toBe(false);
    // 没有凭证 → 不建图，直接给示意图（不请求外网）
    render(<MapView payload={PAYLOAD} />);
    expect(screen.getByTestId('map-sketch')).toBeTruthy();
    expect(screen.queryByTestId('map-canvas')).toBeNull();
    // 降级形态唯一：不再存在「看列表 / 看示意图」切换按钮
    expect(screen.queryByRole('button', { name: '看列表' })).toBeNull();
    expect(screen.queryByRole('button', { name: '看示意图' })).toBeNull();
  });

  it('mapBackendLabel：未配置时返回「示意图」，配置后返回「地图」两档文案', () => {
    // 默认情况（无凭证）→ 示意图
    expect(mapBackendLabel()).toBe('示意图');
    // 注册一个「已配置」的适配器 → 只有两档文案，不回传供应商名
    registerMapAdapter({
      id: 'qa-configured',
      displayName: '高德地图',
      isConfigured: () => true,
      createMap: async () => null,
    });
    setMapAdapter('qa-configured');
    expect(isMapConfigured()).toBe(true);
    expect(mapBackendLabel()).toBe('地图');
  });

  it('底图建不出来时降级为自带示意图（不报错、不请求外网）', async () => {
    useFailingAdapter();
    render(<MapView payload={PAYLOAD} />);
    const sketch = await screen.findByTestId('map-sketch');
    // 示意图直接用 payload 里的坐标落点：有坐标的地点才有对应的点
    const located = PAYLOAD.places.filter(
      (place) => place.lat !== undefined && place.lng !== undefined,
    );
    expect(located.length).toBeGreaterThan(0);
    expect(sketch.querySelectorAll('circle').length).toBe(located.length);
    // 说清楚为什么不是真实地图
    expect(screen.getByText(/在线地图.*显示示意图/)).toBeTruthy();
    expect(screen.queryByTestId('map-canvas')).toBeNull();
    // 降级后同样不存在「看列表」切换
    expect(screen.queryByRole('button', { name: '看列表' })).toBeNull();
  });

  it('在线地图初始化期间只显示中性加载占位，不先闪出示意图瓦片', async () => {
    let resolveMap: ((value: MapInstance | null) => void) | undefined;
    registerMapAdapter({
      id: 'qa-pending',
      displayName: 'QA 延迟适配器',
      isConfigured: () => true,
      createMap: () =>
        new Promise<MapInstance | null>((resolve) => {
          resolveMap = resolve;
        }),
    });
    setMapAdapter('qa-pending');
    render(<MapView payload={PAYLOAD} />);

    expect(screen.getByTestId('map-loading').textContent).toContain('正在加载地图');
    expect(screen.queryByTestId('map-sketch')).toBeNull();

    await act(async () => {
      resolveMap?.({ focus: () => undefined, destroy: () => undefined });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByTestId('map-canvas')).toBeTruthy());
    expect(screen.queryByTestId('map-loading')).toBeNull();
    expect(screen.queryByTestId('map-sketch')).toBeNull();
  });

  it('分享页关闭地图时也不建真实地图', () => {
    render(<MapView payload={PAYLOAD} enableMap={false} />);
    expect(screen.getByTestId('map-sketch')).toBeTruthy();
    expect(screen.queryByTestId('map-canvas')).toBeNull();
  });

  it('没有地图数据时给出提示而不是崩溃', () => {
    render(<MapView payload={null} />);
    expect(screen.getByTestId('map-fallback').textContent).toContain('暂无地点数据');
  });

  it('地图供应商可替换（适配器注册表）', () => {
    const original = getMapAdapter();
    expect(original.id).toBe('tencent');

    const fakeAdapter = {
      id: 'fake',
      displayName: '测试适配器',
      isConfigured: () => true,
      createMap: async () => null,
    };
    registerMapAdapter(fakeAdapter);
    expect(setMapAdapter('fake')).toBe(true);
    expect(getMapAdapter().id).toBe('fake');

    // 未注册的 id 不允许切换
    expect(setMapAdapter('not-exist')).toBe(false);
    expect(getMapAdapter().id).toBe('fake');

    // 还原
    expect(setMapAdapter(original.id)).toBe(true);
  });
});
