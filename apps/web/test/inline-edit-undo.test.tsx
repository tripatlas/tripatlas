import { withTestServices } from './support/webHarness';
/**
 * 保存成功后「撤销」。
 * ---------------------------------------------------------------
 * 验收口径（规格 撤销）：全局提供「撤销」，撤销**复用 的回退语义** ——
 * 把保存前那一版重新落成一个新版本（`source = 'restore'`），不做原地回退、
 * 不删版本（否则「当前 = 版本号最大」这条不变量会失效）。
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
      async (input: { planId: string; ops?: unknown[]; source: string }) => {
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
    restoreItineraryVersion: vi.fn(
      async (planId: string, from: { id: string; version_no: number; data: unknown }) => ({
        id: `iv_restored_${from.id}`,
        plan_id: planId,
        version_no: 20,
        data: from.data,
        phases: [],
        created_at: '2031-05-01T00:00:00.000Z',
        source: 'restore',
        note: `回退自 v${from.version_no}`,
      }),
    ),
  };
});

const { ItineraryTab: SharedItineraryTab } = await import('@tripatlas/ui/online');
const ItineraryTab = withTestServices(SharedItineraryTab);
const { saveItineraryVersion, restoreItineraryVersion } = await import('../src/services/http/onlineApi');
const { DEFAULT_MERGE_WINDOW_MS } = await import('@tripatlas/ui/online');
const { TEXT_INPUT_TESTID } = await import('@tripatlas/ui/online');
const { buildEditTrip, enterEditMode, makePermissions, makePlan, makeShell, makeVersion, textHostOfEid } =
  await import('./support/editHarness');

const saveMock = vi.mocked(saveItineraryVersion);
const restoreMock = vi.mocked(restoreItineraryVersion);

afterEach(() => vi.useRealTimers());

describe('撤销', () => {
  it('保存成功 → 出现「撤销」→ 点击后按版本回退（restore），按钮消失', async () => {
    vi.useFakeTimers();
    saveMock.mockClear();
    restoreMock.mockClear();

    const version = makeVersion(buildEditTrip());
    const shell = makeShell(version);
    const { container } = render(
      <ItineraryTab planId="plan_edit" plan={makePlan()} permissions={makePermissions(true)} shell={shell} />,
    );

    // 保存前没有撤销入口。
    expect(screen.queryByTestId('itinerary-edit-undo')).toBeNull();

    enterEditMode(container);
    fireEvent.click(textHostOfEid(container, 'day:1:slot:morning'));
    const input = screen.getByTestId(TEXT_INPUT_TESTID) as HTMLInputElement;
    fireEvent.change(input, { target: { value: '清早飞大理' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await act(async () => {
      vi.advanceTimersByTime(DEFAULT_MERGE_WINDOW_MS);
    });

    expect(saveMock).toHaveBeenCalledTimes(1);
    // 「已保存 vN」+「撤销」出现。
    expect(screen.getByTestId('itinerary-edit-saved').textContent).toContain('已保存 v11');
    const undoButton = screen.getByTestId('itinerary-edit-undo');

    fireEvent.click(undoButton);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // 撤销 = 以「保存前那一版」为内容再落一个新版本。
    expect(restoreMock).toHaveBeenCalledTimes(1);
    expect(restoreMock.mock.calls[0]![0]).toBe('plan_edit');
    expect(restoreMock.mock.calls[0]![1].id).toBe(version.id);
    // 撤销入口用掉就消失（`canUndo` 归零），不会让人连点两次把历史搅乱。
    expect(screen.queryByTestId('itinerary-edit-undo')).toBeNull();
  });
});
