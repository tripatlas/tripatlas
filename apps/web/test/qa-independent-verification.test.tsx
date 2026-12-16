/**
 * QA 独立验证（第二道关）——不复用工程师新增的用例，专门针对「测试绿但实测失效」。
 *
 * 覆盖：
 * A. 真实浏览器加载顺序：用 jsdom runScripts:'dangerously' 真执行导出 HTML 内联脚本；
 * B. 费用类型 category → 导出地图线段 / 落点收敛，并覆盖空映射边界；
 * C. 看板同源：宿主不直接读 place_infos/ratings，点击文案等于 buildPlaceCard 输出；
 * D. 分享页三约束（只读 / 只行程 / 高度自适应）——静态源码门禁；
 * E. 在路上时段切换边界（首个时段禁用上一个、末个时段禁用下一个）。
 */
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { fireEvent, render, waitFor } from '@testing-library/react';
import { buildPlaceCard, renderTripHtml } from '@tripatlas/shared/renderer';
import { buildReferenceTrip } from '../src/data/referenceTrip';
import { segmentsForFilter, TripSurface } from '../src/components/TripSurface';
import {
  getMapAdapter,
  registerMapAdapter,
  setMapAdapter,
  type MapAdapter,
  type MapFilter,
} from '../src/lib/mapAdapter';
import type { Permissions } from '../src/hooks/usePermissions';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const REPO_ROOT = path.join(HERE, '..', '..', '..');
const ONLINE_UI = path.join(REPO_ROOT, 'packages', 'ui', 'src', 'online');

/** 用「真浏览器语义」加载导出 HTML：内联 script 在 DOM 解析到位时按序执行。 */
function loadExportedInBrowser(): JSDOM {
  const html = renderTripHtml(buildReferenceTrip());
  return new JSDOM(html, { runScripts: 'dangerously', pretendToBeVisual: true });
}

/** 可见线段数（粗热区线带 data-segment-id，细可见线没有）。 */
function visibleLines(doc: Document): number {
  return doc.querySelectorAll('.mpsvg__overlay line:not([data-segment-id])').length;
}

/** 可见落点数（带 data-key 的 circle）。 */
function visibleDots(doc: Document): number {
  return doc.querySelectorAll('.mpsvg__overlay circle[data-key]').length;
}

describe('QA-A · 真实浏览器加载顺序（不是先塞 DOM 再 new Function）', () => {
  it('script#trip-renderer 在骨架 DOM 与数据区之后，且不再内嵌重复地图 JSON', () => {
    const html = renderTripHtml(buildReferenceTrip());
    const app = html.indexOf('id="app"');
    const data = html.indexOf('id="trip-data"');
    const script = html.indexOf('id="trip-renderer"');
    expect(app).toBeGreaterThan(-1);
    expect(data).toBeGreaterThan(app);
    expect(script).toBeGreaterThan(data);
    expect(html).not.toContain('id="trip-map-data"');
  });

  it('浏览器按序执行内联脚本后瓦片地图真的初始化（不是静默 return）', () => {
    const dom = loadExportedInBrowser();
    const doc = dom.window.document;
    expect(doc.querySelector('.mpsvg__view')).not.toBeNull();
    expect(doc.querySelectorAll('.mpsvg__zoom button').length).toBe(3);
    expect(visibleLines(doc)).toBeGreaterThan(1);
    expect(visibleDots(doc)).toBeGreaterThan(1);
    dom.window.close();
  });

  it('浏览器里点落点能弹看板、点路段能高亮', () => {
    const dom = loadExportedInBrowser();
    const doc = dom.window.document;
    const dot = doc.querySelector<SVGCircleElement>('.mpsvg__overlay circle[data-key]');
    expect(dot).not.toBeNull();
    dot!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    const popup = doc.querySelector<HTMLElement>('.mpsvg__popup');
    expect(popup).not.toBeNull();
    expect(popup!.hidden).toBe(false);

    const hit = doc.querySelector<SVGLineElement>('.mpsvg__overlay line[data-segment-id]');
    expect(hit).not.toBeNull();
    hit!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    expect(
      [...doc.querySelectorAll('.mpsvg__overlay line')].some(
        (line) => line.getAttribute('stroke') === '#dc2626',
      ),
    ).toBe(true);
    dom.window.close();
  });
});

