import { withTestServices } from './support/webHarness';
/**
 * 文字级就地编辑（点正文 → 原地输入 → 回车 / Esc）。
 * ---------------------------------------------------------------
 * 验收口径（规格 文字级）：
 * - 点时段正文 → 原地出现输入框；
 * - 输入 + `Enter` → 文本立刻更新（乐观，不等落库）；
 * - `Esc` → 不改。
 *
 * 【为什么断言 DOM 文本而不是 hook 状态】R-1 要求行程内容只由共享包渲染器画，
 * 所以"改动生效"的**唯一可信证据**是渲染器重新画出来的那段文本。
 */

import { describe, expect, it, vi } from 'vitest';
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
    saveItineraryVersion: vi.fn(async (input: { planId: string; ops?: unknown[]; source: string }) => {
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
    }),
    restoreItineraryVersion: vi.fn(async () => {
      throw new Error('本用例不涉及撤销');
    }),
  };
});

const { ItineraryTab: SharedItineraryTab } = await import('@tripatlas/ui/online');
const ItineraryTab = withTestServices(SharedItineraryTab);
const { saveItineraryVersion } = await import('../src/services/http/onlineApi');
const {
  DAY_NOTE_ADD_TESTID,
  DAY_NOTE_CANCEL_TESTID,
  DAY_NOTE_DELETE_TESTID,
  DAY_NOTE_INPUT_TESTID,
  DAY_NOTE_SAVE_TESTID,
  TEXT_INPUT_TESTID,
} = await import('@tripatlas/ui/online');
const { buildEditTrip, editTextByEid, enterEditMode, makePermissions, makePlan, makeShell, makeVersion, textHostOfEid } =
  await import('./support/editHarness');

/** 渲染行程 Tab（注入手工 shell + owner 权限）。 */
function renderTab() {
  const trip = buildEditTrip();
  const version = makeVersion(trip);
  const shell = makeShell(version);
  const utils = render(
    <ItineraryTab planId="plan_edit" plan={makePlan()} permissions={makePermissions(true)} shell={shell} />,
  );
  enterEditMode(utils.container);
  return { ...utils, trip, version, shell };
}

