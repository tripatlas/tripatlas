import { withTestServices } from './support/webHarness';
/**
 * 就地编辑：自动暂存快照 + 完成编辑封存编号版本。
 * ---------------------------------------------------------------
 * 验收口径（规格 版本合并 / 快照）：
 * - 连续改动只在**最后一次改动 30 秒后**自动暂存为**未封存快照**（`mode = 'snapshot'`）：
 *   不占版本号、不进版本列表、不产生编号版本；
 * - 点「完成编辑」才把当前内容封存为一个编号版本（`source = 'manual'`），
 *   内容没变则不生成版本；
 * - 当前生效内容是快照时，顶部常驻「当前内容有未封存的修改」并提供「保存为版本」。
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
const { saveItineraryVersion, restoreItineraryVersion } = await import('../src/services/http/onlineApi');
const { DEFAULT_MERGE_WINDOW_MS, EDIT_SAVE_NOTE } = await import('@tripatlas/ui/online');
const { DAY_NOTE_INPUT_TESTID, TEXT_INPUT_TESTID } = await import('@tripatlas/ui/online');
const {
  buildEditTrip,
  buildEditTripV1,
  compileEditTrip,
  enterEditMode,
  makePermissions,
  makePlan,
  makeShell,
  makeVersion,
  textHostOfEid,
} = await import('./support/editHarness');

const saveMock = vi.mocked(saveItineraryVersion);
const restoreMock = vi.mocked(restoreItineraryVersion);

/** 渲染行程 Tab 并进入编辑模式。 */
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

