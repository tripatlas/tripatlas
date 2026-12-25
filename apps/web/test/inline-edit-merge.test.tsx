import { withTestServices } from './support/webHarness';
/**
 * 就地编辑：短防抖自动保存快照。
 * ---------------------------------------------------------------
 * 验收口径：
 * - 连续改动只在最后一次改动后约 350ms 自动保存为快照（`mode = 'snapshot'`）：
 *   不占版本号、不生成编号版本、没有封存 / 保存为版本按钮；
 * - 保存后再次改动重新防抖，并以上一个快照为基线保存第 2 个快照；
 * - 内容改回原样或没有改动时不发保存请求。
 *
 * 【为什么用假计时器】防抖窗口不能真等。`useItineraryEditing` 的缺省计时器是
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
const { AUTOSAVE_DEBOUNCE_MS } = await import('@tripatlas/ui/online');
const { DAY_NOTE_INPUT_TESTID, TEXT_INPUT_TESTID } = await import('@tripatlas/ui/online');
const {
  buildEditTrip,
  buildEditTripV1,
  compileEditTrip,
  makePermissions,
  makePlan,
  makeShell,
  makeVersion,
  textHostOfEid,
} = await import('./support/editHarness');

const saveMock = vi.mocked(saveItineraryVersion);
const restoreMock = vi.mocked(restoreItineraryVersion);

/** 渲染行程 Tab（写权限点「编辑」进入编辑态）。 */
function renderTab(): { container: HTMLElement } {
  const version = makeVersion(buildEditTrip());
  const shell = makeShell(version);
  const utils = render(
    <ItineraryTab planId="plan_edit" plan={makePlan()} permissions={makePermissions(true)} shell={shell} />,
  );
  fireEvent.click(screen.getByTestId('itinerary-edit-toggle'));
  return utils;
}

/**
 * 改一处正文（提交点：单行回车 / 多行失焦）。
 *
 * @param container 查询根
 * @param eid 锚点
 * @param text 新文本
 */
function commitText(container: HTMLElement, eid: string, text: string): void {
  fireEvent.click(textHostOfEid(container, eid));
  fireEvent.click(screen.getByTestId('ti-inline-edit-trigger'));
  if (/^day:\d+:note$/.test(eid)) {
    const noteInput = screen.getByTestId(DAY_NOTE_INPUT_TESTID) as HTMLTextAreaElement;
    fireEvent.change(noteInput, { target: { value: text } });
    fireEvent.blur(noteInput);
    return;
  }
  const input = screen.getByTestId(TEXT_INPUT_TESTID) as HTMLInputElement;
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: 'Enter' });
}

/** 把挂起的 Promise 队列刷完。 */
async function flushAsync(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  });
}

afterEach(() => {
  vi.useRealTimers();
  saveMock.mockClear();
});

