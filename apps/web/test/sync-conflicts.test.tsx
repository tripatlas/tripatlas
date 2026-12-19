/**
 * 同步冲突页与已绑定计划冲突入口。
 * ---------------------------------------------------------------
 * - 冲突页展示候选并调用命令层解决，解决后重新拉取；
 * - 冲突入口只对已绑定计划显示，支持手动、前台聚焦与变更事件刷新；
 * - 计划资料页接入入口，未绑定计划不发起冲突查询、保持原协作路径。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { SyncChangeEvent } from '@tripatlas/core';

import {
  OnlineServicesProvider,
  PlanProfilePage,
  SyncConflictEntry,
  SyncConflictsPage,
  type OnlinePlanDetail,
  type OnlineServices,
  type OnlineSyncConflict,
} from '@tripatlas/ui/online';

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
      <OnlineServicesProvider services={services}>
        <MemoryRouter initialEntries={[`/plans/${PLAN_ID}/conflicts`]}>
          <Routes>
            <Route path="/plans/:planId/conflicts" element={<SyncConflictsPage />} />
          </Routes>
        </MemoryRouter>
      </OnlineServicesProvider>,
    );
  }

  it('展示全部候选，保留候选时调用命令层并刷新列表', async () => {
    const { services, listSyncConflicts, resolveSyncConflict, getPlan } = makeServices();
    listSyncConflicts.mockResolvedValueOnce([CONFLICT]).mockResolvedValueOnce([]);

    renderPage(services);

    await screen.findByTestId('sync-conflict-conf-1');
    expect(getPlan).toHaveBeenCalledWith(PLAN_ID);
    expect(screen.getByText('计划标题存在并发修改')).toBeTruthy();
    expect(screen.getByText('计划标题：新标题')).toBeTruthy();
    expect(screen.getByText('计划标题：旧标题')).toBeTruthy();
    expect(screen.getByTestId('sync-conflict-candidate-op_a').textContent).toContain('保留此候选');
    expect(screen.getByTestId('sync-conflict-candidate-op_b')).toBeTruthy();

    fireEvent.click(screen.getByTestId('sync-conflict-candidate-op_b'));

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

  it('解决冲突失败时保留服务端错误码对应文案', async () => {
    const { services, listSyncConflicts, resolveSyncConflict } = makeServices();
    listSyncConflicts.mockResolvedValue([CONFLICT]);
    resolveSyncConflict.mockRejectedValue(
      Object.assign(new Error('raw'), { code: 'BASELINE_REQUIRED' }),
    );

    renderPage(services);
    await screen.findByTestId('sync-conflict-conf-1');
    fireEvent.click(screen.getByTestId('sync-conflict-candidate-op_a'));

    const alert = await screen.findByText('缺少修改基线：已同步计划必须携带基线令牌才能修改，你的修改尚未提交。');
    expect(alert).toBeTruthy();
    expect(screen.getByTestId('sync-conflict-conf-1')).toBeTruthy();
  });

  it('候选不足两个时禁用保留按钮并展示共享不可解决提示', async () => {
    const { services, listSyncConflicts, resolveSyncConflict } = makeServices();
    listSyncConflicts.mockResolvedValue([{ ...CONFLICT, conflictId: 'conf-single', candidates: [CONFLICT.candidates[0]!] }]);

    renderPage(services);
    await screen.findByTestId('sync-conflict-conf-single');
    const button = screen.getByTestId('sync-conflict-candidate-op_a') as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.getByTestId('sync-conflict-unresolvable').textContent).toContain('不足两个');
    fireEvent.click(button);
    expect(resolveSyncConflict).not.toHaveBeenCalled();
  });
});

describe('已同步计划冲突入口', () => {
  it('显示未解决冲突数量并可刷新、跳转冲突页', async () => {
    const { services, listSyncConflicts } = makeServices();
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
      <OnlineServicesProvider services={services}>
        <MemoryRouter>
          <SyncConflictEntry planId={PLAN_ID} syncBound />
        </MemoryRouter>
      </OnlineServicesProvider>,
    );

    const link = await screen.findByTestId('sync-conflict-link');
    expect(link.textContent).toContain('同步冲突 (1)');
    expect(link.getAttribute('href')).toBe(`/plans/${PLAN_ID}/conflicts`);

    fireEvent.click(screen.getByTestId('sync-conflict-refresh'));
    await waitFor(() => expect(screen.getByTestId('sync-conflict-link').textContent).toContain('(2)'));
    expect(listSyncConflicts).toHaveBeenCalledTimes(2);
  });

  it('窗口重新聚焦时刷新冲突数量', async () => {
    const { services, listSyncConflicts } = makeServices();
    listSyncConflicts.mockResolvedValueOnce([CONFLICT]).mockResolvedValueOnce([]);

    render(
      <OnlineServicesProvider services={services}>
        <MemoryRouter>
          <SyncConflictEntry planId={PLAN_ID} syncBound />
        </MemoryRouter>
      </OnlineServicesProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('sync-conflict-link').textContent).toContain('(1)'));
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(screen.getByTestId('sync-conflict-link').textContent).not.toContain('(1)'));
    expect(listSyncConflicts).toHaveBeenCalledTimes(2);
  });

  it('未绑定计划不渲染入口，也不请求冲突接口', async () => {
    const { services, listSyncConflicts } = makeServices(false);
    render(
      <OnlineServicesProvider services={services}>
        <MemoryRouter>
          <SyncConflictEntry planId={PLAN_ID} syncBound={false} />
        </MemoryRouter>
      </OnlineServicesProvider>,
    );

    expect(screen.queryByTestId('sync-conflict-entry')).toBeNull();
    expect(listSyncConflicts).not.toHaveBeenCalled();
  });

  it('计划资料页对已绑定计划显示冲突入口', async () => {
    const { services, listSyncConflicts } = makeServices(true);
    listSyncConflicts.mockResolvedValue([CONFLICT]);

    render(
      <OnlineServicesProvider services={services}>
        <MemoryRouter initialEntries={[`/plans/${PLAN_ID}/profile`]}>
          <Routes>
            <Route path="/plans/:planId/profile" element={<PlanProfilePage />} />
          </Routes>
        </MemoryRouter>
      </OnlineServicesProvider>,
    );

    const link = await screen.findByTestId('sync-conflict-link');
    expect(link.getAttribute('href')).toBe(`/plans/${PLAN_ID}/conflicts`);
    expect(link.textContent).toContain('(1)');
  });

  it('计划资料页对未同步计划保持原有页面，不请求冲突或同步基线', async () => {
    const { services, listSyncConflicts, getPlan } = makeServices(false);

    render(
      <OnlineServicesProvider services={services}>
        <MemoryRouter initialEntries={[`/plans/${PLAN_ID}/profile`]}>
          <Routes>
            <Route path="/plans/:planId/profile" element={<PlanProfilePage />} />
          </Routes>
        </MemoryRouter>
      </OnlineServicesProvider>,
    );

    await waitFor(() => expect(getPlan).toHaveBeenCalledWith(PLAN_ID));
    expect(await screen.findByTestId('profile-title')).toBeTruthy();
    expect(screen.queryByTestId('sync-conflict-entry')).toBeNull();
    expect(listSyncConflicts).not.toHaveBeenCalled();
  });
});
