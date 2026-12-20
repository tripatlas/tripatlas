import { TestAppProviders } from './support/webHarness';
/**
 * 导入页（检查站）测试。
 * ---------------------------------------------------------------
 * 覆盖：
 * 1. 粘贴 / 拖入后自动识别（不需要点「看看能不能用」）；
 * 2. 三个旧按钮（看看能不能用 / 下载原文 / 不用）已移除；
 * 3. 问题逐条选择并实时重算：处理完 →「确认导入」直通；保留问题 →「保存草稿」转确认页；
 * 4. 建草稿幂等：建成功但采纳失败时，重试只重试采纳，不重复建草稿；
 * 5. 来源通道按实际识别格式标注；界面不出现错误码与内部术语。
 */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';

import { resolveBackTarget } from '../../../packages/ui/src/online/lib/navigation';
import { ImportPage } from '@tripatlas/ui/online';
import { draftsApi } from '../src/services/http/drafts';
import { adoptDraft, getActiveItinerary, getPlan, listVersions } from '../src/services/http/onlineApi';
import { buildReferenceTrip } from './support/data/referenceTrip';
import { exportContractPackage } from '@tripatlas/core/export';
import type { TripData } from '@tripatlas/core/types';

vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

/** 权限打桩：当前用户视为拥有者（隔离「是否登录/拥有者」维度）。 */
vi.mock('../../../packages/ui/src/online/hooks/usePermissions', () => ({
  usePermissions: () => ({
    role: 'owner',
    isMember: true,
    isOwner: true,
    isAdmin: false,
    isParticipant: false,
    isSuperAdmin: false,
    capabilities: [],
    can: () => true,
    canEditExpense: () => true,
    canDeleteExpense: () => true,
    members: [],
    loading: false,
    error: null,
    refresh: async () => undefined,
  }),
}));

vi.mock('../src/services/http/onlineApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/http/onlineApi')>();
  return {
    ...actual,
    getPlan: vi.fn(async () => ({
      id: 'plan_m4b',
      title: '样例计划',
      origin: '昆明',
      destinations: ['大理'],
      travelers: 2,
      date_from: '2031-05-01',
      date_to: '2031-05-03',
      preferences: [],
      accommodation_standard: '',
      member_roles: [],
      notes: '',
      owner_user_id: 'u1',
      created_at: '2031-01-01T00:00:00.000Z',
      updated_at: '2031-01-01T00:00:00.000Z',
    })),
    listVersions: vi.fn(async () => []),
    getActiveItinerary: vi.fn(async () => null),
    adoptDraft: vi.fn(async () => ({
      draft: { id: 'draft_1', status: 'adopted' },
      version: { id: 'iv_1', version_no: 4 },
    })),
  };
});

vi.mock('../src/services/http/drafts', () => ({
  draftsApi: {
    create: vi.fn(async () => ({ id: 'draft_1', base_version_id: 'iv_base', base_version_no: 3, status: 'pending' })),
    adopt: vi.fn(async () => ({ draft: { id: 'draft_1' }, version: { id: 'iv_1', version_no: 4 } })),
    get: vi.fn(),
    list: vi.fn(async () => []),
    reject: vi.fn(),
    discard: vi.fn(),
  },
}));

/** 一份干净的小行程。 */
function cleanTrip(): TripData {
  return {
    contract_version: '2.0',
    renderer_version: '1.5',
    title: '大理三日',
    meta: {
      travelers: 2,
      origin: '昆明',
      destinations: ['大理'],
      date_from: '',
      date_to: '',
      days: 1,
      nights: 0,
    },
    overview: { kpis: [], route: [], decisions: [] },
    stays: [],
    reminders: [],
    days: [
      {
        day_no: 1,
        title: '抵达大理',
        place_keys: [],
        slots: { morning: '集合', afternoon: '古城', evening: '夜游' },
      },
    ],
    places: [],
    place_infos: {},
    ratings: {},
    meals: {},
    segments: [],
    transit_details: {},
    budget_items: [],
  };
}

/** 一条孤儿口碑（默认修复 = 补地点）。 */
function tripWithOrphanRating(): TripData {
  const trip = cleanTrip();
  trip.ratings = {
    wuming: { place_key: 'wuming', name: '无名渡口', score: '4.2', verdict: '值得去' },
  };
  return trip;
}

