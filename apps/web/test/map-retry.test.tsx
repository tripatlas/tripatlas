import '../src/mapProvider';
/**
 * 降级条的「重新加载地图」按钮（规格 §2.11 / 业务需求验收项）。
 * ---------------------------------------------------------------
 * 红线 2 的验收原文是「断网 → 示意图 + **重试按钮**」。适配器
 * （`src/lib/mapAdapter.ts`）本身支持失败后重试：`createMap` 返回 `null` 时会清掉
 * 加载缓存，下次调用重新加载 SDK —— 但渲染层过去没有入口触发第二次调用。
 *
 * 本文件只验证四件事：
 * 1. 已配置凭证但建图失败 → 出现 `map-retry`；
 * 2. 点它 → `createMap` 被**再次调用**（1 → 2），而不是只换个文案；
 * 3. 压根没配 key（`isMapConfigured` 为 false）→ **不出现**按钮（重试没有意义）；
 * 4. 点击后到该次 `createMap` settle 之前，按钮 `disabled` + 文案「重新加载中…」。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { MapPayload } from '@tripatlas/core/renderer';
import { MapView } from '@tripatlas/ui/online';
import {
  isMapConfigured,
  registerMapAdapter,
  setMapAdapter,
  type MapAdapter,
  type MapInstance,
} from '@tripatlas/ui/online';

/** 最小可用地图载荷（一个落点、一条线段，字段与渲染器输出同口径）。 */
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

/** 建图成功后交给宿主的实例（重试用例基本用不到，仅为类型完整）。 */
function fakeInstance(): MapInstance {
  return {
    focus: () => undefined,
    applyFilter: () => undefined,
    destroy: () => undefined,
  };
}

/** 每个用例后还原成默认适配器（未配置），避免用例之间互相污染。 */
afterEach(() => {
  setMapAdapter('tencent');
});

describe('降级条的「重新加载地图」按钮', () => {
  it('已配置凭证但建图失败 → 降级条里出现 map-retry', async () => {
    const createMap = vi.fn<MapAdapter['createMap']>(async () => null);
    registerMapAdapter({
      id: 'qa-retry',
      displayName: 'QA 重试适配器',
      isConfigured: () => true,
      createMap,
    });
    setMapAdapter('qa-retry');

    render(<MapView payload={PAYLOAD} />);

    const button = await screen.findByTestId('map-retry');
    expect(button.textContent).toBe('重新加载地图');
    expect((button as HTMLButtonElement).disabled).toBe(false);
    // 降级形态没变：仍是示意图 + 原因文案，没有真实底图
    expect(screen.getByTestId('map-sketch')).toBeTruthy();
    expect(screen.queryByTestId('map-canvas')).toBeNull();
    // 首跑只建一次图（没有因依赖多跑一轮）
    expect(createMap).toHaveBeenCalledTimes(1);
  });

  it('点击「重新加载地图」→ createMap 被再次调用（1 → 2）', async () => {
    const createMap = vi.fn<MapAdapter['createMap']>(async () => null);
    registerMapAdapter({
      id: 'qa-retry',
      displayName: 'QA 重试适配器',
      isConfigured: () => true,
      createMap,
    });
    setMapAdapter('qa-retry');

    render(<MapView payload={PAYLOAD} />);
    const button = await screen.findByTestId('map-retry');
    expect(createMap).toHaveBeenCalledTimes(1);

    fireEvent.click(button);

    // 真的重新走了一遍适配器，而不是只改文案
    await waitFor(() => expect(createMap).toHaveBeenCalledTimes(2));
    // 这次仍失败 → 回到降级态，按钮恢复可点，可以继续重试
    await waitFor(() => {
      const again = screen.getByTestId('map-retry') as HTMLButtonElement;
      expect(again.disabled).toBe(false);
      expect(again.textContent).toBe('重新加载地图');
    });
    expect(screen.getByTestId('map-sketch')).toBeTruthy();
  });

  it('压根没配 key（isMapConfigured 为 false）→ 不出现 map-retry', async () => {
    // 默认适配器（腾讯）在 jsdom 里没有安全配置 → 未配置
    expect(isMapConfigured()).toBe(false);

    render(<MapView payload={PAYLOAD} />);

    expect(await screen.findByTestId('map-sketch')).toBeTruthy();
    expect(screen.queryByTestId('map-retry')).toBeNull();
  });

  it('点击后到 createMap settle 之前：按钮 disabled 且文案为「重新加载中…」', async () => {
    let calls = 0;
    /** 第二次调用永远不 settle：把 UI 钉在「加载中」状态上。 */
    const createMap = vi.fn<MapAdapter['createMap']>(async () => {
      calls += 1;
      if (calls === 1) return null;
      return new Promise<MapInstance | null>(() => undefined);
    });
    registerMapAdapter({
      id: 'qa-retry',
      displayName: 'QA 重试适配器',
      isConfigured: () => true,
      createMap,
    });
    setMapAdapter('qa-retry');

    render(<MapView payload={PAYLOAD} />);
    fireEvent.click(await screen.findByTestId('map-retry'));

    await waitFor(() => expect(createMap).toHaveBeenCalledTimes(2));

    const pendingButton = screen.getByTestId('map-retry') as HTMLButtonElement;
    expect(pendingButton.disabled).toBe(true);
    expect(pendingButton.textContent).toBe('重新加载中…');
  });

  it('重试成功后降级条整体消失（底图接管，按钮也不再存在）', async () => {
    let calls = 0;
    const createMap = vi.fn<MapAdapter['createMap']>(async () => {
      calls += 1;
      return calls === 1 ? null : fakeInstance();
    });
    registerMapAdapter({
      id: 'qa-retry',
      displayName: 'QA 重试适配器',
      isConfigured: () => true,
      createMap,
    });
    setMapAdapter('qa-retry');

    render(<MapView payload={PAYLOAD} />);
    fireEvent.click(await screen.findByTestId('map-retry'));

    await waitFor(() => expect(createMap).toHaveBeenCalledTimes(2));
    // 建图成功 → 真实底图容器出现、示意图与降级条退场
    await waitFor(() => expect(screen.getByTestId('map-canvas')).toBeTruthy());
    expect(screen.queryByTestId('map-sketch')).toBeNull();
    expect(screen.queryByTestId('map-retry')).toBeNull();
  });
});
