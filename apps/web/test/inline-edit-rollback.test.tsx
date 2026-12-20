import { withTestServices } from './support/webHarness';
/**
 * 保存失败 → 回滚 + 提示。
 * ---------------------------------------------------------------
 * 验收口径（规格 保存时机）：乐观更新失败必须**回滚**，并明确告知用户，
 * 不允许界面停留在「看起来改成功了、其实没落库」的状态。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

/** 第一次保存必失败，之后可以成功（用于「重试」）。 */
let failNext = true;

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
      async (input: { planId: string; ops?: unknown[]; source: string }) => {
        if (failNext) {
          failNext = false;
          throw new Error('网络断了');
        }
        seq += 1;
        const { applyTripOps } = await import('@tripatlas/core');
        const { buildEditTripV1, compileEditTrip } = await import('./support/editHarness');
        const trip = applyTripOps(buildEditTripV1(), (input.ops ?? []) as Parameters<typeof applyTripOps>[1]);
        return {
          id: `iv_saved_${seq}`,
          plan_id: input.planId,
          version_no: 10 + seq,
          trip,
          data: compileEditTrip(trip),
          phases: [],
          created_at: '2031-05-01T00:00:00.000Z',
          source: input.source,
        };
      },
    ),
    restoreItineraryVersion: vi.fn(async () => {
      throw new Error('本用例不涉及撤销');
    }),
  };
});

const { ItineraryTab: SharedItineraryTab } = await import('@tripatlas/ui/online');
const ItineraryTab = withTestServices(SharedItineraryTab);
const { saveItineraryVersion } = await import('../src/services/http/onlineApi');
const { DEFAULT_MERGE_WINDOW_MS } = await import('@tripatlas/ui/online');
const { TEXT_INPUT_TESTID } = await import('@tripatlas/ui/online');
const { buildEditTrip, enterEditMode, makePermissions, makePlan, makeShell, makeVersion, textHostOfEid } =
  await import('./support/editHarness');

const saveMock = vi.mocked(saveItineraryVersion);

/** 渲染行程 Tab。 */
function renderTab(): { container: HTMLElement } {
  const shell = makeShell(makeVersion(buildEditTrip()));
  const utils = render(
    <ItineraryTab planId="plan_edit" plan={makePlan()} permissions={makePermissions(true)} shell={shell} />,
  );
  enterEditMode(utils.container);
  return utils;
}

afterEach(() => {
  vi.useRealTimers();
  failNext = true;
});

describe('保存失败回滚', () => {
  it('落库抛错 → 文本回到原值 + 出现「保存失败，已还原」+ 可重试', async () => {
    vi.useFakeTimers();
    saveMock.mockClear();
    const { container } = renderTab();

    const before = textHostOfEid(container, 'day:1:slot:morning').textContent;
    expect(before).toBe('飞往大理');

    fireEvent.click(textHostOfEid(container, 'day:1:slot:morning'));
    const input = screen.getByTestId(TEXT_INPUT_TESTID) as HTMLInputElement;
    fireEvent.change(input, { target: { value: '改成了一句会失败的话' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    // 乐观更新：界面先看到新文本。
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('改成了一句会失败的话');

    await act(async () => {
      vi.advanceTimersByTime(DEFAULT_MERGE_WINDOW_MS);
    });

    expect(saveMock).toHaveBeenCalledTimes(1);
    // 回滚：文本回到真源里的原值。
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe(before);
    const banner = screen.getByTestId('itinerary-edit-error');
    expect(banner.textContent).toContain('保存失败，已还原');
    expect(screen.queryByTestId('itinerary-edit-dirty')).toBeNull();

    // 「重试」把回滚掉的那份改动重新提交一次（这次会成功），界面随即显示新文本。
    fireEvent.click(screen.getByTestId('itinerary-edit-retry'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(saveMock).toHaveBeenCalledTimes(2);
    expect(saveMock.mock.calls[1]![0].ops).toEqual([
      { op: 'setSlotText', day_no: 1, slot: 'morning', text: '改成了一句会失败的话' },
    ]);
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('改成了一句会失败的话');
    expect(screen.queryByTestId('itinerary-edit-error')).toBeNull();
  });
});
