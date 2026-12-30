/**
 * 计划详情页的存档入口与恢复（Web 侧，轻量服务桩）。
 * ---------------------------------------------------------------
 * - 页头不再有版本切换器 / 历史版本横幅 /「设为当前」；当前行为是「存档」入口；
 * - 点「存档」打开存档面板，可列出命名存档与自动存档；
 * - 恢复存档调用 `restoreArchive`，并刷新当前行程与页头。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useMemo } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useRoutes } from 'react-router-dom';

import { buildReferenceTrip } from './support/data/referenceTrip';
import {
  OnlineAuthProvider,
  OnlineServicesProvider,
  SessionProvider,
  createOnlineRoutes,
  getPlanUiSnapshot,
  pushPlanNotice,
  subscribePlanUiStore,
  type AuthPort,
  type ItineraryVersionDetail,
  type ItineraryVersionSummary,
  type OnlineServices,
  type Plan,
} from '@tripatlas/ui/online';
import { createStubServices } from '../../../packages/ui/test/support/serviceStubs';

const PLAN: Plan = {
  id: 'plan_archives',
  owner_user_id: 'local-owner',
  title: '存档语义',
  origin: '杭州',
  destinations: ['婺源'],
  date_from: '2031-05-01',
  date_to: '2031-05-01',
  travelers: 2,
  preferences: [],
  accommodation_standard: '',
  member_roles: [],
  notes: '',
  created_at: '2031-05-01T00:00:00.000Z',
  updated_at: '2031-05-01T00:00:00.000Z',
};

const AUTH: AuthPort = {
  restoreSession: async () => ({
    token: 'test-token',
    user: {
      id: 'local-owner',
      email: 'owner@example.com',
      display_name: 'Owner',
      platform_role: 'user',
      status: 'active',
      created_at: '2031-05-01T00:00:00.000Z',
    },
  }),
  signIn: async () => {
    throw new Error('本用例不涉及登录');
  },
  signUp: async () => {
    throw new Error('本用例不涉及注册');
  },
  signOut: async () => undefined,
};

function makeSummary(overrides: Partial<ItineraryVersionSummary>): ItineraryVersionSummary {
  return {
    id: 'iv_summary',
    version_no: 1,
    source: 'manual',
    created_at: '2031-05-01T00:00:00.000Z',
    is_active: false,
    ...overrides,
  };
}

function makeDetail(version: ItineraryVersionSummary): ItineraryVersionDetail {
  const data = buildReferenceTrip();
  return {
    ...version,
    plan_id: PLAN.id,
    trip: {
      v: 1,
      title: data.title,
      places: {},
      days: [{ title: 'D1', steps: [] }],
    },
    data,
    phases: [],
  };
}

const NAMED = makeSummary({
  id: 'arc_named',
  version_no: 0,
  kind: 'snapshot',
  archive_kind: 'named',
  archive_name: '出发前定稿',
  note: '和同伴确认过的版本',
  created_at: '2031-05-02T10:00:00.000Z',
});

const AUTO = makeSummary({
  id: 'arc_auto',
  version_no: 0,
  kind: 'snapshot',
  archive_kind: 'auto',
  archive_trigger: 'draft_apply',
  created_at: '2031-05-03T10:00:00.000Z',
});

function deferVersionDetail(version: ItineraryVersionSummary) {
  let resolveDetail!: (detail: ItineraryVersionDetail) => void;
  let rejectDetail!: (error: Error) => void;
  const pending = new Promise<ItineraryVersionDetail>((resolve, reject) => {
    resolveDetail = resolve;
    rejectDetail = reject;
  });
  return {
    pending,
    resolve: () => resolveDetail(makeDetail(version)),
    reject: () => rejectDetail(new Error('过期的存档预取失败')),
  };
}

function makeServices() {
  const fail = vi.fn(async (): Promise<never> => {
    throw new Error('not mocked');
  });
  const base = createStubServices(fail);
  const getPlanRecord = vi.fn(async () => PLAN);
  const getItineraryBundle = vi.fn(async () => ({
    versions: [],
    active: null,
    activeDetail: null,
  }));
  const listArchives = vi.fn(async () => [NAMED, AUTO]);
  const createArchive = vi.fn(
    async (_planId: string, input: { name: string; note?: string }): Promise<ItineraryVersionDetail> => ({
      ...makeDetail(NAMED),
      id: 'arc_created',
      archive_name: input.name,
      ...(input.note ? { note: input.note } : {}),
    }),
  );
  const promoteArchive = vi.fn(
    async (_planId: string, archiveId: string, name: string): Promise<ItineraryVersionDetail> => ({
      ...makeDetail(NAMED),
      id: archiveId,
      archive_kind: 'named',
      archive_name: name,
      archive_trigger: undefined,
    }),
  );
  const deleteArchive = vi.fn(async (): Promise<void> => undefined);
  const getVersionDetail = vi.fn(async (_planId: string, archiveId: string) =>
    makeDetail(archiveId === AUTO.id ? AUTO : NAMED),
  );
  const restoreArchive = vi.fn(async (_planId: string, archiveId: string) => ({
    version: makeDetail(NAMED),
    auto_archive_id: archiveId === 'arc_named' ? 'arc_before_restore' : null,
  }));
  const services: OnlineServices = {
    ...base,
    plans: { ...base.plans, getPlanRecord },
    members: { ...base.members, listMembers: vi.fn(async () => []) },
    drafts: { ...base.drafts, listDrafts: vi.fn(async () => []) },
    itinerary: {
      ...base.itinerary,
      getItineraryBundle,
      listArchives,
      createArchive,
      promoteArchive,
      restoreArchive,
      deleteArchive,
      getVersionDetail,
    },
    expenses: {
      ...base.expenses,
      listExpenses: vi.fn(async () => []),
      listExpensesAll: vi.fn(async () => []),
    },
  };
  return {
    services,
    getPlanRecord,
    getItineraryBundle,
    listArchives,
    createArchive,
    promoteArchive,
    restoreArchive,
    deleteArchive,
    getVersionDetail,
  };
}

const PLAN_ROUTES = createOnlineRoutes();
function PlanRoutes(): JSX.Element | null {
  const routes = useMemo(() => PLAN_ROUTES, []);
  return useRoutes(routes);
}

function renderPage(
  services: OnlineServices,
  initialEntry: string = `/plans/${PLAN.id}/itinerary`,
): void {
  render(
    <OnlineAuthProvider auth={AUTH}>
      <SessionProvider>
        <OnlineServicesProvider services={services}>
          <MemoryRouter initialEntries={[initialEntry]}>
            <PlanRoutes />
          </MemoryRouter>
        </OnlineServicesProvider>
      </SessionProvider>
    </OnlineAuthProvider>,
  );
}

function setMobileViewport(): () => void {
  const previous = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query.includes('max-width') || query.includes('pointer: fine'),
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  return () => {
    window.matchMedia = previous;
  };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('计划详情页 · 存档入口（替代旧版本切换器）', () => {
  it('同一计划按次替换无需更新提示，发布新版本时一次通知订阅方，保留其他计划和分享提示', () => {
    const publish = (id: string, versionChange: 'apply' | 'restore' | 'unchanged', planId = PLAN.id) =>
      pushPlanNotice('local-owner', planId, {
        id, versionChange, tone: 'success', text: id,
        undoAutoArchiveId: versionChange === 'unchanged' ? null : `before-${versionChange}`,
      });
    const ids = (planId = PLAN.id) => getPlanUiSnapshot().notices[`local-owner::${planId}`]?.map((item) => item.id);
    publish('archive-unchanged', 'unchanged', 'other');
    pushPlanNotice('local-owner', PLAN.id, { id: 'share-copy', tone: 'warn', text: '分享链接复制失败' });
    publish('version-change', 'apply');
    publish('archive-unchanged', 'unchanged');
    publish('draft-unchanged', 'unchanged');
    expect(ids()).toEqual(['share-copy', 'version-change', 'draft-unchanged']);
    const snapshots: Array<string[] | undefined> = [];
    const unsubscribe = subscribePlanUiStore(() => snapshots.push(ids()));
    try {
      publish('version-change', 'restore');
    } finally {
      unsubscribe();
    }
    expect(snapshots).toEqual([['share-copy', 'version-change']]);
    expect(ids('other')).toEqual(['archive-unchanged']);
  });

  it('没有版本切换器 / 历史横幅 /「设为当前」；点「存档」打开面板并列出命名与自动存档', async () => {
    const { services, listArchives } = makeServices();
    renderPage(services);

    const openButton = await screen.findByTestId('archives-open');
    expect(screen.queryByTestId('version-switcher')).toBeNull();
    expect(screen.queryByTestId('version-history-banner')).toBeNull();
    expect(screen.queryByTestId('itinerary-unsealed-banner')).toBeNull();
    expect(screen.queryByText(/设为当前/)).toBeNull();
    expect(screen.queryByText(/正在查看 v/)).toBeNull();
    expect(screen.queryByText(/当前为 v/)).toBeNull();
    expect(listArchives).not.toHaveBeenCalled();

    fireEvent.click(openButton);
    await screen.findByTestId('archives-panel');
    await waitFor(() => expect(listArchives).toHaveBeenCalledWith(PLAN.id));

    // 命名存档直接列出；自动存档折叠在「自动存档」分组里，展开后可看到。
    expect(await screen.findByTestId('archive-item-arc_named')).toBeTruthy();
    expect(screen.getByTestId('archive-item-arc_named').textContent).toContain('出发前定稿');
    expect(screen.getByTestId('archive-item-arc_named').textContent).toContain('和同伴确认过的版本');

    fireEvent.click(screen.getByTestId('archives-auto-toggle'));
    expect(await screen.findByTestId('archive-item-arc_auto')).toBeTruthy();
    expect(screen.getByTestId('archive-item-arc_auto').textContent).toContain('应用草稿前');
    expect(screen.getByTestId('archives-named-section').textContent).toContain('1');
    expect(screen.getByTestId('archives-auto-section').textContent).toContain('1');
  });

  it('查看存档进入与草稿预览 / 分享页同构的整页原生预览（不使用弹层 iframe）', async () => {
    const { services, getVersionDetail } = makeServices();
    renderPage(services);

    fireEvent.click(await screen.findByTestId('archives-open'));
    await screen.findByTestId('archive-item-arc_named');
    fireEvent.click(screen.getByTestId('archive-view-arc_named'));

    const preview = await screen.findByTestId('archive-preview-page');
    await waitFor(() => expect(getVersionDetail).toHaveBeenCalledWith(PLAN.id, 'arc_named'));
    expect((await screen.findByTestId('archive-preview-title')).textContent).toContain('出发前定稿');
    expect(screen.getByTestId('archive-preview-meta').textContent).toContain('只读快照，不影响当前行程');
    expect(screen.getByTestId('archive-preview-restore')).toBeTruthy();
    // 原生同源渲染器直接挂载（而非弹层内嵌 iframe），保留每日行程 / 预算 / 总览三个页签。
    expect(preview.querySelector('iframe')).toBeNull();
    const host = await waitFor(() => {
      const el = preview.querySelector<HTMLElement>('.trip-render-host');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(host.innerHTML).toContain('data-tab-key="tab-trip"');
    expect(host.innerHTML).toContain('data-tab-key="tab-cost"');
    expect(host.innerHTML).toContain('data-tab-key="tab-stay"');
    // 地图入口与共享画布同构：文字包在 .ta-action-label 里，窄屏 CSS 才能收成纯图标。
    const mapToggle = await screen.findByTestId('archive-preview-map-toggle');
    expect(mapToggle.getAttribute('aria-label')).toBe('地图');
    expect(mapToggle.querySelector('.ta-action-label')?.textContent).toBe('地图');
  });

  it('从存档预览返回回到来源页并重新打开存档面板，保留自动存档展开状态且标记只消费一次', async () => {
    const { services } = makeServices();
    renderPage(services);

    fireEvent.click(await screen.findByTestId('archives-open'));
    await screen.findByTestId('archive-item-arc_named');
    fireEvent.click(screen.getByTestId('archives-auto-toggle'));
    await screen.findByTestId('archive-item-arc_auto');
    fireEvent.click(screen.getByTestId('archive-view-arc_auto'));

    await screen.findByTestId('archive-preview-page');
    const back = await screen.findByTestId('archive-preview-back');
    expect(back.getAttribute('aria-label')).toBe('返回行程');
    expect(back.getAttribute('title')).toBe('返回行程');
    fireEvent.click(back);

    // 回到计划详情页并重新打开存档面板；自动存档分组保持展开。
    await screen.findByTestId('archives-panel');
    expect(await screen.findByTestId('archive-item-arc_auto')).toBeTruthy();
    expect(screen.getByTestId('archive-item-arc_named')).toBeTruthy();

    // 收起再关闭：不会因为残留的返回标记再次自动打开。
    fireEvent.click(screen.getByTestId('archives-auto-toggle'));
    await waitFor(() => expect(screen.queryByTestId('archive-item-arc_auto')).toBeNull());
    fireEvent.click(screen.getByTestId('archives-close'));
    await waitFor(() => expect(screen.queryByTestId('archives-panel')).toBeNull());
  });

  it('直接打开存档预览（无来源页）返回时兜底到行程页并打开存档面板', async () => {
    const { services, getVersionDetail } = makeServices();
    renderPage(services, `/plans/${PLAN.id}/archives/arc_named`);

    await screen.findByTestId('archive-preview-page');
    await waitFor(() => expect(getVersionDetail).toHaveBeenCalledWith(PLAN.id, 'arc_named'));
    fireEvent.click(screen.getByTestId('archive-preview-back'));

    await screen.findByTestId('archives-panel');
    expect(await screen.findByTestId('archive-item-arc_named')).toBeTruthy();
  });

  it('面板确认区分同一分钟内的同名存档，取消不恢复', async () => {
    const { services, listArchives, restoreArchive } = makeServices();
    listArchives.mockResolvedValue([
      { ...NAMED, created_at: '2031-05-02T10:00:05' },
      { ...NAMED, id: 'arc_second', created_at: '2031-05-02T10:00:46', source: 'import', note: '补充车次' },
    ]);
    renderPage(services);
    fireEvent.click(await screen.findByTestId('archives-open'));
    fireEvent.click(await screen.findByTestId('archive-restore-arc_second'));
    const dialog = await screen.findByTestId('archive-restore-dialog');
    expect(dialog.textContent).toContain('出发前定稿');
    expect(dialog.textContent).toContain('2031-05-02 10:00:46');
    expect(dialog.textContent).toContain('命名存档 · 导入 · 补充车次');
    expect(dialog.textContent).not.toContain('10:00:05');
    fireEvent.click(screen.getByTestId('archive-restore-cancel'));
    expect(restoreArchive).not.toHaveBeenCalled();
  });

  it('无名称的自动存档在预览和恢复确认中都能核对时间与触发原因', async () => {
    const { services, getVersionDetail, restoreArchive } = makeServices();
    getVersionDetail.mockResolvedValue(makeDetail({ ...AUTO, created_at: '2031-05-03T09:20:12', note: '应用草稿前' }));
    renderPage(services, `/plans/${PLAN.id}/archives/arc_auto`);
    const meta = await screen.findByTestId('archive-preview-meta');
    expect(screen.getByTestId('archive-preview-title').textContent).toBe('应用草稿前');
    expect(meta.textContent).not.toContain('应用草稿前');
    expect(meta.textContent).toContain('只读快照，不影响当前行程');
    fireEvent.click(screen.getByTestId('archive-preview-restore'));
    const dialog = await screen.findByTestId('archive-preview-restore-dialog');
    for (const element of [meta, dialog]) {
      expect(element.textContent).toContain('2031-05-03 09:20:12');
      expect(element.textContent).toContain('自动存档');
    }
    expect(dialog.textContent?.match(/应用草稿前/g)).toHaveLength(1);
    expect(dialog.textContent).toContain('替换当前行程');
    expect(dialog.textContent).toContain('当前行程会先自动存档');
    expect(dialog.textContent).toContain('立即撤销');
    fireEvent.click(screen.getByTestId('archive-preview-restore-cancel'));
    expect(restoreArchive).not.toHaveBeenCalled();
  });

  it('恢复存档调用 restoreArchive，并刷新当前行程 / 页头，显示恢复提示', async () => {
    const { services, getPlanRecord, getItineraryBundle, listArchives, restoreArchive } = makeServices();
    renderPage(services);

    fireEvent.click(await screen.findByTestId('archives-open'));
    await screen.findByTestId('archive-item-arc_named');

    const planCallsBefore = getPlanRecord.mock.calls.length;
    const bundleCallsBefore = getItineraryBundle.mock.calls.length;
    const archivesCallsBefore = listArchives.mock.calls.length;

    fireEvent.click(screen.getByTestId('archive-restore-arc_named'));
    const confirm = await screen.findByTestId('archive-restore-confirm');
    expect(screen.getByTestId('archive-restore-dialog').textContent).toContain('出发前定稿');
    fireEvent.click(confirm);

    await waitFor(() => expect(restoreArchive).toHaveBeenCalledWith(PLAN.id, 'arc_named'));
    await waitFor(() => {
      expect(screen.getByTestId('archives-notice').textContent).toContain('已恢复为存档「出发前定稿」');
    });
    // 恢复后刷新当前行程、页头计划数据与存档列表。
    await waitFor(() => expect(getItineraryBundle.mock.calls.length).toBeGreaterThan(bundleCallsBefore));
    await waitFor(() => expect(getPlanRecord.mock.calls.length).toBeGreaterThan(planCallsBefore));
    await waitFor(() => expect(listArchives.mock.calls.length).toBeGreaterThan(archivesCallsBefore));
  });

  it('预览恢复相同内容不声称生成存档，也不提供撤销', async () => {
    const { services } = makeServices();
    renderPage(services, `/plans/${PLAN.id}/archives/arc_auto`);
    fireEvent.click(await screen.findByTestId('archive-preview-restore'));
    fireEvent.click(await screen.findByTestId('archive-preview-restore-confirm'));
    await waitFor(() => expect(screen.queryByTestId('archive-preview-page')).toBeNull());
    await screen.findByTestId('archives-open');
    expect(await screen.findByText('当前行程与该存档一致，无需恢复')).toBeTruthy();
    expect(screen.queryByText(/已自动存档/)).toBeNull();
    expect(screen.queryByTestId('itinerary-apply-undo')).toBeNull();

    fireEvent.click(screen.getByTestId('archives-open'));
    fireEvent.click(await screen.findByTestId('archive-restore-arc_named'));
    fireEvent.click(await screen.findByTestId('archive-restore-confirm'));
    await screen.findByTestId('archives-undo-restore');
    fireEvent.click(screen.getByTestId('archives-close'));
    expect((await screen.findByTestId('itinerary-apply-notice')).textContent).toContain('已恢复为存档「出发前定稿」');
    expect(screen.queryByText('当前行程与该存档一致，无需恢复')).toBeNull();
    expect(screen.getAllByTestId('itinerary-apply-undo')).toHaveLength(1);
  });

  it('面板恢复后重复恢复相同内容，仍只能撤销上一次有效恢复，撤销不生成新的快捷撤销', async () => {
    const { services, restoreArchive } = makeServices();
    renderPage(services);
    fireEvent.click(await screen.findByTestId('archives-open'));
    fireEvent.click(await screen.findByTestId('archive-restore-arc_named'));
    fireEvent.click(await screen.findByTestId('archive-restore-confirm'));
    await screen.findByTestId('archives-undo-restore');
    restoreArchive.mockResolvedValueOnce({ version: makeDetail(NAMED), auto_archive_id: null });
    fireEvent.click(await screen.findByTestId('archive-restore-arc_named'));
    fireEvent.click(await screen.findByTestId('archive-restore-confirm'));
    expect(await screen.findByText('当前行程与该存档一致，无需恢复')).toBeTruthy();
    restoreArchive.mockResolvedValueOnce({ version: makeDetail(NAMED), auto_archive_id: 'after_undo' });
    fireEvent.click(screen.getByTestId('archives-undo-restore'));
    await waitFor(() => expect(restoreArchive).toHaveBeenLastCalledWith(PLAN.id, 'arc_before_restore'));
    await waitFor(() => expect(screen.queryByTestId('archives-undo-restore')).toBeNull());
    fireEvent.click(screen.getByTestId('archives-close'));
    expect(screen.queryByTestId('itinerary-apply-undo')).toBeNull();
  });

  it('撤销存档恢复后关闭原常驻提示，只保留一条撤销成功提示', async () => {
    const { services, restoreArchive } = makeServices();
    renderPage(services, `/plans/${PLAN.id}/archives/arc_named`);

    await screen.findByTestId('archive-preview-page');
    fireEvent.click(await screen.findByTestId('archive-preview-restore'));
    fireEvent.click(await screen.findByTestId('archive-preview-restore-confirm'));
    await waitFor(() => expect(restoreArchive).toHaveBeenCalledWith(PLAN.id, 'arc_named'));

    const restoredNotice = await screen.findByTestId('itinerary-apply-notice');
    expect(restoredNotice.textContent).toContain('已恢复为存档「出发前定稿」');
    expect(screen.getAllByTestId('itinerary-apply-notice')).toHaveLength(1);

    fireEvent.click(screen.getByTestId('itinerary-apply-undo'));
    await waitFor(() =>
      expect(restoreArchive).toHaveBeenCalledWith(PLAN.id, 'arc_before_restore'),
    );
    expect(await screen.findByText('已撤销恢复，回到操作前的当前行程')).toBeTruthy();
    expect(document.querySelectorAll('.ta-floating-notice')).toHaveLength(1);
    expect(screen.queryByText(/已恢复为存档/)).toBeNull();
    expect(screen.queryByTestId('itinerary-apply-undo')).toBeNull();
  });

  it('撤销恢复失败时用带重试按钮的失败提示替换原常驻提示，不并排堆叠', async () => {
    const { services, restoreArchive } = makeServices();
    renderPage(services, `/plans/${PLAN.id}/archives/arc_named`);

    await screen.findByTestId('archive-preview-page');
    fireEvent.click(await screen.findByTestId('archive-preview-restore'));
    fireEvent.click(await screen.findByTestId('archive-preview-restore-confirm'));
    await screen.findByTestId('itinerary-apply-notice');

    restoreArchive.mockRejectedValueOnce(new Error('回滚失败'));
    fireEvent.click(screen.getByTestId('itinerary-apply-undo'));
    expect(await screen.findByText('撤销失败：回滚失败')).toBeTruthy();
    expect(document.querySelectorAll('.ta-floating-notice')).toHaveLength(1);
    expect(screen.queryByText(/已恢复为存档/)).toBeNull();
    expect(screen.getAllByTestId('itinerary-apply-undo')).toHaveLength(1);
    act(() => pushPlanNotice('local-owner', PLAN.id, { id: 'share-copy', tone: 'warn', text: '分享链接复制失败', autoHideMs: 0 }));
    fireEvent.click(screen.getByTestId('itinerary-apply-undo'));
    expect(await screen.findByText('已撤销恢复，回到操作前的当前行程')).toBeTruthy();
    expect(screen.getByText('分享链接复制失败')).toBeTruthy();
  });

  it('将当前行程存为命名存档：空名称不可提交，成功提交名称与备注并刷新列表', async () => {
    const { services, createArchive, listArchives } = makeServices();
    renderPage(services);

    fireEvent.click(await screen.findByTestId('archives-open'));
    await screen.findByTestId('archive-item-arc_named');
    const before = listArchives.mock.calls.length;

    fireEvent.click(screen.getByTestId('archive-create-open'));
    const input = await screen.findByTestId('archive-name-input');
    const confirm = screen.getByTestId('archive-name-confirm') as HTMLButtonElement;
    expect((input as HTMLInputElement).value).toContain(PLAN.title);
    fireEvent.change(input, { target: { value: '   ' } });
    expect(confirm.disabled).toBe(true);

    fireEvent.change(input, { target: { value: '出发定稿' } });
    fireEvent.change(screen.getByTestId('archive-note-input'), {
      target: { value: '已确认酒店与路线' },
    });
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);

    await waitFor(() =>
      expect(createArchive).toHaveBeenCalledWith(PLAN.id, {
        name: '出发定稿',
        note: '已确认酒店与路线',
      }),
    );
    expect((await screen.findByTestId('archives-notice')).textContent).toContain('已存为存档');
    await waitFor(() => expect(screen.queryByTestId('archive-name-dialog')).toBeNull());
    await waitFor(() => expect(listArchives.mock.calls.length).toBeGreaterThan(before));
  });

  it('自动存档可保留为命名存档：弹窗预填名称并调用 promoteArchive', async () => {
    const { services, promoteArchive } = makeServices();
    renderPage(services);

    fireEvent.click(await screen.findByTestId('archives-open'));
    await screen.findByTestId('archive-item-arc_named');
    fireEvent.click(screen.getByTestId('archives-auto-toggle'));
    await screen.findByTestId('archive-item-arc_auto');

    fireEvent.click(screen.getByTestId('archive-promote-arc_auto'));
    const input = (await screen.findByTestId('archive-name-input')) as HTMLInputElement;
    expect(input.value).toBe('自动存档');
    fireEvent.change(input, { target: { value: '应用草稿前留档' } });
    fireEvent.click(screen.getByTestId('archive-name-confirm'));

    await waitFor(() =>
      expect(promoteArchive).toHaveBeenCalledWith(PLAN.id, 'arc_auto', '应用草稿前留档'),
    );
    expect((await screen.findByTestId('archives-notice')).textContent).toContain('已保留为存档');
    await waitFor(() => expect(screen.queryByTestId('archive-name-dialog')).toBeNull());
  });

  it('同一分钟的同名存档按秒核对，取消后改选另一项只删除最终确认的目标', async () => {
    const { services, deleteArchive, listArchives } = makeServices();
    listArchives.mockResolvedValue([
      { ...NAMED, created_at: '2031-05-02T10:00:25' },
      { ...NAMED, id: 'arc_second', created_at: '2031-05-02T10:00:35', source: 'import' },
    ]);
    renderPage(services);

    fireEvent.click(await screen.findByTestId('archives-open'));
    expect((await screen.findByTestId('archive-item-arc_named')).textContent).toContain('10:00:25');
    expect(screen.getByTestId('archive-item-arc_second').textContent).toContain('10:00:35');
    const before = listArchives.mock.calls.length;

    fireEvent.click(screen.getByTestId('archive-delete-arc_second'));
    const dialog = await screen.findByTestId('archive-delete-dialog');
    expect(dialog.textContent).toContain('出发前定稿');
    expect(dialog.textContent).toContain('2031-05-02 10:00:35');
    expect(dialog.textContent).toContain('命名存档 · 导入');
    expect(dialog.textContent).toContain('删除后无法恢复');
    fireEvent.click(screen.getByTestId('archive-delete-cancel'));
    expect(deleteArchive).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('archive-delete-arc_named'));
    const next = await screen.findByTestId('archive-delete-dialog');
    expect(next.textContent).toContain('10:00:25');
    expect(next.textContent).not.toContain('10:00:35');
    fireEvent.click(await screen.findByTestId('archive-delete-confirm'));
    await waitFor(() => expect(deleteArchive).toHaveBeenCalledWith(PLAN.id, 'arc_named'));
    expect(deleteArchive).toHaveBeenCalledTimes(1);
    expect((await screen.findByTestId('archives-notice')).textContent).toContain('已删除存档');
    await waitFor(() => expect(listArchives.mock.calls.length).toBeGreaterThan(before));
  });

  it('创建与删除失败时保留现场并可重试', async () => {
    const { services, createArchive, deleteArchive } = makeServices();
    createArchive.mockRejectedValueOnce(new Error('没有写入权限'));
    deleteArchive.mockRejectedValueOnce(new Error('存档已被删除'));
    renderPage(services);

    fireEvent.click(await screen.findByTestId('archives-open'));
    await screen.findByTestId('archive-item-arc_named');

    fireEvent.click(screen.getByTestId('archive-create-open'));
    fireEvent.change(await screen.findByTestId('archive-name-input'), {
      target: { value: '重试的存档' },
    });
    fireEvent.click(screen.getByTestId('archive-name-confirm'));
    expect((await screen.findByTestId('archive-name-error')).textContent).toContain('没有写入权限');
    expect(screen.getByTestId('archive-name-input')).toBeTruthy();
    fireEvent.click(screen.getByTestId('archive-name-confirm'));
    await waitFor(() => expect(createArchive).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId('archive-name-dialog')).toBeNull());

    fireEvent.click(screen.getByTestId('archive-delete-arc_named'));
    fireEvent.click(await screen.findByTestId('archive-delete-confirm'));
    expect((await screen.findByTestId('archives-error')).textContent).toContain('存档已被删除');
    expect(screen.getByTestId('archive-item-arc_named')).toBeTruthy();
  });

  it('clicking view keeps the archives panel mounted until the target detail is prefetched, then overlay replaces it in one commit', async () => {
    const { services, getVersionDetail } = makeServices();
    const detail = deferVersionDetail(NAMED);
    getVersionDetail.mockImplementationOnce(() => detail.pending);
    renderPage(services);

    fireEvent.click(await screen.findByTestId('archives-open'));
    await screen.findByTestId('archive-item-arc_named');
    fireEvent.click(screen.getByTestId('archive-view-arc_named'));
    await Promise.resolve();
    await Promise.resolve();

    // 路由尚未提交（版本详情仍在预取）时面板不能先关，否则底层每日行程会露出来。
    expect(screen.getByTestId('archives-panel')).toBeTruthy();
    expect(screen.queryByTestId('plan-overlay')).toBeNull();

    detail.resolve();
    await waitFor(() => expect(screen.getByTestId('plan-overlay')).toBeTruthy());
    expect(await screen.findByTestId('archive-preview-title')).toBeTruthy();
    expect(screen.queryByTestId('archives-panel')).toBeNull();
  });

  it.each(['resolve', 'reject'] as const)('关闭存档面板后忽略迟到的预取结果（%s）', async (settle) => {
    const { services, getVersionDetail } = makeServices();
    const detail = deferVersionDetail(NAMED);
    getVersionDetail.mockImplementationOnce(() => detail.pending);
    renderPage(services);

    fireEvent.click(await screen.findByTestId('archives-open'));
    fireEvent.click(await screen.findByTestId('archive-view-arc_named'));
    expect(getVersionDetail).toHaveBeenCalledWith(PLAN.id, NAMED.id);
    fireEvent.click(screen.getByTestId('archives-close'));
    await waitFor(() => expect(screen.queryByTestId('archives-panel')).toBeNull());

    await act(async () => { detail[settle](); });
    expect(screen.queryByTestId('plan-overlay')).toBeNull();
    fireEvent.click(screen.getByTestId('archives-open'));
    expect(await screen.findByTestId('archive-item-arc_named')).toBeTruthy();
    expect(screen.queryByTestId('archives-error')).toBeNull();
  });

  it.each(['resolve', 'reject'] as const)('新选择等待预取时忽略旧选择的迟到结果（%s）', async (settle) => {
    const { services, getVersionDetail } = makeServices();
    const oldDetail = deferVersionDetail(NAMED);
    const newDetail = deferVersionDetail(AUTO);
    getVersionDetail.mockImplementationOnce(() => oldDetail.pending).mockImplementationOnce(() => newDetail.pending);
    renderPage(services);

    fireEvent.click(await screen.findByTestId('archives-open'));
    fireEvent.click(await screen.findByTestId('archives-auto-toggle'));
    fireEvent.click(screen.getByTestId('archive-view-arc_named'));
    fireEvent.click(await screen.findByTestId('archive-view-arc_auto'));
    expect(getVersionDetail).toHaveBeenNthCalledWith(1, PLAN.id, NAMED.id);
    expect(getVersionDetail).toHaveBeenNthCalledWith(2, PLAN.id, AUTO.id);

    await act(async () => { oldDetail[settle](); });
    expect(screen.getByTestId('archives-panel')).toBeTruthy();
    expect(screen.queryByTestId('plan-overlay')).toBeNull();
    expect(screen.queryByTestId('archives-error')).toBeNull();

    await act(async () => { newDetail.resolve(); });
    await waitFor(() => expect(screen.getByTestId('archive-preview-title').textContent).toBe('应用草稿前'));
    expect(screen.queryByTestId('archives-panel')).toBeNull();
  });

  it('narrow archive preview hides the inline map on first commit and mounts the map toggle in trip-actions', async () => {
    const restoreViewport = setMobileViewport();
    try {
      const { services } = makeServices();
      renderPage(services, `/plans/${PLAN.id}/archives/arc_named`);
      await waitFor(() =>
        expect(
          document.querySelector('[data-testid="archive-preview-page"] .trip-render-host'),
        ).toBeTruthy(),
      );
      const host = document.querySelector<HTMLElement>(
        '[data-testid="archive-preview-page"] .trip-render-host',
      )!;
      const map = host.querySelector<HTMLElement>('#map');
      expect(map).not.toBeNull();
      expect(map!.style.display).toBe('none');
      expect(map!.querySelector('.ta-mapview')).toBeNull();
      const toggle = await screen.findByTestId('archive-preview-map-toggle');
      expect(toggle.closest('#trip-actions')).not.toBeNull();
    } finally {
      restoreViewport();
    }
  });
});