function DraftRouteProbe(): JSX.Element {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <div data-testid="draft-route" data-state={JSON.stringify(location.state)}>
      评审页落点
      <button
        type="button"
        data-testid="draft-route-back"
        onClick={() => {
          const target = resolveBackTarget(location, '/plans/plan_m4b/drafts');
          navigate(target.to, { state: target.state });
        }}
      >
        返回导入
      </button>
    </div>
  );
}

/** 渲染导入页（带一个假的行程页 / 确认页 / 草稿列表作为跳转落点）。 */
function renderPage(
  initialEntry: string | { pathname: string; state?: Record<string, unknown> } = '/plans/plan_m4b/import',
): void {
  render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <TestAppProviders>
        <Routes>
          <Route path="/plans/:planId/import" element={<ImportPage />} />
          <Route path="/plans/:planId/itinerary" element={<div>行程页落点</div>} />
          <Route path="/plans/:planId/drafts" element={<div>草稿列表落点</div>} />
          <Route path="/plans/:planId/drafts/:draftId" element={<DraftRouteProbe />} />
        </Routes>
      </TestAppProviders>
    </MemoryRouter>,
  );
}

/** 粘贴内容并等待识别完成（指定期望档位）。 */
async function pasteAndWait(value: string, tier: '能采纳' | '要确认' | '认不出'): Promise<void> {
  const textarea = await screen.findByTestId('import-textarea');
  fireEvent.change(textarea, { target: { value } });
  await waitFor(() => expect(screen.getByTestId('inbox-tier').textContent).toBe(tier));
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  vi.mocked(listVersions).mockResolvedValue([]);
  vi.mocked(getActiveItinerary).mockResolvedValue(null);
  vi.mocked(draftsApi.discard).mockResolvedValue({} as never);
  vi.mocked(draftsApi.create).mockResolvedValue({ id: 'draft_1', base_version_id: null, base_version_no: 0, status: 'pending' } as never);
  vi.mocked(draftsApi.adopt).mockResolvedValue({
    draft: { id: 'draft_1' },
    version: { id: 'iv_1', version_no: 1 },
  } as never);
  vi.mocked(adoptDraft).mockResolvedValue({
    draft: { id: 'draft_1', status: 'adopted' },
    version: { id: 'iv_1', version_no: 4 },
  } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('导入页 · 自动识别与旧按钮移除', () => {
  it('干净的行程文件自动识别为能采纳；点「确认导入」建草稿、采纳并跳转行程页', async () => {
    renderPage();
    await pasteAndWait(JSON.stringify({ trip: cleanTrip() }), '能采纳');

    // 旧按钮全部移除
    expect(screen.queryByTestId('import-parse')).toBeNull();
    expect(screen.queryByTestId('inbox-download')).toBeNull();
    expect(screen.queryByTestId('inbox-discard')).toBeNull();
    expect(screen.queryByTestId('inbox-review')).toBeNull();
    expect(screen.queryByText('下载原文')).toBeNull();

    fireEvent.click(screen.getByTestId('inbox-adopt'));
    await waitFor(() => expect(draftsApi.create).toHaveBeenCalledTimes(1));

    const createArg = vi.mocked(draftsApi.create).mock.calls[0]?.[1];
    expect(createArg?.payload).toMatchObject({ title: '样例计划', days: expect.any(Array) });
    expect(createArg?.payload).not.toHaveProperty('trip');
    expect(createArg?.source_channel).toBe('inbox_json');
    expect(createArg?.client_mutation_id).toBeTruthy();
    expect(adoptDraft).toHaveBeenCalledWith('draft_1');
    await waitFor(() => expect(screen.getByText('行程页落点')).toBeTruthy());
    expect(getPlan).toHaveBeenCalledWith('plan_m4b');
  });

  it('散文 → 认不出，不提供下载 / 导入按钮，也不出现内部术语', async () => {
    renderPage();
    await pasteAndWait('今天天气不错，我们去吃了碗米线，回来路上买了点水果。', '认不出');
    expect(screen.queryByTestId('inbox-adopt')).toBeNull();
    expect(screen.queryByTestId('inbox-save-draft')).toBeNull();
    expect(screen.queryByTestId('inbox-download')).toBeNull();
    expect(screen.getByTestId('inbox-notes').textContent ?? '').not.toContain('下载');
  });

  it('自然语言日程 → 要确认：只能保存为不可采纳草稿，不提供采纳并进入确认页', async () => {
    renderPage();
    await pasteAndWait('D1 上午 昆明出发，下午到大理', '要确认');
    expect(screen.getByTestId('inbox-notes').textContent).toContain('地点');
    expect(screen.queryByTestId('inbox-adopt')).toBeNull();
    expect(screen.getByTestId('inbox-save-draft').textContent).toContain('不可采纳');

    fireEvent.click(screen.getByTestId('inbox-save-draft'));
    await waitFor(() => expect(draftsApi.create).toHaveBeenCalledTimes(1));
    const createArg = vi.mocked(draftsApi.create).mock.calls[0]?.[1];
    expect(createArg?.source_channel).toBe('inbox_text');
    expect(createArg?.issues?.some((issue) => issue.code === 'SCHEDULE_PARTIAL')).toBe(true);
    expect(createArg?.issues?.some((issue) => issue.code === 'IMPORT_DRAFT_NOT_ADOPTABLE')).toBe(true);
    expect(adoptDraft).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByText('评审页落点')).toBeTruthy());
  });

  it('拖入文件后立刻出现「识别中」；来源按实际内容而不是文件名（.html 里是 JSON → inbox_json）', async () => {
    renderPage();
    const drop = await screen.findByTestId('inbox-drop');
    const raw = JSON.stringify({ trip: cleanTrip() });
    const file = new File([raw], 'trip.html', { type: 'text/html' });
    Object.assign(file, { text: async () => raw });

    fireEvent.dragOver(drop);
    fireEvent.drop(drop, { dataTransfer: { files: [file] } });
    expect(screen.getByTestId('inbox-recognizing')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('inbox-tier').textContent).toBe('能采纳'));
    expect(screen.getByTestId('import-file-name').textContent).toContain('trip.html');

    fireEvent.click(screen.getByTestId('inbox-adopt'));
    await waitFor(() => expect(draftsApi.create).toHaveBeenCalledTimes(1));
    expect(vi.mocked(draftsApi.create).mock.calls[0]?.[1]?.source_channel).toBe('inbox_json');
  });

  it('清空后过期识别结果不会重新冒出来', async () => {
    renderPage();
    const textarea = await screen.findByTestId('import-textarea');
    fireEvent.change(textarea, { target: { value: JSON.stringify({ trip: cleanTrip() }) } });
    fireEvent.click(screen.getByTestId('import-clear'));
    await new Promise((resolve) => setTimeout(resolve, 260));
    expect(screen.queryByTestId('import-result')).toBeNull();
    expect((textarea as HTMLTextAreaElement).value).toBe('');
  });
});

