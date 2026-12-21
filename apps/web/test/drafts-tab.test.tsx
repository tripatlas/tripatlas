/**
 * 计划页「草稿」Tab：分组、角标同步、进入详情、放弃与空状态。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { DraftsTab } from '@tripatlas/ui/online';
import { TestServices } from './support/webHarness';
import { draftsApi } from '../src/services/http/drafts';
import type { DraftSummary } from '../src/services/http/drafts';

vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

vi.mock('../src/services/http/drafts', () => ({
  draftsApi: {
    list: vi.fn(),
    discard: vi.fn(),
    get: vi.fn(),
    adopt: vi.fn(),
    create: vi.fn(),
    reject: vi.fn(),
  },
}));

function summary(overrides: Partial<DraftSummary>): DraftSummary {
  return {
    id: 'draft_1',
    plan_id: 'plan_1',
    title: '云岭行程',
    base_version_id: 'iv_1',
    base_version_no: 1,
    status: 'pending',
    source_channel: 'manual',
    created_at: '2031-05-01T10:00:00.000Z',
    expires_at: '2031-05-31T10:00:00.000Z',
    expired: false,
    adopted_version_id: null,
    issues_count: 0,
    trip_summary: { days: 2, places: 3, budget_items: 1 },
    ...overrides,
  };
}

function RouteProbe({ testId, label }: { testId: string; label: string }): JSX.Element {
  const location = useLocation();
  return (
    <div data-testid={testId} data-state={JSON.stringify(location.state)} data-search={location.search}>
      {label}
    </div>
  );
}

function renderTab(onPendingCountChange?: (count: number) => void): void {
  render(
    <MemoryRouter initialEntries={['/plans/plan_1/drafts']}>
      <TestServices>
        <Routes>
          <Route
            path="/plans/:planId/drafts"
            element={<DraftsTab planId="plan_1" onPendingCountChange={onPendingCountChange} />}
          />
          <Route
            path="/plans/:planId/drafts/:draftId"
            element={<RouteProbe testId="draft-detail-route" label="草稿详情占位" />}
          />
          <Route
            path="/plans/:planId/import"
            element={<RouteProbe testId="import-route" label="导入页占位" />}
          />
          <Route
            path="/templates"
            element={<RouteProbe testId="template-route" label="生成行程页占位" />}
          />
        </Routes>
      </TestServices>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('草稿 Tab', () => {
  const rows: DraftSummary[] = [
    summary({ id: 'draft_pending', title: '待确认导入', status: 'pending', source_channel: 'manual' }),
    summary({ id: 'draft_expired', title: '过期草稿', status: 'expired', expired: true }),
    summary({
      id: 'draft_rejected',
      title: '被拒的 AI 改动',
      status: 'rejected',
      source_channel: 'ai_mcp',
      issues_count: 2,
    }),
    summary({ id: 'draft_adopted', title: '已采纳导入', status: 'adopted', adopted_version_id: 'iv_2' }),
    summary({ id: 'draft_discarded', title: '已放弃导入', status: 'discarded' }),
  ];

  it('按状态分组并显示标题/来源；角标只统计未过期待确认', async () => {
    vi.mocked(draftsApi.list).mockResolvedValue(rows);
    const onCount = vi.fn();
    renderTab(onCount);

    await screen.findByTestId('drafts-section-pending');
    expect(screen.getByTestId('drafts-section-pending').textContent).toContain('待确认导入');
    expect(screen.getByTestId('drafts-section-pending').textContent).not.toContain('过期草稿');
    expect(screen.getByTestId('drafts-section-expired').textContent).toContain('过期草稿');
    expect(screen.getByTestId('drafts-section-rejected').textContent).toContain('被拒的 AI 改动');
    expect(screen.getByTestId('drafts-section-handled').textContent).toContain('已采纳导入');
    expect(screen.getByTestId('drafts-section-handled').textContent).toContain('已放弃导入');
    expect(screen.getByTestId('draft-status-draft_pending').textContent).toBe('待确认');
    expect(screen.getByTestId('draft-status-draft_expired').textContent).toBe('已过期');
    expect(screen.getByTestId('draft-card-draft_pending').textContent).toContain('2 天 · 3 个地点 · 1 条预算');
    expect(screen.getByTestId('draft-card-draft_pending').textContent).toContain('导入');
    expect(screen.getByTestId('draft-card-draft_rejected').textContent).toContain('外部 AI');
    expect(screen.queryByTestId('drafts-refresh')).toBeNull();
    // 页面不放大段说明文字与四格状态汇总，只保留标题、分组和卡片。
    const text = document.body.textContent ?? '';
    expect(text).not.toContain('确认后才会成为正式行程');
    expect(text).not.toContain('已过期草稿只能查看或放弃');
    expect(text).not.toContain('已打回的草稿不能再采纳');
    expect(text).not.toContain('已采纳或已放弃的记录');
    expect(document.querySelector('.ta-drafts-stats')).toBeNull();
    // 已处理折叠只保留一个箭头（旧的字符箭头被隐藏，只留三角）。
    const handledSummary = document.querySelector('.ta-drafts-handled__summary');
    expect(handledSummary?.textContent).toContain('已处理');
    expect(onCount).toHaveBeenCalledWith(1);

    // 可放弃：待确认与已过期；已打回 / 已处理不显示放弃。
    expect(screen.getByTestId('draft-discard-draft_pending')).toBeTruthy();
    expect(screen.getByTestId('draft-discard-draft_expired')).toBeTruthy();
    expect(screen.queryByTestId('draft-discard-draft_rejected')).toBeNull();
    expect(screen.queryByTestId('draft-discard-draft_adopted')).toBeNull();
    // 已打回入口写明查看回话
    expect(screen.getByTestId('draft-open-draft_rejected').textContent).toBe('查看回话');
  });

  it('点击继续确认进入对应草稿页，并带上来源供返回', async () => {
    vi.mocked(draftsApi.list).mockResolvedValue(rows);
    renderTab();
    await screen.findByTestId('drafts-section-pending');
    fireEvent.click(screen.getByTestId('draft-open-draft_pending'));
    const route = await screen.findByTestId('draft-detail-route');
    expect(route.textContent).toContain('草稿详情占位');
    expect(String(route.getAttribute('data-state'))).toContain('"origin":["/plans/plan_1/drafts"]');
  });

  it('放弃草稿：弹确认框，取消不调用；确认后调用接口并刷新列表与角标', async () => {
    let current = rows;
    vi.mocked(draftsApi.list).mockImplementation(async () => current);
    vi.mocked(draftsApi.discard).mockImplementation(async (id: string) => {
      current = current.map((row) => (row.id === id ? { ...row, status: 'discarded' as const } : row));
      return { id, status: 'discarded' } as never;
    });
    const onCount = vi.fn();
    renderTab(onCount);
    await screen.findByTestId('drafts-section-pending');

    fireEvent.click(screen.getByTestId('draft-discard-draft_pending'));
    expect(await screen.findByTestId('draft-list-discard-dialog')).toBeTruthy();
    fireEvent.click(screen.getByTestId('draft-list-discard-cancel'));
    expect(screen.queryByTestId('draft-list-discard-dialog')).toBeNull();
    expect(draftsApi.discard).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('draft-discard-draft_pending'));
    fireEvent.click(await screen.findByTestId('draft-list-discard-confirm'));
    await waitFor(() => expect(draftsApi.discard).toHaveBeenCalledWith('draft_pending'));
    await waitFor(() => expect(screen.getByTestId('drafts-section-pending').textContent).toContain('没有待确认的草稿'));
    expect(
      within(screen.getByTestId('drafts-section-pending')).queryByTestId('draft-card-draft_pending'),
    ).toBeNull();
    expect(
      within(screen.getByTestId('drafts-section-handled')).getByTestId('draft-card-draft_pending'),
    ).toBeTruthy();
    expect(onCount).toHaveBeenLastCalledWith(0);
  });

  it('空状态：提示还没有草稿并给出导入入口，导入页知道来源是草稿列表', async () => {
    vi.mocked(draftsApi.list).mockResolvedValue([]);
    renderTab();
    expect(await screen.findByTestId('drafts-empty')).toBeTruthy();
    expect(screen.getByTestId('drafts-empty').textContent).not.toContain('不会直接改动正式行程');
    fireEvent.click(screen.getByTestId('drafts-empty-generate'));
    const route = await screen.findByTestId('template-route');
    expect(route.textContent).toContain('生成行程页占位');
    expect(String(route.getAttribute('data-search'))).toContain('plan=plan_1');
  });
});
