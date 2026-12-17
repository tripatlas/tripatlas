/**
 * 草稿评审页：
 * 1. 首版草稿（base_version_no = 0）没有对比：不请求基准版本、无改动清单 / 改前视图，按钮为「采纳为首版」；
 * 2. 更新草稿：左侧改动清单显示「原值 → 新值」，右侧同源预览支持改后 / 改前切换；
 * 3. 点击改动天 → 对应 daycard 持续高亮；
 * 4. 版本冲突时可切换「和基准版本比 / 和当前版本比」；
 * 5. 打回：「只复制回话」不调用接口，「打回并复制回话」才提交；
 * 6. 过期草稿可查看但不能采纳 / 打回。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { DraftReviewPage } from '../src/pages/DraftReviewPage';
import { draftsApi, type DraftView } from '../src/services/http/drafts';
import { getVersionDetail, listVersions } from '../src/services/http/onlineApi';
import { copyText } from '../src/lib/clipboard';
import type { ItineraryVersionDetail } from '../src/data/types';
import type { TripDiff } from '@tripatlas/core/edit';
import type { TripData } from '@tripatlas/core/types';

vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

vi.mock('../../../packages/ui/src/online/lib/clipboard', () => ({
  copyText: vi.fn(async () => true),
  downloadText: vi.fn(),
}));

vi.mock('../src/services/http/onlineApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/http/onlineApi')>();
  return { ...actual, listVersions: vi.fn(), getVersionDetail: vi.fn() };
});

vi.mock('../src/services/http/drafts', () => ({
  draftsApi: {
    get: vi.fn(),
    adopt: vi.fn(async () => ({ draft: { id: 'draft_1' }, version: { id: 'iv_new', version_no: 8 } })),
    reject: vi.fn(),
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
    subtitle: '杭州出发 · 4 天',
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
    base_version_no: 5,
    status: 'pending',
    source_channel: 'inbox_html',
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

function renderPage(): ReturnType<typeof render> {
  return render(
    <MemoryRouter initialEntries={['/plans/plan_1/drafts/draft_1']}>
      <Routes>
        <Route path="/plans/:planId/drafts/:draftId" element={<DraftReviewPage />} />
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
  vi.mocked(listVersions).mockResolvedValue([makeVersion(7, buildTrip(4, '当前 v7 行程')), makeVersion(6), makeVersion(5)]);
  vi.mocked(getVersionDetail).mockImplementation(async (_planId, versionId) => {
    if (versionId === 'iv_7') return makeVersion(7, buildTrip(4, '当前 v7 行程'));
    return makeVersion(5, buildTrip(4, '基准 v5 行程'));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('更新草稿：改动清单', () => {
  it('按天展示「原值 → 新值」与预算数值，只列改过的天', async () => {
    renderPage();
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
    expect(screen.getByTestId('draft-review-adopt').textContent).toContain('采纳为新版本');
  });

  it('展示需要确认的事项原文', async () => {
    vi.mocked(draftsApi.get).mockResolvedValue(
      makeDraft({
        issues_count: 1,
        issues: [{ code: 'X', message: '第二天下午缺少交通方式说明，请确认' }],
      }),
    );
    renderPage();
    expect(await screen.findByTestId('draft-review-issues')).toBeTruthy();
    expect(screen.getByTestId('draft-review-verdict').textContent).toContain('要确认');
    expect(screen.getByTestId('draft-review-issue').textContent).toContain('第二天下午缺少交通方式说明');
  });
});

describe('预览与定位', () => {
  it('改后 / 改前切换（没有滑动对照），改前渲染基准版本', async () => {
    renderPage();
    await screen.findByTestId('preview-pane');
    expect(screen.getByTestId('preview-after')).toBeTruthy();
    expect(screen.queryByTestId('preview-view-slider')).toBeNull();

    fireEvent.click(screen.getByTestId('preview-view-before'));
    expect(await screen.findByTestId('preview-before')).toBeTruthy();
  });

  it('点击改动天 → 对应 daycard 加上持续高亮类并滚动', async () => {
    const scrollSpy = vi.fn();
    Object.assign(Element.prototype, { scrollIntoView: scrollSpy });
    const { container } = renderPage();

    const dayButton = await screen.findByTestId('change-day-3');
    fireEvent.click(dayButton);
    // 切到第 2 天（有改动的另一天）验证高亮会移动。
    fireEvent.click(screen.getByTestId('change-day-2'));
    await waitFor(() => {
      const card = container.querySelector('article.daycard[data-d="2"]');
      expect(card?.classList.contains('ta-draft-changed')).toBe(true);
    });
    expect(scrollSpy).toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('day-jump-3'));
    await waitFor(() => {
      const card = container.querySelector('article.daycard[data-d="3"]');
      expect(card?.classList.contains('ta-draft-changed')).toBe(true);
    });
  });
});

describe('基准版本缺失', () => {
  it('不是首版但没有基准：不显示对比入口，只可看改后内容', async () => {
    vi.mocked(draftsApi.get).mockResolvedValue(makeDraft({ base_version_no: 3, diff: null }));
    vi.mocked(listVersions).mockResolvedValue([makeVersion(5)]);
    vi.mocked(getVersionDetail).mockResolvedValue(makeVersion(5));
    renderPage();

    expect(await screen.findByTestId('draft-change-list')).toBeTruthy();
    expect(screen.getByTestId('draft-change-list').textContent).toContain('基准版本已删除');
    expect(screen.queryByTestId('preview-view-before')).toBeNull();
    expect(screen.getByTestId('preview-after')).toBeTruthy();
    expect(screen.queryByTestId('draft-review-conflict')).toBeNull();
  });
});

describe('版本冲突', () => {
  it('可切换查看当前版本差异（会覆盖什么）', async () => {
    const currentData = buildTrip(4, '当前 v7 行程');
    currentData.days[3]!.slots.morning = '当前版本的返程安排';
    vi.mocked(draftsApi.get).mockResolvedValue(
      makeDraft({
        conflict: { base_version_no: 5, current_version_no: 7 },
        conflict_diff: conflictDiff(),
      }),
    );
    vi.mocked(getVersionDetail).mockImplementation(async (_planId, versionId) =>
      versionId === 'iv_7' ? makeVersion(7, currentData) : makeVersion(5, buildTrip(4, '基准 v5 行程')),
    );

    renderPage();
    expect(await screen.findByTestId('draft-review-conflict')).toBeTruthy();
    expect(screen.getByTestId('change-day-2')).toBeTruthy();

    fireEvent.click(screen.getByTestId('compare-target-current'));
    await waitFor(() => expect(screen.getByTestId('change-day-4')).toBeTruthy());
    expect(screen.queryByTestId('change-day-2')).toBeNull();
    expect(screen.getByTestId('draft-change-list').textContent).toContain('当前版本的返程安排');

    fireEvent.click(screen.getByTestId('preview-view-before'));
    await waitFor(() => {
      const beforeText = screen.getByTestId('preview-view-before').textContent ?? '';
      expect(beforeText).toContain('当前 v7');
    });
  });
});

describe('首版草稿', () => {
  it('没有对比：不请求版本、无改动清单 / 改前视图，按钮为「采纳为首版」', async () => {
    vi.mocked(draftsApi.get).mockResolvedValue(
      makeDraft({
        base_version_no: 0,
        diff: null,
        conflict_diff: null,
        source_channel: 'platform_ai',
        payload: buildTrip(2, '首版行程'),
      }),
    );
    vi.mocked(listVersions).mockClear();
    vi.mocked(getVersionDetail).mockClear();

    renderPage();
    await screen.findByTestId('draft-review');

    expect(screen.getByTestId('draft-review-base').textContent).toContain('首版');
    expect(screen.queryByTestId('draft-change-list')).toBeNull();
    expect(screen.queryByTestId('preview-view-before')).toBeNull();
    expect(screen.getByTestId('preview-after')).toBeTruthy();
    expect(screen.getByTestId('draft-review-adopt').textContent).toContain('采纳为首版');
    expect(vi.mocked(listVersions)).not.toHaveBeenCalled();
    expect(vi.mocked(getVersionDetail)).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('draft-review-adopt'));
    await waitFor(() => expect(draftsApi.adopt).toHaveBeenCalledWith('draft_1'));
    expect(await screen.findByText('行程页占位')).toBeTruthy();
  });

  it('首版打回话术不依赖改动清单', async () => {
    vi.mocked(draftsApi.get).mockResolvedValue(
      makeDraft({ base_version_no: 0, diff: null, conflict_diff: null, payload: buildTrip(2, '首版行程') }),
    );
    renderPage();
    await screen.findByTestId('draft-review-reject');
    fireEvent.click(screen.getByTestId('draft-review-reject'));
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
  it('只复制回话不调用打回接口；打回并复制回话才提交并置为已打回', async () => {
    renderPage();
    await screen.findByTestId('draft-review-reject');
    fireEvent.click(screen.getByTestId('draft-review-reject'));

    fireEvent.change(screen.getByTestId('reject-reason'), { target: { value: '太赶了' } });
    fireEvent.change(screen.getByTestId('reject-expected'), {
      target: { value: '每天最多 3 个地点，晚上不要排活动' },
    });

    fireEvent.click(screen.getByTestId('reject-copy-only'));
    const reply = (await screen.findByTestId('reject-reply')) as HTMLTextAreaElement;
    expect(reply.value).toContain('被拒的部分：第 2 天的安排、第 3 天的安排、预算');
    expect(reply.value).toContain('太赶了');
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
  it('提示已过期，可查看改后但禁止采纳', async () => {
    vi.mocked(draftsApi.get).mockResolvedValue(makeDraft({ expired: true }));
    renderPage();

    expect(await screen.findByTestId('draft-review-expired-banner')).toBeTruthy();
    expect((screen.getByTestId('draft-review-adopt') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('preview-after')).toBeTruthy();
  });
});

describe('文案红线', () => {
  it('页面文案不出现内部术语', async () => {
    const { container } = renderPage();
    await screen.findByTestId('draft-change-list');

    const clone = container.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('style, script').forEach((node) => node.remove());
    const text = clone.textContent ?? '';
    for (const word of ['P1', 'P2', 'P3', 'L0', 'L1', 'L2', 'L3', 'JSON Patch', 'ops', 'MCP', '连接器']) {
      expect(text).not.toContain(word);
    }
  });
});