describe('自动保存快照（短防抖，不产生编号版本）', () => {
  it('连续改 5 处 → 只在最后一次改动后 350ms 保存 1 次快照，不产生版本 / 封存 UI', async () => {
    vi.useFakeTimers();
    saveMock.mockClear();
    restoreMock.mockClear();
    const { container } = renderTab();

    // 每次改动间隔 100ms（未到防抖窗口，重新计时）。
    const edits: Array<[string, string]> = [
      ['day:1:slot:morning', '清早飞大理'],
      ['day:1:slot:afternoon', '午后入住'],
      ['day:1:note', '记得带外套与防晒'],
      ['day:2:title', '2/6 洱海骑行'],
      ['day:1:meal:lunch', '过桥米线'],
    ];
    for (const [eid, text] of edits) {
      commitText(container, eid, text);
      await act(async () => {
        vi.advanceTimersByTime(100);
      });
    }

    // 5 处改动都在本地缓冲里，保存条显示「保存中…」，没有发任何请求。
    expect(saveMock).toHaveBeenCalledTimes(0);
    expect(screen.getByTestId('itinerary-edit-saving').textContent).toBe('保存中…');
    expect(screen.queryByTestId('itinerary-edit-dirty')).toBeNull();
    expect(screen.getByTestId('itinerary-edit-toggle').getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByTestId('itinerary-seal-button')).toBeNull();

    // 最后一次改动 + 50ms（t = 500ms，距最后一次改动 100ms）仍未到期。
    await act(async () => {
      vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS - 100 - 1);
    });
    expect(saveMock).toHaveBeenCalledTimes(0);

    // 最后 1ms 到期 → 保存 1 次快照。
    await act(async () => {
      vi.advanceTimersByTime(1);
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
    // 快照成功后显示已保存；没有调用历史回退，也没有封存 / 版本号 UI。
    expect(screen.getByTestId('itinerary-edit-saved').textContent).toBe('已保存');
    expect(restoreMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('itinerary-edit-toggle').getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByText(/已保存为 v\d+/)).toBeNull();
    expect(screen.queryByText('保存为版本')).toBeNull();
    expect(screen.queryByText('完成编辑')).toBeNull();

    // 再次推进时间不会重复保存。
    await act(async () => {
      vi.advanceTimersByTime(60000);
    });
    await flushAsync();
    expect(saveMock).toHaveBeenCalledTimes(1);
  });

  it('快照后又改 → 重新防抖，再保存第 2 个快照并以上一个快照为基线', async () => {
    vi.useFakeTimers();
    saveMock.mockClear();
    const { container } = renderTab();

    commitText(container, 'day:1:slot:morning', '第一次改动');
    await act(async () => {
      vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);
    });
    await flushAsync();
    expect(saveMock).toHaveBeenCalledTimes(1);
    const firstSaved = (await saveMock.mock.results[0]!.value) as { id: string };
    expect(saveMock.mock.calls[0]![0].mode).toBe('snapshot');
    expect(screen.getByTestId('itinerary-edit-saved').textContent).toBe('已保存');

    commitText(container, 'day:2:slot:morning', '第二次改动');
    await act(async () => {
      vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS - 1);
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
    // 时段总览是一段独立描述：不拼接步骤正文，也不自动补地点后缀。
    expect(second.trip).toBeTruthy();
    const secondTrip = second.trip!;
    expect(secondTrip.days[1]?.slot_overviews?.morning).toBe('第二次改动');
    expect(compileEditTrip(secondTrip).days[1]!.slots.morning).toBe('第二次改动');
  });

  it('打开输入框但没改任何内容 → 失焦提交不发请求，也不出现保存提示', async () => {
    vi.useFakeTimers();
    saveMock.mockClear();
    const { container } = renderTab();
    expect(container.querySelector('.daycard')).not.toBeNull();

    fireEvent.click(textHostOfEid(container, 'day:1:slot:morning'));
    fireEvent.click(screen.getByTestId('ti-inline-edit-trigger'));
    const input = screen.getByTestId(TEXT_INPUT_TESTID) as HTMLInputElement;
    fireEvent.keyDown(input, { key: 'Enter' });
    await act(async () => {
      vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);
    });
    await flushAsync();

    expect(saveMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('itinerary-edit-saved')).toBeNull();
  });

  it('更改后又撤销回原样 → 不保存快照', async () => {
    vi.useFakeTimers();
    saveMock.mockClear();
    const { container } = renderTab();

    commitText(container, 'day:1:slot:morning', '临时改动');
    fireEvent.click(screen.getByTestId('itinerary-edit-undo'));
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('飞往大理');
    await act(async () => {
      vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS * 2);
    });
    await flushAsync();

    expect(saveMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('itinerary-edit-saved')).toBeNull();
  });

  it('当前生效内容是快照 → 没有未封存横幅 / 保存为版本，仍直接编辑并自动保存快照', async () => {
    vi.useFakeTimers();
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
    const { container } = render(
      <ItineraryTab planId="plan_edit" plan={makePlan()} permissions={makePermissions(true)} shell={shell} />,
    );
    fireEvent.click(screen.getByTestId('itinerary-edit-toggle'));

    // 旧的「未封存 / 保存为版本 / 基于 v1」UI 全部移除。
    expect(screen.queryByTestId('itinerary-unsealed-banner')).toBeNull();
    expect(screen.queryByTestId('itinerary-seal-button')).toBeNull();
    expect(screen.queryByText(/未封存/)).toBeNull();
    expect(screen.queryByText('保存为版本')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-saved')).toBeNull();

    commitText(container, 'day:1:slot:morning', '快照也能直接改');
    await act(async () => {
      vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);
    });
    await flushAsync();

    expect(saveMock).toHaveBeenCalledTimes(1);
    const payload = saveMock.mock.calls[0]![0];
    expect(payload.mode).toBe('snapshot');
    expect(payload.note).toBeUndefined();
    expect(payload.baseVersionId).toBe('iv_snap_active');
    expect(payload.expectedActiveVersionId).toBe('iv_snap_active');
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('快照也能直接改');
    expect(screen.getByTestId('itinerary-edit-saved').textContent).toBe('已保存');
  });
});
