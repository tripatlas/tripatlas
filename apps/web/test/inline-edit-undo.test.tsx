import { withTestServices } from './support/webHarness';
/**
 * 编辑会话内「撤销 / 重做」。
 * ---------------------------------------------------------------
 * 验收口径：
 * - 撤销 / 重做只作用于**当前会话的本地工作副本**，即时回退，不调用历史回退、不产生编号版本；
 * - 撤销 / 重做的结果会重新排队自动保存为快照（立即生效并持久化）；
 * - 保存成功后会话内仍可撤销，没有全局编辑模式开关 / 封存版本步骤。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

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
const { TEXT_INPUT_TESTID } = await import('@tripatlas/ui/online');
const {
  buildEditTrip,
  compileEditTrip,
  makePermissions,
  makePlan,
  makeShell,
  makeVersion,
  textHostOfEid,
} = await import('./support/editHarness');

const saveMock = vi.mocked(saveItineraryVersion);
const restoreMock = vi.mocked(restoreItineraryVersion);

function renderTab(): { container: HTMLElement } {
  const version = makeVersion(buildEditTrip());
  const shell = makeShell(version);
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

afterEach(() => {
  saveMock.mockClear();
  restoreMock.mockClear();
});

describe('编辑会话内撤销 / 重做', () => {
  it('撤销与重做即时生效，结果随自动保存落库，不调用历史回退', async () => {
    const { container } = renderTab();

    // 没有改动：没有撤销 / 重做入口；编辑开关处于开启状态。
    expect(screen.queryByTestId('itinerary-edit-undo')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-redo')).toBeNull();
    expect(screen.getByTestId('itinerary-edit-toggle').getAttribute('aria-pressed')).toBe('true');

    editMorning(container, '清早飞大理');

    // 有本地改动即可撤销（不用等保存）。
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('清早飞大理');
    const undoButton = screen.getByTestId('itinerary-edit-undo');
    expect(screen.queryByTestId('itinerary-edit-redo')).toBeNull();
    expect(screen.getByTestId('itinerary-edit-saving').textContent).toBe('保存中…');

    fireEvent.click(undoButton);
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('飞往大理');
    expect(screen.queryByTestId('itinerary-edit-dirty')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-undo')).toBeNull();
    expect(screen.getByTestId('itinerary-edit-redo')).toBeTruthy();

    // 重做恢复改动并重新排队保存。
    fireEvent.click(screen.getByTestId('itinerary-edit-redo'));
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('清早飞大理');
    expect(screen.queryByTestId('itinerary-edit-dirty')).toBeNull();
    expect(screen.getByTestId('itinerary-edit-saving').textContent).toBe('保存中…');
    expect(screen.getByTestId('itinerary-edit-undo')).toBeTruthy();

    // 撤销 / 重做本身不触发落库或历史回退；重做后的内容在防抖到期后保存为快照。
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1), { timeout: 3000 });
    const payload = saveMock.mock.calls[0]![0];
    expect(payload.mode).toBe('snapshot');
    expect(payload.note).toBeUndefined();
    expect(compileEditTrip(payload.trip as Parameters<typeof compileEditTrip>[0]).days[0]!.slots.morning).toBe(
      '清早飞大理',
    );
    expect(restoreMock).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByTestId('itinerary-edit-saved').textContent).toBe('已保存'));
  });

  it('保存成功后仍保留会话内撤销 / 重做；撤销结果自动保存为快照', async () => {
    const { container } = renderTab();

    editMorning(container, '清早飞大理');
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1), { timeout: 3000 });
    await waitFor(() => expect(screen.getByTestId('itinerary-edit-saved').textContent).toBe('已保存'));
    expect(screen.getByTestId('itinerary-edit-undo')).toBeTruthy();

    // 保存后撤销：文本立即回退，并重新进入保存中。
    fireEvent.click(screen.getByTestId('itinerary-edit-undo'));
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('飞往大理');
    expect(screen.getByTestId('itinerary-edit-saving').textContent).toBe('保存中…');
    expect(screen.getByTestId('itinerary-edit-redo')).toBeTruthy();

    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(2), { timeout: 3000 });
    const payload = saveMock.mock.calls[1]![0];
    expect(payload.mode).toBe('snapshot');
    expect(compileEditTrip(payload.trip as Parameters<typeof compileEditTrip>[0]).days[0]!.slots.morning).toBe(
      '飞往大理',
    );
    expect(restoreMock).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByTestId('itinerary-edit-saved').textContent).toBe('已保存'));

    // 重做再次把改动保存为快照。
    fireEvent.click(screen.getByTestId('itinerary-edit-redo'));
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('清早飞大理');
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(3), { timeout: 3000 });
    expect(
      compileEditTrip(saveMock.mock.calls[2]![0].trip as Parameters<typeof compileEditTrip>[0]).days[0]!.slots
        .morning,
    ).toBe('清早飞大理');
    expect(screen.getByTestId('itinerary-edit-toggle').getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByText(/v\d+/)).toBeNull();
  });
});
