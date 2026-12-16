/**
 * 生产构建回归：**压缩之后**运行时脚本仍必须能跑。
 * ---------------------------------------------------------------
 * 【这条用例守的是什么】
 * 运行时脚本原先在**运行期**用 `Function.prototype.toString()` 把渲染函数源码
 * 拼进脚本。开发模式（Vite dev / vitest）里标识符不变，一切正常；
 * 一旦走生产构建（esbuild 压缩），`renderDayCards` 被改名成 `sE`，
 * 它引用的 `escapeHtml` 被改名成 `d`，而脚本模板里写死的仍是原名 ——
 * 浏览器里整段运行时抛 `ReferenceError`，表现为：
 *   筛选不筛内容、筛选不联动地图、看点/交通段不聚焦、地图看板不出。
 * 四种症状同时出现，且**所有既有 jsdom 用例全绿**（它们跑的是未压缩代码）。
 *
 * 因此本用例刻意走「压缩 → 渲染 → 真的执行脚本 → 真的点 chip」这条路，
 * 只断言**用户能看到的行为**，不碰实现细节。
 */
import '../helpers/zlib-zstd-shim.js';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadMigratedTrip } from '../helpers/fixture.js';

const ENTRY = path.join(process.cwd(), 'src', 'renderer', 'index.ts');

/** 压缩后的渲染器模块（形状只取本用例用到的部分）。 */
interface MinifiedRenderer {
  renderTripHtml: (data: unknown, options?: Record<string, unknown>) => string;
}

let mod: MinifiedRenderer;
/**
 * 产物落在**包内**的缓存目录：临时目录在 Windows 上可能是 8.3 短路径
 * （`DENGZH~1`），Vite 的模块解析会把它当成不存在的文件。
 */
const tempDir = path.join(process.cwd(), 'node_modules', '.cache', 'tripatlas-minified');
const outfile = path.join(tempDir, 'renderer.min.mjs');

beforeAll(async () => {
  rmSync(tempDir, { recursive: true, force: true });
  mkdirSync(tempDir, { recursive: true });
  await build({
    entryPoints: [ENTRY],
    outfile,
    bundle: true,
    minify: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2020',
    legalComments: 'none',
    logLevel: 'silent',
  });
  // `@vite-ignore`：这是测试自己产出的**压缩产物**，不需要 Vite 再加工一次。
  mod = (await import(/* @vite-ignore */ pathToFileURL(outfile).href)) as MinifiedRenderer;
}, 60000);

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

/** 从完整 HTML 文档里取出运行时脚本（保留其余 DOM 供 jsdom 解析）。 */
function splitRuntime(html: string): { dom: string; script: string } {
  const match = /<script id="trip-renderer"[^>]*>([\s\S]*?)<\/script>/.exec(html);
  if (!match) throw new Error('产物里没有运行时脚本');
  return {
    script: match[1] as string,
    dom: html.replace(match[0], ''),
  };
}

/** 在 jsdom 里执行运行时脚本。 */
function boot(html: string): JSDOM {
  const { dom, script } = splitRuntime(html);
  const page = new JSDOM(dom, { runScripts: 'outside-only' });
  page.window.eval(script);
  return page;
}

