/**
 * 共享 UI 确定性视觉回归。
 *
 * 使用固定 fixture、能力档案、会话、字体、时钟、视口与动画禁用状态，
 * 在独立 Vite 应用内渲染共享 `OnlineApp`，由 Playwright 截图后与自身历史基线做像素对比。
 *
 * 注意：基线必须在同一渲染环境（同一 Playwright 浏览器镜像）生成与比对；
 * 不与 Android WebView 或其它浏览器做跨平台像素比较。
 *
 * 用法：
 *   node tools/visual/run.mjs                    # 对比当前基线
 *   node tools/visual/run.mjs --update           # 显式更新基线
 *   node tools/visual/run.mjs --target=desktop   # 仅 desktop / mobile
 *   node tools/visual/run.mjs --page=plans,import
 * 本地可用 VISUAL_CHANNEL=msedge 使用系统 Edge 快速预览（不要用 Edge 生成 CI 基线）。
 */
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, isAbsolute, join, relative as pathRelative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..');
const DIST_DIR = join(HERE, 'dist');
const BASELINE_DIR = join(HERE, 'baseline');
const ARTIFACT_DIR = join(HERE, 'artifacts');
const FIXED_TIME = '2031-05-01T09:30:00+08:00';

const TARGETS = [
  { name: 'desktop', viewport: { width: 1440, height: 900 } },
  { name: 'mobile', viewport: { width: 411, height: 923 } },
];

const PAGES = [
  { name: 'plans', path: '/plans', ready: '[data-testid="plan-card-p1"]' },
  { name: 'itinerary', path: '/plans/p1/itinerary', ready: '[data-testid="detail-tabs"]' },
  { name: 'expenses', path: '/plans/p1/expenses', ready: '[data-testid="detail-tabs"]' },
  { name: 'import', path: '/plans/p1/import', ready: '[data-testid="import-page"]' },
  {
    name: 'conflicts',
    path: '/plans/p1/conflicts',
    ready: '[data-testid="sync-conflict-conf-visual-1"]',
  },
  {
    name: 'draft-changes',
    path: '/plans/p1/drafts/draft-visual-1',
    ready: '[data-testid="draft-change-list"]',
  },
  {
    name: 'draft',
    path: '/plans/p1/drafts/draft-visual-1',
    ready: '[data-testid="draft-review-tabs"]',
    click: '[data-testid="draft-tab-itinerary"]',
    afterClickReady: '[data-testid="preview-view-toolbar"]',
  },
  {
    name: 'draft-preview',
    path: '/plans/p1/drafts/draft-visual-1/preview',
    ready: '[data-testid="draft-preview-view"] article.daycard',
  },
  {
    name: 'share',
    path: '/s/visual-share',
    ready: '.ta-share-trip article.daycard',
  },
];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