describe('QA-B · 费用类型 category → 地图联动', () => {
  it('category 筛选收敛导出地图线段与落点，清空后恢复', () => {
    const dom = loadExportedInBrowser();
    const doc = dom.window.document;
    const beforeLines = visibleLines(doc);
    const beforeDots = visibleDots(doc);
    expect(beforeLines).toBeGreaterThan(1);

    doc.dispatchEvent(
      new dom.window.CustomEvent('trip:filter', { detail: { category: '当地交通' } }),
    );
    const afterLines = visibleLines(doc);
    const afterDots = visibleDots(doc);
    expect(afterLines).toBeGreaterThan(0);
    expect(afterLines).toBeLessThan(beforeLines);
    expect(afterDots).toBeGreaterThan(0);
    expect(afterDots).toBeLessThanOrEqual(beforeDots);

    doc.dispatchEvent(new dom.window.CustomEvent('trip:filter', { detail: {} }));
    expect(visibleLines(doc)).toBe(beforeLines);
    expect(visibleDots(doc)).toBe(beforeDots);
    dom.window.close();
  });

  it('费用类型映射到空日期集合时地图给空态，不回退成全量', () => {
    const dom = loadExportedInBrowser();
    const doc = dom.window.document;
    // 不存在的类型 → daysOfCategory 返回空对象 → 可见集合为空，显示空态提示。
    expect(() =>
      doc.dispatchEvent(
        new dom.window.CustomEvent('trip:filter', { detail: { category: '不存在的类型' } }),
      ),
    ).not.toThrow();
    expect(visibleDots(doc)).toBe(0);
    expect(visibleLines(doc)).toBe(0);
    expect(doc.querySelector<HTMLElement>('.mpsvg__empty')?.hidden).toBe(false);
    dom.window.close();
  });

  it('Web 宿主段筛选口径：category 换算 days 后只留这些天的段', () => {
    const trip = buildReferenceTrip();
    const payload = {
      places: [],
      segments: [
        { id: 's1', day_no: 1, mode: 'within', from_key: 'a', to_key: 'b', from: {}, to: {} },
        { id: 's2', day_no: 2, mode: 'within', from_key: 'b', to_key: 'c', from: {}, to: {} },
      ],
      mode_colors: {},
    } as never;
    const filtered = segmentsForFilter(payload, { days: [2] });
    expect(filtered.map((s) => s.id)).toEqual(['s2']);
    expect(trip.budget_items.length).toBeGreaterThan(0);
  });

  it('真实地图适配器确实收到含 days 的筛选（宿主把 category 换算后才下发给地图）', async () => {
    const calls: Array<MapFilter | null | undefined> = [];
    const spy: MapAdapter = {
      id: 'qa-spy',
      displayName: 'QA Spy',
      isConfigured: () => true,
      createMap: async () => ({
        focus: () => undefined,
        applyFilter: (filter) => {
          calls.push(filter);
        },
        destroy: () => undefined,
      }),
    };
    const previous = getMapAdapter().id;
    registerMapAdapter(spy);
    expect(setMapAdapter('qa-spy')).toBe(true);
    try {
      const trip = buildReferenceTrip();
      const category = trip.budget_items[0]!.category;
      const expectedDays = [
        ...new Set(trip.budget_items.filter((b) => b.category === category).map((b) => b.day_no)),
      ].sort();
      render(<TripSurface data={trip} />);

      // 触发费用类型筛选（交给渲染器 runtime 派发 trip:filter）。
      const ctypeBtn = document.querySelector<HTMLButtonElement>(
        `#costtypebar button[data-ctype="${category}"]`,
      );
      expect(ctypeBtn).not.toBeNull();
      fireEvent.click(ctypeBtn!);

      await waitFor(() => {
        const found = calls.find(
          (filter) => filter && Array.isArray(filter.days) && filter.days.length > 0,
        );
        expect(found).toBeTruthy();
      });
      const withDays = calls.find(
        (filter) => filter && Array.isArray(filter.days) && filter.days.length > 0,
      )!;
      expect([...(withDays.days ?? [])].sort()).toEqual(expectedDays);
    } finally {
      setMapAdapter(previous);
    }
  });
});

