import { afterEach, describe, expect, it, vi } from 'vitest';

import { createWebClientDownloadService } from '../src/clientDownload';
import { resolveWebClientDownloadConfig } from '../src/clientDownloadConfig';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Web 下载服务 · Android App Links', () => {
  it('配置 HTTPS App Links 后优先打开 App Link 并携带 code/server', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', {
      ...navigator,
      userAgent:
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
      platform: 'Linux armv8l',
    });
    let opened = '';
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      opened = this.href;
    });
    const service = createWebClientDownloadService(resolveWebClientDownloadConfig(), {
      cache: { getItem: () => null, setItem: () => undefined },
      requestHandoffCode: async () => 'tth_testcode123456',
      apiOrigin: () => 'https://tripatlas.example.com/app/',
      appLinkUrl: () => 'https://tripatlas.example.com/app/open/',
    });

    await service.openApp();
    expect(opened).toBe(
      'https://tripatlas.example.com/app/open?code=tth_testcode123456&server=https%3A%2F%2Ftripatlas.example.com%2Fapp',
    );
    expect(opened).not.toContain('intent://');
    await vi.advanceTimersByTimeAsync(1600);
  });

  it('App Link 地址不是 HTTPS 时回退原有 intent 逻辑', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', {
      ...navigator,
      userAgent:
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
      platform: 'Linux armv8l',
    });
    let opened = '';
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      opened = this.href;
    });
    const service = createWebClientDownloadService(resolveWebClientDownloadConfig(), {
      cache: { getItem: () => null, setItem: () => undefined },
      requestHandoffCode: async () => 'tth_testcode123456',
      apiOrigin: () => 'https://tripatlas.example.com',
      appLinkUrl: () => 'http://tripatlas.example.com/app/open',
    });

    await service.openApp();
    expect(opened).toContain('intent://open?code=tth_testcode123456');
    await vi.advanceTimersByTimeAsync(800);
  });
});