describe('文字级就地编辑', () => {
  it('点时段正文 → 出现输入框 → 输入 + 回车 → 文本立刻更新', () => {
    const { container } = renderTab();

    const host = textHostOfEid(container, 'day:1:slot:morning');
    expect(host.textContent).toBe('飞往大理');

    fireEvent.click(host);
    const input = screen.getByTestId(TEXT_INPUT_TESTID) as HTMLInputElement;
    expect(input.value).toBe('飞往大理');

    fireEvent.change(input, { target: { value: '清早飞往大理' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    // 输入框消失、正文变成新值（渲染器把新数据重新画出来）。
    expect(screen.queryByTestId(TEXT_INPUT_TESTID)).toBeNull();
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('清早飞往大理');
    // 顶部出现「未保存的改动」提示（说明只是进了本地缓冲，还没落库）。
    expect(screen.getByTestId('itinerary-edit-dirty').textContent).toContain('未保存的改动');
  });

  it('打开编辑但没改文字 → 回车提交不产生未保存改动', () => {
    const saveMock = vi.mocked(saveItineraryVersion);
    saveMock.mockClear();
    const { container } = renderTab();

    fireEvent.click(textHostOfEid(container, 'day:1:slot:morning'));
    const input = screen.getByTestId(TEXT_INPUT_TESTID) as HTMLInputElement;
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(screen.queryByTestId(TEXT_INPUT_TESTID)).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-dirty')).toBeNull();
    expect(saveMock).not.toHaveBeenCalled();
  });

  it('当天备注显示在日期标题下方、时间轴之前，带「备注」标签且不归入晚上时段', () => {
    const { container } = renderTab();
    const card = container.querySelector('article.daycard[data-d="1"]')!;
    const header = card.querySelector('[data-day-head]')!;
    const row = card.querySelector('[data-day-note-row]')!;
    const slots = card.querySelector('.slots')!;
    expect(header.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(row.compareDocumentPosition(slots) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(row.querySelector('.daynote-label')?.textContent).toBe('备注');
    expect(row.querySelector('.daynote')?.textContent).toBe('带外套');
    expect(card.querySelector('[data-live-group="evening"]')?.textContent).not.toContain('带外套');
  });

  it('Esc 取消 → 文本保持原样', () => {
    const { container } = renderTab();

    const host = textHostOfEid(container, 'day:1:note');
    fireEvent.click(host);
    const input = screen.getByTestId(DAY_NOTE_INPUT_TESTID) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '这段不要了' } });
    fireEvent.keyDown(input, { key: 'Escape' });

    expect(screen.queryByTestId(DAY_NOTE_INPUT_TESTID)).toBeNull();
    expect(textHostOfEid(container, 'day:1:note').textContent).toBe('带外套');
    // 取消不算改动 → 没有"未保存"提示。
    expect(screen.queryByTestId('itinerary-edit-dirty')).toBeNull();
  });

  it('餐食 / 当日标题可编辑；备注改为多行编辑器并可清空', () => {
    const { container } = renderTab();

    // 餐食：失焦提交
    fireEvent.click(textHostOfEid(container, 'day:1:meal:lunch'));
    const mealInput = screen.getByTestId(TEXT_INPUT_TESTID) as HTMLInputElement;
    fireEvent.change(mealInput, { target: { value: '过桥米线' } });
    fireEvent.blur(mealInput);
    expect(textHostOfEid(container, 'day:1:meal:lunch').textContent).toBe('过桥米线');

    // 当日标题
    editTextByEid(container, 'day:2:title', '2/6 洱海骑行');
    expect(textHostOfEid(container, 'day:2:title').textContent).toBe('2/6 洱海骑行');

    // 备注：多行编辑 + Ctrl+Enter 保存 + 清空删除
    const host = textHostOfEid(container, 'day:1:note');
    fireEvent.click(host);
    const noteInput = screen.getByTestId(DAY_NOTE_INPUT_TESTID) as HTMLTextAreaElement;
    expect(noteInput.value).toBe('带外套');
    fireEvent.change(noteInput, { target: { value: '带外套\n晚上降温' } });
    fireEvent.keyDown(noteInput, { key: 'Enter', ctrlKey: true });
    expect(textHostOfEid(container, 'day:1:note').textContent).toBe('带外套\n晚上降温');

    fireEvent.click(textHostOfEid(container, 'day:1:note'));
    const clearInput = screen.getByTestId(DAY_NOTE_INPUT_TESTID) as HTMLTextAreaElement;
    fireEvent.change(clearInput, { target: { value: '   ' } });
    fireEvent.click(screen.getByTestId(DAY_NOTE_SAVE_TESTID));
    expect(container.querySelector('[data-eid="day:1:note"]')).toBeNull();
  });

  it('没有备注的一天可以点「＋ 备注」新增、取消与删除；取消不产生改动', () => {
    const { container } = renderTab();

    // 第 2 天原本没有备注，日期标题下方没有备注条，页脚出现「＋ 备注」入口
    const day2Card = container.querySelector('article.daycard[data-d="2"]')!;
    expect(day2Card.querySelector('[data-day-note-row]')).toBeNull();
    const addNote = day2Card.querySelector<HTMLElement>(`[data-testid="${DAY_NOTE_ADD_TESTID}"]`);
    expect(addNote).not.toBeNull();
    fireEvent.click(addNote!);
    const editor = screen.getByTestId(DAY_NOTE_INPUT_TESTID) as HTMLTextAreaElement;
    expect(editor.value).toBe('');
    // 取消：编辑器关闭，仍没有备注
    fireEvent.change(editor, { target: { value: '临时内容' } });
    fireEvent.click(screen.getByTestId(DAY_NOTE_CANCEL_TESTID));
    expect(screen.queryByTestId(DAY_NOTE_INPUT_TESTID)).toBeNull();
    expect(container.querySelector('[data-eid="day:2:note"]')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-dirty')).toBeNull();

    // 再次打开并保存多行备注
    fireEvent.click(addNote!);
    const input = screen.getByTestId(DAY_NOTE_INPUT_TESTID) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'D2 晚上八点集合\n带身份证' } });
    fireEvent.click(screen.getByTestId(DAY_NOTE_SAVE_TESTID));
    expect(textHostOfEid(container, 'day:2:note').textContent).toBe('D2 晚上八点集合\n带身份证');
    expect(screen.getByTestId('itinerary-edit-dirty').textContent).toContain('未保存的改动');

    // 删除备注
    fireEvent.click(textHostOfEid(container, 'day:2:note'));
    fireEvent.click(screen.getByTestId(DAY_NOTE_DELETE_TESTID));
    expect(container.querySelector('[data-eid="day:2:note"]')).toBeNull();
  });

  it('无编辑权限（participant）不注入备注入口，点击备注也不会进入编辑', () => {
    const version = makeVersion(buildEditTrip());
    const shell = makeShell(version);
    const { container } = render(
      <ItineraryTab
        planId="plan_edit"
        plan={makePlan()}
        permissions={makePermissions(false, 'participant')}
        shell={shell}
      />,
    );
    expect(container.querySelector(`[data-testid="${DAY_NOTE_ADD_TESTID}"]`)).toBeNull();
    fireEvent.click(textHostOfEid(container, 'day:1:note'));
    expect(screen.queryByTestId(DAY_NOTE_INPUT_TESTID)).toBeNull();
  });

  it('停在文字输入框时直接单击「完成编辑」一次就生效并保存（不丢第一次点击）', async () => {
    const saveMock = vi.mocked(saveItineraryVersion);
    saveMock.mockClear();
    const { container } = renderTab();

    fireEvent.click(textHostOfEid(container, 'day:1:slot:morning'));
    const input = screen.getByTestId(TEXT_INPUT_TESTID) as HTMLInputElement;
    expect(input).toBe(document.activeElement);
    fireEvent.change(input, { target: { value: '清早飞往大理' } });

    // 不按 Enter：直接点「完成编辑」。焦点仍在输入框，第一次点击就必须提交并退出编辑态。
    const toggle = screen.getByTestId('itinerary-edit-toggle');
    fireEvent.mouseDown(toggle);
    fireEvent.click(toggle);

    await waitFor(() => {
      expect(screen.getByTestId('itinerary-edit-toggle').textContent).toContain('编辑行程');
      expect(screen.queryByTestId('itinerary-edit-dirty')).toBeNull();
    });
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('itinerary-edit-toggle').getAttribute('aria-pressed')).toBe('false');
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('清早飞往大理');
  });

  it('停在备注输入框时直接单击「完成编辑」一次就保存备注（不丢第一次点击）', async () => {
    const saveMock = vi.mocked(saveItineraryVersion);
    saveMock.mockClear();
    const { container } = renderTab();

    const addNote = container.querySelector<HTMLElement>(
      `article.daycard[data-d="2"] [data-testid="${DAY_NOTE_ADD_TESTID}"]`,
    );
    fireEvent.click(addNote!);
    const input = screen.getByTestId(DAY_NOTE_INPUT_TESTID) as HTMLTextAreaElement;
    expect(input).toBe(document.activeElement);
    fireEvent.change(input, { target: { value: 'D2 晚上八点集合' } });

    const toggle = screen.getByTestId('itinerary-edit-toggle');
    fireEvent.mouseDown(toggle);
    fireEvent.click(toggle);

    await waitFor(() => {
      expect(screen.getByTestId('itinerary-edit-toggle').textContent).toContain('编辑行程');
      expect(screen.queryByTestId('itinerary-edit-dirty')).toBeNull();
    });
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(textHostOfEid(container, 'day:2:note').textContent).toBe('D2 晚上八点集合');
  });

  it('地点 chip 与交通段不进入文字编辑（结构 / 属性级）', () => {
    const { container } = renderTab();
    const spot = container.querySelector('.spot[data-key="p3"]');
    expect(spot).not.toBeNull();
    fireEvent.click(spot!);
    expect(screen.queryByTestId(TEXT_INPUT_TESTID)).toBeNull();
  });
});