describe('QA-C · 看板同源红线', () => {
  it('Web 宿主组件不直接读 place_infos / ratings 画看板', () => {
    const files = ['MapView.tsx', 'TripSurface.tsx'].map((name) =>
      readFileSync(path.join(ONLINE_UI, 'components', name), 'utf8'),
    );
    for (const source of files) {
      expect(source).not.toMatch(/place_infos/);
      expect(source).not.toMatch(/\bratings\b/);
      expect(source).toContain('buildPlaceCard');
    }
  });

  it('导出地图弹窗文案逐行等于 buildPlaceCard 输出', () => {
    const dom = loadExportedInBrowser();
    const doc = dom.window.document;
    const trip = buildReferenceTrip();
    const key = trip.places.find((p) => Boolean(trip.place_infos[p.key]?.desc))?.key
      ?? trip.places[0]!.key;
    const dot = [...doc.querySelectorAll<SVGCircleElement>('.mpsvg__overlay circle[data-key]')]
      .find((el) => el.getAttribute('data-key') === key);
    expect(dot).toBeDefined();
    dot!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    const popup = doc.querySelector<HTMLElement>('.mpsvg__popup')!;
    const rows = [...popup.querySelectorAll(':scope > div')].slice(1).map((el) => el.textContent);
    const card = buildPlaceCard(trip, key);
    expect(rows).toEqual(card.lines);
    dom.window.close();
  });
});

describe('QA-D · 分享页三约束（源码门禁）', () => {
  /** 去掉注释后再扫：注释里会出现「记账 Tab」「calc(100vh - …)」等反例说明，不是真实 UI。 */
  const source = readFileSync(path.join(ONLINE_UI, 'pages', 'SharePage.tsx'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');

  it('只读：没有记账 / 分享按钮', () => {
    expect(source).not.toMatch(/记账/);
    expect(source).not.toMatch(/分享按钮/);
    expect(source).not.toMatch(/['"]分享['"]/);
  });

  it('只行程：没有账单 / 结算 / 票据 / 联系方式 UI', () => {
    for (const word of ['账单看板', '结算', '票据', '联系方式']) {
      expect(source).not.toContain(word);
    }
    // 提示条里「账单不包含在分享内容中」是声明，不是账单本体。
    expect(source).toContain('账单不包含在分享内容中');
  });

  it('高度自适应：flex 列布局 + 行程容器 flex:1，不硬编码 calc(100vh - …)', () => {
    expect(source).toMatch(/minHeight:\s*'100vh'/);
    expect(source).toMatch(/flexDirection:\s*'column'/);
    expect(source).toMatch(/flex:\s*1/);
    expect(source).not.toMatch(/calc\(100vh\s*-/);
  });
});

vi.mock('../src/services/http/onlineApi', () => ({
  computeShares: vi.fn(() => []),
  createExpense: vi.fn(async () => undefined),
  listExpenses: vi.fn(async () => []),
  listExpensesAll: vi.fn(async () => []),
  listDrafts: vi.fn(async () => []),
  listMembers: vi.fn(async () => []),
  sharesToRecord: vi.fn(() => []),
}));
vi.mock('../src/hooks/usePermissions', () => ({
  usePermissions: (): Partial<Permissions> => ({ myMemberId: 'member-1', can: () => true }),
}));

describe('QA-E · 行程子 Tab 承接「在路上」时段排版', () => {
  it('不再有独立的在路上页面；行程由渲染器按时段顺序完整展开', () => {
    localStorage.clear();
    const { container } = render(<TripSurface data={buildReferenceTrip()} enableMap={false} />);
    const host = container.querySelector<HTMLElement>('.trip-render-host')!;
    expect(host.querySelectorAll('.daycard').length).toBeGreaterThan(1);
    expect(host.querySelectorAll('.livegrp[data-live-group]').length).toBeGreaterThan(1);
    // 节点完整展开（不需要逐时段切换即可看到全部）。
    expect(host.querySelectorAll('[data-live-node]').length).toBeGreaterThan(1);
    // 方式筛选与图例已移除。
    expect(host.querySelector('#typebar')).toBeNull();
    expect(host.querySelector('#legend')).toBeNull();
  });
});

describe('QA-F · 基线锚点独立重算', () => {
  it('快照文件 sha256 与本仓声明的常量一致', () => {
    // 只锚定本仓：跨仓逐字节对拍是 client 仓 verify-cross-repo.mjs 的职责，
    // 这里不再伸到仓外读 client 仓文件（CI 只 checkout 本仓，路径必然不存在）。
    const platformBaseline = readFileSync(
      path.join(ROOT, 'src', 'test', '__snapshots__', 'trip-render-reference.html'),
    );
    const digest = createHash('sha256').update(platformBaseline).digest('hex');
    const declared = /const BASELINE_SHA256 = '([0-9a-f]{64})'/.exec(
      readFileSync(path.join(HERE, 'render-baseline.test.ts'), 'utf8'),
    )?.[1];
    expect(declared).toBe(digest);
  });
});
