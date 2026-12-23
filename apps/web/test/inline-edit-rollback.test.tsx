import { withTestServices } from './support/webHarness';
/**
 * 保存失败 → 保留本地修改 + 提示 + 可重试。
 * ---------------------------------------------------------------
 * 验收口径（两层模型）：
 * - 自动暂存快照失败：**不回滚**本地工作副本（用户改动不丢），界面提示失败，可重试；
 * - 「完成编辑」封存版本失败：**保持编辑态**与本地修改，提示失败，可重试；
 *   重试成功后封存为编号版本并退出编辑态。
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
      throw new Error('本用例不涉及历史回退');
    }),
  };
});

const { ItineraryTab: SharedItineraryTab } = await import('@tripatlas/ui/online');
const ItineraryTab = withTestServices(SharedItineraryTab);
const { saveItineraryVersion } = await import('../src/services/http/onlineApi');
const { DEFAULT_MERGE_WINDOW_MS, EDIT_SAVE_ERROR, EDIT_SNAPSHOT_ERROR } = await import('@tripatlas/ui/online');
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

/** 渲染行程 Tab 并进入编辑模式。 */
function renderTab(): { container: HTMLElement } {
  const shell = makeShell(makeVersion(buildEditTrip()));
  const utils = render(
    <ItineraryTab planId="plan_edit" plan={makePlan()} permissions={makePermissions(true)} shell={shell} />,
  );
  enterEditMode(utils.container);
  return utils;
}

/** 在正文输入框里输入新文本并回车提交。 */
function editMorning(container: HTMLElement, text: string): void {
  fireEvent.click(textHostOfEid(container, 'day:1:slot:morning'));
  const input = screen.getByTestId(TEXT_INPUT_TESTID) as HTMLInputElement;
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: 'Enter' });
}

/** 刷完挂起的 Promise 队列。 */
async function flushAsync(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

afterEach(() => {
  vi.useRealTimers();
  saveMock.mockClear();
});

describe('保存失败保留修改并可重试', () => {
  it('自动暂存快照失败 → 本地修改保留 + 自动暂存失败提示 + 重试成功', async () => {
    vi.useFakeTimers();
    saveMock.mockClear();
    const { container } = renderTab();
    const before = textHostOfEid(container, 'day:1:slot:morning').textContent;
    expect(before).toBe('飞往大理');

    saveMock.mockRejectedValueOnce(new Error('网络断了'));
    editMorning(container, '改成了一句会失败的话');
    // 乐观更新：界面先看到新文本。
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('改成了一句会失败的话');

    await act(async () => {
      vi.advanceTimersByTime(DEFAULT_MERGE_WINDOW_MS);
    });
    await flushAsync();

    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(saveMock.mock.calls[0]![0].mode).toBe('snapshot');
    // 失败不回滚本地修改，错误提示 + 重试入口保留。
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('改成了一句会失败的话');
    expect(screen.getByTestId('itinerary-edit-error').textContent).toContain(EDIT_SNAPSHOT_ERROR);
    expect(screen.getByTestId('itinerary-edit-retry')).toBeTruthy();

    // 重试把同一份工作副本再次暂存（这次成功），错误清除、不再脏。
    fireEvent.click(screen.getByTestId('itinerary-edit-retry'));
    await flushAsync();
    expect(saveMock).toHaveBeenCalledTimes(2);
    expect(saveMock.mock.calls[1]![0].mode).toBe('snapshot');
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('改成了一句会失败的话');
    expect(screen.queryByTestId('itinerary-edit-error')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-dirty')).toBeNull();
  });

  it('完成编辑封存失败 → 保持编辑态与修改 + 保存失败提示 + 重试封存成功', async () => {
    saveMock.mockClear();
    const { container } = renderTab();

    saveMock.mockRejectedValueOnce(new Error('网络断了'));
    editMorning(container, '封存失败也保留');
    fireEvent.click(screen.getByTestId('itinerary-edit-toggle'));
    await flushAsync();

    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(saveMock.mock.calls[0]![0].mode).toBeUndefined();
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('封存失败也保留');
    expect(screen.getByTestId('itinerary-edit-error').textContent).toContain(EDIT_SAVE_ERROR);
    // 仍在编辑态，改动未丢。
    expect(screen.getByTestId('itinerary-edit-toggle').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('itinerary-edit-toggle').textContent).toContain('完成编辑');

    fireEvent.click(screen.getByTestId('itinerary-edit-retry'));
    await flushAsync();
    expect(saveMock).toHaveBeenCalledTimes(2);
    expect(saveMock.mock.calls[1]![0].mode).toBeUndefined();
    const sealed = (await saveMock.mock.results[1]!.value) as { version_no: number };
    expect(screen.queryByTestId('itinerary-edit-error')).toBeNull();
    expect(screen.getByTestId('itinerary-edit-saved').textContent).toContain(
      `已保存为 v${sealed.version_no}`,
    );
    expect(screen.getByTestId('itinerary-edit-toggle').getAttribute('aria-pressed')).toBe('false');
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('封存失败也保留');
  });
});
