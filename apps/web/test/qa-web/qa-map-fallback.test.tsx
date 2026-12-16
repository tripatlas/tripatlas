/**
 * QA 独立复核 · 地图降级（任务 E）。
 * ---------------------------------------------------------------
 * 四条路径逐条验证（地图降级要求（MAP-1））：
 * 0. `未配高德 key` → 默认走**腾讯地图（免 key）**，不是降级；
 * 1. `底图建不出来` → 降级为**自带示意图**（唯一降级形态，无「看列表」切换）；
 * 2. `适配器返回 null` → 降级为自带示意图；
 * 3. `适配器抛异常` → 降级为自带示意图（MapView 兜住，不冒泡）；
 * 4. `payload 为 null` → 降级为「暂无地点数据」；
 * 另外：
 * 5. 降级过程**不抛未捕获异常**（监听 window 的 unhandledrejection）；
 * 6. 地图供应商**可替换**（registerMapAdapter / setMapAdapter）；
 * 7. App 层**没有硬编码地图厂商**（静态扫描 src/）。
 *
 * 【为什么要动态 import + resetModules】
 * `src/lib/mapAdapter.ts` 用模块级变量缓存 SDK 加载 Promise，
 * 因此每个用例必须拿到**全新的模块实例**，否则第 2 个用例会命中第 1 个用例的缓存。
 */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

/**
 * 【超时上限】本文件部分用例会渲染完整页面 + 假服务端（fetch 桩），
 * 在 CI 满负载下可能超过 vitest 默认的单用例 5 秒上限而被误判为失败
 * （实测在并行负载下会出现整片 `timed out in 5000ms`，单独重跑则全绿）。
 *
 * 这里在**模块级**放宽到 30s —— 只影响本文件。
 * ⚠️ 两点注意：
 * 1. 必须在**模块级**（文件顶部）调用才有效：模块级调用发生在 collection 阶段，
 * 早于任务创建；而放进 `beforeEach` 就太晚了（任务已全部创建完）。
 * 2. **同步**用例体永远无法被超时打断（事件循环被阻塞）——
 * 用同步探针验证「超时是否生效」会得到假阴性，判断机制要用带 `await` 的异步用例。
 *
 * 配置层 `vite.config.ts` 里另有一层项目级 30s 兜底（全仓生效），两者语义一致、不冲突。
 */
vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });


import { render, screen, waitFor } from '@testing-library/react';
import type { MapPayload } from '@tripatlas/shared/renderer';