describe('导入页 · 逐条选择与草稿', () => {
  it('参考样例（2 条孤儿口碑）：默认推荐修复 → 能采纳，2 条标为已处理，界面不出现错误码', async () => {
    renderPage();
    await pasteAndWait(JSON.stringify({ trip: buildReferenceTrip() }), '能采纳');

    const items = screen.getAllByTestId('precheck-item');
    expect(items).toHaveLength(2);
    expect(items.every((item) => item.getAttribute('data-resolved') === 'true')).toBe(true);
    expect(screen.getByTestId('precheck-count').textContent).toContain('已全部处理');
    expect(screen.getByTestId('precheck-silent-note').textContent).toContain('4');
    expect(screen.getByTestId('inbox-adopt')).toBeTruthy();

    const panelText = screen.getByTestId('import-precheck-panel').textContent ?? '';
    expect(panelText).toContain('无名渡口');
    expect(panelText).toContain('老槐树');
    expect(panelText).not.toContain('XREF_ORPHAN_RATING');
    expect(panelText).not.toContain('CONTENT_TRANSIT_MISSING');

    // 直接确认导入：payload 中已补上两个占位地点，草稿不再带阻塞问题
    fireEvent.click(screen.getByTestId('inbox-adopt'));
    await waitFor(() => expect(draftsApi.create).toHaveBeenCalledTimes(1));
    const createArg = vi.mocked(draftsApi.create).mock.calls[0]?.[1];
    expect((createArg?.payload.places ?? []).map((place) => place.key)).toEqual(
      expect.arrayContaining(['wuming', 'laohuai']),
    );
    expect(createArg?.source_channel).toBe('inbox_json');
    expect(createArg?.issues?.some((issue) => issue.code === 'XREF_ORPHAN_RATING')).toBe(false);
    expect(adoptDraft).toHaveBeenCalledWith('draft_1');
  });

  it('改选「原样保留」→ 仍是可导入状态，但明确标为已保留；确认时带上保留标记', async () => {
    renderPage();
    await pasteAndWait(JSON.stringify({ trip: tripWithOrphanRating() }), '能采纳');
    expect(screen.getByTestId('inbox-adopt')).toBeTruthy();

    const keep = screen.getByTestId('precheck-action-keep_as_is') as HTMLInputElement;
    fireEvent.click(keep);
    await waitFor(() => expect(screen.getByTestId('precheck-status').textContent).toBe('已保留'));
    expect(screen.getByTestId('inbox-tier').textContent).toBe('能采纳');
    expect(screen.getByTestId('precheck-count').textContent).toContain('已全部处理');
    expect(screen.getByTestId('precheck-kept-note').textContent).toContain('1');
    expect(screen.getByTestId('precheck-item').getAttribute('data-kept')).toBe('true');
    expect(screen.getByTestId('inbox-adopt').textContent).toContain('保留 1 项');

    fireEvent.click(screen.getByTestId('inbox-adopt'));
    await waitFor(() => expect(draftsApi.create).toHaveBeenCalledTimes(1));
    const createArg = vi.mocked(draftsApi.create).mock.calls[0]?.[1];
    expect(createArg?.payload.ratings?.['wuming']).toBeTruthy();
    const orphanIssue = createArg?.issues?.find((issue) => issue.code === 'XREF_ORPHAN_RATING');
    expect(orphanIssue?.kept).toBe(true);
    expect(adoptDraft).toHaveBeenCalledWith('draft_1');
  });

  it('首次导入可点「先存草稿」：只建草稿不采纳，进入确认页', async () => {
    renderPage();
    await pasteAndWait(JSON.stringify({ trip: cleanTrip() }), '能采纳');
    expect(screen.getByTestId('inbox-adopt')).toBeTruthy();
    fireEvent.click(screen.getByTestId('inbox-save-draft'));
    await waitFor(() => expect(draftsApi.create).toHaveBeenCalledTimes(1));
    expect(adoptDraft).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByText('评审页落点')).toBeTruthy());
  });

  it('计划已有正式行程时：不直接采纳，生成草稿并进入确认页', async () => {
    vi.mocked(listVersions).mockResolvedValue([
      { id: 'iv_old', plan_id: 'plan_m4b', version_no: 2, summary: '', created_at: '2031-01-02T00:00:00.000Z' } as never,
    ]);
    renderPage();
    await pasteAndWait(JSON.stringify({ trip: cleanTrip() }), '能采纳');
    expect(screen.getByTestId('import-existing-version-note').textContent).toContain('看完改动');
    expect(screen.queryByTestId('inbox-adopt')).toBeNull();
    expect(screen.queryByTestId('inbox-save-draft')).toBeNull();

    fireEvent.click(screen.getByTestId('inbox-review-draft'));
    await waitFor(() => expect(draftsApi.create).toHaveBeenCalledTimes(1));
    expect(adoptDraft).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByText('评审页落点')).toBeTruthy());
  });

  it('导入内容与当前行程完全一致：提示不需要导入，不生成草稿也不提供升级按钮', async () => {
    vi.mocked(listVersions).mockResolvedValue([
      { id: 'iv_cur', plan_id: 'plan_m4b', version_no: 2, summary: '', created_at: '2031-01-02T00:00:00.000Z' } as never,
    ]);
    const active = cleanTrip();
    active.title = '样例计划';
    active.meta = { ...active.meta, origin: '昆明', destinations: ['大理'], travelers: 2 };
    vi.mocked(getActiveItinerary).mockResolvedValue({ id: 'iv_cur', version_no: 2, data: active } as never);
    renderPage();
    await pasteAndWait(JSON.stringify({ trip: cleanTrip() }), '能采纳');
    await waitFor(() => expect(screen.getByTestId('import-no-changes')).toBeTruthy());
    expect(screen.getByTestId('import-no-changes').textContent).toContain('不会生成新版本');
    expect(screen.queryByTestId('inbox-review-draft')).toBeNull();
    expect(screen.queryByTestId('inbox-adopt')).toBeNull();
    expect(screen.queryByTestId('inbox-save-draft')).toBeNull();
    const back = screen.getByTestId('inbox-back-itinerary');
    expect(back.textContent?.trim()).toBe('返回');
    fireEvent.click(back);
    await waitFor(() => expect(screen.getByText('行程页落点')).toBeTruthy());
    expect(draftsApi.create).not.toHaveBeenCalled();
  });

  it('返回按进入来源退回：从草稿 Tab 进入回草稿列表，直接打开则回行程页', async () => {
    renderPage({
      pathname: '/plans/plan_m4b/import',
      state: { origin: ['/plans/plan_m4b/drafts'] },
    });
    fireEvent.click(await screen.findByTestId('import-back'));
    await waitFor(() => expect(screen.getByText('草稿列表落点')).toBeTruthy());
  });

  it('直接打开导入页时点「返回」回到行程页', async () => {
    renderPage();
    fireEvent.click(await screen.findByTestId('import-back'));
    await waitFor(() => expect(screen.getByText('行程页落点')).toBeTruthy());
  });

  it('进入评审页时带上来源栈，供评审页逐层返回', async () => {
    vi.mocked(listVersions).mockResolvedValue([
      { id: 'iv_old', plan_id: 'plan_m4b', version_no: 2, summary: '', created_at: '2031-01-02T00:00:00.000Z' } as never,
    ]);
    renderPage({
      pathname: '/plans/plan_m4b/import',
      state: { origin: ['/plans/plan_m4b/drafts'] },
    });
    await pasteAndWait(JSON.stringify({ trip: cleanTrip() }), '能采纳');
    fireEvent.click(screen.getByTestId('inbox-review-draft'));
    const route = await screen.findByTestId('draft-route');
    expect(String(route.getAttribute('data-state'))).toContain('/plans/plan_m4b/drafts');
  });

  it('从确认页返回导入页时恢复粘贴内容与识别结果，并可继续退回更上一层来源', async () => {
    vi.mocked(listVersions).mockResolvedValue([
      { id: 'iv_old', plan_id: 'plan_m4b', version_no: 2, summary: '', created_at: '2031-01-02T00:00:00.000Z' } as never,
    ]);
    renderPage({
      pathname: '/plans/plan_m4b/import',
      state: { origin: ['/plans/plan_m4b/drafts'] },
    });
    const raw = JSON.stringify({ trip: cleanTrip() });
    await pasteAndWait(raw, '能采纳');
    fireEvent.click(screen.getByTestId('inbox-review-draft'));
    expect(await screen.findByTestId('draft-route')).toBeTruthy();

    fireEvent.click(screen.getByTestId('draft-route-back'));
    await waitFor(() =>
      expect((screen.getByTestId('import-textarea') as HTMLTextAreaElement).value).toBe(raw),
    );
    await waitFor(() => expect(screen.getByTestId('inbox-tier').textContent).toBe('能采纳'));

    // 恢复后来源栈仍保留（草稿 Tab），再返回不会丢失上层来源
    fireEvent.click(screen.getByTestId('import-back'));
    await waitFor(() => expect(screen.getByText('草稿列表落点')).toBeTruthy());
  });

  it('空行程（days: []）：只能保存不可采纳草稿，不提供确认导入', async () => {
    renderPage();
    const emptyTrip = { ...cleanTrip(), days: [] };
    await pasteAndWait(JSON.stringify({ trip: emptyTrip }), '要确认');
    expect(screen.queryByTestId('inbox-adopt')).toBeNull();
    expect(screen.getByTestId('inbox-save-draft').textContent).toContain('不可采纳');
    fireEvent.click(screen.getByTestId('inbox-save-draft'));
    await waitFor(() => expect(draftsApi.create).toHaveBeenCalledTimes(1));
    const createArg = vi.mocked(draftsApi.create).mock.calls[0]?.[1];
    expect(createArg?.issues?.some((issue) => issue.code === 'IMPORT_DRAFT_NOT_ADOPTABLE')).toBe(true);
    expect(adoptDraft).not.toHaveBeenCalled();
  });

  it('改选「删掉这条口碑」→ 恢复能采纳，导入的行程里不再有这条口碑', async () => {
    renderPage();
    await pasteAndWait(JSON.stringify({ trip: tripWithOrphanRating() }), '能采纳');
    fireEvent.click(screen.getByTestId('precheck-action-drop_orphan_rating'));
    await waitFor(() =>
      expect((screen.getByTestId('precheck-action-drop_orphan_rating') as HTMLInputElement).checked).toBe(true),
    );
    expect(screen.getByTestId('inbox-tier').textContent).toBe('能采纳');

    fireEvent.click(screen.getByTestId('inbox-adopt'));
    await waitFor(() => expect(draftsApi.create).toHaveBeenCalledTimes(1));
    const createArg = vi.mocked(draftsApi.create).mock.calls[0]?.[1];
    expect(createArg?.payload.ratings?.['wuming']).toBeUndefined();
    expect(createArg?.issues?.some((issue) => issue.code === 'XREF_ORPHAN_RATING')).toBe(false);
  });

  it('计划日期与导入天数不一致：合并提示可见，最终草稿使用合并后的计划资料', async () => {
    vi.mocked(getPlan).mockResolvedValueOnce({
      id: 'plan_m4b',
      title: '样例计划',
      origin: '昆明',
      destinations: ['大理'],
      travelers: 2,
      date_from: '2031-05-01',
      date_to: '2031-05-03',
      preferences: [],
      accommodation_standard: '',
      member_roles: [],
      notes: '',
      owner_user_id: 'u1',
      created_at: '2031-01-01T00:00:00.000Z',
      updated_at: '2031-01-01T00:00:00.000Z',
    } as never);
    renderPage();
    await pasteAndWait(JSON.stringify({ trip: cleanTrip() }), '能采纳');
    expect(screen.getByTestId('import-merge-warnings').textContent).toContain('不一致');
    fireEvent.click(screen.getByTestId('inbox-adopt'));
    await waitFor(() => expect(draftsApi.create).toHaveBeenCalledTimes(1));
    const createArg = vi.mocked(draftsApi.create).mock.calls[0]?.[1];
    expect(createArg?.payload.title).toBe('样例计划');
    expect(createArg?.payload.meta.origin).toBe('昆明');
    expect(createArg?.payload.meta.destinations).toEqual(['大理']);
    expect(createArg?.payload.meta.travelers).toBe(2);
  });

  it('硬性阻断项（文件校验异常）：标为需改原文，不提供采纳或保存草稿绕过', async () => {
    const html = exportContractPackage(cleanTrip());
    const tampered = html.replace(/fingerprint=sha256:([0-9a-f]+)/, (_match, hash: string) => {
      const next = hash.endsWith('0') ? '1' : '0';
      return `fingerprint=sha256:${hash.slice(0, -1)}${next}`;
    });
    expect(tampered).not.toBe(html);
    renderPage();
    await pasteAndWait(tampered, '要确认');
    expect(screen.getByTestId('precheck-status').textContent).toBe('需改原文');
    expect(screen.getByTestId('inbox-tier-hint').textContent).toContain('修改原文后重新导入');
    expect(screen.queryByTestId('inbox-adopt')).toBeNull();
    expect(screen.queryByTestId('inbox-save-draft')).toBeNull();
    expect(screen.queryByTestId('inbox-review-draft')).toBeNull();
  });

  it('建草稿成功但采纳失败：保留草稿，按钮变「重试采纳」，重试只采纳不重复建草稿', async () => {
    vi.mocked(adoptDraft).mockRejectedValueOnce(new Error('网络开小差了'));
    renderPage();
    await pasteAndWait(JSON.stringify({ trip: cleanTrip() }), '能采纳');

    fireEvent.click(screen.getByTestId('inbox-adopt'));
    await waitFor(() => expect(screen.getByTestId('import-error').textContent).toContain('网络开小差了'));
    expect(draftsApi.create).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('inbox-adopt').textContent).toContain('重试采纳');

    fireEvent.click(screen.getByTestId('inbox-adopt'));
    await waitFor(() => expect(adoptDraft).toHaveBeenCalledTimes(2));
    expect(adoptDraft).toHaveBeenLastCalledWith('draft_1');
    expect(draftsApi.create).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByText('行程页落点')).toBeTruthy());
  });
});

describe('导入页 · 文案门禁', () => {
  it('页面上不出现错误码与内部术语', async () => {
    renderPage();
    await pasteAndWait(JSON.stringify({ trip: buildReferenceTrip() }), '能采纳');

    const body = document.body.textContent ?? '';
    for (const word of [
      'P1',
      'P2',
      'P3',
      'L0',
      'L1',
      'L2',
      'L3',
      '降级通道',
      '契约包',
      '指纹',
      'JSON Patch',
      'XREF_ORPHAN_RATING',
      'CONTENT_TRANSIT_MISSING',
      'meta.travelers',
    ]) {
      expect(body).not.toContain(word);
    }
  });
});