function parseArgs(argv) {
  const options = { update: false, targets: null, pages: null };
  for (const arg of argv) {
    if (arg === '--update') options.update = true;
    else if (arg.startsWith('--target=')) {
      options.targets = arg.slice('--target='.length).split(',').filter(Boolean);
    } else if (arg.startsWith('--page=')) {
      options.pages = arg.slice('--page='.length).split(',').filter(Boolean);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  for (const target of options.targets ?? []) {
    if (!TARGETS.some((item) => item.name === target)) {
      throw new Error(`未知 target：${target}`);
    }
  }
  for (const page of options.pages ?? []) {
    if (!PAGES.some((item) => item.name === page)) {
      throw new Error(`未知 page：${page}`);
    }
  }
  return options;
}

function resolveViteBin() {
  // vite 声明在 apps/web；npm 可能把它提升到根 node_modules，也可能留在 apps/web/node_modules
  const webRequire = createRequire(join(REPO_ROOT, 'apps', 'web', 'package.json'));
  const viteRoot = dirname(webRequire.resolve('vite/package.json'));
  return join(viteRoot, 'bin', 'vite.js');
}

function buildFixtureApp() {
  const viteBin = resolveViteBin();
  const result = spawnSync(process.execPath, [viteBin, 'build', '--logLevel', 'warn'], {
    cwd: HERE,
    stdio: 'inherit',
    env: { ...process.env, NODE_ENV: 'production' },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`视觉 fixture 构建失败（exit ${result.status}）`);
}

function relativeFromDist(file) {
  const rel = pathRelative(DIST_DIR, file);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null;
  return rel;
}

function readMaxDiffPixels() {
  const raw = (process.env.VISUAL_MAX_DIFF_PIXELS ?? '0').trim();
  if (!/^\d+$/.test(raw)) {
    throw new Error(`VISUAL_MAX_DIFF_PIXELS 必须是非负整数：${raw}`);
  }
  return Number(raw);
}

function startStaticServer() {
  const server = createServer((req, res) => {
    try {
      const pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://127.0.0.1').pathname);
      const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const file = resolve(DIST_DIR, relative);
      if (relativeFromDist(file) === null || !existsSync(file)) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('not found');
        return;
      }
      res.writeHead(200, {
        'content-type': MIME[extname(file)] ?? 'application/octet-stream',
        'cache-control': 'no-store',
      });
      res.end(readFileSync(file));
    } catch (error) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(error instanceof Error ? error.message : String(error));
    }
  });
  return new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        rejectListen(new Error('无法获取视觉测试静态服务器端口'));
        return;
      }
      resolveListen({ server, url: `http://127.0.0.1:${address.port}` });
    });
  });
}

function readPng(file) {
  return PNG.sync.read(readFileSync(file));
}

function comparePng(actualFile, baselineFile, diffFile, maxDiff) {
  const actual = readPng(actualFile);
  const baseline = readPng(baselineFile);
  if (actual.width !== baseline.width || actual.height !== baseline.height) {
    return {
      ok: false,
      reason: `尺寸不一致 actual=${actual.width}x${actual.height} baseline=${baseline.width}x${baseline.height}`,
      diffPixels: null,
    };
  }
  const diff = new PNG({ width: actual.width, height: actual.height });
  const diffPixels = pixelmatch(actual.data, baseline.data, diff.data, actual.width, actual.height, {
    threshold: 0.1,
    includeAA: false,
    alpha: 0.5,
    diffColor: [255, 0, 0],
  });
  if (diffPixels > maxDiff) {
    mkdirSync(dirname(diffFile), { recursive: true });
    writeFileSync(diffFile, PNG.sync.write(diff));
    return { ok: false, reason: `像素差异 ${diffPixels}（允许 ${maxDiff}）`, diffPixels };
  }
  return { ok: true, reason: '', diffPixels };
}

