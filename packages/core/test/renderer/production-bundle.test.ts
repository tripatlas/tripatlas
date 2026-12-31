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

import { loadReferenceTrip } from '../helpers/fixture.js';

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
  const trip = loadReferenceTrip();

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

  it('方向键和首尾键同步日期焦点、选中状态与筛选，只横移被遮挡的日期条', () => {
    const page = boot(mod.renderTripHtml(trip, { layout: 'embedded' }));
    const doc = page.window.document;
    const bar = doc.getElementById('daybar')!;
    const buttons = bar.querySelectorAll('button');
    const press = (key: string): void => {
      doc.activeElement!.dispatchEvent(new page.window.KeyboardEvent('keydown', { key, bubbles: true }));
    };
    // 以固定几何验证滚动差值；真实宽度由视觉验收覆盖。
    Object.defineProperties(bar, { clientWidth: { value: 120 }, scrollWidth: { value: 400 } });
    bar.getBoundingClientRect = () => new page.window.DOMRect(30, 0, 120, 30);
    buttons.forEach((button, index) => {
      button.getBoundingClientRect = () => new page.window.DOMRect(30 + index * 40 - bar.scrollLeft, 0, 40, 30);
    });
    buttons[0]!.focus();
    expect(buttons[0]!.getAttribute('aria-pressed')).toBe('true');
    press('End');
    expect(doc.activeElement).toBe(buttons[9]);
    expect(bar.scrollLeft).toBe(280);
    expect(bar.querySelectorAll('[aria-pressed="true"]')).toHaveLength(1);
    expect(buttons[9]!.getAttribute('aria-pressed')).toBe('true');
    expect(doc.querySelector('#daylist .daycard')?.getAttribute('data-d')).toBe('9');
    press('ArrowLeft');
    expect(doc.activeElement).toBe(buttons[8]);
    expect(bar.scrollLeft).toBe(280);
    press('Home');
    expect(bar.scrollLeft).toBe(0);
    expect(doc.querySelectorAll('#daylist .daycard')).toHaveLength(9);
    press('ArrowRight');
    expect(doc.activeElement).toBe(buttons[1]);
    expect(buttons[1]!.getAttribute('aria-pressed')).toBe('true');
    page.window.close();
  });

  it('首末班、风险与交通提醒常显；展开收起不定位，单击卡片详情文字和标签才定位', () => {
    const data = loadReferenceTrip();
    data.ratings.yl_1!.risk_flag = '集合：北门入口';
    data.days[0]!.note = '补充说明'.repeat(24);
    data.segments[0]!.duration = '';
    const page = boot(mod.renderTripHtml(data, { layout: 'embedded' }));
    const doc = page.window.document;
    const day = doc.querySelector('.daycard')!;
    const events: string[] = [];
    for (const type of ['trip:focus', 'trip:focus-segment', 'trip:node']) {
      doc.addEventListener(type, () => events.push(type));
    }
    expect(day.querySelector('.mini')!.querySelector('.mini-duration')).toBeNull();
    expect(day.querySelector('[data-live-group="other"] .lab')).toBeNull();
    expect(day.querySelector('.mini > .time2')?.textContent).toContain('运营时间以官方公告为准');
    expect(day.querySelector('.mini > .cny2')?.textContent).toContain('假期上午出城易堵');
    const risk = day.querySelector('[data-field="risk"]')!;
    expect(risk.textContent).toContain('集合：北门入口');
    expect(risk.closest('details')).toBeNull();
    for (const selector of ['.mini .how2', '.mini .buy2', '[data-place-badge="ticket"]', '.daynote']) {
      const detail = day.querySelector<HTMLElement>(selector)!;
      const fold = detail.closest('details')!;
      expect(fold.open).toBe(false);
      fold.querySelector('summary')!.click();
      expect(fold.open).toBe(true);
      expect(events).toEqual([]);
      detail.click();
      const expected = selector === '.daynote' ? [] : [selector.startsWith('.mini') ? 'trip:focus-segment' : 'trip:focus'];
      expect(events.splice(0)).toEqual(expected);
      if (expected.length) {
        detail.querySelector('b')!.click();
        expect(events.splice(0)).toEqual(expected);
        expect(day.querySelector('.spot.on, .mini.on')).toBeNull();
      }
      fold.querySelector('summary')!.click();
    }
    expect(events).toEqual([]);
    page.window.close();
  });

  it('独立 HTML 地点名可选中/取消，宿主独立入口可在编辑态定位却不重画正文', () => {
    const page = boot(mod.renderTripHtml(trip, { layout: 'embedded' }));
    const doc = page.window.document;
    const host = doc.getElementById('app')!.parentElement!;
    const place = host.querySelector<HTMLElement>('.nodebody .spot')!;
    const key = place.dataset.key!;
    const events: string[] = [];
    doc.addEventListener('trip:focus', (ev) => events.push((ev as CustomEvent).detail.place_key));
    doc.addEventListener('trip:focus-segment', () => events.push('segment'));
    place.click();
    place.click();
    expect(events).toEqual([key, '']);
    host.setAttribute('data-trip-place-actions', '1');
    place.click();
    place.closest<HTMLElement>('.nodebody')!.click();
    host.setAttribute('data-ta-editing', '1');
    place.click();
    host.querySelector<HTMLElement>('.mini')!.click();
    expect(events).toEqual([key, '']);
    const locate = () => host.dispatchEvent(new page.window.CustomEvent('trip:locate-place', { detail: { place_key: key } }));
    locate();
    locate();
    expect(events).toEqual([key, '', key, key]);
    expect(place.isConnected).toBe(true);
    expect(place.classList.contains('on')).toBe(true);
    page.window.close();
  });

  it('点费用类型 chip → 费用明细收敛，并派发 category（地图联动的入口）', () => {
    const page = boot(mod.renderTripHtml(trip, { layout: 'embedded' }));
    const doc = page.window.document;
    const before = doc.getElementById('costdetail')?.innerHTML ?? '';

    const events: Array<Record<string, unknown>> = [];
    doc.addEventListener('trip:filter', (event) => {
      events.push((event as unknown as { detail: Record<string, unknown> }).detail);
    });

    doc.querySelector<HTMLInputElement>('#tab-cost')!.click();
    const chip = doc.querySelector<HTMLElement>('#costtypebar button[data-ctype="城际交通"]');
    expect(chip).not.toBeNull();
    chip?.click();

    const after = doc.getElementById('costdetail')?.innerHTML ?? '';
    expect(after).not.toBe(before);
    expect(events.at(-1)?.category).toBe('城际交通');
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

  it('注入账单时保留行程展开与焦点，概览、明细、分类汇总同步更新，撤掉后恢复纯预算', () => {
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
          date: trip.days[0]!.date,
          category: '餐饮',
          amount: 12345,
          note: '午饭',
          ...(item?.id ? { budget_item_id: item.id } : {}),
        },
        { day_no: 1, category: '购物', amount: 500, note: '买纪念品' },
      ],
    };
    const fold = doc.querySelector<HTMLDetailsElement>('#daylist [data-segment-details]')!;
    const summary = fold.querySelector('summary')!;
    summary.click();
    summary.focus();
    win.eval(`window.__tripRendererSetActuals(${JSON.stringify(actuals)}, document.body)`);
    expect(doc.activeElement).toBe(summary);
    expect(doc.querySelector<HTMLDetailsElement>('#daylist [data-segment-details]')?.open).toBe(true);
    expect(doc.getElementById('costoverviewmeta')?.textContent).toContain('账单 2 笔');
    const detail = () => doc.getElementById('costdetail')?.textContent ?? '';
    expect(doc.getElementById('costsum')?.textContent).toContain('实际记账');
    expect(detail()).toContain('买纪念品');
    expect(detail()).toContain('当天其他记账');
    expect(detail()).toContain('¥123.45');
    expect(detail()).toContain('已记 ¥123.45');
    expect(doc.getElementById('costtypesum')?.textContent).toContain('实 ¥123.45');
    expect(doc.getElementById('costactual')).toBeNull();
    expect(doc.getElementById('costdetail')?.textContent).toContain('隐藏未记账');

    // 「隐藏未记账」开关：只改明细列表，不影响概览。
    const chip = doc.querySelector<HTMLElement>('#costdetail [data-cspent]');
    expect(chip).not.toBeNull();
    chip!.click();
    expect(doc.querySelector('#costdetail [data-cspent]')?.getAttribute('aria-pressed')).toBe('true');
    expect(doc.getElementById('costsum')?.textContent).toContain('实际记账');

    win.eval(`window.__tripRendererSetActuals(null, document.body)`);
    expect(doc.getElementById('costoverviewmeta')?.textContent).not.toContain('账单');
    expect(doc.getElementById('costtypesum')?.textContent).not.toContain('实 ¥123.45');
    expect(doc.getElementById('costsum')?.textContent).not.toContain('实际记账');
    expect(doc.getElementById('costdetail')?.textContent).not.toContain('已记');
    expect(doc.getElementById('costdetail')?.textContent).not.toContain('隐藏未记账');
    page.window.close();
  });

  it('整张景点 / 交通卡片都是地图入口，交通卡片有选中态，键盘可触发', () => {
    const page = boot(mod.renderTripHtml(trip, { layout: 'embedded' }));
    const doc = page.window.document;
    const focused: string[] = [];
    const segments: string[] = [];
    doc.addEventListener('trip:focus', (event) => {
      focused.push((event as unknown as { detail: { place_key: string } }).detail.place_key);
    });
    doc.addEventListener('trip:focus-segment', (event) => {
      segments.push((event as unknown as { detail: { segment_id: string } }).detail.segment_id);
    });

    // 点景点卡片空白区域（不是 .spot 标题本身）也聚焦该景点。
    const card = doc.querySelector<HTMLElement>('#daylist .livenode[data-kind="spot"] .nodebody');
    const spot = card?.querySelector<HTMLElement>('.spot[data-key]');
    expect(card).not.toBeNull();
    expect(spot).not.toBeNull();
    card!.click();
    expect(focused.at(-1)).toBe(spot!.getAttribute('data-key'));
    expect(spot!.classList.contains('on')).toBe(true);

    // 点交通卡片 → trip:focus-segment 并加选中态。
    const mini = doc.querySelector<HTMLElement>('#daylist .mini[data-from][data-to]');
    expect(mini).not.toBeNull();
    expect(mini!.getAttribute('role')).toBe('button');
    expect(mini!.getAttribute('tabindex')).toBe('0');
    mini!.click();
    expect(segments.at(-1)).toBe(mini!.getAttribute('data-segment-id'));
    expect(mini!.classList.contains('on')).toBe(true);

    // 键盘 Enter 等价于点击。
    const segBefore = segments.length;
    mini!.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(segments.length).toBe(segBefore + 1);
    expect(segments.at(-1)).toBe('');
    expect(mini!.getAttribute('aria-pressed')).toBe('false');
    mini!.click();
    expect(doc.querySelectorAll('#daylist .mini.on').length).toBe(1);
    spot!.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    // 点景点后清除交通选中态。
    expect(spot!.classList.contains('on')).toBe(true);
    expect(doc.querySelectorAll('#daylist .mini.on').length).toBe(0);
    const button = doc.createElement('button');
    const link = doc.createElement('a');
    card!.append(button, link);
    button.click();
    link.click();
    expect(spot!.classList.contains('on')).toBe(true);
    const selection = doc.getSelection()!;
    selection.selectAllChildren(spot!);
    card!.click();
    expect(spot!.classList.contains('on')).toBe(true);
    selection.removeAllRanges();
    doc.getElementById('daylist')!.click();
    expect(focused.at(-1)).toBe('');
    expect(spot!.classList.contains('on')).toBe(false);
    page.window.close();
  });
});
