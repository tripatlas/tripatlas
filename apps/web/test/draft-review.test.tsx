import { withTestServices } from './support/webHarness';
/**
 * 草稿页（确认导入 / 评审改动）测试。
 * ---------------------------------------------------------------
 * 覆盖：
 * 1. 更新草稿：默认「改动」视图；「完整行程」用轻量视图；改前按需加载，首屏不请求版本；
 * 2. 点击改动 / 留意事项 / 天导航 → 跳到完整行程对应天并高亮；
 * 3. 冲突默认对比当前版本，可切回原基准；
 * 4. 打回：弹层里多选快捷原因；仅复制不改状态，打回并复制才提交；
 * 5. 过期草稿可看不可采纳；
 * 6. 导入草稿走「确认导入」页：只可采纳或放弃（带确认弹层），没有给 AI 的打回与改前对比；
 * 7. 页面不出现内部术语 / 不挂载重型预览。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { DraftReviewPage as SharedDraftReviewPage } from '@tripatlas/ui/online';
const DraftReviewPage = withTestServices(SharedDraftReviewPage);
import { draftsApi, type DraftView } from '../src/services/http/drafts';
import { adoptDraft, getVersionDetail, listVersions } from '../src/services/http/onlineApi';
import { copyText } from '@tripatlas/ui/online';
import type { ItineraryVersionDetail } from '@tripatlas/ui/online';
import { diffTrips, type TripDiff } from '@tripatlas/core/edit';
import type { TripData } from '@tripatlas/core/types';

vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

vi.mock('../../../packages/ui/src/online/lib/clipboard', () => ({
  copyText: vi.fn(async () => true),
  downloadText: vi.fn(),
}));

vi.mock('../src/services/http/onlineApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/http/onlineApi')>();
  return { ...actual, listVersions: vi.fn(), getVersionDetail: vi.fn(), adoptDraft: vi.fn() };
});

vi.mock('../src/services/http/drafts', () => ({
  draftsApi: {
    get: vi.fn(),
    adopt: vi.fn(async () => ({ draft: { id: 'draft_1' }, version: { id: 'iv_new', version_no: 8 } })),
    reject: vi.fn(),
    discard: vi.fn(async () => ({ id: 'draft_1', status: 'discarded' })),
    create: vi.fn(),
    list: vi.fn(async () => []),
  },
}));

/** 4 天行程。 */
function buildTrip(days = 4, title = '云岭行程'): TripData {
  return {
    contract_version: '2.0',
    renderer_version: '1.5',
    title,
    meta: {
      travelers: 2,
      origin: '杭州',
      destinations: ['云岭'],
      date_from: '2031-05-01',
      date_to: '2031-05-04',
      days,
      nights: days - 1,
    },
    overview: { kpis: [], route: [], decisions: [] },
    stays: [],
    reminders: [],
    days: Array.from({ length: days }, (_, index) => ({
      day_no: index + 1,
      date: `2031-05-0${index + 1}`,
      title: `D${index + 1} 的安排`,
      place_keys: [],
      slots: { morning: '出发', afternoon: '游览', evening: '' },
    })),
    places: [],
    place_infos: {},
    ratings: {},
    meals: {},
    segments: [],
    transit_details: {},
    budget_items: [],
  };
}

function makeVersion(versionNo: number, data: TripData = buildTrip()): ItineraryVersionDetail {
  return {
    id: `iv_${versionNo}`,
    plan_id: 'plan_1',
    version_no: versionNo,
    data,
    phases: [],
    created_at: '2031-05-01T00:00:00.000Z',
    source: 'import',
    is_active: true,
  };
}

/** 基准 v5 → 草稿：第 2 天下午改期 + 新增预算。 */
function sampleDiff(): TripDiff {
  return {
    has_changes: true,
    changed_day_nos: [2, 3],
    days: [
      { day_no: 1, changed: false, added: false, removed: false, lines: [] },
      {
        day_no: 2,
        changed: true,
        added: false,
        removed: false,
        lines: [
          { kind: 'value', label: '下午', before: '古城漫步', after: '喜洲古镇骑行' },
          { kind: 'added', label: '新增地点', after: '喜洲古镇' },
        ],
      },
      {
        day_no: 3,
        changed: true,
        added: false,
        removed: false,
        lines: [{ kind: 'value', label: '晚上', before: '夜游', after: '休息' }],
      },
      { day_no: 4, changed: false, added: false, removed: false, lines: [] },
    ],
    sections: [
      {
        key: 'budget',
        label: '预算',
        lines: [
          { kind: 'value', label: '预算 · 第 2 天 · 门票 · 喜洲', before: '50–80 元', after: '80–120 元' },
          { kind: 'value', label: '预算合计', before: '500–800 元', after: '530–840 元' },
        ],
      },
    ],
  };
}

function buildJumpTrip(): TripData {
  const trip = buildTrip(3, '跳转测试行程');
  trip.days[0]!.place_keys = ['p1'];
  trip.days[0]!.slots.morning = '出发';
  trip.days[1]!.place_keys = [];
  trip.places = [{ key: 'p1', name: '古村', type: 'spot', address: '古村路 1 号', open_note: '全天开放' }];
  trip.place_infos = { p1: { desc: '老村子', food: '米线', guide_url: 'https://example.invalid/guide', ticket_note: '免票' } };
  trip.ratings = { p1: { place_key: 'p1', score: '4.5', platform: '大众点评', duration: '2 小时', verdict: '必去', evidence: '口碑好' } };
  trip.segments = [{ id: 's1', day_no: 1, mode: 'road', from_key: 'p1', to_key: 'p1', how: '坐班车', duration: '1h', alert: '早班' }];
  trip.transit_details = { '1|p1>p1': { ref: '1|p1>p1', line: '1 路', first_last: '06:00–22:00', ticket_channel: '现场' } };
  trip.stays = [{ city: '云岭', nights: 2, area: '古村' }];
  trip.reminders = [{ category: '订票时机', content: '提前订票' }];
  trip.overview = {
    kpis: [{ label: '预算', value: '¥1000' }],
    route: [{ name: '杭州', kind: 'origin' }, { name: '云岭', kind: 'city' }],
    decisions: ['住古村'],
  };
  trip.budget_items = [{ id: 'b1', day_no: 1, category: '住宿', item: '客栈', low: 200, high: 400, note: '含早' }];
  return trip;
}

