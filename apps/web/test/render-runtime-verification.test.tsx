import '../src/mapProvider';
/**
 * 渲染运行时验证：覆盖共享组件在真实挂载与交互下的行为。
 *
 * 覆盖：
 * A. 真实浏览器加载顺序：用 jsdom runScripts:'dangerously' 真执行完整渲染页面 内联脚本；
 * B. 费用类型 category → 导出地图线段 / 落点收敛，并覆盖空映射边界；
 * C. 看板同源：宿主不直接读 place_infos/ratings，点击文案等于 buildPlaceCard 输出；
 * D. 分享页三约束（只读 / 只行程 / 高度自适应）——静态源码门禁；
 * E. 在路上时段切换边界（首个时段禁用上一个、末个时段禁用下一个）。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { buildPlaceCard, renderTripHtml } from '@tripatlas/core/renderer';
import { buildReferenceTrip } from './support/data/referenceTrip';
import { withTestServices } from './support/webHarness';
import { getPublicPlan } from '../src/services/http/onlineApi';
import { buildPublicPlanDTO } from '../../server/src/modules/share/publicDto';
import {
  SharePage as SharedSharePage,
  segmentsForFilter,
  TripSurface,
  type PublicPlanDTO,
} from '@tripatlas/ui/online';
import {
  getMapAdapter,
  registerMapAdapter,
  setMapAdapter,
  type MapAdapter,
  type MapFilter,
} from '@tripatlas/ui/online';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const SharePage = withTestServices(SharedSharePage);

vi.mock('../src/services/http/onlineApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/http/onlineApi')>();
  return { ...actual, getPublicPlan: vi.fn() };
});
const REPO_ROOT = path.join(HERE, '..', '..', '..');
const ONLINE_UI = path.join(REPO_ROOT, 'packages', 'ui', 'src', 'online');

/** 用「真浏览器语义」加载完整渲染页面：内联 script 在 DOM 解析到位时按序执行。 */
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

describe('真实浏览器加载顺序（不是先塞 DOM 再 new Function）', () => {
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
    const active = [
      ...doc.querySelectorAll<SVGLineElement>('.mpsvg__overlay line[data-segment-active="true"]'),
    ];
    expect(active).toHaveLength(1);
    expect(active[0]!.getAttribute('stroke')).not.toBe('#dc2626');
    expect(active[0]!.getAttribute('stroke-width')).toBe('7');
    dom.window.close();
  });
});

describe('费用类型 category → 地图联动', () => {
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
    // 不存在的类型 → 没有预算命中 → 地图保留容器并显示空态提示。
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
      const { container } = render(<TripSurface data={trip} />);

      // 触发费用类型筛选（交给渲染器 runtime 派发 trip:filter）。
      fireEvent.click(container.querySelector<HTMLInputElement>('input[data-tab-key="tab-cost"]')!);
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

describe('看板同源红线', () => {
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

  it('导出地图弹窗以「字段名 + 详情」呈现 buildPlaceCard 的类型、要点与字段', () => {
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
    const card = buildPlaceCard(trip, key);
    expect(popup.textContent).toContain(card.title);
    expect(popup.textContent).toContain(card.typeLabel);
    for (const badge of card.badges) {
      expect(popup.textContent).toContain(`${badge.label}${badge.value}`);
    }
    const fieldRows = [...popup.querySelectorAll<HTMLDivElement>(':scope > div')]
      .filter(
        (el) =>
          el.style.display === 'flex' &&
          el.children.length === 2 &&
          el.children[0]?.tagName === 'SPAN' &&
          el.children[1]?.tagName === 'SPAN',
      )
      .map((el) => [el.children[0]!.textContent, el.children[1]!.textContent]);
    expect(fieldRows).toEqual(card.fields.map((field) => [field.label, field.value]));
    dom.window.close();
  });
});

describe('分享页三约束（DOM 行为）', () => {
  const trip = buildReferenceTrip();
  const dto = buildPublicPlanDTO({
    shareId: 'share_behavior',
    includeBudget: false,
    showMembers: false,
    includeNotes: false,
    showMap: false,
    generatedAt: '2027-01-01T00:00:00.000Z',
    plan: {
      name: trip.title,
      subtitle: '',
      origin: trip.meta.origin,
      destinations: [...trip.meta.destinations],
      headcount: trip.meta.travelers,
      start_date: trip.meta.date_from ?? null,
      end_date: trip.meta.date_to ?? null,
      days: trip.meta.days,
      publicRoster: [],
    },
    itinerary: {
      data: trip as unknown as Record<string, unknown>,
      phases: [],
      contractVersion: trip.contract_version,
      rendererVersion: trip.renderer_version,
    },
  }) as unknown as PublicPlanDTO;

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  async function renderShare(): Promise<HTMLElement> {
    vi.mocked(getPublicPlan).mockResolvedValue(dto);
    const { container } = render(
      <MemoryRouter initialEntries={['/s/tok_share']}>
        <Routes>
          <Route path="/s/:token" element={<SharePage />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByText('你正在查看只读分享视图');
    return container;
  }

  it('只读：不出现记账 / 分享按钮，仅保留只读提示', async () => {
    await renderShare();
    expect(screen.getByText('只读分享')).toBeTruthy();
    // 只检查可见文本与控件：内联运行时 <script> 的源码不是页面 UI。
    expect(screen.queryByText(/记账/)).toBeNull();
    expect(screen.queryByText(/分享按钮/)).toBeNull();
    expect(screen.queryByRole('button', { name: '分享' })).toBeNull();
    const buttons = screen.queryAllByRole('button');
    expect(
      buttons.some(
        (button) =>
          /记账|分享/.test(button.textContent ?? '') ||
          /记账|分享/.test(button.getAttribute('aria-label') ?? ''),
      ),
    ).toBe(false);
    expect(document.querySelector('[data-testid="share-edit-bar"]')).toBeNull();
  });

  it('只行程：不渲染账单 / 结算 / 票据 / 联系方式，并声明不含账单', async () => {
    await renderShare();
    for (const word of ['账单看板', '结算', '票据', '联系方式']) {
      expect(screen.queryByText(new RegExp(word))).toBeNull();
    }
    expect(screen.getByText('账单不包含在分享内容中')).toBeTruthy();
  });

  it('高度自适应：定高壳层承载行程容器与自适应渲染宿主', async () => {
    const container = await renderShare();
    const shell = container.querySelector<HTMLElement>('.ta-share-shell');
    expect(shell).not.toBeNull();
    const tripContainer = shell!.querySelector<HTMLElement>('.ta-share-trip');
    expect(tripContainer).not.toBeNull();
    const host = tripContainer!.querySelector<HTMLElement>('.trip-render-host');
    expect(host).not.toBeNull();
    await waitFor(() => {
      expect(host!.style.height).not.toBe('');
    });
  });
});

describe('行程子 Tab 承接「在路上」时段排版', () => {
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
