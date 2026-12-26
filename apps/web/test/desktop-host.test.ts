// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBrowserHostPort } from '../src/host';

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

  it('配置相对路径 API 基地址时分享链接拼在当前源的同源前缀下', () => {
    vi.stubEnv('VITE_API_BASE_URL', '/api-proxy/');
    const port = createBrowserHostPort();
    expect(port.resolveUrl('/s/token')).toBe(`${window.location.origin}/api-proxy/s/token`);
  });
});