describe('改动清单跳转到完整行程的具体位置', () => {
  it('预算 / 地点详情可定位并自动展开折叠区；仅改前存在的提醒会自动切到改前并加载', async () => {
    const before = buildJumpTrip();
    const after = structuredClone(before);
    after.place_infos['p1']!.food = '饵丝';
    after.budget_items[0]!.high = 500;
    after.reminders = [];
    const beforeVersion = makeVersion(5, before);
    vi.mocked(getVersionDetail).mockResolvedValue(beforeVersion);
    const diff = diffTrips(before, after);
    vi.mocked(draftsApi.get).mockResolvedValue(
      makeDraft({
        base_version_no: 5,
        source_channel: 'inbox_json',
        payload: after,
        diff,
        conflict: null,
        conflict_diff: null,
      }),
    );

    const { container } = renderPage();
    fireEvent.click(await screen.findByTestId('change-jump-section-budget-0'));
    await waitFor(() => {
      const target = container.querySelector('.costitem[data-budget-id="b1"]');
      expect(target?.classList.contains('ta-draft-changed')).toBe(true);
    });
    expect(screen.getByTestId('draft-tab-itinerary').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('preview-pane').getAttribute('data-view')).toBe('after');

    fireEvent.click(screen.getByTestId('draft-tab-changes'));
    fireEvent.click(screen.getByTestId('change-jump-section-place_infos-0'));
    await waitFor(() => {
      const node = container.querySelector('.nodebody[data-place-key="p1"]');
      expect(node?.classList.contains('ta-draft-changed')).toBe(true);
      expect(node?.textContent).toContain('饵丝');
      expect(node?.querySelector('details[data-place-details]')?.hasAttribute('open')).toBe(true);
    });
    expect(vi.mocked(listVersions)).not.toHaveBeenCalled();

    // 提醒只在改前存在：定位时自动切到改前并按需加载基准版本
    fireEvent.click(screen.getByTestId('draft-tab-changes'));
    fireEvent.click(screen.getByTestId('change-jump-section-reminders-0'));
    await waitFor(() => {
      const target = container.querySelector('[data-testid="preview-before"] .tips li[data-reminder-index="0"]');
      expect(target?.classList.contains('ta-draft-changed')).toBe(true);
    });
    expect(screen.getByTestId('preview-pane').getAttribute('data-view')).toBe('before');
    expect(screen.getByTestId('preview-view-status').textContent).toContain('改前');
    expect(vi.mocked(listVersions)).toHaveBeenCalledTimes(1);
  });

  it('定位后切换改前 / 改后保持阅读位置：同一目标对齐原视口位置，不回到顶部也不重复滚动', async () => {
    const before = buildJumpTrip();
    const after = structuredClone(before);
    after.budget_items[0]!.high = 500;
    const beforeWithChange = structuredClone(before);
    beforeWithChange.budget_items[0]!.high = 350;
    vi.mocked(getVersionDetail).mockResolvedValue(makeVersion(5, beforeWithChange));
    vi.mocked(draftsApi.get).mockResolvedValue(
      makeDraft({
        base_version_no: 5,
        source_channel: 'inbox_json',
        payload: after,
        diff: diffTrips(beforeWithChange, after),
        conflict: null,
        conflict_diff: null,
      }),
    );
    const scrollSpy = vi.fn();
    Object.assign(Element.prototype, { scrollIntoView: scrollSpy });
    const { container } = renderPage();
    fireEvent.click(await screen.findByTestId('change-jump-section-budget-0'));
    await waitFor(() => {
      const target = container.querySelector('[data-testid="preview-after"] .costitem[data-budget-id="b1"]');
      expect(target?.classList.contains('ta-draft-changed')).toBe(true);
    });

    const page = screen.getByTestId('import-draft-confirm');
    page.style.overflowY = 'auto';
    const makeRect = (top: number): DOMRect =>
      ({
        x: 0,
        y: top,
        top,
        left: 0,
        right: 400,
        bottom: 800,
        width: 400,
        height: 800 - top,
        toJSON: () => ({}),
      }) as DOMRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === page) return makeRect(0);
      if (this.matches('.costitem[data-budget-id="b1"]')) {
        return this.closest('[data-testid="preview-before"]') ? makeRect(45) : makeRect(60);
      }
      return makeRect(0);
    });
    page.scrollTop = 500;
    scrollSpy.mockClear();

    // 改后（目标在视口 60px）→ 改前（同一目标在 45px）：滚动偏移同步修正 15px，保持在目标位置
    fireEvent.click(screen.getByTestId('preview-view-before'));
    await waitFor(() => {
      const target = container.querySelector('[data-testid="preview-before"] .costitem[data-budget-id="b1"]');
      expect(target?.classList.contains('ta-draft-changed')).toBe(true);
    });
    expect(page.scrollTop).toBe(485);
    expect(scrollSpy).not.toHaveBeenCalled();

    // 改前 → 改后：同样按目标对齐回原来的 500px，而不是落回顶部
    fireEvent.click(screen.getByTestId('preview-view-after'));
    await waitFor(() => {
      const target = container.querySelector('[data-testid="preview-after"] .costitem[data-budget-id="b1"]');
      expect(target?.classList.contains('ta-draft-changed')).toBe(true);
    });
    expect(page.scrollTop).toBe(500);
    expect(scrollSpy).not.toHaveBeenCalled();
  });
});

/** 当前 v7 → 草稿：会覆盖当前版本的第 4 天调整。 */
function conflictDiff(): TripDiff {
  return {
    has_changes: true,
    changed_day_nos: [4],
    days: [
      { day_no: 1, changed: false, added: false, removed: false, lines: [] },
      { day_no: 2, changed: false, added: false, removed: false, lines: [] },
      { day_no: 3, changed: false, added: false, removed: false, lines: [] },
      {
        day_no: 4,
        changed: true,
        added: false,
        removed: false,
        lines: [{ kind: 'value', label: '上午', before: '当前版本的返程安排', after: '出发' }],
      },
    ],
    sections: [],
  };
}

