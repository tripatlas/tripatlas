import { withTestServices } from './support/webHarness';
/**
 * 手机窄屏编辑工具条与保存反馈。
 * ---------------------------------------------------------------
 * 验收口径：
 * - 窄屏头部只保留地图与「编辑/完成编辑」按钮，不堆叠状态与撤销/重做；
 * - 编辑态工具条固定在底部，含状态、撤销/重做（有内容才显示）与「完成」；
 * - 退出编辑后工具条消失，不再残留重做按钮；
 * - 封存为版本后给出「已保存为 vN」提示，不依赖头部空间。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';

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
      throw new Error('编辑会话内不应触发历史回退');
    }),
  };
});

const { ItineraryTab: SharedItineraryTab } = await import('@tripatlas/ui/online');
const ItineraryTab = withTestServices(SharedItineraryTab);
const { saveItineraryVersion } = await import('../src/services/http/onlineApi');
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

function stubNarrowViewport(): void {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: query.includes('max-width: 768px'),
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    })),
  );
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('手机窄屏编辑工具条与保存反馈', () => {
  it('头部只保留编辑入口，编辑工具条固定在底部且退出后消失', async () => {
    stubNarrowViewport();
    saveMock.mockClear();

    const version = makeVersion(buildEditTrip());
    const shell = makeShell(version);
    const { container } = render(
      <ItineraryTab planId="plan_edit" plan={makePlan()} permissions={makePermissions(true)} shell={shell} />,
    );

    // 未编辑：没有底部工具条，也没有撤销/重做。
    expect(screen.queryByTestId('itinerary-edit-dock')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-undo')).toBeNull();

    enterEditMode(container);
    const bar = screen.getByTestId('itinerary-edit-bar');
    expect(within(bar).getByTestId('itinerary-edit-toggle')).toBeTruthy();
    expect(within(bar).queryByTestId('itinerary-edit-undo')).toBeNull();
    expect(within(bar).queryByTestId('itinerary-edit-dirty')).toBeNull();

    // 工具条直接挂在 body 上，不挤占顶部日期选择所在的那一行。
    const dock = screen.getByTestId('itinerary-edit-dock');
    expect(dock.parentElement).toBe(document.body);
    expect(within(dock).queryByTestId('itinerary-edit-undo')).toBeNull();
    expect(within(dock).queryByTestId('itinerary-edit-redo')).toBeNull();

    fireEvent.click(textHostOfEid(container, 'day:1:slot:morning'));
    const input = screen.getByTestId(TEXT_INPUT_TESTID) as HTMLInputElement;
    fireEvent.change(input, { target: { value: '清早飞大理' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    // 有改动时工具条显示自动暂存状态和撤销，不出现重做。
    expect(within(dock).getByTestId('itinerary-edit-dirty').textContent).toContain('自动暂存');
    expect(within(dock).getByTestId('itinerary-edit-undo')).toBeTruthy();
    expect(within(dock).queryByTestId('itinerary-edit-redo')).toBeNull();

    // 撤销后出现重做，且撤销入口暂时消失。
    fireEvent.click(within(dock).getByTestId('itinerary-edit-undo'));
    expect(within(dock).queryByTestId('itinerary-edit-dirty')).toBeNull();
    expect(within(dock).queryByTestId('itinerary-edit-undo')).toBeNull();
    expect(within(dock).getByTestId('itinerary-edit-redo')).toBeTruthy();

    // 重做恢复改动后完成编辑：封存为版本并退出编辑态。
    fireEvent.click(within(dock).getByTestId('itinerary-edit-redo'));
    fireEvent.click(within(dock).getByTestId('itinerary-edit-done'));
    await flushAsync();

    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(saveMock.mock.calls[0]![0].mode).toBeUndefined();
    const sealed = (await saveMock.mock.results[0]!.value) as { version_no: number };

    expect(screen.queryByTestId('itinerary-edit-dock')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-undo')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-redo')).toBeNull();
    expect(screen.getByTestId('itinerary-edit-toggle').textContent).toContain('编辑行程');
    expect(screen.getByTestId('itinerary-saved-toast').textContent).toContain(
      `已保存为 v${sealed.version_no}`,
    );

    // 再次进入编辑并产生新改动时，旧的成功提示立即收起（不会一直残留）。
    enterEditMode(container);
    fireEvent.click(textHostOfEid(container, 'day:1:slot:morning'));
    const nextInput = screen.getByTestId(TEXT_INPUT_TESTID) as HTMLInputElement;
    fireEvent.change(nextInput, { target: { value: '第二次修改' } });
    fireEvent.keyDown(nextInput, { key: 'Enter' });
    expect(screen.queryByTestId('itinerary-saved-toast')).toBeNull();
  });

  it('改动后撤销回原样再完成编辑 → 不生成版本，重做入口不残留到下一次编辑', async () => {
    stubNarrowViewport();
    saveMock.mockClear();

    const version = makeVersion(buildEditTrip());
    const shell = makeShell(version);
    const { container } = render(
      <ItineraryTab planId="plan_edit" plan={makePlan()} permissions={makePermissions(true)} shell={shell} />,
    );
    enterEditMode(container);
    fireEvent.click(textHostOfEid(container, 'day:1:slot:morning'));
    const input = screen.getByTestId(TEXT_INPUT_TESTID) as HTMLInputElement;
    fireEvent.change(input, { target: { value: '临时修改' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    const dock = screen.getByTestId('itinerary-edit-dock');
    fireEvent.click(within(dock).getByTestId('itinerary-edit-undo'));
    expect(within(dock).getByTestId('itinerary-edit-redo')).toBeTruthy();

    fireEvent.click(within(dock).getByTestId('itinerary-edit-done'));
    await flushAsync();
    expect(saveMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('itinerary-edit-dock')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-redo')).toBeNull();

    enterEditMode(container);
    const nextDock = screen.getByTestId('itinerary-edit-dock');
    expect(within(nextDock).queryByTestId('itinerary-edit-undo')).toBeNull();
    expect(within(nextDock).queryByTestId('itinerary-edit-redo')).toBeNull();
  });
});
