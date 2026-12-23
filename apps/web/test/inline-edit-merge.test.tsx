import { withTestServices } from './support/webHarness';
/**
 * 30 秒窗口合并（连续改 5 处 → 只落 1 个版本）。
 * ---------------------------------------------------------------
 * 验收口径（规格 版本合并）：
 * - 从**第一次**改动开始计时；
 * - 窗口内的连续改动合并成**一个**版本（`source = 'manual'`）；
 * - 窗口到期才落库，落库前一直是本地缓冲（界面已有改动，但版本列表没变）。
 *
 * 【为什么用假计时器】30 秒不能真等。`useItineraryEditing` 的缺省计时器是
 * 运行时取 `globalThis.setTimeout`，因此 `vi.useFakeTimers` 能精确接管。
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
      async (input: { planId: string; ops?: unknown[]; source: string; note?: string }) => {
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
          note: input.note,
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
const { DEFAULT_MERGE_WINDOW_MS, EDIT_SAVE_NOTE } = await import('@tripatlas/ui/online');
const { DAY_NOTE_INPUT_TESTID, TEXT_INPUT_TESTID } = await import('@tripatlas/ui/online');
const { buildEditTrip, enterEditMode, makePermissions, makePlan, makeShell, makeVersion, textHostOfEid } =
  await import('./support/editHarness');

const saveMock = vi.mocked(saveItineraryVersion);

/** 渲染行程 Tab。 */
function renderTab(): { container: HTMLElement } {
  const version = makeVersion(buildEditTrip());
  const shell = makeShell(version);
  const utils = render(
    <ItineraryTab planId="plan_edit" plan={makePlan()} permissions={makePermissions(true)} shell={shell} />,
  );
  enterEditMode(utils.container);
  return utils;
}

/**
 * 改一处正文（提交点：回车）。
 *
 * @param container 查询根
 * @param eid 锚点
 * @param text 新文本
 */
function commitText(container: HTMLElement, eid: string, text: string): void {
  fireEvent.click(textHostOfEid(container, eid));
  if (/^day:\d+:note$/.test(eid)) {
    const noteInput = screen.getByTestId(DAY_NOTE_INPUT_TESTID) as HTMLTextAreaElement;
    fireEvent.change(noteInput, { target: { value: text } });
    fireEvent.keyDown(noteInput, { key: 'Enter', ctrlKey: true });
    return;
  }
  const input = screen.getByTestId(TEXT_INPUT_TESTID) as HTMLInputElement;
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: 'Enter' });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('30 秒窗口合并为一个版本', () => {
  it('连续改 5 处（总计不到 30 秒）→ saveItineraryVersion 只被调用 1 次，source = manual', async () => {
    vi.useFakeTimers();
    saveMock.mockClear();
    const { container } = renderTab();

    // 第 1 处开窗，之后每次隔几秒（窗口从第一次改动起算，不顺延重启）。
    commitText(container, 'day:1:slot:morning', '清早飞大理');
    await act(async () => {
      vi.advanceTimersByTime(4000);
    });
    commitText(container, 'day:1:slot:afternoon', '午后入住');
    await act(async () => {
      vi.advanceTimersByTime(4000);
    });
    commitText(container, 'day:1:note', '记得带外套与防晒');
    await act(async () => {
      vi.advanceTimersByTime(4000);
    });
    commitText(container, 'day:2:title', '2/6 洱海骑行');
    await act(async () => {
      vi.advanceTimersByTime(4000);
    });
    commitText(container, 'day:1:meal:lunch', '过桥米线');
    await act(async () => {
      vi.advanceTimersByTime(4000);
    });

    // 已过 20 秒：5 处改动都在缓冲里，一个版本都没落。
    expect(saveMock).toHaveBeenCalledTimes(0);
    expect(screen.getByTestId('itinerary-edit-dirty').textContent).toContain('30 秒后合并为一个版本');

    // 推到 30 秒 → 落库一次。
    await act(async () => {
      vi.advanceTimersByTime(DEFAULT_MERGE_WINDOW_MS - 20000);
    });

    expect(saveMock).toHaveBeenCalledTimes(1);
    const payload = saveMock.mock.calls[0]![0];
    expect(payload.source).toBe('manual');
    expect(payload.note).toBe(EDIT_SAVE_NOTE);
    // 五处改动以 TripOp 列表提交，落在同一个版本里（服务端对基准 v1 应用同一批 ops）。
    expect(payload.ops && payload.ops.length).toBe(5);
    expect(payload.baseVersionId).toBe('iv_1');
    const { applyTripOps } = await import('@tripatlas/core');
    const { buildEditTripV1, compileEditTrip } = await import('./support/editHarness');
    const saved = compileEditTrip(applyTripOps(buildEditTripV1(), payload.ops ?? []));
    expect(saved.days[0]!.slots.morning).toBe('清早飞大理');
    expect(saved.days[0]!.slots.afternoon).toBe('午后入住');
    expect(saved.days[0]!.note).toBe('记得带外套与防晒');
    expect(saved.meals['m1-lunch']!.text).toBe('过桥米线');
    expect(saved.days[1]!.title).toBe('2/6 洱海骑行');

    // 落库后缓冲清空，「未保存」提示消失。
    expect(screen.queryByTestId('itinerary-edit-dirty')).toBeNull();
  });

  it('落库后又改 → 开一个新窗口，产生第 2 个版本', async () => {
    vi.useFakeTimers();
    saveMock.mockClear();
    const { container } = renderTab();

    commitText(container, 'day:1:slot:morning', '第一次改动');
    await act(async () => {
      vi.advanceTimersByTime(DEFAULT_MERGE_WINDOW_MS);
    });
    expect(saveMock).toHaveBeenCalledTimes(1);

    commitText(container, 'day:2:slot:morning', '第二次改动');
    await act(async () => {
      vi.advanceTimersByTime(DEFAULT_MERGE_WINDOW_MS);
    });
    expect(saveMock).toHaveBeenCalledTimes(2);
    const second = saveMock.mock.calls[1]![0];
    const { applyTripOps } = await import('@tripatlas/core');
    const { buildEditTripV1, compileEditTrip } = await import('./support/editHarness');
    // 第 2 天上午只有景区步骤，编译器会在正文后补地点名。
    expect(compileEditTrip(applyTripOps(buildEditTripV1(), second.ops ?? [])).days[1]!.slots.morning).toBe(
      '第二次改动（洱海生态廊道）',
    );
  });
});