function makeDraft(overrides: Partial<DraftView> = {}): DraftView {
  return {
    id: 'draft_1',
    plan_id: 'plan_1',
    base_version_id: 'iv_5',
    base_version_no: 5,
    status: 'pending',
    source_channel: 'ai_mcp',
    created_at: '2031-05-01T16:02:00.000Z',
    expires_at: '2031-06-01T00:00:00.000Z',
    expired: false,
    adopted_version_id: null,
    issues_count: 0,
    payload: buildTrip(),
    issues: [],
    reply: null,
    created_by: 'u1',
    conflict: null,
    diff: sampleDiff(),
    conflict_diff: null,
    ...overrides,
  };
}

function renderPage(
  initialEntry: string | { pathname: string; state?: Record<string, unknown> } = '/plans/plan_1/drafts/draft_1',
): ReturnType<typeof render> {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route path="/plans/:planId/drafts/:draftId" element={<DraftReviewPage />} />
        <Route path="/plans/:planId/drafts" element={<div>草稿列表占位</div>} />
        <Route path="/plans/:planId/import" element={<div>导入页占位</div>} />
        <Route path="/plans/:planId/itinerary" element={<div>行程页占位</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(draftsApi.get).mockResolvedValue(makeDraft());
  vi.mocked(draftsApi.reject).mockImplementation(async (_id, reply) =>
    makeDraft({ status: 'rejected', reply: reply ?? null }),
  );
  vi.mocked(adoptDraft).mockResolvedValue({
    draft: makeDraft({ status: 'adopted' }),
    version: makeVersion(8),
  });
  vi.mocked(draftsApi.discard).mockResolvedValue(makeDraft({ status: 'discarded' }));
  vi.mocked(listVersions).mockResolvedValue([
    makeVersion(7, buildTrip(4, '当前 v7 行程')),
    makeVersion(6),
    makeVersion(5, buildTrip(4, '基准 v5 行程')),
  ]);
  vi.mocked(getVersionDetail).mockImplementation(async (_planId, versionId) => {
    if (versionId === 'iv_7') return makeVersion(7, buildTrip(4, '当前 v7 行程'));
    return makeVersion(5, buildTrip(4, '基准 v5 行程'));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('更新草稿：改动视图（默认）', () => {
  it('按天展示「原值 → 新值」与预算数值，只列改过的天；首屏不请求版本，也不挂载改后 / 导出预览', async () => {
    const { container } = renderPage();
    const list = await screen.findByTestId('draft-change-list');
    expect(screen.getByTestId('change-day-2')).toBeTruthy();
    expect(screen.getByTestId('change-day-3')).toBeTruthy();
    expect(screen.queryByTestId('change-day-1')).toBeNull();
    expect(list.textContent).toContain('古城漫步');
    expect(list.textContent).toContain('喜洲古镇骑行');
    expect(list.textContent).toContain('50–80 元');
    expect(list.textContent).toContain('80–120 元');
    expect(screen.getByTestId('draft-change-total').textContent).toContain('改了 2 天');
    expect(screen.getByTestId('draft-review-base').textContent).toContain('v5');
    expect(screen.getByTestId('draft-review-adopt').textContent).toContain('采纳为 v6');
    expect(screen.getByTestId('draft-tab-changes').textContent).toContain('改动 (5)');
    expect(screen.getByTestId('draft-tab-itinerary').textContent).toContain('完整行程');

    // 首屏只读草稿：版本列表与改前内容都不请求；也没有重型预览
    expect(vi.mocked(listVersions)).not.toHaveBeenCalled();
    expect(vi.mocked(getVersionDetail)).not.toHaveBeenCalled();
    expect(screen.queryByTestId('preview-after')).toBeNull();
    expect(screen.queryByTestId('preview-toggle-raw')).toBeNull();
    expect(screen.queryByTestId('draft-review-preview')).toBeNull();
    expect(container.querySelector('.trip-render-host--static, iframe')).toBeNull();
    expect(document.body.textContent ?? '').not.toContain('查看导出原文');
    expect(document.body.textContent ?? '').not.toContain('看改后预览');
  });

  it('改动分组可折叠 / 展开', async () => {
    renderPage();
    await screen.findByTestId('draft-change-list');
    fireEvent.click(screen.getByTestId('change-toggle-day-2'));
    expect(screen.getByTestId('change-day-group-2').textContent).not.toContain('喜洲古镇骑行');
    expect(screen.getByTestId('change-toggle-day-2').getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(screen.getByTestId('change-toggle-day-2'));
    expect(screen.getByTestId('change-day-group-2').textContent).toContain('喜洲古镇骑行');
  });

  it('展示需要留意的事项原文，并可跳到对应天', async () => {
    vi.mocked(draftsApi.get).mockResolvedValue(
      makeDraft({
        issues_count: 1,
        issues: [
          { code: 'X', message: '第二天下午缺少交通方式说明，请确认', fields: ['days.2'] },
        ],
      }),
    );
    const { container } = renderPage();
    expect(await screen.findByTestId('draft-review-issues')).toBeTruthy();
    expect(screen.getByTestId('draft-review-verdict').textContent).toContain('要确认');
    expect(screen.getByTestId('draft-review-issue').textContent).toContain('第二天下午缺少交通方式说明');

    fireEvent.click(screen.getByTestId('draft-review-issue-jump'));
    await waitFor(() => {
      const card = container.querySelector('article.daycard[data-d="2"]');
      expect(card?.classList.contains('ta-draft-changed')).toBe(true);
    });
    // 留意事项跳转会切到完整行程
    expect(screen.getByTestId('preview-after')).toBeTruthy();
  });
});

describe('完整行程与按需加载改前', () => {
  it('完整行程用轻量视图；点「改前」才请求版本列表与基准内容', async () => {
    const { container } = renderPage();
    await screen.findByTestId('draft-change-list');
    fireEvent.click(screen.getByTestId('draft-tab-itinerary'));

    const after = screen.getByTestId('preview-after');
    expect(after.textContent).toContain('云岭行程');
    // 正文由共享渲染器以静态只读模式挂载：没有运行时脚本、没有地图、整页单滚动
    const staticHost = container.querySelector('.trip-render-host--static');
    expect(staticHost).toBeTruthy();
    expect(staticHost?.querySelector('script')).toBeNull();
    expect(after.textContent).toContain('出发');
    expect(after.textContent).toContain('游览');
    // 日期胶囊只是单行定位条：没有「日期」「全部」，也不隐藏任何一天
    expect(screen.getByTestId('preview-day-nav').textContent).not.toContain('日期');
    expect(screen.queryByTestId('day-filter-all')).toBeNull();
    expect(screen.getByTestId('day-jump-1').textContent).toContain('D1');
    expect(screen.getByTestId('day-jump-2').textContent).toContain('D2');
    expect(screen.getByTestId('preview-day-nav').textContent).not.toContain('跳到');
    await waitFor(() => expect(container.querySelector('article.daycard[data-d="1"]')).toBeTruthy());
    expect(container.querySelector('.leaflet-container, iframe')).toBeNull();
    expect(vi.mocked(listVersions)).not.toHaveBeenCalled();
    expect(vi.mocked(getVersionDetail)).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('preview-view-before'));
    expect(screen.getByTestId('preview-before-loading')).toBeTruthy();
    const before = await screen.findByTestId('preview-before');
    expect(before.textContent).toContain('基准 v5 行程');
    expect(vi.mocked(listVersions)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(getVersionDetail)).toHaveBeenCalledWith('plan_1', 'iv_5');

    // 切回改后
    fireEvent.click(screen.getByTestId('preview-view-after'));
    expect(screen.getByTestId('preview-after').textContent).toContain('云岭行程');
  });

  it('日期胶囊只定位并高亮对应天，不隐藏其他天、不改变页面高度', async () => {
    const scrollSpy = vi.fn();
    Object.assign(Element.prototype, { scrollIntoView: scrollSpy });
    const { container } = renderPage();
    fireEvent.click(await screen.findByTestId('draft-tab-itinerary'));
    await waitFor(() => expect(container.querySelector('article.daycard[data-d="2"]')).toBeTruthy());
    scrollSpy.mockClear();

    fireEvent.click(screen.getByTestId('day-jump-1'));
    await waitFor(() => {
      expect(container.querySelector('article.daycard[data-d="1"]')?.classList.contains('ta-draft-changed')).toBe(true);
    });
    const card1 = container.querySelector<HTMLElement>('article.daycard[data-d="1"]');
    const card2 = container.querySelector<HTMLElement>('article.daycard[data-d="2"]');
    expect(card1?.style.display).not.toBe('none');
    expect(card2?.style.display).not.toBe('none');
    expect(screen.getByTestId('day-jump-1').getAttribute('aria-pressed')).toBe('true');
    expect(scrollSpy).toHaveBeenCalled();

    scrollSpy.mockClear();
    fireEvent.click(screen.getByTestId('day-jump-2'));
    await waitFor(() => {
      expect(container.querySelector('article.daycard[data-d="2"]')?.classList.contains('ta-draft-changed')).toBe(true);
    });
    expect(container.querySelector('article.daycard[data-d="1"]')?.classList.contains('ta-draft-changed')).toBe(false);
    expect(card1?.style.display).not.toBe('none');
    expect(card2?.style.display).not.toBe('none');
    expect(scrollSpy).toHaveBeenCalled();
  });

  it('点击改动天 → 切到完整行程、对应 daycard 持续高亮并滚动；天导航同样生效', async () => {
    const scrollSpy = vi.fn();
    Object.assign(Element.prototype, { scrollIntoView: scrollSpy });
    const { container } = renderPage();

    fireEvent.click(await screen.findByTestId('change-day-3'));
    await waitFor(() => {
      const card = container.querySelector('article.daycard[data-d="3"]');
      expect(card?.classList.contains('ta-draft-changed')).toBe(true);
    });
    expect(screen.getByTestId('preview-after')).toBeTruthy();
    expect(scrollSpy).toHaveBeenCalled();

    // 回到改动视图，再点另一天
    fireEvent.click(screen.getByTestId('draft-tab-changes'));
    fireEvent.click(screen.getByTestId('change-day-2'));
    await waitFor(() => {
      const card = container.querySelector('article.daycard[data-d="2"]');
      expect(card?.classList.contains('ta-draft-changed')).toBe(true);
    });

    fireEvent.click(screen.getByTestId('day-jump-3'));
    await waitFor(() => {
      const card = container.querySelector('article.daycard[data-d="3"]');
      expect(card?.classList.contains('ta-draft-changed')).toBe(true);
    });
  });

  it('基准版本缺失：改动页说明无法对比；只可看改后，不出现改前入口', async () => {
    vi.mocked(draftsApi.get).mockResolvedValue(makeDraft({ base_version_no: 3, base_version_id: 'iv_3', diff: null }));
    const { container } = renderPage();

    expect(await screen.findByTestId('draft-change-list')).toBeTruthy();
    expect(screen.getByTestId('draft-change-list').textContent).toContain('基准版本已删除');
    expect(screen.queryByTestId('draft-review-conflict')).toBeNull();

    fireEvent.click(screen.getByTestId('draft-tab-itinerary'));
    expect(screen.getByTestId('preview-after')).toBeTruthy();
    expect(screen.queryByTestId('preview-view-before')).toBeNull();
    expect(container.querySelector('.trip-render-host--static')).toBeTruthy();
    expect(vi.mocked(listVersions)).not.toHaveBeenCalled();
  });
});

describe('版本冲突', () => {
  it('默认和当前版本比（看会覆盖什么）；可切回原基准；改前按需加载并随对比目标切换', async () => {
    const currentData = buildTrip(4, '当前 v7 行程');
    currentData.days[3]!.slots.morning = '当前版本的返程安排';
    vi.mocked(draftsApi.get).mockResolvedValue(
      makeDraft({
        conflict: { base_version_id: 'iv_5', current_version_id: 'iv_7', base_version_no: 5, current_version_no: 7 },
        conflict_diff: conflictDiff(),
      }),
    );
    vi.mocked(getVersionDetail).mockImplementation(async (_planId, versionId) =>
      versionId === 'iv_7' ? makeVersion(7, currentData) : makeVersion(5, buildTrip(4, '基准 v5 行程')),
    );

    const { container } = renderPage();
    expect(await screen.findByTestId('draft-review-conflict')).toBeTruthy();
    expect(screen.getByTestId('draft-review-conflict').textContent).toContain('当前正式版本已是 v7');
    const currentOption = screen.getByTestId('compare-target-current');
    const baseOption = screen.getByTestId('compare-target-base');
    expect(currentOption.getAttribute('role')).toBe('tab');
    expect(currentOption.getAttribute('aria-selected')).toBe('true');
    expect(baseOption.getAttribute('aria-selected')).toBe('false');
    expect(currentOption.textContent).toContain('当前 v7');
    expect(currentOption.textContent).toContain('看会覆盖什么');
    expect(baseOption.textContent).toContain('原基准 v5');
    expect(baseOption.textContent).toContain('看草稿原来改了什么');
    // 默认当前版本：看到会覆盖的第 4 天
    expect(screen.getByTestId('change-day-4')).toBeTruthy();
    expect(screen.queryByTestId('change-day-2')).toBeNull();
    expect(screen.getByTestId('draft-change-list').textContent).toContain('当前版本的返程安排');
    expect(screen.getByTestId('draft-review-adopt').textContent).toContain('采纳为 v8');

    // 切回原基准 → 看原改动
    fireEvent.click(screen.getByTestId('compare-target-base'));
    await waitFor(() => expect(screen.getByTestId('change-day-2')).toBeTruthy());
    expect(screen.queryByTestId('change-day-4')).toBeNull();

    // 完整行程里点改前 → 加载基准 v5
    fireEvent.click(screen.getByTestId('draft-tab-itinerary'));
    expect(screen.getByTestId('preview-view-before').textContent).toContain('改前 v5');
    fireEvent.click(screen.getByTestId('preview-view-before'));
    expect((await screen.findByTestId('preview-before')).textContent).toContain('基准 v5 行程');

    // 再切回「和当前版本比」→ 改前自动换成当前 v7（lazy 加载一次，已缓存）
    fireEvent.click(screen.getByTestId('draft-tab-changes'));
    fireEvent.click(screen.getByTestId('compare-target-current'));
    await waitFor(() => expect(screen.getByTestId('change-day-4')).toBeTruthy());
    fireEvent.click(screen.getByTestId('draft-tab-itinerary'));
    await waitFor(() =>
      expect(screen.getByTestId('preview-before').textContent).toContain('当前 v7 行程'),
    );
    expect(screen.getByTestId('preview-view-before').textContent).toContain('当前 v7');
    expect(vi.mocked(listVersions)).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.trip-render-host:not(.trip-render-host--static)')).toBeNull();
    expect(container.querySelector('script#trip-renderer')).toBeNull();
  });
});

describe('首版草稿（AI 生成）', () => {
  it('没有对比与改动清单：不请求版本，按钮为「采纳为首版」，采纳后跳转', async () => {
    vi.mocked(draftsApi.get).mockResolvedValue(
      makeDraft({
        base_version_id: null,
        base_version_no: 0,
        diff: null,
        conflict_diff: null,
        source_channel: 'platform_ai',
        payload: buildTrip(2, '首版行程'),
      }),
    );

    renderPage();
    await screen.findByTestId('draft-review');

    expect(screen.getByTestId('draft-review-base').textContent).toContain('首版');
    expect(screen.queryByTestId('draft-review-tabs')).toBeNull();
    expect(screen.queryByTestId('draft-change-list')).toBeNull();
    expect(screen.queryByTestId('preview-view-before')).toBeNull();
    expect(screen.getByTestId('preview-after')).toBeTruthy();
    expect(screen.getByTestId('draft-review-adopt').textContent).toContain('采纳为首版');
    expect(vi.mocked(listVersions)).not.toHaveBeenCalled();
    expect(vi.mocked(getVersionDetail)).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('draft-review-adopt'));
    await waitFor(() => expect(adoptDraft).toHaveBeenCalledWith('draft_1'));
    expect(await screen.findByText('行程页占位')).toBeTruthy();
  });

  it('首版打回在弹层里完成，话术不依赖改动清单', async () => {
    vi.mocked(draftsApi.get).mockResolvedValue(
      makeDraft({
        base_version_id: null,
        base_version_no: 0,
        diff: null,
        conflict_diff: null,
        source_channel: 'platform_ai',
        payload: buildTrip(2, '首版行程'),
      }),
    );
    renderPage();
    await screen.findByTestId('draft-review-reject');
    expect(screen.queryByTestId('draft-reject-modal')).toBeNull();
    fireEvent.click(screen.getByTestId('draft-review-reject'));
    expect(await screen.findByTestId('draft-reject-modal')).toBeTruthy();
    fireEvent.change(screen.getByTestId('reject-reason'), { target: { value: '太赶了' } });
    fireEvent.click(screen.getByTestId('reject-copy-only'));

    const reply = (await screen.findByTestId('reject-reply')) as HTMLTextAreaElement;
    expect(reply.value).toContain('整份首版行程');
    expect(reply.value).toContain('太赶了');
    expect(reply.value).toContain('当前还没有行程（首版）');
    expect(draftsApi.reject).not.toHaveBeenCalled();
  });
});

describe('打回交互', () => {
  it('弹层里多选快捷原因；仅复制不调用接口；打回并复制才提交并置为已打回', async () => {
    renderPage();
    await screen.findByTestId('draft-change-list');

    fireEvent.click(screen.getByTestId('draft-review-reject'));
    const modal = await screen.findByTestId('draft-reject-modal');
    expect(modal.getAttribute('role')).toBeNull();
    expect(screen.getByRole('dialog').textContent).toContain('打回这份草稿');

    fireEvent.click(screen.getByTestId('quick-reason-太赶了'));
    fireEvent.click(screen.getByTestId('quick-reason-信息有误'));
    expect(screen.getByTestId('quick-reason-太赶了').getAttribute('aria-pressed')).toBe('true');
    // 再次点击取消选择
    fireEvent.click(screen.getByTestId('quick-reason-信息有误'));
    expect(screen.getByTestId('quick-reason-信息有误').getAttribute('aria-pressed')).toBe('false');

    fireEvent.change(screen.getByTestId('reject-expected'), {
      target: { value: '每天最多 3 个地点，晚上不要排活动' },
    });

    fireEvent.click(screen.getByTestId('reject-copy-only'));
    const reply = (await screen.findByTestId('reject-reply')) as HTMLTextAreaElement;
    expect(reply.value).toContain('被拒的部分：第 2 天的安排、第 3 天的安排、预算');
    expect(reply.value).toContain('原因：太赶了');
    expect(reply.value).toContain('基准版本 v5');
    expect(copyText).toHaveBeenCalledTimes(1);
    expect(draftsApi.reject).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('reject-submit'));
    await waitFor(() =>
      expect(draftsApi.reject).toHaveBeenCalledWith('draft_1', expect.stringContaining('被拒的部分')),
    );
    expect(await screen.findByTestId('draft-review-status')).toBeTruthy();
    expect(screen.getByTestId('draft-review-status').textContent).toContain('已打回');
    expect((screen.getByTestId('draft-review-adopt') as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByTestId('reject-copy'));
    await waitFor(() => expect(copyText).toHaveBeenCalledTimes(3));
  });
});

describe('过期草稿', () => {
  it('提示已过期，可查看完整行程但禁止采纳与打回', async () => {
    vi.mocked(draftsApi.get).mockResolvedValue(makeDraft({ expired: true }));
    renderPage();

    expect(await screen.findByTestId('draft-review-expired-banner')).toBeTruthy();
    expect((screen.getByTestId('draft-review-adopt') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('draft-review-reject') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('draft-tab-itinerary'));
    expect(screen.getByTestId('preview-after')).toBeTruthy();
  });
});

describe('无改动不升级版本', () => {
  it('AI 草稿与当前版本完全一致：判定为无需采纳，采纳按钮禁用', async () => {
    vi.mocked(draftsApi.get).mockResolvedValue(
      makeDraft({
        diff: { has_changes: false, changed_day_nos: [], days: [], sections: [] },
        conflict: null,
        conflict_diff: null,
        issues: [],
      }),
    );
    renderPage();
    await screen.findByTestId('draft-review');
    expect(screen.getByTestId('draft-review-verdict').textContent).toContain('无需采纳');
    expect(screen.getByTestId('draft-no-changes').textContent).toContain('不会生成新版本');
    const adopt = screen.getByTestId('draft-review-adopt') as HTMLButtonElement;
    expect(adopt.disabled).toBe(true);
    expect(adopt.textContent).toContain('无需采纳');
    const back = screen.getByTestId('draft-review-back');
    expect(back.textContent?.trim()).toBe('返回');
    expect(back.getAttribute('href')).toBeNull();
    fireEvent.click(back);
    expect(await screen.findByText('草稿列表占位')).toBeTruthy();
  });
});

describe('打回流程：基准版本与错误提示', () => {
  it('冲突草稿默认对比当前版本时，回话引用当前版本号而不是旧基准', async () => {
    vi.mocked(draftsApi.get).mockResolvedValue(
      makeDraft({
        conflict: { base_version_id: 'iv_5', current_version_id: 'iv_7', base_version_no: 5, current_version_no: 7 },
        conflict_diff: conflictDiff(),
      }),
    );
    renderPage();
    await screen.findByTestId('draft-review-conflict');
    fireEvent.click(screen.getByTestId('draft-review-reject'));
    fireEvent.click(await screen.findByTestId('reject-copy-only'));
    const reply = (await screen.findByTestId('reject-reply')) as HTMLTextAreaElement;
    expect(reply.value).toContain('当前版本 v7');
    expect(reply.value).not.toContain('基准版本 v5');
  });

  it('打回失败时错误提示显示在弹层内部', async () => {
    vi.mocked(draftsApi.reject).mockRejectedValueOnce(new Error('草稿状态已变化'));
    renderPage();
    await screen.findByTestId('draft-review-reject');
    fireEvent.click(screen.getByTestId('draft-review-reject'));
    fireEvent.click(await screen.findByTestId('reject-submit'));
    const error = await screen.findByTestId('reject-error');
    expect(error.textContent).toContain('草稿状态已变化');
    expect(screen.getByTestId('draft-reject-modal')).toBeTruthy();
  });
});

describe('导入草稿：确认导入页', () => {
  function importDraft(overrides: Partial<DraftView> = {}): DraftView {
    return makeDraft({
      base_version_id: null,
      base_version_no: 0,
      diff: null,
      conflict_diff: null,
      source_channel: 'inbox_json',
      payload: buildTrip(2, '导入行程'),
      issues: [
        { code: 'CONTENT_TRANSIT_MISSING', message: '有一段交通缺少班次信息，不影响导入。', fields: ['segments'] },
      ],
      issues_count: 1,
      ...overrides,
    });
  }

  it('首版导入：完整行程 + 留意事项 + 采纳 / 放弃；没有改前对比、导出原文与 AI 打回', async () => {
    vi.mocked(draftsApi.get).mockResolvedValue(importDraft());
    const { container } = renderPage();

    expect(await screen.findByTestId('import-draft-confirm')).toBeTruthy();
    expect(screen.getByTestId('draft-review-source').textContent).toContain('导入');
    expect(screen.getByTestId('draft-review-source').textContent).not.toContain('导入待确认');
    expect(screen.getByTestId('preview-after').textContent).toContain('导入行程');
    expect(screen.getByTestId('draft-review-issues').textContent).toContain('缺少班次信息');
    expect(screen.queryByTestId('draft-review-tabs')).toBeNull();
    expect(screen.queryByTestId('draft-review-reject')).toBeNull();
    expect(screen.queryByTestId('preview-view-before')).toBeNull();
    expect(screen.queryByTestId('draft-change-list')).toBeNull();
    expect(screen.queryByTestId('preview-toggle-raw')).toBeNull();
    expect(screen.queryByText('修改草稿')).toBeNull();
    expect(container.querySelector('.trip-render-host--static')).toBeTruthy();
    expect(container.querySelector('script#trip-renderer')).toBeNull();
    expect(vi.mocked(listVersions)).not.toHaveBeenCalled();
    expect(vi.mocked(getVersionDetail)).not.toHaveBeenCalled();
    expect(screen.getByTestId('draft-review-adopt').textContent).toContain('采纳为正式行程');

    fireEvent.click(screen.getByTestId('draft-review-adopt'));
    await waitFor(() => expect(adoptDraft).toHaveBeenCalledWith('draft_1'));
    expect(await screen.findByText('行程页占位')).toBeTruthy();
    expect(draftsApi.create).not.toHaveBeenCalled();
  });

  it('保留项单独列出，采纳按钮保持简洁', async () => {
    vi.mocked(draftsApi.get).mockResolvedValue(
      importDraft({
        issues: [
          { code: 'XREF_ORPHAN_RATING', message: '口碑「无名渡口」没有对应的地点。', kept: true },
          { code: 'CONTENT_TRANSIT_MISSING', message: '有一段交通缺少班次信息。' },
        ],
        issues_count: 2,
      }),
    );
    renderPage();
    await screen.findByTestId('import-draft-confirm');
    expect(screen.getByTestId('draft-review-kept').textContent).toContain('无名渡口');
    expect(screen.getByTestId('draft-review-kept').textContent).toContain('1 项');
    expect(screen.getByTestId('draft-review-issues').textContent).not.toContain('无名渡口');
    expect(screen.getByTestId('draft-review-adopt').textContent).toContain('采纳为正式行程');
    expect(screen.getByTestId('draft-review-adopt').textContent).not.toContain('保留');
  });

  it('导入草稿与当前版本完全一致：提示无需采纳、按钮禁用并引导放弃', async () => {
    vi.mocked(draftsApi.get).mockResolvedValue(
      importDraft({
        base_version_id: 'iv_2',
        base_version_no: 2,
        diff: { has_changes: false, changed_day_nos: [], days: [], sections: [] },
        conflict: null,
        conflict_diff: null,
        issues: [],
        issues_count: 0,
      }),
    );
    renderPage();
    await screen.findByTestId('import-draft-confirm');
    expect(screen.getByTestId('draft-no-changes').textContent).toContain('不会生成新版本');
    const adopt = screen.getByTestId('draft-review-adopt') as HTMLButtonElement;
    expect(adopt.disabled).toBe(true);
    expect(adopt.textContent).toContain('无需采纳');
    const back = screen.getByTestId('draft-review-back');
    expect(back.textContent?.trim()).toBe('返回');
    expect(back.getAttribute('href')).toBeNull();
    expect(screen.queryByTestId('draft-review-base')).toBeNull();
    expect(screen.getByTestId('draft-action-bar').textContent).not.toContain('没有需要特别留意的事项');
  });

  it('只有文字日程的不可采纳草稿：只显示参考说明与放弃，没有采纳按钮', async () => {
    vi.mocked(draftsApi.get).mockResolvedValue(
      importDraft({
        source_channel: 'inbox_text',
        issues: [
          { code: 'IMPORT_DRAFT_NOT_ADOPTABLE', message: '只识别出日程文字，只能查看。' },
          { code: 'SCHEDULE_PARTIAL', message: '只认出了日程文字，地点、日期、交通和预算还没识别到。' },
        ],
        issues_count: 2,
      }),
    );
    renderPage();
    await screen.findByTestId('import-draft-confirm');
    expect(screen.getByTestId('draft-review-reference-notice').textContent).toContain('只能查看');
    expect(screen.queryByTestId('draft-review-adopt')).toBeNull();
    expect(screen.getByTestId('draft-discard')).toBeTruthy();
    expect(screen.getByTestId('draft-review-issues').textContent).not.toContain('只能查看，不能');
  });

  it('放弃草稿：先弹确认框，取消不调用接口；确认后调用放弃接口并返回草稿列表', async () => {
    vi.mocked(draftsApi.get).mockResolvedValue(importDraft());
    renderPage();
    await screen.findByTestId('import-draft-confirm');

    fireEvent.click(screen.getByTestId('draft-discard'));
    expect(await screen.findByTestId('draft-discard-dialog')).toBeTruthy();
    fireEvent.click(screen.getByTestId('draft-discard-cancel'));
    expect(screen.queryByTestId('draft-discard-dialog')).toBeNull();
    expect(draftsApi.discard).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('draft-discard'));
    fireEvent.click(await screen.findByTestId('draft-discard-confirm'));
    await waitFor(() => expect(draftsApi.discard).toHaveBeenCalledWith('draft_1'));
    expect(await screen.findByText('草稿列表占位')).toBeTruthy();
    expect(adoptDraft).not.toHaveBeenCalled();
  });

  it('导入草稿过期：可查看、可放弃，但不能采纳', async () => {
    vi.mocked(draftsApi.get).mockResolvedValue(importDraft({ expired: true }));
    renderPage();
    expect(await screen.findByTestId('draft-review-expired-banner')).toBeTruthy();
    expect((screen.getByTestId('draft-review-adopt') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('preview-after')).toBeTruthy();
    expect(screen.getByTestId('draft-discard')).toBeTruthy();

    fireEvent.click(screen.getByTestId('draft-discard'));
    fireEvent.click(await screen.findByTestId('draft-discard-confirm'));
    await waitFor(() => expect(draftsApi.discard).toHaveBeenCalledWith('draft_1'));
    expect(await screen.findByText('草稿列表占位')).toBeTruthy();
  });

  it('导入草稿过期（接口推导为 expired 状态）：同样显示过期提示并可放弃', async () => {
    vi.mocked(draftsApi.get).mockResolvedValue(
      importDraft({ status: 'expired', expired: true }),
    );
    renderPage();
    expect(await screen.findByTestId('draft-review-expired-banner')).toBeTruthy();
    expect((screen.getByTestId('draft-review-adopt') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('draft-discard')).toBeTruthy();
  });

  it('已有行程的导入草稿：显示改动、冲突提醒与正确目标版本，默认对比当前版本', async () => {
    vi.mocked(draftsApi.get).mockResolvedValue(
      importDraft({
        base_version_id: 'iv_5',
        base_version_no: 5,
        conflict: { base_version_id: 'iv_5', current_version_id: 'iv_7', base_version_no: 5, current_version_no: 7 },
        diff: sampleDiff(),
        conflict_diff: conflictDiff(),
        issues: [],
        issues_count: 0,
      }),
    );
    const { container } = renderPage();
    await screen.findByTestId('import-draft-confirm');
    expect(screen.getByTestId('draft-review-tabs')).toBeTruthy();
    expect(screen.getByTestId('draft-review-conflict').textContent).toContain('当前正式版本已是 v7');
    expect(screen.getByTestId('draft-change-list')).toBeTruthy();
    // 默认对比当前版本：展示会覆盖掉第 4 天的内容
    expect(screen.getByTestId('draft-change-list').textContent).toContain('当前版本的返程安排');
    expect(screen.getByTestId('draft-review-adopt').textContent).toContain('采纳为 v8');
    // 确认页只在底部操作栏说明一次目标版本，不再重复「基于 v5…」与概览说明
    expect(screen.queryByTestId('draft-review-base')).toBeNull();
    expect(screen.getByTestId('draft-action-bar').textContent).toContain('替换当前 v7');
    expect(vi.mocked(listVersions)).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('compare-target-base'));
    await waitFor(() =>
      expect(screen.getByTestId('draft-change-list').textContent).toContain('喜洲古镇骑行'),
    );

    fireEvent.click(screen.getByTestId('draft-tab-itinerary'));
    expect(await screen.findByTestId('preview-after')).toBeTruthy();
    expect(screen.queryByTestId('preview-toggle-raw')).toBeNull();
    expect(container.querySelector('script#trip-renderer')).toBeNull();

    fireEvent.click(screen.getByTestId('preview-view-before'));
    await waitFor(() => expect(listVersions).toHaveBeenCalled());
    expect(await screen.findByTestId('preview-before')).toBeTruthy();
  });

  it('放弃失败时在页面提示错误，不离开页面', async () => {
    vi.mocked(draftsApi.get).mockResolvedValue(importDraft());
    vi.mocked(draftsApi.discard).mockRejectedValueOnce(new Error('草稿状态已变化'));
    renderPage();
    await screen.findByTestId('import-draft-confirm');
    fireEvent.click(screen.getByTestId('draft-discard'));
    fireEvent.click(await screen.findByTestId('draft-discard-confirm'));
    await waitFor(() => expect(screen.getByTestId('draft-review-error').textContent).toContain('草稿状态已变化'));
    expect(screen.queryByText('行程页占位')).toBeNull();
    expect(screen.getByTestId('import-draft-confirm')).toBeTruthy();
  });
});

describe('返回按进入来源逐层退回', () => {
  it('导入草稿确认页：从导入页进来，返回与放弃都回到导入页', async () => {
    vi.mocked(draftsApi.get).mockResolvedValue(
      makeDraft({
        base_version_id: null,
        base_version_no: 0,
        diff: null,
        conflict_diff: null,
        source_channel: 'inbox_json',
        payload: buildTrip(2, '导入行程'),
        issues: [],
        issues_count: 0,
      }),
    );
    renderPage({
      pathname: '/plans/plan_1/drafts/draft_1',
      state: { origin: ['/plans/plan_1/drafts', '/plans/plan_1/import'] },
    });
    await screen.findByTestId('import-draft-confirm');
    fireEvent.click(screen.getByTestId('draft-review-back'));
    expect(await screen.findByText('导入页占位')).toBeTruthy();
  });

  it('导入草稿确认页：放弃成功后按来源栈回到上层', async () => {
    vi.mocked(draftsApi.get).mockResolvedValue(
      makeDraft({
        base_version_id: null,
        base_version_no: 0,
        diff: null,
        conflict_diff: null,
        source_channel: 'inbox_json',
        payload: buildTrip(2, '导入行程'),
        issues: [],
        issues_count: 0,
      }),
    );
    renderPage({
      pathname: '/plans/plan_1/drafts/draft_1',
      state: { origin: ['/plans/plan_1/drafts', '/plans/plan_1/import'] },
    });
    await screen.findByTestId('import-draft-confirm');
    fireEvent.click(screen.getByTestId('draft-discard'));
    fireEvent.click(await screen.findByTestId('draft-discard-confirm'));
    await waitFor(() => expect(draftsApi.discard).toHaveBeenCalledWith('draft_1'));
    expect(await screen.findByText('导入页占位')).toBeTruthy();
  });

  it('AI 草稿评审页：从外部 AI 抽屉进入时返回到导入页', async () => {
    renderPage({
      pathname: '/plans/plan_1/drafts/draft_1',
      state: { origin: ['/plans/plan_1/itinerary', '/plans/plan_1/import'] },
    });
    await screen.findByTestId('draft-change-list');
    const back = screen.getByTestId('draft-review-back');
    expect(back.textContent?.trim()).toBe('返回');
    fireEvent.click(back);
    expect(await screen.findByText('导入页占位')).toBeTruthy();
  });
});

describe('文案红线', () => {
  it('更新草稿页文案不出现内部术语与导出原文入口', async () => {
    const { container } = renderPage();
    await screen.findByTestId('draft-change-list');

    const clone = container.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('style, script').forEach((node) => node.remove());
    const text = clone.textContent ?? '';
    for (const word of ['P1', 'P2', 'P3', 'L0', 'L1', 'L2', 'L3', 'JSON Patch', 'ops', 'MCP', '连接器', '导出原文']) {
      expect(text).not.toContain(word);
    }
  });
});