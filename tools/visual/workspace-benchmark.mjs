import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const requireWeb = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const { build, preview } = await import(pathToFileURL(requireWeb.resolve('vite')).href);
const runs = Number(process.argv[2] ?? 3);
if (!Number.isSafeInteger(runs) || runs < 1) throw new Error('请指定正整数重复次数');

async function measure(browser, url, scenario) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(10000);
  try {
    await page.goto(`${url}?benchmark=${scenario}&days=${scenario === 'long' ? 30 : 1}`);
    const target = page.getByTestId('plan-card-p1').getByTestId('open-itinerary');
    await page.getByTestId('plan-card-p12').scrollIntoViewIfNeeded();
    await target.hover();
    const reads = () => page.evaluate(() => window.workspaceReads);
    const open = async (phase) => {
      const before = await reads();
      await target.evaluate(button => {
        button.addEventListener('click', () => {
          const start = performance.now();
          const timing = window.openTiming = {};
          function observe() {
            for (const [name, selector] of Object.entries({ shell: '[data-testid="plan-workspace"]', body: '.daycard' })) {
              if (document.querySelector(selector)?.getClientRects().length) timing[name] ??= performance.now() - start;
            }
            if (!timing.body || !timing.shell) requestAnimationFrame(observe);
          }
          requestAnimationFrame(observe);
          window.openStart = start;
        }, { once: true });
      });
      await target.click();
      await page.waitForFunction(() => window.openTiming?.shell && window.openTiming?.body);
      const day = page.locator('#daybar button[data-day="1"]');
      const pick = await day.getAttribute('aria-pressed') === 'true' ? '0' : '1';
      await page.locator(`#daybar button[data-day="${pick}"]`).click();
      await page.locator(`#daybar button[data-day="${pick}"][aria-pressed="true"]`).waitFor();
      await page.locator('.daycard[data-d="1"]').first().waitFor();
      const ms = await page.evaluate(() => ({ ...window.openTiming, date: performance.now() - window.openStart }));
      const after = await reads();
      const methods = ['getItineraryBundle', 'getPlanRecord', 'listMembers'];
      const otherReads = methods.reduce((sum, name) => sum + (before[`${name}:other`] ?? 0), 0);
      const bundle = 'getItineraryBundle:target';
      const openedWithoutNewBundleRead = before[bundle] > 0 && after[bundle] === before[bundle];
      console.log(JSON.stringify({ scenario, phase, ms, otherReads, openedWithoutNewBundleRead, before, after }));
    };
    await open('first');
    await page.locator('[data-testid="workspace-back"]:visible').click();
    await target.waitFor();
    await open('return');
    for (const tab of ['expenses', 'drafts', 'team', 'itinerary']) {
      await page.getByTestId(`detail-tab-${tab}`).click();
      await page.locator(`[data-tab-panel="${tab}"]:not([hidden])`).waitFor();
    }
    const before = await reads();
    await page.evaluate(() => {
      window.editStart = performance.now();
      window.hiddenChanges = 0;
      window.heapBefore = performance.memory?.usedJSHeapSize;
      new MutationObserver(records => {
        for (const entry of records) {
          if (entry.target.parentElement?.closest('[data-tab-panel][hidden][inert]')) window.hiddenChanges++;
        }
      }).observe(document.body, { subtree: true, attributes: true, childList: true, characterData: true });
    });
    await page.getByTestId('itinerary-edit-toggle').click();
    await page.locator('[data-eid="day:1:slot:morning"] p').first().click();
    await page.getByTestId('ti-inline-edit-trigger').click();
    const input = page.getByTestId('ti-edit-text-input');
    await input.fill('本地测量');
    if (!await input.evaluate(el => el === document.activeElement && el.value === '本地测量')) throw new Error('编辑未生效');
    const metrics = await page.evaluate(() => ({
      editMs: performance.now() - window.editStart, hiddenMutations: window.hiddenChanges,
      heapBefore: window.heapBefore, heapAfter: performance.memory?.usedJSHeapSize,
    }));
    console.log(JSON.stringify({ scenario, phase: 'edit', ...metrics, before, after: await reads() }));
  } finally { await page.close(); }
}

const outDir = await mkdtemp(join(tmpdir(), 'tripatlas-perf-'));
const config = { root: fileURLToPath(new URL('.', import.meta.url)), logLevel: 'error', build: { outDir } };
let server, browser;
try {
  await build(config);
  server = await preview({ ...config, preview: { host: '127.0.0.1', port: 0, open: false } });
  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
  console.log(JSON.stringify({ chromium: browser.version(), runs, viewport: '1440x900', platform: process.platform }));
  for (let run = 0; run < runs; run++) {
    for (const scenario of ['small', 'long', 'ledger']) await measure(browser, server.resolvedUrls.local[0], scenario);
  }
} finally {
  await browser?.close();
  await server?.close();
  await rm(outDir, { recursive: true, force: true });
}
