/**
 * 腾讯地图适配器：构建期 key 直连 + `_TMapSecurityConfig` 代理兼容。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MapPayload } from '@tripatlas/core/renderer';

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

async function loadFresh(): Promise<typeof import('@tripatlas/ui/online')> {
  vi.resetModules();
  await import('../src/mapProvider');
  return import('@tripatlas/ui/online');
}

/** 拦截脚本注入并立即触发 onerror，记录注入的脚本元素。 */
function captureFailingScripts(): HTMLScriptElement[] {
  const scripts: HTMLScriptElement[] = [];
  vi.spyOn(document.head, 'appendChild').mockImplementation(((node: Node) => {
    const el = node as HTMLScriptElement;
    if (el.tagName === 'SCRIPT') {
      scripts.push(el);
      el.onerror?.call(el, new Event('error'));
    }
    return node;
  }) as never);
  return scripts;
}

describe('腾讯地图适配器', () => {
  beforeEach(() => {
    delete (window as unknown as { TMap?: unknown }).TMap;
    delete (window as unknown as { _TMapSecurityConfig?: unknown })._TMapSecurityConfig;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    delete (window as unknown as { TMap?: unknown }).TMap;
    delete (window as unknown as { _TMapSecurityConfig?: unknown })._TMapSecurityConfig;
  });

  it('配置 VITE_TENCENT_KEY 时选择腾讯并判定已配置', async () => {
    vi.stubEnv('VITE_AMAP_KEY', '');
    vi.stubEnv('VITE_TENCENT_KEY', ' tmap-key ');
    const adapter = await loadFresh();

    expect(adapter.getMapAdapter().id).toBe('tencent');
    expect(adapter.getMapAdapter().isConfigured()).toBe(true);
    expect(adapter.getTencentKey()).toBe('tmap-key');
    expect(adapter.mapBackendLabel()).toBe('地图');
  });

  it('直连时脚本 URL 带 key，加载失败返回 null', async () => {
    vi.stubEnv('VITE_AMAP_KEY', '');
    vi.stubEnv('VITE_TENCENT_KEY', 'tmap-key');
    const adapter = await loadFresh();
    const scripts = captureFailingScripts();
    const container = document.createElement('div');

    await expect(adapter.tencentAdapter.createMap(container, PAYLOAD)).resolves.toBeNull();

    expect(scripts).toHaveLength(1);
    expect(scripts[0]?.src).toBe('https://map.qq.com/api/gljs?v=1.exp&key=tmap-key');
  });

  it('仅有 `_TMapSecurityConfig` 代理时也启用腾讯，脚本不追加 key', async () => {
    vi.stubEnv('VITE_AMAP_KEY', '');
    vi.stubEnv('VITE_TENCENT_KEY', '');
    (window as unknown as { _TMapSecurityConfig?: unknown })._TMapSecurityConfig = {
      serviceHost: '/api/_TMapService',
    };
    const adapter = await loadFresh();
    const scripts = captureFailingScripts();

    expect(adapter.getMapAdapter().id).toBe('tencent');
    expect(adapter.getMapAdapter().isConfigured()).toBe(true);

    const container = document.createElement('div');
    await expect(adapter.tencentAdapter.createMap(container, PAYLOAD)).resolves.toBeNull();

    expect(scripts).toHaveLength(1);
    expect(scripts[0]?.src).toBe('https://map.qq.com/api/gljs?v=1.exp');
  });
});
