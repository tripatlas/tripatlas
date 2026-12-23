import { withTestServices } from './support/webHarness';
/**
 * 编辑会话内「撤销 / 重做」。
 * ---------------------------------------------------------------
 * 验收口径：
 * - 撤销只作用于**当前编辑会话的本地工作副本**，即时回退，不调用历史回退、不产生版本；
 * - 可重做；反复撤销/重做本身不落库；
 * - 封存版本（完成编辑）后会话结束，撤销/重做入口消失；
 * - 历史版本「设为当前」仍走回退语义（另见 version-restore 用例）。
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
    saveItineraryVersion: vi.fn(
      async (input: {
        planId: string;
        trip?: unknown;
        source: string;
        note?: string;
        mode?: 'version' | 'snapshot';
        baseVersionId?: string | null;
      }) => {
        seq += 1;
        const { mockSaveResult } = await import('./support/editHarness');
        return mockSaveResult(input as Parameters<typeof mockSaveResult>[0], seq);
      },
    ),
    restoreItineraryVersion: vi.fn(async () => {
      throw new Error('编辑会话内的撤销不应触发历史回退');
    }),
  };
});

const { ItineraryTab: SharedItineraryTab } = await import('@tripatlas/ui/online');
const ItineraryTab = withTestServices(SharedItineraryTab);
const { saveItineraryVersion, restoreItineraryVersion } = await import('../src/services/http/onlineApi');
const { DEFAULT_MERGE_WINDOW_MS, EDIT_SAVE_NOTE } = await import('@tripatlas/ui/online');
const { TEXT_INPUT_TESTID } = await import('@tripatlas/ui/online');
const {
  buildEditTrip,
  enterEditMode,
  makePermissions,
  makePlan,
  makeShell,
  makeVersion,
  textHostOfEid,
} = await import('./support/editHarness');

const saveMock = vi.mocked(saveItineraryVersion);
const restoreMock = vi.mocked(restoreItineraryVersion);

/** 刷完挂起的 Promise 队列。 */
async function flushAsync(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

afterEach(() => vi.useRealTimers());

describe('编辑会话内撤销 / 重做', () => {
  it('撤销与重做纯本地生效：不调用 restore、不落库、不产生版本', async () => {
    vi.useFakeTimers();
    saveMock.mockClear();
    restoreMock.mockClear();

    const version = makeVersion(buildEditTrip());
    const shell = makeShell(version);
    const { container } = render(
      <ItineraryTab planId="plan_edit" plan={makePlan()} permissions={makePermissions(true)} shell={shell} />,
    );

    // 未开始编辑：没有撤销入口。
    expect(screen.queryByTestId('itinerary-edit-undo')).toBeNull();

    enterEditMode(container);
    fireEvent.click(textHostOfEid(container, 'day:1:slot:morning'));
    const input = screen.getByTestId(TEXT_INPUT_TESTID) as HTMLInputElement;
    fireEvent.change(input, { target: { value: '清早飞大理' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    // 有本地改动即可撤销（不用等保存）。
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('清早飞大理');
    const undoButton = screen.getByTestId('itinerary-edit-undo');
    expect(screen.queryByTestId('itinerary-edit-redo')).toBeNull();

    fireEvent.click(undoButton);
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('飞往大理');
    expect(screen.queryByTestId('itinerary-edit-dirty')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-undo')).toBeNull();
    expect(screen.getByTestId('itinerary-edit-redo')).toBeTruthy();

    // 重做恢复改动。
    fireEvent.click(screen.getByTestId('itinerary-edit-redo'));
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('清早飞大理');
    expect(screen.getByTestId('itinerary-edit-dirty')).toBeTruthy();
    expect(screen.getByTestId('itinerary-edit-undo')).toBeTruthy();

    await flushAsync();
    // 撤销/重做不触发任何落库或历史回退。
    expect(saveMock).not.toHaveBeenCalled();
    expect(restoreMock).not.toHaveBeenCalled();

    // 之后正常防抖到期也只暂存快照，不产生编号版本。
    await act(async () => {
      vi.advanceTimersByTime(DEFAULT_MERGE_WINDOW_MS);
    });
    await flushAsync();
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(saveMock.mock.calls[0]![0].mode).toBe('snapshot');
    expect(restoreMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('itinerary-edit-saved')).toBeNull();
  });

  it('完成编辑封存为版本后退出编辑态 → 撤销/重做入口消失，不调用 restore', async () => {
    saveMock.mockClear();
    restoreMock.mockClear();

    const version = makeVersion(buildEditTrip());
    const shell = makeShell(version);
    const { container } = render(
      <ItineraryTab planId="plan_edit" plan={makePlan()} permissions={makePermissions(true)} shell={shell} />,
    );

    enterEditMode(container);
    fireEvent.click(textHostOfEid(container, 'day:1:slot:morning'));
    const input = screen.getByTestId(TEXT_INPUT_TESTID) as HTMLInputElement;
    fireEvent.change(input, { target: { value: '清早飞大理' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByTestId('itinerary-edit-undo')).toBeTruthy();

    fireEvent.click(screen.getByTestId('itinerary-edit-toggle'));
    await flushAsync();

    expect(saveMock).toHaveBeenCalledTimes(1);
    const payload = saveMock.mock.calls[0]![0];
    const sealed = (await saveMock.mock.results[0]!.value) as { version_no: number };
    expect(payload.mode).toBeUndefined();
    expect(payload.source).toBe('manual');
    expect(payload.note).toBe(EDIT_SAVE_NOTE);
    expect(restoreMock).not.toHaveBeenCalled();
    // 「已保存为 vN」出现，退出编辑态后不再有撤销/重做。
    expect(screen.getByTestId('itinerary-edit-saved').textContent).toContain(
      `已保存为 v${sealed.version_no}`,
    );
    expect(screen.getByTestId('itinerary-edit-toggle').textContent).toContain('编辑行程');
    expect(screen.queryByTestId('itinerary-edit-undo')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-redo')).toBeNull();
  });
});
