/**
 * 同步冲突页与已绑定计划冲突入口。
 * ---------------------------------------------------------------
 * - 冲突页展示候选并调用命令层解决，解决后重新拉取；
 * - 冲突入口只对已绑定且有未解决冲突的计划显示图标与数量，支持手动同步、前台聚焦与变更事件刷新；
 * - 冲突页返回按钮优先回到来源页面，直接打开时回到计划资料页；
 * - 计划资料页接入入口，未绑定计划不发起冲突查询、保持原协作路径。
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { SyncChangeEvent } from '@tripatlas/core';

import {
  OnlineAuthProvider,
  OnlineServicesProvider,
  PlanProfilePage,
  SessionProvider,
  SyncConflictEntry,
  SyncConflictsPage,
  createLocalAuthPort,
  type OnlinePlanDetail,
  type OnlineServices,
  type OnlineSyncConflict,
} from '@tripatlas/ui/online';

const OWNER_MEMBER = {
  id: 'm-owner',
  user_id: 'local-owner',
  plan_id: 'plan-1',
  display_name: '我',
  role: 'owner',
  contact: { type: 'none' },
  joined_at: '2026-01-01T00:00:00Z',
  status: 'active',
} as never;

function Providers({ services, children }: { services: OnlineServices; children: React.ReactNode }): JSX.Element {
  return (
    <OnlineAuthProvider auth={createLocalAuthPort()}>
      <SessionProvider>
        <OnlineServicesProvider services={services}>{children}</OnlineServicesProvider>
      </SessionProvider>
    </OnlineAuthProvider>
  );
}

const PLAN_ID = 'plan-1';
const CONFLICT: OnlineSyncConflict = {
  conflictId: 'conf-1',
  planId: PLAN_ID,
  register: 'plan/title',
  candidates: [
    { opId: 'op_a', origin: { replicaId: 'rep-a', replicaSeq: 2 }, value: '旧标题' },
    { opId: 'op_b', origin: { replicaId: 'rep-b', replicaSeq: 3 }, value: '新标题' },
  ],
};

function makePlanDetail(syncBound: boolean): OnlinePlanDetail {
  return {
    id: PLAN_ID,
    owner_user_id: 'local-owner',
    title: '同步计划',
    origin: '',
    destinations: [],
    travelers: 2,
    preferences: [],
    accommodation_standard: '',
    member_roles: [],
    notes: '',
    sync_bound: syncBound,
  };
}

function makeServices(syncBound = true): {
  services: OnlineServices;
  listSyncConflicts: ReturnType<typeof vi.fn>;
  resolveSyncConflict: ReturnType<typeof vi.fn>;
  getPlan: ReturnType<typeof vi.fn>;
} {
  const listSyncConflicts = vi.fn(async () => [] as OnlineSyncConflict[]);
  const resolveSyncConflict = vi.fn(async () => undefined);
  const getPlan = vi.fn(async () => makePlanDetail(syncBound));
  const services = {
    plans: {
      getPlan,
      listSyncConflicts,
      resolveSyncConflict,
    },
    members: {
      listMembers: vi.fn(async () => [OWNER_MEMBER]),
    },
  } as unknown as OnlineServices;
  return { services, listSyncConflicts, resolveSyncConflict, getPlan };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('同步冲突解决页', () => {
  function renderPage(services: OnlineServices): void {
    render(
      <Providers services={services}>
        <MemoryRouter initialEntries={[`/plans/${PLAN_ID}/conflicts`]}>
          <Routes>
            <Route path="/plans/:planId/conflicts" element={<SyncConflictsPage />} />
            <Route path="/plans/:planId/itinerary" element={<div data-testid="itinerary-fallback">行程页</div>} />
          </Routes>
        </MemoryRouter>
      </Providers>,
    );
  }

  it('返回按钮优先回到来源页面，直接打开时回到行程页', async () => {
    const { services, listSyncConflicts } = makeServices();
    listSyncConflicts.mockResolvedValue([]);
    const routes = (
      <Routes>
        <Route path="/plans/:planId/conflicts" element={<SyncConflictsPage />} />
        <Route path="/plans/:planId/itinerary" element={<div data-testid="itinerary-origin">来源行程页</div>} />
      </Routes>
    );

    render(
      <Providers services={services}>
        <MemoryRouter
          initialEntries={[
            `/plans/${PLAN_ID}/itinerary?from=home`,
            {
              pathname: `/plans/${PLAN_ID}/conflicts`,
              search: '',
              hash: '',
              state: { returnTo: `/plans/${PLAN_ID}/itinerary?from=home` },
            },
          ]}
        >
          {routes}
        </MemoryRouter>
      </Providers>,
    );
    const back = await screen.findByTestId('sync-conflicts-back');
    expect(back.getAttribute('aria-label')).toBe('返回');
    expect(back.textContent?.trim()).toBe('');
    fireEvent.click(back);
    expect(await screen.findByTestId('itinerary-origin')).toBeTruthy();
    cleanup();

    renderPage(services);
    fireEvent.click(await screen.findByTestId('sync-conflicts-back'));
    expect(await screen.findByTestId('itinerary-fallback')).toBeTruthy();
  });

  it('展示全部候选，保留候选时调用命令层并刷新列表', async () => {
    const { services, listSyncConflicts, resolveSyncConflict, getPlan } = makeServices();
    listSyncConflicts.mockResolvedValueOnce([CONFLICT]).mockResolvedValueOnce([]);

    renderPage(services);

    await screen.findByTestId('sync-conflict-conf-1');
    expect(getPlan).toHaveBeenCalledWith(PLAN_ID);
    expect(screen.getByRole('heading', { name: '计划标题有不同的修改' })).toBeTruthy();
    expect(screen.getByText('计划标题：新标题')).toBeTruthy();
    expect(screen.getByText('计划标题：旧标题')).toBeTruthy();
    expect(screen.getByRole('button', { name: '保留候选 1，计划标题' })).toBe(screen.getByTestId('sync-conflict-candidate-op_a'));
    const second = screen.getByRole('button', { name: '保留候选 2，计划标题' });
    expect(second).toBe(screen.getByTestId('sync-conflict-candidate-op_b'));

    fireEvent.click(second);

    await waitFor(() =>
      expect(resolveSyncConflict).toHaveBeenCalledWith(
        PLAN_ID,
        'conf-1',
        { candidateId: 'op_b' },
        expect.any(String),
      ),
    );
    await screen.findByTestId('sync-conflicts-empty');
    expect(listSyncConflicts.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByTestId('sync-conflict-conf-1')).toBeNull();
  });

  it('长标题可单独展开，设备名按需显示，技术信息和原始值折叠且查看不提交', async () => {
    const { services, listSyncConflicts, resolveSyncConflict } = makeServices();
    const title = '秋日环岛'.repeat(12) + '返程';
    listSyncConflicts.mockResolvedValue([{
      ...CONFLICT,
      candidates: [
        { ...CONFLICT.candidates[0], value: title, origin: { replicaId: 'rep-a', replicaSeq: 2, deviceLabel: '旅行平板' } },
        CONFLICT.candidates[1],
      ],
    }]);
    renderPage(services);
    await screen.findByText('旅行平板');
    const expand = screen.getByRole('button', { name: '展开全文，计划标题，候选 1', expanded: false });
    expect(screen.queryByText(`计划标题：${title}`)).toBeNull();
    fireEvent.click(expand);
    expect(screen.getByText(`计划标题：${title}`).id).toBe(expand.getAttribute('aria-controls'));
    fireEvent.click(screen.getByRole('button', { name: '收起，计划标题，候选 1', expanded: true }));
    expect(screen.queryByText(`计划标题：${title}`)).toBeNull();

    const toggle = screen.getByText('查看详情');
    const details = toggle.closest('details')!;
    expect(details.open).toBe(false);
    fireEvent.click(toggle);
    expect(details.open).toBe(true);
    for (const text of [/寄存器：plan\/title · 冲突 ID：conf-1/, /rep-a · 第 2 次操作/, /rep-b · 第 3 次操作/, `"${title}"`]) {
      expect(details.contains(screen.getByText(text))).toBe(true);
    }
    fireEvent.click(toggle);
    expect(details.open).toBe(false);
    expect(resolveSyncConflict).not.toHaveBeenCalled();
  });

  it('同字段多条冲突的操作可逐个区分，版本预览失败时仍能核对原始 ID', async () => {
    const { services, listSyncConflicts } = makeServices();
    const getVersionDetail = vi.fn().mockResolvedValueOnce({
      version_no: 7, created_at: '2026-02-01', note: '海边路线', trip: { days: [{ title: '灯塔' }] },
    }).mockRejectedValueOnce(new Error('missing'));
    Object.assign(services, { itinerary: { getVersionDetail } });
    listSyncConflicts.mockResolvedValue([
      { ...CONFLICT, register: 'plan/activeVersionId', candidates: CONFLICT.candidates.map((c) => ({ ...c, value: `ver-${c.opId}` })) },
      ...['a', 'b'].map((id) => ({ ...CONFLICT, conflictId: id, register: `expense/${id}/revision`,
        candidates: CONFLICT.candidates.map((c) => ({ ...c, opId: `${id}-${c.opId}`, value: { amountCnyCents: 500 } })),
      })),
    ]);
    renderPage(services);
    await screen.findByText(/版本 v7 · 创建于 2026-02-01 · 海边路线 · D1 灯塔/);
    await screen.findByText(/无法读取该版本详情/);
    for (const label of ['冲突 1 · 生效行程版本', '冲突 2 · 账单内容', '冲突 3 · 账单内容']) {
      for (const number of [1, 2]) {
        expect(screen.getByRole('button', { name: `保留候选 ${number}，${label}` })).toBeTruthy();
      }
    }
    const toggle = screen.getByLabelText('查看详情，冲突 1 · 生效行程版本');
    fireEvent.click(toggle);
    expect(screen.getByText('"ver-op_b"').closest('details')?.open).toBe(true);
  });

  it('列表加载失败使用共享错误文案，重试与窗口聚焦都会重新拉取', async () => {
    const { services, listSyncConflicts } = makeServices();
    const conflictError = Object.assign(new Error('raw'), { code: 'CONFLICT' });
    listSyncConflicts
      .mockRejectedValueOnce(conflictError)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([CONFLICT]);

    renderPage(services);

    const alert = await screen.findByTestId('sync-conflicts-error');
    expect(alert.textContent).toContain('其他端已经修改了同一项内容');

    fireEvent.click(screen.getByTestId('sync-conflicts-refresh'));
    await screen.findByTestId('sync-conflicts-empty');

    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await screen.findByTestId('sync-conflict-conf-1');
    expect(listSyncConflicts).toHaveBeenCalledTimes(3);
  });

  it('宿主同步端口报告冲突/数据变化时自动刷新当前冲突页', async () => {
    const { services, listSyncConflicts } = makeServices();
    let listener: ((event: SyncChangeEvent) => void) | null = null;
    const subscribe = vi.fn((next: (event: SyncChangeEvent) => void) => {
      listener = next;
      return () => {
        listener = null;
      };
    });
    (services as { sync?: unknown }).sync = { subscribe };
    listSyncConflicts.mockResolvedValueOnce([CONFLICT]).mockResolvedValueOnce([]);

    renderPage(services);
    await screen.findByTestId('sync-conflict-conf-1');
    expect(subscribe).toHaveBeenCalledTimes(1);

    act(() => {
      listener?.({ type: 'conflict', openCount: 0 });
    });
    await screen.findByTestId('sync-conflicts-empty');
    expect(listSyncConflicts).toHaveBeenCalledTimes(2);
  });

  it('解决失败时在触发操作旁显示共享错误，不影响其他冲突或候选', async () => {
    const { services, listSyncConflicts, resolveSyncConflict } = makeServices();
    const otherConflict = { ...CONFLICT, conflictId: 'conf-2' };
    listSyncConflicts.mockResolvedValue([CONFLICT, otherConflict]);
    resolveSyncConflict.mockRejectedValue(
      Object.assign(new Error('raw'), { code: 'BASELINE_REQUIRED' }),
    );

    renderPage(services);
    const first = within(await screen.findByTestId('sync-conflict-conf-1'));
    const second = within(screen.getByTestId('sync-conflict-conf-2'));
    const chosen = second.getByRole('button', { name: '保留候选 2，冲突 2 · 计划标题' });
    fireEvent.click(chosen);

    const alert = await second.findByRole('alert');
    expect(alert.textContent).toContain('缺少修改基线：已同步计划必须携带基线令牌才能修改，你的修改尚未提交。');
    expect(screen.getAllByRole('alert')).toEqual([alert]);
    expect(first.queryByRole('alert')).toBeNull();
    expect(chosen.getAttribute('aria-describedby')).toBe(alert.id);
    expect(second.getByRole('button', { name: '保留候选 1，冲突 2 · 计划标题' }).hasAttribute('aria-describedby')).toBe(false);
    expect(chosen.hasAttribute('disabled')).toBe(false);
    fireEvent.click(within(alert).getByRole('button'));
    expect(second.queryByRole('alert')).toBeNull();
    expect(chosen.hasAttribute('aria-describedby')).toBe(false);
  });

  it('网络恢复后可就地重选同一候选，成功才刷新冲突列表', async () => {
    const { services, listSyncConflicts, resolveSyncConflict } = makeServices();
    listSyncConflicts.mockResolvedValueOnce([CONFLICT]).mockResolvedValue([]);
    resolveSyncConflict.mockRejectedValueOnce(new Error('网络连接中断，请重试。'));
    renderPage(services);
    const chosen = await screen.findByTestId('sync-conflict-candidate-op_b');
    fireEvent.click(chosen);
    const alert = await screen.findByRole('alert');
    expect(chosen.getAttribute('aria-describedby')).toBe(alert.id);
    expect(listSyncConflicts).toHaveBeenCalledTimes(1);
    fireEvent.click(chosen);
    await screen.findByTestId('sync-conflicts-empty');
    expect(resolveSyncConflict).toHaveBeenCalledTimes(2);
    for (const call of resolveSyncConflict.mock.calls) {
      expect(call).toEqual([PLAN_ID, 'conf-1', { candidateId: 'op_b' }, expect.any(String)]);
    }
    expect(alert.isConnected).toBe(false);
    expect(screen.queryByText('网络连接中断，请重试。')).toBeNull();
  });

  it('候选不足两个时不显示保留按钮并展示共享不可解决提示', async () => {
    const { services, listSyncConflicts, resolveSyncConflict } = makeServices();
    listSyncConflicts.mockResolvedValue([{ ...CONFLICT, conflictId: 'conf-single', candidates: [CONFLICT.candidates[0]!] }]);

    renderPage(services);
    await screen.findByTestId('sync-conflict-conf-single');
    expect(screen.queryByTestId('sync-conflict-candidate-op_a')).toBeNull();
    expect(screen.getByTestId('sync-conflict-unresolvable').textContent).toContain('不足两个');
    expect(resolveSyncConflict).not.toHaveBeenCalled();
  });

  it('服务端下发 resolvable=false 时即使有多个候选也只显示只读原因，不提供保留按钮', async () => {
    const { services, listSyncConflicts, resolveSyncConflict } = makeServices();
    listSyncConflicts.mockResolvedValue([
      {
        ...CONFLICT,
        conflictId: 'conf-denied',
        resolvable: false,
        unresolvableReason: 'capability_denied',
        unresolvableReasonText: '当前角色无权处理此冲突，需对应权限的成员处理',
      },
    ]);

    renderPage(services);
    const card = await screen.findByTestId('sync-conflict-conf-denied');
    expect(card.textContent).toContain('旧标题');
    expect(card.textContent).toContain('新标题');
    expect(screen.queryByTestId('sync-conflict-candidate-op_a')).toBeNull();
    expect(screen.queryByTestId('sync-conflict-candidate-op_b')).toBeNull();
    expect(screen.getByTestId('sync-conflict-unresolvable').textContent).toBe(
      '当前角色无权处理此冲突，需对应权限的成员处理',
    );
    expect(resolveSyncConflict).not.toHaveBeenCalled();
  });

  it('participant 可解决自己的账单冲突，但他人付款的账单冲突只显示只读原因', async () => {
    const { services, listSyncConflicts, resolveSyncConflict } = makeServices();
    const ownExpenseConflict: OnlineSyncConflict = {
      ...CONFLICT,
      conflictId: 'conf-own-expense',
      register: 'expense/exp-own/revision',
      resolvable: true,
    };
    const otherExpenseConflict: OnlineSyncConflict = {
      ...CONFLICT,
      conflictId: 'conf-other-expense',
      register: 'expense/exp-other/revision',
      resolvable: false,
      unresolvableReason: 'expense_not_own',
      unresolvableReasonText: '这是其他成员付款的账单，需对应权限的成员处理',
    };
    listSyncConflicts.mockResolvedValueOnce([ownExpenseConflict]).mockResolvedValueOnce([
      otherExpenseConflict,
    ]);

    renderPage(services);
    await screen.findByTestId('sync-conflict-conf-own-expense');
    fireEvent.click(screen.getByTestId('sync-conflict-candidate-op_b'));
    await waitFor(() =>
      expect(resolveSyncConflict).toHaveBeenCalledWith(
        PLAN_ID,
        'conf-own-expense',
        { candidateId: 'op_b' },
        expect.any(String),
      ),
    );
    const otherCard = await screen.findByTestId('sync-conflict-conf-other-expense');
    expect(listSyncConflicts).toHaveBeenCalledTimes(2);
    expect(otherCard.querySelector('[data-testid^="sync-conflict-candidate-"]')).toBeNull();
    expect(screen.getByTestId('sync-conflict-unresolvable').textContent).toContain('其他成员付款');
  });
});

describe('已同步计划冲突入口', () => {
  it('显示未解决冲突图标与数量，手动同步后刷新并可跳转冲突页', async () => {
    const { services, listSyncConflicts } = makeServices();
    const syncNow = vi.fn(async () => undefined);
    (services as { sync?: unknown }).sync = {
      subscribe: vi.fn(() => () => undefined),
      syncNow,
    };
    listSyncConflicts
      .mockResolvedValueOnce([CONFLICT])
      .mockResolvedValueOnce([
        CONFLICT,
        {
          ...CONFLICT,
          conflictId: 'conf-2',
          register: 'expense/exp-1/revision',
        },
      ]);

    render(
      <Providers services={services}>
        <MemoryRouter>
          <SyncConflictEntry planId={PLAN_ID} syncBound />
        </MemoryRouter>
      </Providers>,
    );

    const link = await screen.findByTestId('sync-conflict-link');
    expect(link.getAttribute('aria-label')).toBe('同步冲突 1 个');
    expect(link.textContent?.trim()).toBe('冲突 1');
    expect(link.getAttribute('href')).toBe(`/plans/${PLAN_ID}/conflicts`);
    expect(screen.queryByTestId('sync-conflict-refresh')).toBeNull();

    fireEvent.click(screen.getByTestId('sync-conflict-sync'));
    await waitFor(() => expect(syncNow).toHaveBeenCalledWith({ reason: 'manual' }));
    await waitFor(() =>
      expect(screen.getByTestId('sync-conflict-link').getAttribute('aria-label')).toBe('同步冲突 2 个'),
    );
    expect(listSyncConflicts).toHaveBeenCalledTimes(2);
  });

  it('没有未解决冲突时不渲染入口', async () => {
    const { services, listSyncConflicts } = makeServices();
    listSyncConflicts.mockResolvedValue([]);

    render(
      <Providers services={services}>
        <MemoryRouter>
          <SyncConflictEntry planId={PLAN_ID} syncBound />
        </MemoryRouter>
      </Providers>,
    );

    await waitFor(() => expect(listSyncConflicts).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('sync-conflict-entry')).toBeNull();
  });

  it('窗口重新聚焦时刷新冲突数量，冲突清零后隐藏入口', async () => {
    const { services, listSyncConflicts } = makeServices();
    listSyncConflicts.mockResolvedValueOnce([CONFLICT]).mockResolvedValueOnce([]);

    render(
      <Providers services={services}>
        <MemoryRouter>
          <SyncConflictEntry planId={PLAN_ID} syncBound />
        </MemoryRouter>
      </Providers>,
    );

    const link = await screen.findByTestId('sync-conflict-link');
    expect(link.getAttribute('aria-label')).toBe('同步冲突 1 个');
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(screen.queryByTestId('sync-conflict-entry')).toBeNull());
    expect(listSyncConflicts).toHaveBeenCalledTimes(2);
  });

  it('未绑定计划不渲染入口，也不请求冲突接口', async () => {
    const { services, listSyncConflicts } = makeServices(false);
    render(
      <Providers services={services}>
        <MemoryRouter>
          <SyncConflictEntry planId={PLAN_ID} syncBound={false} />
        </MemoryRouter>
      </Providers>,
    );

    expect(screen.queryByTestId('sync-conflict-entry')).toBeNull();
    expect(listSyncConflicts).not.toHaveBeenCalled();
  });

  it('计划资料页对已绑定计划显示冲突入口', async () => {
    const { services, listSyncConflicts } = makeServices(true);
    listSyncConflicts.mockResolvedValue([CONFLICT]);

    render(
      <Providers services={services}>
        <MemoryRouter initialEntries={[`/plans/${PLAN_ID}/profile`]}>
          <Routes>
            <Route path="/plans/:planId/profile" element={<PlanProfilePage />} />
          </Routes>
        </MemoryRouter>
      </Providers>,
    );

    const link = await screen.findByTestId('sync-conflict-link');
    expect(link.getAttribute('href')).toBe(`/plans/${PLAN_ID}/conflicts`);
    expect(link.getAttribute('aria-label')).toBe('同步冲突 1 个');
    expect(link.textContent?.trim()).toBe('冲突 1');
  });

  it('从计划资料页进入冲突页后，返回按钮回到来源页面', async () => {
    const { services, listSyncConflicts } = makeServices(true);
    listSyncConflicts.mockResolvedValue([CONFLICT]);

    render(
      <Providers services={services}>
        <MemoryRouter initialEntries={[`/plans/${PLAN_ID}/profile`]}>
          <Routes>
            <Route path="/plans/:planId/profile" element={<PlanProfilePage />} />
            <Route path="/plans/:planId/conflicts" element={<SyncConflictsPage />} />
          </Routes>
        </MemoryRouter>
      </Providers>,
    );

    fireEvent.click(await screen.findByTestId('sync-conflict-link'));
    fireEvent.click(await screen.findByTestId('sync-conflicts-back'));
    expect(await screen.findByTestId('profile-title')).toBeTruthy();
  });

  it('计划资料页对未同步计划保持原有页面，不请求冲突或同步基线', async () => {
    const { services, listSyncConflicts, getPlan } = makeServices(false);

    render(
      <Providers services={services}>
        <MemoryRouter initialEntries={[`/plans/${PLAN_ID}/profile`]}>
          <Routes>
            <Route path="/plans/:planId/profile" element={<PlanProfilePage />} />
          </Routes>
        </MemoryRouter>
      </Providers>,
    );

    await waitFor(() => expect(getPlan).toHaveBeenCalledWith(PLAN_ID));
    expect(await screen.findByTestId('profile-title')).toBeTruthy();
    expect(screen.queryByTestId('sync-conflict-entry')).toBeNull();
    expect(listSyncConflicts).not.toHaveBeenCalled();
  });
});
