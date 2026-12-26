/**
 * 全局安全响应头：API 严格 CSP、Web 文档 CSP、nosniff / Referrer-Policy / frame 保护，
 * 以及仅在 HTTPS（含受信代理转发的 X-Forwarded-Proto）下下发 HSTS。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  API_CONTENT_SECURITY_POLICY,
  STRICT_TRANSPORT_SECURITY,
  WEB_CONTENT_SECURITY_POLICY,
} from '../src/middleware/securityHeaders.js';
import { createHarness, type Harness } from './helpers/harness.js';

function buildFakeDist(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tripatlas-security-webdist-'));
  writeFileSync(
    join(dir, 'index.html'),
    '<!doctype html><html><body><div id="root"></div><script type="module" src="/assets/app.js"></script></body></html>',
    'utf8',
  );
  mkdirSync(join(dir, 'assets'), { recursive: true });
  writeFileSync(join(dir, 'assets', 'app.js'), 'console.log("app");', 'utf8');
  return dir;
}

describe('安全响应头', () => {
  let distDir: string;
  let harness: Harness;
  let proxyHarness: Harness;

  beforeAll(async () => {
    distDir = buildFakeDist();
    harness = await createHarness({ webDistDir: distDir });
    proxyHarness = await createHarness({
      config: { trustProxy: true, trustedProxyCount: 1 },
    });
  });

  afterAll(async () => {
    await harness?.cleanup();
    await proxyHarness?.cleanup();
    rmSync(distDir, { recursive: true, force: true });
  });

  it('API 响应带严格 CSP、nosniff、Referrer-Policy 与 frame 拒绝，HTTP 不下发 HSTS', async () => {
    const response = await harness.request().get('/api/health');
    expect(response.status).toBe(200);
    expect(response.headers['content-security-policy']).toBe(API_CONTENT_SECURITY_POLICY);
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(response.headers['x-frame-options']).toBe('DENY');
    expect(response.headers['strict-transport-security']).toBeUndefined();
  });

  it('Web 入口 HTML 使用允许内联样式/运行时与地图 SDK 的文档 CSP', async () => {
    const response = await harness.request().get('/').set('Accept', 'text/html');
    expect(response.status).toBe(200);
    expect(response.headers['content-security-policy']).toBe(WEB_CONTENT_SECURITY_POLICY);
    const csp = String(response.headers['content-security-policy']);
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self' 'unsafe-inline'");
    expect(csp).toContain('https://webapi.amap.com');
    expect(csp).toContain('https://map.qq.com');
    expect(csp).toContain("style-src 'self' 'unsafe-inline'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(response.headers['x-content-type-options']).toBe('nosniff');

    // 地图 SDK 运行所需能力：WebGL/GL 动态求值、腾讯瓦片与样式接口、高德默认图标。
    const directives = new Map(
      csp.split('; ').map((part) => {
        const [name = '', ...sources] = part.split(' ');
        return [name, sources] as const;
      }),
    );
    expect(directives.get('script-src')).toEqual(
      expect.arrayContaining(["'unsafe-eval'", 'https://webapi.amap.com', 'https://map.qq.com']),
    );
    expect(directives.get('style-src')).toEqual(expect.arrayContaining(['blob:']));
    expect(directives.get('img-src')).toEqual(
      expect.arrayContaining(['http://*.amap.com', 'https://*.gtimg.com', 'https://*.qpic.cn']),
    );
    expect(directives.get('connect-src')).toEqual(
      expect.arrayContaining(['https://*.gtimg.com', 'https://*.qpic.cn']),
    );
    expect(directives.get('worker-src')).toEqual(expect.arrayContaining(["'self'", 'blob:']));
  });

  it('受信代理转发的 HTTPS 请求才下发 HSTS；未受信来源伪造的协议头无效', async () => {
    const secure = await proxyHarness
      .request()
      .get('/api/health')
      .set('X-Forwarded-Proto', 'https');
    expect(secure.status).toBe(200);
    expect(secure.headers['strict-transport-security']).toBe(STRICT_TRANSPORT_SECURITY);

    const plain = await proxyHarness
      .request()
      .get('/api/health')
      .set('X-Forwarded-Proto', 'http');
    expect(plain.headers['strict-transport-security']).toBeUndefined();

    const untrusted = await harness
      .request()
      .get('/api/health')
      .set('X-Forwarded-Proto', 'https');
    expect(untrusted.headers['strict-transport-security']).toBeUndefined();
  });
});