/** 把挂起的 Promise 队列刷完。 */
async function flushAsync(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('自动暂存为快照 + 完成编辑封存版本', () => {
  it('连续改 5 处 → 防抖只在最后一次改动 30 秒后暂存 1 次快照，不产生版本', async () => {
    vi.useFakeTimers();
    saveMock.mockClear();
    restoreMock.mockClear();
    const { container } = renderTab();

    // 每次改动间隔 4 秒（防抖重新计时）。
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

    // 此时 t = 20 秒：5 处改动都在本地缓冲里，没有发任何请求。
    expect(saveMock).toHaveBeenCalledTimes(0);
    expect(screen.getByTestId('itinerary-edit-dirty').textContent).toContain('30 秒内自动暂存');

    // 从第一次改动起算的固定窗口（t = 30s）已过：防抖会续期，仍未发请求。
    await act(async () => {
      vi.advanceTimersByTime(10000);
    });
    expect(saveMock).toHaveBeenCalledTimes(0);

    // 最后一次改动（t = 16s）+ 30s = t = 46s 到期 → 暂存 1 次快照。
    await act(async () => {
      vi.advanceTimersByTime(19000);
    });
    await flushAsync();

    expect(saveMock).toHaveBeenCalledTimes(1);
    const payload = saveMock.mock.calls[0]![0];
    expect(payload.mode).toBe('snapshot');
    expect(payload.source).toBe('manual');
    expect(payload.note).toBeUndefined();
    expect(payload.baseVersionId).toBe('iv_1');
    expect(payload.expectedActiveVersionId).toBe('iv_1');
    const savedView = compileEditTrip(payload.trip as Parameters<typeof compileEditTrip>[0]);
    expect(savedView.days[0]!.slots.morning).toBe('清早飞大理');
    expect(savedView.days[0]!.slots.afternoon).toBe('午后入住');
    expect(savedView.days[0]!.note).toBe('记得带外套与防晒');
    expect(savedView.meals['m1-lunch']!.text).toBe('过桥米线');
    expect(savedView.days[1]!.title).toBe('2/6 洱海骑行');
    // 快照成功后本地不再有待暂存改动；没有调用历史回退。
    expect(screen.queryByTestId('itinerary-edit-dirty')).toBeNull();
    expect(restoreMock).not.toHaveBeenCalled();
    // 没有封存编号版本。
    expect(screen.queryByTestId('itinerary-edit-saved')).toBeNull();

    // 点「完成编辑」→ 封存为编号版本（不带 mode = snapshot）。
    fireEvent.click(screen.getByTestId('itinerary-edit-toggle'));
    await flushAsync();
    expect(saveMock).toHaveBeenCalledTimes(2);
    const sealPayload = saveMock.mock.calls[1]![0];
    const snapSaved = (await saveMock.mock.results[0]!.value) as { id: string };
    const sealSaved = (await saveMock.mock.results[1]!.value) as { version_no: number };
    expect(sealPayload.mode).toBeUndefined();
    expect(sealPayload.source).toBe('manual');
    expect(sealPayload.note).toBe(EDIT_SAVE_NOTE);
    expect(sealPayload.baseVersionId).toBe(snapSaved.id);
    expect(sealPayload.expectedActiveVersionId).toBe(snapSaved.id);
    expect(compileEditTrip(sealPayload.trip as Parameters<typeof compileEditTrip>[0]).days[0]!.slots.morning).toBe(
      '清早飞大理',
    );
    expect(screen.getByTestId('itinerary-edit-saved').textContent).toContain(
      `已保存为 v${sealSaved.version_no}`,
    );
    expect(screen.getByTestId('itinerary-edit-toggle').textContent).toContain('编辑行程');
  });

  it('快照后又改 → 重新防抖，30 秒后再暂存第 2 个快照', async () => {
    vi.useFakeTimers();
    saveMock.mockClear();
    const { container } = renderTab();

    commitText(container, 'day:1:slot:morning', '第一次改动');
    await act(async () => {
      vi.advanceTimersByTime(DEFAULT_MERGE_WINDOW_MS);
    });
    await flushAsync();
    expect(saveMock).toHaveBeenCalledTimes(1);
    const firstSaved = (await saveMock.mock.results[0]!.value) as { id: string };
    expect(saveMock.mock.calls[0]![0].mode).toBe('snapshot');

    commitText(container, 'day:2:slot:morning', '第二次改动');
    await act(async () => {
      vi.advanceTimersByTime(DEFAULT_MERGE_WINDOW_MS - 1);
    });
    expect(saveMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    await flushAsync();
    expect(saveMock).toHaveBeenCalledTimes(2);
    const second = saveMock.mock.calls[1]![0];
    expect(second.mode).toBe('snapshot');
    expect(second.baseVersionId).toBe(firstSaved.id);
    expect(second.expectedActiveVersionId).toBe(firstSaved.id);
    // 第 2 天上午只有景区步骤，编译器会在正文后补地点名。
    expect(compileEditTrip(second.trip as Parameters<typeof compileEditTrip>[0]).days[1]!.slots.morning).toBe(
      '第二次改动（洱海生态廊道）',
    );
  });

  it('打开编辑但没改任何内容 → 直接完成编辑不发请求、不生成版本', async () => {
    saveMock.mockClear();
    const { container } = renderTab();
    expect(container.querySelector('.daycard')).not.toBeNull();

    fireEvent.click(screen.getByTestId('itinerary-edit-toggle'));
    await flushAsync();

    expect(saveMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('itinerary-edit-saved')).toBeNull();
    expect(screen.getByTestId('itinerary-edit-toggle').textContent).toContain('编辑行程');
  });

  it('更改后又撤销回原样 → 完成编辑不生成版本', async () => {
    saveMock.mockClear();
    const { container } = renderTab();

    commitText(container, 'day:1:slot:morning', '临时改动');
    fireEvent.click(screen.getByTestId('itinerary-edit-undo'));
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('飞往大理');
    await flushAsync();

    fireEvent.click(screen.getByTestId('itinerary-edit-toggle'));
    await flushAsync();
    expect(saveMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('itinerary-edit-toggle').textContent).toContain('编辑行程');
  });

  it('当前生效内容是快照 → 顶部显示未封存横幅，点「保存为版本」封存为编号版本', async () => {
    saveMock.mockClear();
    const v1 = makeVersion(buildEditTrip());
    const snapshotTrip = buildEditTripV1();
    const snapshot: typeof v1 = {
      ...v1,
      id: 'iv_snap_active',
      kind: 'snapshot',
      version_no: 0,
      source: 'manual',
      derived_from_version_id: 'iv_1',
      trip: snapshotTrip,
      data: compileEditTrip(snapshotTrip),
      is_active: true,
    };
    const baseShell = makeShell(v1);
    const shell = {
      ...baseShell,
      state: {
        ...baseShell.state,
        versions: [v1],
        version: snapshot,
        versionId: snapshot.id,
        activeVersion: snapshot,
        isViewingHistory: false,
      },
    };
    render(
      <ItineraryTab planId="plan_edit" plan={makePlan()} permissions={makePermissions(true)} shell={shell} />,
    );

    const banner = screen.getByTestId('itinerary-unsealed-banner');
    expect(banner.textContent).toContain('当前内容有未封存的修改');
    expect(banner.textContent).toContain('基于 v1');

    fireEvent.click(screen.getByTestId('itinerary-seal-button'));
    await flushAsync();

    expect(saveMock).toHaveBeenCalledTimes(1);
    const payload = saveMock.mock.calls[0]![0];
    const sealed = (await saveMock.mock.results[0]!.value) as { version_no: number };
    expect(payload.mode).toBeUndefined();
    expect(payload.note).toBe(EDIT_SAVE_NOTE);
    expect(payload.baseVersionId).toBe('iv_snap_active');
    expect(payload.expectedActiveVersionId).toBe('iv_snap_active');
    expect(screen.getByTestId('itinerary-edit-saved').textContent).toContain(
      `已保存为 v${sealed.version_no}`,
    );
  });
});
