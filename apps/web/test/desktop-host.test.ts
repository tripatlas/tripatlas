// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBrowserHostPort, createBrowserOverlayHistory } from '../src/host';

afterEach(() => {
  delete window.__TRIATLAS_NATIVE_HOST__;
  vi.unstubAllEnvs();
});

describe('桌面原生宿主桥', () => {
  it('注入原生桥后优先走原生复制、保存、地址解析与重载', async () => {
    const saveTextFile = vi.fn(async () => '/downloads/plan.html');
    const saveBlob = vi.fn(async () => '/downloads/backup.zip');
    const copyText = vi.fn(async () => true);
    const resolveUrl = vi.fn((path: string) => `https://sync.example${path}`);
    const reloadApp = vi.fn();
    window.__TRIATLAS_NATIVE_HOST__ = { saveTextFile, saveBlob, copyText, resolveUrl, reloadApp };

    const port = createBrowserHostPort();
    await expect(port.copyText('复制内容')).resolves.toBe(true);
    expect(copyText).toHaveBeenCalledWith('复制内容');
    await port.saveTextFile('plan.html', '<html />', 'text/html');
    expect(saveTextFile).toHaveBeenCalledWith('plan.html', '<html />', 'text/html');
    const blob = new Blob(['binary'], { type: 'application/octet-stream' });
    await port.saveBlob('export.bin', blob);
    expect(saveBlob).toHaveBeenCalledWith('export.bin', blob);
    expect(port.resolveUrl('/s/token')).toBe('https://sync.example/s/token');
    port.reloadApp?.();
    expect(reloadApp).toHaveBeenCalled();
  });

  it('未注入原生桥时走 Web 浏览器实现', async () => {
    const port = createBrowserHostPort();
    expect(port.resolveUrl('/s/token')).toBe(`${window.location.origin}/s/token`);
    expect(port.resolveUrl('https://example.com/s/token')).toBe('https://example.com/s/token');
  });

  it('配置带路径前缀的跨源 API 基地址时分享链接保留部署前缀', () => {
    vi.stubEnv('VITE_API_BASE_URL', 'https://sync.example.test/prefix/');
    const port = createBrowserHostPort();
    expect(port.resolveUrl('/s/token')).toBe('https://sync.example.test/prefix/s/token');
  });

  it('浮层历史端口 clear 原地移除标记且保留同一条目的其他 state', () => {
    window.history.replaceState({ route: '/plans/p1/itinerary' }, '');
    const historyPort = createBrowserOverlayHistory();
    historyPort.push();
    expect(historyPort.isPushed()).toBe(true);
    expect(window.history.state).toMatchObject({ route: '/plans/p1/itinerary', __taMapOverlay: true });

    historyPort.clear?.();
    expect(historyPort.isPushed()).toBe(false);
    expect(window.history.state).toEqual({ route: '/plans/p1/itinerary' });
    window.history.replaceState(null, '');
  });

  it('配置相对路径 API 基地址时分享链接拼在当前源的同源前缀下', () => {
    vi.stubEnv('VITE_API_BASE_URL', '/api-proxy/');
    const port = createBrowserHostPort();
    expect(port.resolveUrl('/s/token')).toBe(`${window.location.origin}/api-proxy/s/token`);
  });

  it('宿主端口把前后台、网络恢复与震动委托给浏览器能力', () => {
    const port = createBrowserHostPort();
    const foreground = vi.fn();
    const online = vi.fn();
    const visibilityDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState');

    const stopForeground = port.subscribeForeground?.(foreground);
    const stopOnline = port.subscribeOnline?.(online);
    expect(typeof stopForeground).toBe('function');
    expect(typeof stopOnline).toBe('function');

    try {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('pageshow'));
      expect(foreground).toHaveBeenCalledTimes(2);

      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
      expect(foreground).toHaveBeenCalledTimes(3);

      window.dispatchEvent(new Event('online'));
      expect(online).toHaveBeenCalledTimes(1);

      stopForeground?.();
      stopOnline?.();
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('online'));
      expect(foreground).toHaveBeenCalledTimes(3);
      expect(online).toHaveBeenCalledTimes(1);
    } finally {
      if (visibilityDescriptor) {
        Object.defineProperty(document, 'visibilityState', visibilityDescriptor);
      } else {
        Reflect.deleteProperty(document, 'visibilityState');
      }
    }

    const vibrate = vi.fn();
    Object.defineProperty(navigator, 'vibrate', { configurable: true, value: vibrate });
    try {
      port.vibrate?.(8);
      expect(vibrate).toHaveBeenCalledWith(8);
    } finally {
      Reflect.deleteProperty(navigator, 'vibrate');
    }
  });
});
