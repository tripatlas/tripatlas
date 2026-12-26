import { describe, expect, it, vi, afterEach } from 'vitest';
import type { ClientDownloadConfig } from '@tripatlas/core';
import {
  DEFAULT_CLIENT_APK_URL,
  DEFAULT_CLIENT_MIRROR_PREFIXES,
  resolveWebClientDownloadConfig,
} from '../src/clientDownloadConfig';
import { createWebClientDownloadService } from '../src/clientDownload';

function androidConfig(): ClientDownloadConfig {
  return {
    artifacts: [
      {
        platform: 'android',
        kind: 'apk',
        fileName: 'tripatlas-latest.apk',
        url: DEFAULT_CLIENT_APK_URL,
        version: '0.1.0',
        notesUrl: 'https://github.com/tripatlas/tripatlas/releases/latest',
      },
    ],
    sources: [
      { id: 'github', label: 'GitHub 直连', prefix: '' },
      { id: 'mirror-gh-proxy-com', label: 'gh-proxy.com', prefix: 'https://gh-proxy.com/' },
    ],
    probe: { url: 'https://github.com/tripatlas/tripatlas/releases/latest/download/probe.bin', size: 65536 },
  };
}

function stubNavigator(overrides: Record<string, unknown>): void {
  vi.stubGlobal('navigator', { ...navigator, ...overrides });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Web 客户端下载配置', () => {
  it('固定指向当前仓库 GitHub Release 并内置验证过的公开镜像前缀', () => {
    const config = resolveWebClientDownloadConfig();
    expect(config.artifacts[0]?.url).toBe(DEFAULT_CLIENT_APK_URL);
    expect(config.sources[0]).toMatchObject({ id: 'github', prefix: '' });
    expect(config.sources.slice(1).map((source) => source.prefix)).toEqual([
      ...DEFAULT_CLIENT_MIRROR_PREFIXES,
    ]);
    expect(config.sources.map((source) => source.prefix)).toEqual([
      '',
      'https://gh-proxy.com/',
      'https://ghproxy.xyz/',
      'https://ghproxy.io/',
      'https://fastgit.cc/',
    ]);
    expect(config.sources.map((source) => source.prefix)).not.toContain('https://mirror.ghproxy.com/');
    expect(config.sources.map((source) => source.prefix)).not.toContain('https://ghproxy.net/');
  });
});

describe('Web 客户端下载服务', () => {
  it('Windows 浏览器没有对应产物时状态为 unsupported 且不渲染入口', () => {
    stubNavigator({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', platform: 'Win32', userAgentData: { platform: 'Windows' } });
    const service = createWebClientDownloadService(androidConfig(), { cache: { getItem: () => null, setItem: () => undefined } });
    expect(service.getView().status).toBe('unsupported');
    expect(service.getView().artifact).toBeNull();
  });

  it('Android 浏览器并行探测线路并选择吞吐更高的镜像，支持手动切换与下载', async () => {
    stubNavigator({
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/124.0 Mobile Safari/537.36',
      platform: 'Linux armv8l',
      userAgentData: { platform: 'Android' },
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const slow = url.includes('gh-proxy.com');
      return new Response(new Uint8Array(slow ? 1024 : 64 * 1024), { status: 206 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const store = new Map<string, string>();
    const service = createWebClientDownloadService(androidConfig(), {
      cache: { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => void store.set(key, value) },
    });
    expect(service.getView().status).toBe('idle');
    expect(service.getView().canOpenApp).toBe(true);
    await service.probe();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(service.getView().status).toBe('ready');
    expect(service.getView().selectedSourceId).toBe('github');
    expect(service.getView().error).toBeNull();

    service.selectSource('mirror-gh-proxy-com');
    expect(service.getView().selectedUrl).toBe(
      `https://gh-proxy.com/${DEFAULT_CLIENT_APK_URL}`,
    );
    service.download();
    expect(clickSpy).toHaveBeenCalledTimes(1);

    // 同一会话已有缓存时直接使用缓存线路，不重复探测。
    const cached = createWebClientDownloadService(androidConfig(), {
      cache: { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => void store.set(key, value) },
    });
    await cached.probe();
    expect(cached.getView().selectedSourceId).toBe('mirror-gh-proxy-com');
  });

  it('全部线路不可达时回退 GitHub 直连并给出提示', async () => {
    stubNavigator({
      userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/124.0 Mobile Safari/537.36',
      platform: 'Linux armv8l',
      userAgentData: { platform: 'Android' },
    });
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    const service = createWebClientDownloadService(androidConfig(), {
      cache: { getItem: () => null, setItem: () => undefined },
    });
    await service.probe();
    expect(service.getView().status).toBe('ready');
    expect(service.getView().selectedSourceId).toBe('github');
    expect(service.getView().error).toContain('GitHub 直连');
  });

  it('已登录时打开 App 会先申请一次性移交码并拼出 intent 深链', async () => {
    stubNavigator({
      userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/124.0 Mobile Safari/537.36',
      platform: 'Linux armv8l',
      userAgentData: { platform: 'Android' },
    });
    let opened = '';
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      opened = this.href;
    });
    const service = createWebClientDownloadService(androidConfig(), {
      cache: { getItem: () => null, setItem: () => undefined },
      requestHandoffCode: async () => 'tth_testcode123456',
      apiOrigin: () => 'https://tripatlas.example.com',
    });
    await service.openApp();
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(opened).toContain('intent://open?code=tth_testcode123456&server=https%3A%2F%2Ftripatlas.example.com#Intent;');
    expect(opened).toContain('scheme=tripatlas');
    expect(opened).toContain('package=com.tripatlas.app');
    expect(opened).toContain('S.browser_fallback_url=');
    expect(opened).not.toContain('Bearer');
  });

  it('带路径前缀的 API 基地址在打开 App 时保留前缀并去掉尾斜杠', async () => {
    stubNavigator({
      userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/124.0 Mobile Safari/537.36',
      platform: 'Linux armv8l',
      userAgentData: { platform: 'Android' },
    });
    let opened = '';
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      opened = this.href;
    });
    const service = createWebClientDownloadService(androidConfig(), {
      cache: { getItem: () => null, setItem: () => undefined },
      requestHandoffCode: async () => 'tth_testcode123456',
      apiOrigin: () => 'https://tripatlas.example.com/app/',
    });
    await service.openApp();
    expect(opened).toContain('code=tth_testcode123456&server=https%3A%2F%2Ftripatlas.example.com%2Fapp#Intent;');
    expect(opened).not.toContain('Bearer');
  });
});
