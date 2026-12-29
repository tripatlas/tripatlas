import { withTestServices } from './support/webHarness';
/**
 * 显式保存失败后的恢复与多端并发冲突。
 * ---------------------------------------------------------------
 * 验收口径：
 * - 保存失败：保留本地修改与错误提示，不自动退避重试；用户点「重试」（或再次点「保存」）成功后才显示已保存；
 * - 网络恢复（online）/ 回到前台不会自动重试，仍需用户主动保存；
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
const { EDIT_SNAPSHOT_ERROR, TEXT_INPUT_TESTID } = await import('@tripatlas/ui/online');
const {
  buildEditTripV1,
  makePermissions,
  makePlan,
  makeShell,
  makeVersion,
  saveEdits,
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

/** 点「保存」并等保存流程落定。 */
async function clickSave(container: ParentNode): Promise<void> {
  await act(async () => {
    saveEdits(container);
  });
  await flushAsync();
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  saveMock.mockClear();
  bundleMock.mockReset();
  bundleMock.mockRejectedValue(new Error('本用例未准备最新生效行'));
});

describe('显式保存失败与并发冲突的恢复', () => {
  it('保存失败保留修改与错误提示，不自动重试；点「重试」成功后显示已保存', async () => {
    const { container } = renderTab();
    saveMock.mockRejectedValueOnce(new Error('网络断了'));
    editMorning(container, '网络恢复后重新保存');
    await clickSave(container);

    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('itinerary-edit-error').textContent).toContain(EDIT_SNAPSHOT_ERROR);
    expect(screen.getByTestId('itinerary-edit-retry').textContent).toBe('重试');
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('网络恢复后重新保存');

    // 不自动退避重试：等待一段时间、触发 online 都不会重发请求。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      window.dispatchEvent(new Event('online'));
    });
    await flushAsync();
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('itinerary-edit-error')).toBeTruthy();

    // 用户点「重试」→ 同一份工作副本再次保存并成功。
    await act(async () => {
      fireEvent.click(screen.getByTestId('itinerary-edit-retry'));
    });
    await flushAsync();
    expect(saveMock).toHaveBeenCalledTimes(2);
    expect(saveMock.mock.calls[1]![0].mode).toBe('snapshot');
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('网络恢复后重新保存');
    expect(screen.queryByTestId('itinerary-edit-error')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-retry')).toBeNull();
    expect(screen.getByTestId('itinerary-edit-saved').textContent).toBe('已保存');
  });

  it('网络恢复（online）不会自动保存或重试；未保存修改仍在，等待用户点「保存」', async () => {
    const { container } = renderTab();
    saveMock.mockRejectedValueOnce(new Error('离线'));
    editMorning(container, '离线改的');
    await flushAsync();
    // 还没点保存：online 事件不应触发任何保存请求。
    await act(async () => {
      window.dispatchEvent(new Event('online'));
    });
    await flushAsync();
    expect(saveMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('itinerary-edit-error')).toBeNull();
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('离线改的');

    // 点保存失败后，online 事件同样不自动重试。
    await clickSave(container);
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('itinerary-edit-error')).toBeTruthy();
    await act(async () => {
      window.dispatchEvent(new Event('online'));
    });
    await flushAsync();
    expect(saveMock).toHaveBeenCalledTimes(1);

    // 用户再次点「保存」才重新提交并成功。
    await clickSave(container);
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
    await clickSave(container);

    // 冲突不静默覆盖、也不自动重放：只拉取最新生效行作对照，本地修改与冲突操作按钮保留。
    expect(bundleMock).toHaveBeenCalledTimes(1);
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('冲突也保留的本地修改');
    expect(screen.getByTestId('itinerary-edit-error').textContent).toContain('其他设备更新');
    act(() => vi.advanceTimersByTime(60_000));
    expect(screen.queryByTestId('itinerary-edit-saving')).toBeNull();
    expect(screen.getByTestId('itinerary-edit-keep-local')).toBeTruthy();
    expect(screen.getByTestId('itinerary-edit-use-remote')).toBeTruthy();
    expect(screen.queryByTestId('itinerary-edit-retry')).toBeNull();
    expect(screen.queryByTestId('itinerary-save-dismiss')).toBeNull();

    // 用户显式选择保留本地修改后，才以最新生效行为基线重新提交。
    await act(async () => {
      fireEvent.click(screen.getByTestId('itinerary-edit-keep-local'));
    });
    await flushAsync();
    expect(saveMock).toHaveBeenCalledTimes(2);
    const replay = saveMock.mock.calls[1]![0];
    expect(replay.mode).toBe('snapshot');
    expect(replay.baseVersionId).toBe(latest.id);
    expect(replay.expectedActiveVersionId).toBe(latest.id);
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('冲突也保留的本地修改');
    expect(screen.queryByTestId('itinerary-edit-error')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-keep-local')).toBeNull();
    expect(screen.getByTestId('itinerary-edit-saved').textContent).toBe('已保存');
  });

  it('并发冲突（CONFLICT）→ 选择「使用最新版本」丢弃本地修改并展示远端最新内容', async () => {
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
    await clickSave(container);
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('将被放弃的本地修改');

    await act(async () => {
      fireEvent.click(screen.getByTestId('itinerary-edit-use-remote'));
    });
    await flushAsync();

    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('飞往大理');
    expect(screen.queryByTestId('itinerary-edit-error')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-keep-local')).toBeNull();
  });
});