async function run() {
  const options = parseArgs(process.argv.slice(2));
  const maxDiff = readMaxDiffPixels();
  if (options.update && process.env.VISUAL_CHANNEL) {
    throw new Error('--update 仅允许使用 Playwright 内置 Chromium 生成基线，禁止设置 VISUAL_CHANNEL');
  }
  const targets = TARGETS.filter((item) => !options.targets || options.targets.includes(item.name));
  const pages = PAGES.filter((item) => !options.pages || options.pages.includes(item.name));
  if (targets.length === 0 || pages.length === 0) throw new Error('没有匹配的视觉目标或页面');

  buildFixtureApp();
  const { server, url } = await startStaticServer();
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.VISUAL_CHANNEL ? { channel: process.env.VISUAL_CHANNEL } : {}),
    args: ['--font-render-hinting=none', '--disable-lcd-text', '--force-color-profile=srgb'],
  });

  const results = [];
  try {
    for (const target of targets) {
      const context = await browser.newContext({
        viewport: target.viewport,
        deviceScaleFactor: 1,
        locale: 'zh-CN',
        timezoneId: 'Asia/Shanghai',
        colorScheme: 'light',
        reducedMotion: 'reduce',
        serviceWorkers: 'block',
      });
      await context.addInitScript(({ fixedTime }) => {
        const fixed = new Date(fixedTime).valueOf();
        class FixedDate extends Date {
          constructor(...args) {
            if (args.length === 0) super(fixed);
            else super(...args);
          }
          static now() {
            return fixed;
          }
        }
        Object.defineProperty(window, 'Date', { value: FixedDate });
        let seed = 20310501;
        Math.random = () => {
          seed = (seed * 1664525 + 1013904223) >>> 0;
          return seed / 0x100000000;
        };
      }, { fixedTime: FIXED_TIME });

      await context.route('**/*', (route) => {
        const requestUrl = route.request().url();
        if (requestUrl.startsWith(url) || requestUrl.startsWith('data:') || requestUrl.startsWith('blob:')) {
          void route.continue();
        } else {
          void route.abort();
        }
      });

      for (const pageDef of pages) {
        const page = await context.newPage();
        const pageErrors = [];
        page.on('pageerror', (error) => pageErrors.push(error.message));
        try {
          await page.goto(`${url}/?path=${encodeURIComponent(pageDef.path)}`, {
            waitUntil: 'networkidle',
          });
          await page.waitForSelector(pageDef.ready, { timeout: 15000 });
          if (pageDef.click) {
            await page.click(pageDef.click);
            if (pageDef.afterClickReady) {
              await page.waitForSelector(pageDef.afterClickReady, { timeout: 15000 });
            }
          }
          await page.evaluate(async () => {
            await document.fonts.ready;
          });
          if (pageDef.name === 'share') {
            await page.waitForTimeout(500);
          } else if (pageDef.name === 'itinerary' || pageDef.name === 'draft-preview') {
            await page.waitForSelector('.ta-detailhead__title, .ta-detailhead', { timeout: 5000 }).catch(() => undefined);
            await page.waitForTimeout(500);
          } else {
            await page.waitForTimeout(200);
          }
          if (pageErrors.length > 0) {
            throw new Error(`页面脚本错误：${pageErrors.join(' | ')}`);
          }
          const relative = join(target.name, `${pageDef.name}.png`);
          const baselineFile = join(BASELINE_DIR, relative);
          const artifactActual = join(ARTIFACT_DIR, target.name, `${pageDef.name}.actual.png`);
          if (options.update) {
            mkdirSync(dirname(baselineFile), { recursive: true });
            await page.screenshot({ path: baselineFile, animations: 'disabled', caret: 'hide' });
            results.push({ ok: true, label: `${target.name}/${pageDef.name}`, detail: '已更新基线' });
          } else {
            mkdirSync(dirname(artifactActual), { recursive: true });
            await page.screenshot({ path: artifactActual, animations: 'disabled', caret: 'hide' });
            if (!existsSync(baselineFile)) {
              results.push({
                ok: false,
                label: `${target.name}/${pageDef.name}`,
                detail: `缺少基线 ${relative}，请显式运行 --update`,
              });
            } else {
              const diffFile = join(ARTIFACT_DIR, target.name, `${pageDef.name}.diff.png`);
              const compared = comparePng(artifactActual, baselineFile, diffFile, maxDiff);
              results.push({
                ok: compared.ok,
                label: `${target.name}/${pageDef.name}`,
                detail: compared.ok ? '一致' : `${compared.reason}；diff=${diffFile}`,
              });
            }
          }
        } catch (error) {
          results.push({
            ok: false,
            label: `${target.name}/${pageDef.name}`,
            detail: error instanceof Error ? error.message : String(error),
          });
        } finally {
          await page.close();
        }
      }
      await context.close();
    }
  } finally {
    await browser.close();
    await new Promise((resolveClose) => server.close(resolveClose));
  }

  for (const result of results) {
    console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${result.label} — ${result.detail}`);
  }
  const failed = results.filter((item) => !item.ok);
  console.log(`\n视觉回归：${results.length - failed.length}/${results.length} 通过`);
  if (failed.length > 0) process.exitCode = 1;
}

run().catch((error) => {
  console.error(error?.stack || String(error));
  process.exitCode = 1;
});
