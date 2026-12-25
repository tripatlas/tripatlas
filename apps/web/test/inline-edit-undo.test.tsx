import { withTestServices } from './support/webHarness';
/**
 * 编辑会话内「撤销 / 重做」。
 * ---------------------------------------------------------------
 * 验收口径：
 * - 撤销 / 重做只作用于**当前会话的本地工作副本**，即时回退，不调用历史回退、不产生编号版本；
 * - 撤销 / 重做**不触发保存**；结果需用户点「保存」才保存为快照；
 * - 保存成功后会话内仍可撤销，编辑态持续（工具栏无「完成编辑」开关 / 封存版本步骤）。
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
const { TEXT_INPUT_TESTID } = await import('@tripatlas/ui/online');
const {
  buildEditTrip,
  compileEditTrip,
  makePermissions,
  makePlan,
  makeShell,
  makeVersion,
  saveEdits,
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

async function flushAsync(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  });
}

async function clickSave(container: ParentNode): Promise<void> {
  await act(async () => {
    saveEdits(container);
  });
  await flushAsync();
}

afterEach(() => {
  saveMock.mockClear();
  restoreMock.mockClear();
});

describe('编辑会话内撤销 / 重做（显式保存）', () => {
  it('撤销与重做即时生效且不触发保存；点「保存」才把当前内容落库，不调用历史回退', async () => {
    const { container } = renderTab();

    // 没有改动：没有撤销 / 重做入口；编辑态工具栏显示取消 / 保存，保存按钮禁用。
    expect(screen.queryByTestId('itinerary-edit-undo')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-redo')).toBeNull();
    expect((screen.getByTestId('itinerary-edit-save') as HTMLButtonElement).disabled).toBe(true);

    editMorning(container, '清早飞大理');
    await flushAsync();

    // 有本地改动即可撤销（不用等保存）；没点保存就没有请求、没有保存中提示。
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('清早飞大理');
    const undoButton = screen.getByTestId('itinerary-edit-undo');
    expect(screen.queryByTestId('itinerary-edit-redo')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-saving')).toBeNull();
    expect(saveMock).not.toHaveBeenCalled();

    fireEvent.click(undoButton);
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('飞往大理');
    expect(screen.queryByTestId('itinerary-edit-undo')).toBeNull();
    expect(screen.getByTestId('itinerary-edit-redo')).toBeTruthy();
    // 撤销回与已保存内容一致：保存按钮重新禁用、不保存。
    expect((screen.getByTestId('itinerary-edit-save') as HTMLButtonElement).disabled).toBe(true);
    expect(saveMock).not.toHaveBeenCalled();

    // 重做恢复改动；仍不自动保存，只让保存按钮可用。
    fireEvent.click(screen.getByTestId('itinerary-edit-redo'));
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('清早飞大理');
    expect(screen.queryByTestId('itinerary-edit-saving')).toBeNull();
    expect(saveMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('itinerary-edit-undo')).toBeTruthy();
    expect((screen.getByTestId('itinerary-edit-save') as HTMLButtonElement).disabled).toBe(false);

    // 点保存后才把重做后的内容保存为快照。
    await clickSave(container);
    expect(saveMock).toHaveBeenCalledTimes(1);
    const payload = saveMock.mock.calls[0]![0];
    expect(payload.mode).toBe('snapshot');
    expect(payload.note).toBeUndefined();
    expect(compileEditTrip(payload.trip as Parameters<typeof compileEditTrip>[0]).days[0]!.slots.morning).toBe(
      '清早飞大理',
    );
    expect(restoreMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('itinerary-edit-saved').textContent).toBe('已保存');
  });

  it('保存成功后仍保留会话内撤销 / 重做；撤销与重做后都需再次点「保存」才落库', async () => {
    const { container } = renderTab();

    editMorning(container, '清早飞大理');
    await clickSave(container);
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('itinerary-edit-saved').textContent).toBe('已保存');
    expect(screen.getByTestId('itinerary-edit-undo')).toBeTruthy();

    // 保存后撤销：文本立即回退，但不再自动保存。
    fireEvent.click(screen.getByTestId('itinerary-edit-undo'));
    await flushAsync();
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('飞往大理');
    expect(screen.queryByTestId('itinerary-edit-saving')).toBeNull();
    expect(screen.getByTestId('itinerary-edit-redo')).toBeTruthy();
    expect(saveMock).toHaveBeenCalledTimes(1);

    // 点保存 → 把撤销后的内容保存为新快照。
    await clickSave(container);
    expect(saveMock).toHaveBeenCalledTimes(2);
    const payload = saveMock.mock.calls[1]![0];
    expect(payload.mode).toBe('snapshot');
    expect(compileEditTrip(payload.trip as Parameters<typeof compileEditTrip>[0]).days[0]!.slots.morning).toBe(
      '飞往大理',
    );
    expect(restoreMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('itinerary-edit-saved').textContent).toBe('已保存');

    // 重做后同样需再点保存。
    fireEvent.click(screen.getByTestId('itinerary-edit-redo'));
    await flushAsync();
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('清早飞大理');
    expect(saveMock).toHaveBeenCalledTimes(2);
    await clickSave(container);
    expect(saveMock).toHaveBeenCalledTimes(3);
    expect(
      compileEditTrip(saveMock.mock.calls[2]![0].trip as Parameters<typeof compileEditTrip>[0]).days[0]!.slots
        .morning,
    ).toBe('清早飞大理');
    expect(screen.queryByTestId('itinerary-edit-toggle')).toBeNull();
    expect(screen.queryByText(/v\d+/)).toBeNull();
  });
});
