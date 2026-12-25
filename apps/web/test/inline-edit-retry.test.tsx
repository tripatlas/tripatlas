import { withTestServices } from './support/webHarness';
/**
 * 自动保存失败后的显式恢复与多端并发冲突。
 * ---------------------------------------------------------------
 * 验收口径：
 * - 自动保存失败：保留本地修改与错误提示，等待用户点「重试」（不自动退避重试）；重试成功后显示已保存；
 * - 网络恢复（online）/ 回到前台：立即重试失败过的保存；
 * - 多端并发冲突（CONFLICT）：不自动重放覆盖远端；拉取最新生效行作为对照并保留本地工作副本，
 *   等用户显式选择「使用最新版本」或「保留我的修改」。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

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
      throw new Error('本用例未准备最新生效行');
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

const { ItineraryTab: SharedItineraryTab } = await import('@tripatlas/ui/online');
const ItineraryTab = withTestServices(SharedItineraryTab);
const { getItineraryBundle, saveItineraryVersion } = await import('../src/services/http/onlineApi');
const {
  AUTOSAVE_DEBOUNCE_MS,
  EDIT_SNAPSHOT_ERROR,
  EDIT_SNAPSHOT_RETRY_DELAYS_MS,
  TEXT_INPUT_TESTID,
} = await import('@tripatlas/ui/online');
const {
  buildEditTripV1,
  makePermissions,
  makePlan,
  makeShell,
  makeVersion,
  textHostOfEid,
} = await import('./support/editHarness');

const saveMock = vi.mocked(saveItineraryVersion);
const bundleMock = vi.mocked(getItineraryBundle);

function renderTab(): { container: HTMLElement } {
  const shell = makeShell(makeVersion(buildEditTripV1()));
  const utils = render(
    <ItineraryTab planId="plan_edit" plan={makePlan()} permissions={makePermissions(true)} shell={shell} />,
  );
  fireEvent.click(screen.getByTestId('itinerary-edit-toggle'));
  return utils;
}

function editMorning(container: HTMLElement, text: string): void {
  fireEvent.click(textHostOfEid(container, 'day:1:slot:morning'));
  fireEvent.click(screen.getByTestId('ti-inline-edit-trigger'));
  const input = screen.getByTestId(TEXT_INPUT_TESTID) as HTMLInputElement;
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: 'Enter' });
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  saveMock.mockClear();
  bundleMock.mockReset();
  bundleMock.mockRejectedValue(new Error('本用例未准备最新生效行'));
});

describe('自动保存失败与并发冲突的恢复', () => {
  it('失败后保留修改与错误提示，按退避间隔自动重试成功后显示已保存', async () => {
    vi.useFakeTimers();
    const { container } = renderTab();
    saveMock.mockRejectedValueOnce(new Error('网络断了'));
    editMorning(container, '网络恢复后自动保存');

    await act(async () => {
      vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);
    });
    await flushAsync();

    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('itinerary-edit-error').textContent).toContain(EDIT_SNAPSHOT_ERROR);
    expect(screen.getByTestId('itinerary-edit-retry').textContent).toBe('重试');
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('网络恢复后自动保存');

    // 按退避间隔自动重试：同一份工作副本再次保存并成功。
    await act(async () => {
      vi.advanceTimersByTime(EDIT_SNAPSHOT_RETRY_DELAYS_MS[0]);
    });
    await flushAsync();
    expect(saveMock).toHaveBeenCalledTimes(2);
    expect(saveMock.mock.calls[1]![0].mode).toBe('snapshot');
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('网络恢复后自动保存');
    expect(screen.queryByTestId('itinerary-edit-error')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-retry')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-dirty')).toBeNull();
    expect(screen.getByTestId('itinerary-edit-saved').textContent).toBe('已保存');
  });

  it('网络恢复（online）时立即重试失败过的保存', async () => {
    vi.useFakeTimers();
    const { container } = renderTab();
    saveMock.mockRejectedValueOnce(new Error('离线'));
    editMorning(container, '离线改的');

    await act(async () => {
      vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);
    });
    await flushAsync();
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('itinerary-edit-error')).toBeTruthy();

    await act(async () => {
      window.dispatchEvent(new Event('online'));
    });
    await flushAsync();

    expect(saveMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('itinerary-edit-error')).toBeNull();
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('离线改的');
    expect(screen.getByTestId('itinerary-edit-saved').textContent).toBe('已保存');
  });

  it('并发冲突（CONFLICT）→ 不自动重放；保留本地修改，等用户选择「保留我的修改」才以最新基线保存', async () => {
    vi.useFakeTimers();
    const latest = makeVersion(buildEditTripV1(), 5);
    bundleMock.mockResolvedValue({
      versions: [],
      active: { id: latest.id },
      activeDetail: latest,
    } as never);

    const { container } = renderTab();
    const conflict = Object.assign(new Error('行程已被其他修改更新，请刷新后重试'), {
      code: 'CONFLICT',
    });
    saveMock.mockRejectedValueOnce(conflict);
    editMorning(container, '冲突也保留的本地修改');

    await act(async () => {
      vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);
    });
    await flushAsync();

    // 冲突不静默覆盖、也不自动重放：只拉取最新生效行作对照，本地修改与冲突操作按钮保留。
    expect(bundleMock).toHaveBeenCalledTimes(1);
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('冲突也保留的本地修改');
    expect(screen.getByTestId('itinerary-edit-error').textContent).toContain('其他设备更新');
    expect(screen.getByTestId('itinerary-edit-keep-local')).toBeTruthy();
    expect(screen.getByTestId('itinerary-edit-use-remote')).toBeTruthy();
    expect(screen.queryByTestId('itinerary-edit-retry')).toBeNull();

    // 用户显式选择保留本地修改后，才以最新生效行为基线重新提交。
    fireEvent.click(screen.getByTestId('itinerary-edit-keep-local'));
    await flushAsync();
    expect(saveMock).toHaveBeenCalledTimes(2);
    const replay = saveMock.mock.calls[1]![0];
    expect(replay.mode).toBe('snapshot');
    expect(replay.baseVersionId).toBe(latest.id);
    expect(replay.expectedActiveVersionId).toBe(latest.id);
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('冲突也保留的本地修改');
    expect(screen.queryByTestId('itinerary-edit-error')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-keep-local')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-dirty')).toBeNull();
    expect(screen.getByTestId('itinerary-edit-saved').textContent).toBe('已保存');
  });

  it('并发冲突（CONFLICT）→ 选择「使用最新版本」丢弃本地修改并展示远端最新内容', async () => {
    vi.useFakeTimers();
    const latest = makeVersion(buildEditTripV1(), 5);
    bundleMock.mockResolvedValue({
      versions: [],
      active: { id: latest.id },
      activeDetail: latest,
    } as never);

    const { container } = renderTab();
    const conflict = Object.assign(new Error('行程已被其他修改更新，请刷新后重试'), {
      code: 'CONFLICT',
    });
    saveMock.mockRejectedValueOnce(conflict);
    editMorning(container, '将被放弃的本地修改');

    await act(async () => {
      vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);
    });
    await flushAsync();
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('将被放弃的本地修改');

    fireEvent.click(screen.getByTestId('itinerary-edit-use-remote'));
    await flushAsync();

    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('飞往大理');
    expect(screen.queryByTestId('itinerary-edit-error')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-keep-local')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-use-remote')).toBeNull();
  });
});