describe('生产构建（压缩）后的运行时脚本', () => {
  const trip = loadMigratedTrip();

  it('脚本里仍是真实函数名（不随压缩改名）', () => {
    const { script } = splitRuntime(mod.renderTripHtml(trip, { layout: 'embedded' }));
    // 压缩器只改代码，不改字符串 —— 模板里必须保留可读的函数名。
    expect(script).toContain('function renderDayCards');
    expect(script).toContain('function renderCostSummary');
    expect(script).toContain('function escapeHtml');
  });

  it('执行不抛错，且首次渲染就把数据区内容填进三个容器', () => {
    const page = boot(mod.renderTripHtml(trip, { layout: 'embedded' }));
    const doc = page.window.document;
    expect(doc.getElementById('daylist')?.innerHTML.length ?? 0).toBeGreaterThan(500);
    expect(doc.getElementById('costdetail')?.innerHTML.length ?? 0).toBeGreaterThan(100);
    expect(doc.getElementById('costsum')?.innerHTML.length ?? 0).toBeGreaterThan(50);
  });

  it('点日期 chip → 下方行程只剩该天，并派发 trip:filter（地图联动的入口）', () => {
    const page = boot(mod.renderTripHtml(trip, { layout: 'embedded' }));
    const doc = page.window.document;
    const before = doc.getElementById('daylist')?.innerHTML ?? '';

    const events: Array<Record<string, unknown>> = [];
    doc.addEventListener('trip:filter', (event) => {
      events.push((event as unknown as { detail: Record<string, unknown> }).detail);
    });

    const chip = doc.querySelector<HTMLElement>('#daybar button[data-day="1"]');
    expect(chip).not.toBeNull();
    chip?.click();

    const after = doc.getElementById('daylist')?.innerHTML ?? '';
    expect(after).not.toBe(before);
    // 只剩 D1 一张日卡（`.daycard` 的个数是用户能数出来的事实）。
    expect((after.match(/class="daycard"/g) ?? []).length).toBe(1);
    expect(events.at(-1)?.day_no).toBe(1);
  });

  it('点费用类型 chip → 费用明细收敛，并派发 category（地图联动的入口）', () => {
    const page = boot(mod.renderTripHtml(trip, { layout: 'embedded' }));
    const doc = page.window.document;
    const before = doc.getElementById('costdetail')?.innerHTML ?? '';

    const events: Array<Record<string, unknown>> = [];
    doc.addEventListener('trip:filter', (event) => {
      events.push((event as unknown as { detail: Record<string, unknown> }).detail);
    });

    const chip = doc.querySelector<HTMLElement>('#costtypebar button[data-ctype="机票"]');
    expect(chip).not.toBeNull();
    chip?.click();

    const after = doc.getElementById('costdetail')?.innerHTML ?? '';
    expect(after).not.toBe(before);
    expect(events.at(-1)?.category).toBe('机票');
  });

  it('点看点 → 派发 trip:focus（宿主据此弹地图看板）', () => {
    const page = boot(mod.renderTripHtml(trip, { layout: 'embedded' }));
    const doc = page.window.document;
    const keys: string[] = [];
    doc.addEventListener('trip:focus', (event) => {
      keys.push((event as unknown as { detail: { place_key: string } }).detail.place_key);
    });

    const spot = doc.querySelector<HTMLElement>('#daylist .spot[data-key]');
    expect(spot).not.toBeNull();
    spot?.click();
    expect(keys.at(-1)).toBe(spot?.getAttribute('data-key'));
  });

  it('同页两个实例互不干扰：点一个的日期 chip 只重画它自己的日卡片', () => {
    const html = mod.renderTripHtml(trip, { layout: 'embedded' });
    const body = /<body>([\s\S]*)<\/body>/.exec(html)?.[1] ?? '';
    expect(body.length).toBeGreaterThan(1000);
    const page = new JSDOM(
      `<!DOCTYPE html><html><body><div id="host1">${body}</div><div id="host2">${body}</div></body></html>`,
      { runScripts: 'dangerously' },
    );
    const doc = page.window.document;
    const host1 = doc.getElementById('host1')!;
    const host2 = doc.getElementById('host2')!;
    const totalDays = trip.days.length;
    expect(host1.querySelectorAll('.daycard').length).toBe(totalDays);
    expect(host2.querySelectorAll('.daycard').length).toBe(totalDays);

    host1.querySelector<HTMLButtonElement>('#daybar button[data-day="1"]')!.click();
    expect(host1.querySelectorAll('.daycard').length).toBe(1);
    expect(host2.querySelectorAll('.daycard').length).toBe(totalDays);
    expect(host2.querySelector('#daybar button[data-day="0"]')?.classList.contains('on')).toBe(true);

    host2.querySelector<HTMLButtonElement>('#daybar button[data-day="2"]')!.click();
    expect(host1.querySelectorAll('.daycard').length).toBe(1);
    expect(host1.querySelector('.daycard')?.getAttribute('data-d')).toBe('1');
    expect(host2.querySelectorAll('.daycard').length).toBe(1);
    expect(host2.querySelector('.daycard')?.getAttribute('data-d')).toBe('2');
    page.window.close();
  });

  it('点交通段 <summary> 只展开折叠，不触发 trip:focus-segment / trip:node', () => {
    const page = boot(mod.renderTripHtml(trip, { layout: 'embedded' }));
    const doc = page.window.document;
    const events: string[] = [];
    doc.addEventListener('trip:focus-segment', () => events.push('segment'));
    doc.addEventListener('trip:node', () => events.push('node'));
    const summary = doc.querySelector<HTMLElement>('#daylist .mini summary');
    expect(summary).not.toBeNull();
    summary!.click();
    expect(events).toEqual([]);
  });

  it('宿主注入实际记账区块 → 概览 / 明细 / 分类汇总 / 实际区块同步切换；撤掉后恢复纯预算', () => {
    const page = boot(mod.renderTripHtml(trip, { layout: 'embedded' }));
    const win = page.window;
    const doc = win.document;
    const item = trip.budget_items.find((row) => row.day_no === 1 && row.category === '餐饮');
    const actuals = {
      header: '实际记账',
      note: '实际记账 = 已记账单金额，与预算估算分开统计、不相加。',
      entries: [
        {
          day_no: 1,
          category: '餐饮',
          amount: 12345,
          note: '午饭',
          ...(item?.id ? { budget_item_id: item.id } : {}),
        },
        { category: '购物', amount: 500, note: '买纪念品' },
      ],
    };
    win.eval(`window.__tripRendererSetActuals(${JSON.stringify(actuals)}, document.body)`);
    expect(doc.getElementById('costsum')?.textContent).toContain('实际记账');
    expect(doc.getElementById('costactual')?.textContent).toContain('实际记账');
    expect(doc.getElementById('costactual')?.textContent).toContain('买纪念品');
    expect(doc.getElementById('costactual')?.textContent).toContain('未关联');
    expect(doc.getElementById('costdetail')?.textContent).toContain('¥123.45');
    expect(doc.getElementById('costdetail')?.textContent).toContain('已记 ¥123.45');
    expect(doc.getElementById('costtypesum')?.textContent).toContain('实 ¥123.45');

    win.eval(`window.__tripRendererSetActuals(null, document.body)`);
    expect(doc.getElementById('costsum')?.textContent).not.toContain('实际记账');
    expect(doc.getElementById('costactual')?.innerHTML).toBe('');
    expect(doc.getElementById('costdetail')?.textContent).not.toContain('已记');
    page.window.close();
  });
});