/** 构造一份最小的地图载荷。 */
function makePayload(): MapPayload {
  return {
    coordinate_system: 'GCJ-02',
    places: [
      { key: 'gz', name: '云岭·听松客栈', lat: 22.01, lng: 100.8, type: 'hotel' },
      { key: 'mz', name: '曼听公园', lat: 22.0, lng: 100.79, type: 'spot' },
    ],
    segments: [
      {
        id: 'd1-gz>mz',
        day_no: 1,
        mode: 'city',
        from_key: 'gz',
        to_key: 'mz',
        from: { lat: 22.01, lng: 100.8 },
        to: { lat: 22.0, lng: 100.79 },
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
}

/** 复位模块缓存并重新加载 MapView + mapAdapter（保持同一份适配器注册表）。 */
async function loadFreshModules(): Promise<{
  MapView: typeof import('../../src/components/MapView').MapView;
  mapAdapter: typeof import('../../src/lib/mapAdapter');
}> {
  vi.resetModules();
  const mapAdapter = await import('../../src/lib/mapAdapter');
  const { MapView } = await import('../../src/components/MapView');
  return { MapView, mapAdapter };
}

const unhandled: unknown[] = [];
function trackUnhandled(): void {
  unhandled.length = 0;
  window.addEventListener('unhandledrejection', (event) => {
    unhandled.push(event.reason);
  });
}

beforeEach(() => {
  trackUnhandled();
  delete (window as unknown as { AMap?: unknown }).AMap;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  delete (window as unknown as { AMap?: unknown }).AMap;
  delete (window as unknown as { _AMapSecurityConfig?: unknown })._AMapSecurityConfig;
});

describe('QA · 地图降级路径', () => {
  it('路径 0：没配 key → 没有可用在线底图（不自欺欺人地免 key 出图）', async () => {
    vi.stubEnv('VITE_AMAP_KEY', '');
    const { mapAdapter } = await loadFreshModules();
    // 腾讯适配器在「没有安全配置」的环境里必须自报未配置 ——
    // 否则 SDK 会在图上盖「鉴权失败」水印，比没有底图更糟
    expect(mapAdapter.getMapAdapter().id).toBe('tencent');
    expect(mapAdapter.getMapAdapter().isConfigured()).toBe(false);
    // 配了高德 key 才切到高德
    vi.stubEnv('VITE_AMAP_KEY', 'qa-test-key');
    const fresh = await loadFreshModules();
    expect(fresh.mapAdapter.getMapAdapter().id).toBe('amap');
    expect(fresh.mapAdapter.getMapAdapter().isConfigured()).toBe(true);
  });

  it('路径 1：底图建不出来 → 降级为自带示意图（唯一降级形态，无「看列表」）', async () => {
    vi.stubEnv('VITE_AMAP_KEY', '');
    const { MapView, mapAdapter } = await loadFreshModules();
    mapAdapter.registerMapAdapter({
      id: 'qa-null',
      displayName: 'QA 空适配器',
      isConfigured: () => true,
      createMap: async () => null,
    });
    mapAdapter.setMapAdapter('qa-null');

    render(<MapView payload={makePayload()} />);

    await waitFor(() => expect(screen.getByTestId('map-sketch')).toBeTruthy());
    expect(screen.queryByTestId('map-canvas')).toBeNull();
    // 示意图直接按 GCJ-02 坐标落点：2 个地点 = 2 个点
    expect(screen.getByTestId('map-sketch').querySelectorAll('circle').length).toBe(2);
    // 说清楚「为什么不是真实地图」
    expect(screen.getByText(/在线地图暂不可用，显示示意图/)).toBeTruthy();

    // 降级形态唯一：不再存在「看列表 / 看示意图」切换按钮
    expect(screen.queryByRole('button', { name: '看列表' })).toBeNull();
    expect(screen.queryByRole('button', { name: '看示意图' })).toBeNull();
    expect(unhandled).toEqual([]);
  });

  it('路径 2：SDK 加载失败（script onerror）→ 降级为自带示意图，不崩', async () => {
    vi.stubEnv('VITE_AMAP_KEY', 'qa-test-key');
    const { MapView } = await loadFreshModules();

    // 让 <script> 注入立刻触发 onerror（等价于网络/CDN 加载失败）
    vi.spyOn(document.head, 'appendChild').mockImplementation(((node: Node) => {
      const el = node as HTMLScriptElement;
      if (el.tagName === 'SCRIPT') {
        el.onerror?.call(el, new Event('error'));
      }
      return node;
    }) as never);

    render(<MapView payload={makePayload()} />);

    await waitFor(() => expect(screen.getByTestId('map-sketch')).toBeTruthy());
    expect(screen.queryByTestId('map-canvas')).toBeNull();
    expect(unhandled).toEqual([]);
  });

  it('路径 3：适配器抛异常 → 降级为自带示意图，不崩', async () => {
    vi.stubEnv('VITE_AMAP_KEY', 'qa-test-key');
    const { MapView, mapAdapter } = await loadFreshModules();

    // 适配器自己不兜异常时，MapView 必须接住（否则整页白屏）
    mapAdapter.registerMapAdapter({
      id: 'qa-throw',
      displayName: 'QA 抛错适配器',
      isConfigured: () => true,
      createMap: async () => {
        throw new Error('QA: 初始化异常');
      },
    });
    mapAdapter.setMapAdapter('qa-throw');

    render(<MapView payload={makePayload()} />);

    await waitFor(() => expect(screen.getByTestId('map-sketch')).toBeTruthy());
    expect(screen.queryByTestId('map-canvas')).toBeNull();
    expect(unhandled).toEqual([]);
  });

  it('安全密钥必须在脚本注入前写入（顺序错了等于没配）', async () => {
    vi.stubEnv('VITE_AMAP_KEY', 'qa-key');
    vi.stubEnv('VITE_AMAP_SECURITY_CODE', 'qa-jscode');
    const { MapView } = await loadFreshModules();

    // 在「脚本被插进 head 的那一刻」抓 window._AMapSecurityConfig —— 官方要求它先于脚本就位
    let configAtInject: unknown = null;
    vi.spyOn(document.head, 'appendChild').mockImplementation(((node: Node) => {
      const el = node as HTMLScriptElement;
      if (el.tagName === 'SCRIPT' && el.src.includes('webapi.amap.com')) {
        configAtInject = (window as unknown as { _AMapSecurityConfig?: unknown })._AMapSecurityConfig;
        el.onerror?.call(el, new Event('error'));
      }
      return node;
    }) as never);

    render(<MapView payload={makePayload()} />);

    await waitFor(() => expect(screen.getByTestId('map-sketch')).toBeTruthy());
    expect(configAtInject).toMatchObject({ securityJsCode: 'qa-jscode' });
    expect(unhandled).toEqual([]);
  });

  it('路径 4：payload 为 null → 降级为「暂无地点数据」，不崩', async () => {
    vi.stubEnv('VITE_AMAP_KEY', 'qa-test-key');
    const { MapView } = await loadFreshModules();

    render(<MapView payload={null} />);

    await waitFor(() => expect(screen.getByTestId('map-fallback')).toBeTruthy());
    expect(screen.getByTestId('map-fallback').textContent ?? '').toContain('暂无地点数据');
    expect(unhandled).toEqual([]);
  });

  it('路径 5：payload 为 null 且地图 SDK 已就绪 → 仍不崩（不会去建地图）', async () => {
    vi.stubEnv('VITE_AMAP_KEY', 'qa-test-key');
    const { MapView, mapAdapter } = await loadFreshModules();

    const created = vi.fn();
    mapAdapter.registerMapAdapter({
      id: 'spy',
      displayName: 'Spy',
      isConfigured: () => true,
      createMap: async (_container, _payload) => {
        created();
        return { focus: () => undefined, destroy: () => undefined };
      },
    });
    mapAdapter.setMapAdapter('spy');

    render(<MapView payload={null} />);
    await waitFor(() => expect(screen.getByTestId('map-fallback')).toBeTruthy());
    expect(created).not.toHaveBeenCalled();
  });
});

describe('QA · 地图供应商可替换', () => {
  it('注册自定义适配器并切换后，MapView 走自定义适配器', async () => {
    vi.stubEnv('VITE_AMAP_KEY', '');
    const { MapView, mapAdapter } = await loadFreshModules();

    const createMap = vi.fn(async (_container: HTMLElement, _payload: MapPayload) => ({
      focus: () => undefined,
      destroy: () => undefined,
    }));
    mapAdapter.registerMapAdapter({
      id: 'custom-vendor',
      displayName: '自定义厂商',
      isConfigured: () => true,
      createMap,
    });

    expect(mapAdapter.setMapAdapter('custom-vendor')).toBe(true);
    expect(mapAdapter.getMapAdapter().id).toBe('custom-vendor');

    const payload = makePayload();
    render(<MapView payload={payload} />);

    await waitFor(() => expect(createMap).toHaveBeenCalledTimes(1));
    expect(createMap.mock.calls[0]?.[1]).toBe(payload);
    // 走真实地图分支 → 渲染地图容器而不是降级列表
    expect(screen.getByTestId('map-canvas')).toBeTruthy();
    expect(screen.queryByTestId('map-fallback')).toBeNull();
  });

  it('setMapAdapter 传入不存在的 id → 返回 false 且不改变当前适配器', async () => {
    const { mapAdapter } = await loadFreshModules();
    const before = mapAdapter.getMapAdapter().id;
    expect(mapAdapter.setMapAdapter('__not_exists__')).toBe(false);
    expect(mapAdapter.getMapAdapter().id).toBe(before);
  });

  it('默认适配器按凭证选：无 key → 腾讯（未配置）；有 key → 高德（已配置）', async () => {
    vi.stubEnv('VITE_AMAP_KEY', '');
    const { mapAdapter } = await loadFreshModules();
    expect(mapAdapter.getMapAdapter().id).toBe('tencent');
    expect(mapAdapter.getMapAdapter().isConfigured()).toBe(false);

    vi.stubEnv('VITE_AMAP_KEY', 'qa-test-key');
    const fresh = await loadFreshModules();
    expect(fresh.mapAdapter.getMapAdapter().id).toBe('amap');
    expect(fresh.mapAdapter.getMapAdapter().isConfigured()).toBe(true);
  });
});

describe('QA · App 层没有硬编码地图厂商', () => {
  it('厂商 SDK 只出现在共享地图适配器一处（可替换点集中在一处）', async () => {
    const { readFileSync, readdirSync, statSync } = await import('node:fs');
    const { join, relative, resolve, sep } = await import('node:path');

    const repoRoot = resolve(process.cwd(), '..', '..');
    const roots = [
      resolve(process.cwd(), 'src'),
      resolve(repoRoot, 'packages', 'ui', 'src', 'online'),
    ];
    const files: string[] = [];
    const walkDir = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) walkDir(full);
        else if (/\.tsx?$/.test(entry)) files.push(full);
      }
    };
    for (const root of roots) walkDir(root);

    const vendorHits: string[] = [];
    for (const file of files) {
      const relPath = relative(repoRoot, file).split(sep).join('/');
      readFileSync(file, 'utf8')
        .split(/\r?\n/)
        .forEach((text, index) => {
          if (/webapi\.amap\.com|new AMap|AMap\./.test(text)) {
            vendorHits.push(`${relPath}:${index + 1}: ${text.trim()}`);
          }
        });
    }
    expect(vendorHits.length).toBeGreaterThan(0);
    for (const hit of vendorHits) {
      expect(
        hit.startsWith('packages/ui/src/online/lib/mapAdapter.ts:'),
        `地图厂商硬编码散落在 App 层：${hit}`,
      ).toBe(true);
    }
  });

  it('MapView 通过 getMapAdapter 取适配器，而不是直接引用具体厂商', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const text = readFileSync(
      resolve(process.cwd(), '..', '..', 'packages', 'ui', 'src', 'online', 'components', 'MapView.tsx'),
      'utf8',
    );
    expect(text).toContain('getMapAdapter');
    expect(text).not.toContain('amapAdapter');
    expect(text).not.toContain('AMap');
  });
});
