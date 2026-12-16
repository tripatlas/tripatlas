/**
 * Web 静态产物同源托管（单容器形态：`/` 就是 UI）。
 *
 * 覆盖的是**门禁语义**，不是「文件能不能读到」：
 * 1. 导航请求（`Accept: text/html`）→ 入口 HTML，深链也回入口（history 路由）；
 * 2. **API 绝不被兜底吞掉**：`/api/*` 的 404 必须仍是 JSON；
 * 3. **资源请求绝不兜成 HTML**：缺失的 `.js` 必须 404，否则浏览器拿到 `text/html`
 * 的脚本 → 白屏，比 404 难查得多；
 * 4. 缓存头：`index.html` 不缓存、`assets/*` 一年不可变；
 * 5. dist 缺失 → 纯 API 形态仍可用（不能因为没构建前端就起不来）。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './helpers/harness.js';

/** 造一份最小可用的前端产物。 */
function buildFakeDist(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tripatlas-webdist-'));
  writeFileSync(
    join(dir, 'index.html'),
    '<!doctype html><html><body><div id="root"></div><script type="module" src="/assets/app.js"></script></body></html>',
    'utf8',
  );
  mkdirSync(join(dir, 'assets'), { recursive: true });
  writeFileSync(join(dir, 'assets', 'app.js'), 'console.log("app");', 'utf8');
  return dir;
}

describe('Web 静态托管（同源 UI）', () => {
  let distDir: string;
  let harness: Harness;
  let apiOnly: Harness;

  beforeAll(async () => {
    distDir = buildFakeDist();
    harness = await createHarness({ webDistDir: distDir });
    apiOnly = await createHarness(); // 默认 webDistDir 不存在 = 纯 API 形态
  });

  afterAll(async () => {
    await harness?.cleanup();
    await apiOnly?.cleanup();
    rmSync(distDir, { recursive: true, force: true });
  });

  it('GET / （导航请求）→ 200 text/html，含 #root 挂载点', async () => {
    const response = await harness.request().get('/').set('Accept', 'text/html');
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
    expect(response.text).toContain('<div id="root">');
  });

  it('GET / 在 Accept: */*（curl / 探针默认）下同样 200 HTML', async () => {
    // 【为什么单列一条】浏览器导航带 text/html，但 curl、监控、健康检查默认带 `*/*`。
    // 若根路径也要求 text/html，就会出现「浏览器能开、curl / 却 404」——
    // CI 门禁与人工排查都会被它误导。
    const response = await harness.request().get('/').set('Accept', '*/*');
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
    expect(response.text).toContain('<div id="root">');
  });

  it('深链 GET /plans/abc（导航请求）→ 200 HTML（history 路由由前端接管）', async () => {
    const response = await harness.request().get('/plans/abc').set('Accept', 'text/html');
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
    expect(response.text).toContain('<div id="root">');
  });

  it('GET /assets/app.js → 200 且带 immutable 长缓存', async () => {
    const response = await harness.request().get('/assets/app.js');
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toContain('immutable');
  });

  it('index.html 与兜底响应 → Cache-Control: no-store（换镜像不吃旧壳子）', async () => {
    for (const path of ['/', '/plans/abc']) {
      const response = await harness.request().get(path).set('Accept', 'text/html');
      expect(response.headers['cache-control'], `${path} 不应被缓存`).toBe('no-store');
    }
  });

  it('大小写变体 /API/__nope → 404 JSON（Express 路由不区分大小写，语义必须一致）', async () => {
    // Express 默认 `caseSensitive: false`：`/API/health` 会命中 API 路由。
    // 因此 `/API/*` 在语义上属于 API 命名空间，不能被静态兜底变成 200 HTML。
    const response = await harness.request().get('/API/__nope').set('Accept', 'text/html');
    expect(response.status).toBe(404);
    expect(response.headers['content-type']).toContain('application/json');
  });

  it('百分号编码绕过 /%61pi/__nope → 404 JSON（解码后再判命名空间）', async () => {
    // `%61` = 'a'：Express 按**解码后**的路径匹配，故它等价于 `/api/__nope`。
    const response = await harness.request().get('/%61pi/__nope').set('Accept', 'text/html');
    expect(response.status).toBe(404);
    expect(response.headers['content-type']).toContain('application/json');
  });

  it('重复斜杠 //api/__nope → 404 JSON（折叠后再判命名空间）', async () => {
    const response = await harness.request().get('//api/__nope').set('Accept', 'text/html');
    expect(response.status).toBe(404);
    expect(response.headers['content-type']).toContain('application/json');
  });

  it('GET /api/__nope → 404 JSON（兜底不吞 API 语义）', async () => {
    const response = await harness.request().get('/api/__nope').set('Accept', 'text/html');
    expect(response.status).toBe(404);
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.body['error']['code']).toBe('NOT_FOUND');
  });

  it('缺失的静态资源 GET /assets/missing.js → 404（绝不兜成 HTML）', async () => {
    const response = await harness.request().get('/assets/missing.js').set('Accept', '*/*');
    expect(response.status).toBe(404);
    expect(response.headers['content-type']).toContain('application/json');
  });

  it('带扩展名的导航请求 GET /x.html（不存在）→ 404（规则一致：带扩展名不兜底）', async () => {
    const response = await harness.request().get('/x.html').set('Accept', 'text/html');
    expect(response.status).toBe(404);
  });

  it('非 GET 的未知路径 POST /whatever → 404 JSON（写请求不兜底）', async () => {
    const response = await harness.request().post('/whatever').set('Accept', 'text/html').send({});
    expect(response.status).toBe(404);
    expect(response.body['error']['code']).toBe('NOT_FOUND');
  });

  it('探针与 API 仍走各自逻辑（未被静态层截走）', async () => {
    const healthz = await harness.request().get('/healthz').set('Accept', 'text/html');
    expect(healthz.status).toBe(200);
    expect(healthz.body).toEqual({ status: 'ok' });

    const apiHealth = await harness.request().get('/api/health').set('Accept', 'text/html');
    expect(apiHealth.status).toBe(200);
    expect(apiHealth.body['ok']).toBe(true);
  });

  it('dist 缺失（纯 API 形态）→ GET / 仍是 404 JSON，但服务可用', async () => {
    const root = await apiOnly.request().get('/').set('Accept', 'text/html');
    expect(root.status).toBe(404);
    expect(root.body['error']['code']).toBe('NOT_FOUND');

    const healthz = await apiOnly.request().get('/healthz');
    expect(healthz.status).toBe(200);
  });
});
