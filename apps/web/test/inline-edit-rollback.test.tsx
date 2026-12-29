import { withTestServices } from './support/webHarness';
/**
 * 显式保存失败 → 保留本地修改 + 提示 + 可重试。
 * ---------------------------------------------------------------
 * 验收口径：
 * - 点「保存」后快照保存失败：**不回滚**本地工作副本（用户改动不丢），保存条提示失败并提供「重试」；
 * - 重试仍失败时继续保留修改与重试入口；重试成功后清除错误并显示「已保存」；
 * - 不再有「完成编辑 / 封存版本」两步流程，也不自动保存。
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
const { EDIT_SNAPSHOT_ERROR, TEXT_INPUT_TESTID } = await import('@tripatlas/ui/online');
const {
  buildEditTrip,
  makePermissions,
  makePlan,
  makeShell,
  makeVersion,
  saveEdits,
  textHostOfEid,
} = await import('./support/editHarness');

const saveMock = vi.mocked(saveItineraryVersion);

/** 渲染行程 Tab（写权限点「编辑」进入编辑态）。 */
function renderTab(): { container: HTMLElement } {
  const shell = makeShell(makeVersion(buildEditTrip()));
  const utils = render(
    <ItineraryTab planId="plan_edit" plan={makePlan()} permissions={makePermissions(true)} shell={shell} />,
  );
  fireEvent.click(screen.getByTestId('itinerary-edit-toggle'));
  return utils;
}

/** 在正文输入框里输入新文本并回车提交。 */
function editMorning(container: HTMLElement, text: string): void {
  fireEvent.click(textHostOfEid(container, 'day:1:slot:morning'));
  fireEvent.click(screen.getByTestId('ti-inline-edit-trigger'));
  const input = screen.getByTestId(TEXT_INPUT_TESTID) as HTMLInputElement;
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: 'Enter' });
}

/** 刷完挂起的 Promise 队列。 */
async function flushAsync(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  });
}

afterEach(() => {
  vi.useRealTimers();
  saveMock.mockClear();
});

describe('保存失败保留修改并可重试', () => {
  it('保存快照失败 → 本地修改保留 + 保存失败提示 + 重试成功显示已保存', async () => {
    vi.useFakeTimers();
    const { container } = renderTab();
    const before = textHostOfEid(container, 'day:1:slot:morning').textContent;
    expect(before).toBe('飞往大理');

    saveMock.mockRejectedValueOnce(new Error('网络断了'));
    editMorning(container, '改成了一句会失败的话');
    // 改动先只落在本地工作副本：界面立即看到新文本，还没发保存请求。
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('改成了一句会失败的话');
    expect(screen.queryByTestId('itinerary-edit-saving')).toBeNull();
    expect(saveMock).not.toHaveBeenCalled();

    saveEdits(container);
    await flushAsync();

    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(saveMock.mock.calls[0]![0].mode).toBe('snapshot');
    // 失败不回滚本地修改，错误提示 + 重试入口保留。
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('改成了一句会失败的话');
    expect(screen.getByTestId('itinerary-edit-error').textContent).toContain(EDIT_SNAPSHOT_ERROR);
    expect(screen.getByTestId('itinerary-edit-retry').textContent).toBe('重试');
    act(() => vi.advanceTimersByTime(60_000));
    expect(screen.queryByTestId('itinerary-edit-saving')).toBeNull();
    expect(screen.getByTestId('itinerary-edit-error').textContent).toContain(EDIT_SNAPSHOT_ERROR);

    // 重试把同一份工作副本再次保存（这次成功），错误清除、显示已保存。
    fireEvent.click(screen.getByTestId('itinerary-edit-retry'));
    await flushAsync();
    expect(saveMock).toHaveBeenCalledTimes(2);
    expect(saveMock.mock.calls[1]![0].mode).toBe('snapshot');
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('改成了一句会失败的话');
    expect(screen.queryByTestId('itinerary-edit-error')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-retry')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-dirty')).toBeNull();
    expect(screen.getByTestId('itinerary-edit-saved').textContent).toBe('已保存');
  });

  it('重试再次失败 → 仍保留修改与重试入口；再次重试成功后清错并保存最新内容', async () => {
    const { container } = renderTab();

    saveMock.mockRejectedValueOnce(new Error('网络断了')).mockRejectedValueOnce(new Error('仍然失败'));
    editMorning(container, '两次失败也保留');
    saveEdits(container);
    await flushAsync();
    expect(screen.getByTestId('itinerary-edit-error')).toBeTruthy();

    fireEvent.click(screen.getByTestId('itinerary-edit-retry'));
    await flushAsync();
    expect(saveMock).toHaveBeenCalledTimes(2);
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('两次失败也保留');
    expect(screen.getByTestId('itinerary-edit-error').textContent).toContain(EDIT_SNAPSHOT_ERROR);
    expect(screen.getByTestId('itinerary-edit-retry')).toBeTruthy();

    fireEvent.click(screen.getByTestId('itinerary-edit-retry'));
    await flushAsync();
    expect(saveMock).toHaveBeenCalledTimes(3);
    expect(saveMock.mock.calls[2]![0].mode).toBe('snapshot');
    expect(screen.queryByTestId('itinerary-edit-error')).toBeNull();
    expect(screen.getByTestId('itinerary-edit-saved').textContent).toBe('已保存');
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('两次失败也保留');
    // 编辑态保持开启（仍显示保存 / 取消，不再显示「编辑」开关），且没有封存按钮。
    expect(screen.getByTestId('itinerary-edit-save')).toBeTruthy();
    expect(screen.queryByTestId('itinerary-edit-toggle')).toBeNull();
    expect(screen.queryByTestId('itinerary-seal-button')).toBeNull();
  });
});
