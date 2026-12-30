import { withTestServices } from './support/webHarness';
/**
 * 多端同步（问题 11）：外壳自动刷新 + 编辑缓冲保护本地未保存修改。
 * ---------------------------------------------------------------
 * 验收口径：
 * - 在线行程页回到前台（visibilitychange）/ 窗口聚焦（focus）时静默刷新生效版本，不切换加载态；
 * - 自动刷新有节流，短时间重复事件不会打爆接口；
 * - 自动刷新拉到新的生效版本时，本地仍有未暂存修改：保留工作副本与撤销栈，
 *   进入显式冲突态（不自动覆盖远端），等用户选择「保留我的修改」后才以最新生效行为基线保存。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import type {
  ItineraryEditing,
  ItineraryVersionDetail,
  TripShell,
} from '@tripatlas/ui/online';

vi.mock('../src/services/http/onlineApi', () => {
  let seq = 0;
  return {
    listExpenses: vi.fn(async () => []),
    listExpensesAll: vi.fn(async () => []),
    listDrafts: vi.fn(async () => []),
    computeShares: vi.fn(() => []),
    createExpense: vi.fn(async () => undefined),
    sharesToRecord: vi.fn(() => ({})),
    listVersions: vi.fn(async () => []),
    listMembers: vi.fn(async () => []),
    getItineraryBundle: vi.fn(async () => {
      throw new Error('本用例未准备 bundle');
    }),
    getVersionDetail: vi.fn(async () => {
      throw new Error('本用例未准备版本详情');
    }),
    saveItineraryVersion: vi.fn(
      async (input: {
        planId: string;
        trip?: unknown;
        source: string;
        note?: string;
        mode?: 'version' | 'snapshot';
        baseVersionId?: string | null;
        expectedActiveVersionId?: string | null;
      }) => {
        seq += 1;
        const { mockSaveResult } = await import('./support/editHarness');
        return mockSaveResult(input as Parameters<typeof mockSaveResult>[0], seq);
      },
    ),
    restoreItineraryVersion: vi.fn(async () => {
      throw new Error('本用例不涉及历史回退');
    }),
  };
});

const { useItineraryEditing, useLiveRecord, useTripShell } = await import('@tripatlas/ui/online');
const { opsForTextEdit } = await import('@tripatlas/core');
const {
  getItineraryBundle,
  listExpensesAll,
  saveItineraryVersion,
} = await import('../src/services/http/onlineApi');
const {
  buildEditTrip,
  buildEditTripV1,
  makePlan,
  makeVersion,
} = await import('./support/editHarness');

const bundleMock = vi.mocked(getItineraryBundle);
const saveMock = vi.mocked(saveItineraryVersion);
const makeBundle = (detail: ItineraryVersionDetail): never =>
  ({ versions: [detail], active: detail, activeDetail: detail }) as never;

function withoutDates(version: ItineraryVersionDetail): ItineraryVersionDetail {
  const undated = structuredClone(version);
  undated.data.meta.date_from = '';
  undated.data.meta.date_to = '';
  for (const day of undated.data.days) delete day.date;
  return undated;
}

function ShellProbe({ onUpdate }: { onUpdate: (shell: TripShell) => void }): JSX.Element {
  const shell = useTripShell('plan_edit');
  onUpdate(shell);
  return <div data-testid="shell-state">{shell.state.versionId ?? 'none'}</div>;
}
const WrappedShellProbe = withTestServices(ShellProbe);

function EditProbe({
  version,
  activeVersionId,
  onUpdate,
}: {
  version: ItineraryVersionDetail;
  activeVersionId: string;
  onUpdate: (editing: ItineraryEditing) => void;
}): JSX.Element {
  const editing = useItineraryEditing({
    planId: 'plan_edit',
    plan: makePlan(),
    version,
    activeVersionId,
    enabled: true,
  });
  onUpdate(editing);
  const local = JSON.stringify(editing.data ?? '').includes('本地修改');
  return (
    <div data-testid="edit-state">
      {editing.dirty ? 'dirty' : 'clean'}|{local ? 'local' : 'remote'}
    </div>
  );
}
const WrappedEditProbe = withTestServices(EditProbe);

function LiveProbe(): JSX.Element {
  const live = useLiveRecord({
    planId: 'plan_edit',
    trip: buildEditTrip(),
    userId: 'user-owner',
    canRecord: true,
    myMemberId: 'm1',
  });
  return <div data-testid="live-state">{live.expenses?.length ?? -1}</div>;
}
const WrappedLiveProbe = withTestServices(LiveProbe);

const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');

async function flushAsync(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  bundleMock.mockReset();
  saveMock.mockClear();
  if (originalVisibility) {
    Object.defineProperty(document, 'visibilityState', originalVisibility);
  } else {
    delete (document as { visibilityState?: unknown }).visibilityState;
  }
});

describe('多端同步', () => {
  it('补充或清除出发日期后，同一生效版本静默刷新时更新行程日期', async () => {
    const dated = makeVersion();
    const undated = withoutDates(dated);
    bundleMock.mockResolvedValueOnce(makeBundle(undated)).mockResolvedValueOnce(makeBundle(dated))
      .mockResolvedValueOnce(makeBundle(undated));
    let latest: TripShell | null = null;
    function Dates(): JSX.Element {
      const shell = useTripShell('plan_edit');
      latest = shell;
      const { version } = shell.state;
      const editing = useItineraryEditing({ planId: 'plan_edit', plan: makePlan(), version, enabled: true });
      return <span>{editing.data ? editing.data.days[0]?.date ?? '待定' : '加载中'}</span>;
    }
    const Probe = withTestServices(Dates);
    render(<Probe />);
    await screen.findByText('待定');
    await act(async () => latest!.reload(true));
    expect(screen.getByText('2031-05-01')).toBeTruthy();
    await act(async () => latest!.reload(true));
    expect(screen.getByText('待定')).toBeTruthy();
  });

  it('回到前台 / 重新可见时静默拉取新生效版本，且有短时间节流', async () => {
    const v1 = makeVersion(buildEditTripV1(), 1);
    const v2 = makeVersion(buildEditTripV1(), 2);
    const v3 = makeVersion(buildEditTripV1(), 3);
    bundleMock.mockResolvedValueOnce(makeBundle(v1)).mockResolvedValueOnce(makeBundle(v2)).mockResolvedValueOnce(makeBundle(v3));
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });

    let latest: TripShell | null = null;
    const utils = render(<WrappedShellProbe onUpdate={(shell) => (latest = shell)} />);
    await waitFor(() => expect(screen.getByTestId('shell-state').textContent).toBe('iv_1'));
    expect(bundleMock).toHaveBeenCalledTimes(1);
    expect(latest!.state.loading).toBe(false);

    // 窗口重新聚焦 → 静默刷新到 v2（不进入 loading）。
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(screen.getByTestId('shell-state').textContent).toBe('iv_2'));
    expect(bundleMock).toHaveBeenCalledTimes(2);
    expect(latest!.state.loading).toBe(false);

    // 2 秒内重复事件被节流，不打接口。
    now += 1000;
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(bundleMock).toHaveBeenCalledTimes(2);

    // 超过节流窗口后，页面重新可见 → 拉取 v3。
    now += 3000;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => expect(screen.getByTestId('shell-state').textContent).toBe('iv_3'));
    expect(bundleMock).toHaveBeenCalledTimes(3);
    utils.unmount();
  });

  it('自动刷新拉到新版本时保留本地未保存修改并进入显式冲突，不自动覆盖远端', async () => {
    vi.useFakeTimers();
    const v1 = makeVersion(buildEditTripV1(), 1);
    const v2 = makeVersion(buildEditTripV1(), 2);
    let current: ItineraryEditing | null = null;
    const onUpdate = (editing: ItineraryEditing): void => {
      current = editing;
    };

    const utils = render(<WrappedEditProbe version={v1} activeVersionId={v1.id} onUpdate={onUpdate} />);
    expect(screen.getByTestId('edit-state').textContent).toBe('clean|remote');

    act(() => {
      current!.apply((trip) => opsForTextEdit(trip, 'day:1:slot:morning', '本地修改'));
    });
    expect(current!.dirty).toBe(true);
    expect(screen.getByTestId('edit-state').textContent).toBe('dirty|local');
    expect(current!.canUndo).toBe(true);

    // 同版改期不能用新视图覆盖本地工作副本，也不应触发版本冲突。
    const undated = withoutDates(v1);
    utils.rerender(<WrappedEditProbe version={undated} activeVersionId={v1.id} onUpdate={onUpdate} />);
    expect(screen.getByTestId('edit-state').textContent).toBe('dirty|local');
    expect(current!.canUndo).toBe(true);
    expect(current!.conflict).toBeNull();

    // 其他设备更新了生效行（外壳刷新后 version / activeVersionId 变成 v2）。
    utils.rerender(<WrappedEditProbe version={v2} activeVersionId={v2.id} onUpdate={onUpdate} />);
    expect(screen.getByTestId('edit-state').textContent).toBe('dirty|local');
    expect(current!.canUndo).toBe(true);

    // 进入显式冲突：不自动保存（即使经过退避/防抖窗口），本地工作副本仍在。
    expect(current!.conflict).not.toBeNull();
    expect(current!.conflict?.remote?.id).toBe(v2.id);
    await act(async () => {
      vi.advanceTimersByTime(30000);
    });
    await flushAsync();
    expect(saveMock).not.toHaveBeenCalled();
    expect(current!.dirty).toBe(true);
    expect(screen.getByTestId('edit-state').textContent).toBe('dirty|local');

    // 用户显式选择「保留我的修改」后，才以最新生效行为基线保存本地副本。
    await act(async () => {
      await current!.keepLocal();
    });
    await flushAsync();
    expect(saveMock).toHaveBeenCalledTimes(1);
    const savedInput = saveMock.mock.calls[0]![0];
    expect(savedInput.mode).toBe('snapshot');
    expect(savedInput.baseVersionId).toBe(v2.id);
    expect(savedInput.expectedActiveVersionId).toBe(v2.id);
    expect(JSON.stringify(savedInput.trip)).toContain('本地修改');
    expect(current!.conflict).toBeNull();
    expect(current!.dirty).toBe(false);
    expect(screen.getByTestId('edit-state').textContent).toBe('clean|local');
    utils.unmount();
  });

  it('查看的行切到历史版本且本地有未保存修改 → 不自动保存也不静默丢弃，进入显式冲突；选择「使用最新版本」才切到该行', () => {
    const v1 = makeVersion(buildEditTripV1(), 1);
    const v2 = makeVersion(buildEditTripV1(), 2);
    const histTrip = buildEditTripV1();
    histTrip.days[0]!.steps[0]!.do = '历史版本内容';
    const hist = makeVersion(histTrip, 9);
    let current: ItineraryEditing | null = null;
    const onUpdate = (editing: ItineraryEditing): void => {
      current = editing;
    };
    const utils = render(<WrappedEditProbe version={v1} activeVersionId={v1.id} onUpdate={onUpdate} />);
    act(() => {
      current!.apply((trip) => opsForTextEdit(trip, 'day:1:slot:morning', '本地修改'));
    });
    expect(current!.dirty).toBe(true);
    expect(current!.conflict).toBeNull();
    expect(saveMock).not.toHaveBeenCalled();

    utils.rerender(<WrappedEditProbe version={hist} activeVersionId={v2.id} onUpdate={onUpdate} />);
    // 本地草稿保留、不自动保存；新行作为远端对照，等待用户显式选择。
    expect(current!.dirty).toBe(true);
    expect(current!.conflict?.remote?.id).toBe(hist.id);
    expect(screen.getByTestId('edit-state').textContent).toBe('dirty|local');
    expect(saveMock).not.toHaveBeenCalled();

    act(() => {
      current!.useRemote();
    });
    expect(current!.dirty).toBe(false);
    expect(current!.conflict).toBeNull();
    expect(JSON.stringify(current!.data)).toContain('历史版本内容');
    expect(JSON.stringify(current!.data)).not.toContain('本地修改');
    utils.unmount();
  });

  it('其他设备记账后回到前台会静默刷新账单列表', async () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    const listAllMock = vi.mocked(listExpensesAll);
    listAllMock.mockClear();
    const utils = render(<WrappedLiveProbe />);
    await waitFor(() => expect(listAllMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('live-state').textContent).toBe('0'));

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(listAllMock).toHaveBeenCalledTimes(2));
    utils.unmount();
  });
});
