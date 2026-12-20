import '../src/mapProvider';
/**
 * 高德 SDK 加载超时兜底与失败重试（规格 §7：地图脚本 5 秒未就绪即降级）。
 * ---------------------------------------------------------------
 * 【要证明两件事】
 * 1. 脚本**挂起**（网络黑洞 / CSP 拦了但不报错 → 既不 onload 也不 onerror）时，
 * 超时兜底必须让 Promise 在 5 秒时 settle 成 `null`，`createMap` 返回 `null`
 * （宿主随即渲染示意图，不白屏）。
 * 2. 失败态**可重试**：`null` 结果会清掉模块级缓存，下一次 `createMap` 会重新注入
 * script 真正再试一次（而不是永久缓存 null）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MapPayload } from '@tripatlas/core/renderer';
import { MAP_SDK_TIMEOUT_MS, amapAdapter } from '@tripatlas/ui/online';

/** 一份最小地图载荷（本用例只关心 SDK 加载，不关心几何）。 */
const PAYLOAD: MapPayload = {
  coordinate_system: 'GCJ-02',
  places: [],
  segments: [],
  mode_colors: {
    air: '#2563eb',
    road: '#0f766e',
    city: '#b45309',
    walk: '#64748b',
    within: '#7c3aed',
  },
};

describe('地图适配器 · 高德 SDK 加载超时与失败重试', () => {
  /** 本用例期间被注入的 <script>（用于判断「是否真的重新加载」）。 */
  let scriptAppends: HTMLScriptElement[];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv('VITE_AMAP_KEY', 'qa-timeout-key');
    vi.stubEnv('VITE_AMAP_SECURITY_CODE', '');
    // 确保走「真正注入脚本」的分支（没有预置的全局 AMap）。
    delete (window as { AMap?: unknown }).AMap;
    scriptAppends = [];
    // appendChild 什么都不做：脚本既不触发 onload 也不触发 onerror —— 等价于「挂起」。
    vi.spyOn(document.head, 'appendChild').mockImplementation(((node: Node) => {
      const el = node as HTMLScriptElement;
      if (el.tagName === 'SCRIPT') scriptAppends.push(el);
      return node;
    }) as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('脚本挂起 → 5000ms 后 resolve null（不白屏）', async () => {
    const container = document.createElement('div');
    const pending = amapAdapter.createMap(container, PAYLOAD);

    // 推进到超时点：loadAmap 内的 setTimeout 触发 done(null)。
    await vi.advanceTimersByTimeAsync(MAP_SDK_TIMEOUT_MS);

    expect(await pending).toBeNull();
    // 只注入了一个 script（首次加载）。
    expect(scriptAppends).toHaveLength(1);
  });

  it('超时失败后缓存已重置 → 再次 createMap 会重新尝试加载 SDK', async () => {
    const container = document.createElement('div');

    const first = amapAdapter.createMap(container, PAYLOAD);
    await vi.advanceTimersByTimeAsync(MAP_SDK_TIMEOUT_MS);
    expect(await first).toBeNull();
    expect(scriptAppends).toHaveLength(1);

    // 缓存已在失败后重置：第二次调用必须重新注入 script（真正重试），而不是直接拿到缓存的 null。
    const second = amapAdapter.createMap(container, PAYLOAD);
    await vi.advanceTimersByTimeAsync(MAP_SDK_TIMEOUT_MS);
    expect(await second).toBeNull();
    expect(scriptAppends).toHaveLength(2);
  });
});
