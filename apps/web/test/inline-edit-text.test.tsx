import { withTestServices } from './support/webHarness';
/**
 * 文字级就地编辑（点正文 → 原地输入 → 回车 / 失焦提交）。
 * ---------------------------------------------------------------
 * 验收口径：
 * - 有写权限时直接点时段正文 → 原地出现输入框；
 * - 输入 + `Enter`（单行）→ 文本立刻更新（乐观，不等落库），随后自动保存快照；
 * - 失焦同样提交；不再有 Ctrl/⌘+Enter 保存或 Esc 取消 / 还原；
 * - 当天备注为多行编辑器：失焦保存，无保存 / 取消按钮。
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
      }) => {
        seq += 1;
        const { mockSaveResult } = await import('./support/editHarness');
        return mockSaveResult(input as Parameters<typeof mockSaveResult>[0], seq);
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
const {
  AUTOSAVE_DEBOUNCE_MS,
  DAY_NOTE_ADD_TESTID,
  DAY_NOTE_DELETE_TESTID,
  DAY_NOTE_INPUT_TESTID,
  SLOT_STEPS_EDITOR_TESTID,
  SLOT_STEP_CANCEL_TESTID,
  SLOT_STEP_ERROR_TESTID,
  SLOT_STEP_INPUT_TESTID,
  SLOT_STEP_SAVE_TESTID,
  TEXT_INPUT_TESTID,
} = await import('@tripatlas/ui/online');
const {
  buildEditTrip,
  buildEditTripV1,
  editTextByEid,
  makePermissions,
  makePlan,
  makeShell,
  makeVersion,
  textHostOfEid,
} = await import('./support/editHarness');

/** 渲染行程 Tab（注入手工 shell + owner 权限）。 */
function renderTab() {
  const trip = buildEditTrip();
  const version = makeVersion(trip);
  const shell = makeShell(version);
  const utils = render(
    <ItineraryTab planId="plan_edit" plan={makePlan()} permissions={makePermissions(true)} shell={shell} />,
  );
  fireEvent.click(screen.getByTestId('itinerary-edit-toggle'));
  return { ...utils, trip, version, shell };
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('文字级就地编辑', () => {
  it('点时段正文 → 出现输入框 → 输入 + 回车 → 文本立刻更新，随后自动保存', async () => {
    vi.useFakeTimers();
    const saveMock = vi.mocked(saveItineraryVersion);
    saveMock.mockClear();
    const { container } = renderTab();

    const host = textHostOfEid(container, 'day:1:slot:morning');
    expect(host.textContent).toBe('飞往大理');

    fireEvent.click(host);
    fireEvent.click(screen.getByTestId('ti-inline-edit-trigger'));
    const input = screen.getByTestId(TEXT_INPUT_TESTID) as HTMLInputElement;
    expect(input.value).toBe('飞往大理');

    fireEvent.change(input, { target: { value: '清早飞往大理' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    // 输入框消失、正文变成新值（渲染器把新数据重新画出来）。
    expect(screen.queryByTestId(TEXT_INPUT_TESTID)).toBeNull();
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('清早飞往大理');
    // 自动保存已排队：保存条先显示「保存中…」，还没有发请求。
    expect(screen.getByTestId('itinerary-edit-saving').textContent).toBe('保存中…');
    expect(saveMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('itinerary-edit-dirty')).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);
    });
    await flushAsync();

    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(saveMock.mock.calls[0]![0].mode).toBe('snapshot');
    expect(screen.getByTestId('itinerary-edit-saved').textContent).toBe('已保存');
    expect(screen.queryByTestId('itinerary-edit-saving')).toBeNull();
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('清早飞往大理');
  });

  it('保存请求在途时显示「保存中…」，成功后显示「已保存」', async () => {
    vi.useFakeTimers();
    const { mockSaveResult } = await import('./support/editHarness');
    const saveMock = vi.mocked(saveItineraryVersion);
    saveMock.mockClear();
    let resolveSave: ((value: ReturnType<typeof mockSaveResult>) => void) | null = null;
    saveMock.mockImplementationOnce((input) => {
      return new Promise((resolve) => {
        resolveSave = () => resolve(mockSaveResult(input as Parameters<typeof mockSaveResult>[0], 1));
      });
    });

    const { container } = renderTab();
    fireEvent.click(textHostOfEid(container, 'day:1:slot:morning'));
    fireEvent.click(screen.getByTestId('ti-inline-edit-trigger'));
    const input = screen.getByTestId(TEXT_INPUT_TESTID) as HTMLInputElement;
    fireEvent.change(input, { target: { value: '清早飞大理' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await act(async () => {
      vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);
    });
    await flushAsync();
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('itinerary-edit-saving').textContent).toBe('保存中…');

    await act(async () => {
      resolveSave?.(null as never);
      await Promise.resolve();
    });
    await flushAsync();
    expect(screen.getByTestId('itinerary-edit-saved').textContent).toBe('已保存');
  });

  it('打开编辑但没改文字 → 回车提交不产生保存', async () => {
    vi.useFakeTimers();
    const saveMock = vi.mocked(saveItineraryVersion);
    saveMock.mockClear();
    const { container } = renderTab();

    fireEvent.click(textHostOfEid(container, 'day:1:slot:morning'));
    fireEvent.click(screen.getByTestId('ti-inline-edit-trigger'));
    const input = screen.getByTestId(TEXT_INPUT_TESTID) as HTMLInputElement;
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(screen.queryByTestId(TEXT_INPUT_TESTID)).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);
    });
    await flushAsync();
    expect(saveMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('itinerary-edit-saved')).toBeNull();
  });

  it('长段落文字编辑使用可自动增高的多行输入，保持原换行与高度', () => {
    const { container } = renderTab();
    fireEvent.click(textHostOfEid(container, 'day:1:slot:morning'));
    fireEvent.click(screen.getByTestId('ti-inline-edit-trigger'));

    const input = screen.getByTestId(TEXT_INPUT_TESTID) as HTMLTextAreaElement;
    expect(input.tagName).toBe('TEXTAREA');
    expect(input.style.whiteSpace).toBe('pre-wrap');
    expect(input.style.resize).toBe('none');

    Object.defineProperty(input, 'scrollHeight', { configurable: true, value: 132 });
    fireEvent.input(input, { target: { value: '很长的段落文字'.repeat(20) } });
    expect(input.style.height).toBe('132px');
  });

  it('当天备注显示在卡片最底部，带「备注」标签且不归入晚上时段', () => {
    const { container } = renderTab();
    const card = container.querySelector('article.daycard[data-d="1"]')!;
    const row = card.querySelector('[data-day-note-row]')!;
    const slots = card.querySelector('.slots')!;
    const foot = card.querySelector('.dayfoot')!;
    expect(card.lastElementChild).toBe(row);
    expect(slots.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(foot.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(row.querySelector('.daynote-label')?.textContent).toBe('备注');
    expect(row.querySelector('.daynote')?.textContent).toBe('带外套');
    expect(card.querySelector('[data-live-group="evening"]')?.textContent).not.toContain('带外套');
  });

  it('备注编辑器没有保存 / 取消按钮与 Esc 还原；失焦提交多行内容', async () => {
    const { container } = renderTab();

    const host = textHostOfEid(container, 'day:1:note');
    fireEvent.click(host);
    fireEvent.click(screen.getByTestId('ti-inline-edit-trigger'));
    const input = screen.getByTestId(DAY_NOTE_INPUT_TESTID) as HTMLTextAreaElement;
    // 备注编辑器失焦自动保存，不再出现保存 / 取消按钮。
    expect(container.querySelector('[data-testid="ti-edit-note-save"]')).toBeNull();
    expect(container.querySelector('[data-testid="ti-edit-note-cancel"]')).toBeNull();

    fireEvent.change(input, { target: { value: '带外套\n晚上降温' } });
    // Esc 不再取消 / 还原输入，也还没有提交。
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.getByTestId(DAY_NOTE_INPUT_TESTID)).toBeTruthy();
    expect(textHostOfEid(container, 'day:1:note').textContent).toBe('带外套');

    // Ctrl+Enter 也不再是保存快捷键；失焦才提交。
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
    expect(screen.getByTestId(DAY_NOTE_INPUT_TESTID)).toBeTruthy();

    fireEvent.blur(input);
    expect(screen.queryByTestId(DAY_NOTE_INPUT_TESTID)).toBeNull();
    expect(textHostOfEid(container, 'day:1:note').textContent).toBe('带外套\n晚上降温');
  });

  it('餐食 / 当日标题可编辑；备注失焦清空后删除', async () => {
    const { container } = renderTab();

    // 餐食：失焦提交
    fireEvent.click(textHostOfEid(container, 'day:1:meal:lunch'));
    fireEvent.click(screen.getByTestId('ti-inline-edit-trigger'));
    const mealInput = screen.getByTestId(TEXT_INPUT_TESTID) as HTMLInputElement;
    fireEvent.change(mealInput, { target: { value: '过桥米线' } });
    fireEvent.blur(mealInput);
    expect(textHostOfEid(container, 'day:1:meal:lunch').textContent).toBe('过桥米线');

    // 当日标题
    editTextByEid(container, 'day:2:title', '2/6 洱海骑行');
    expect(textHostOfEid(container, 'day:2:title').textContent).toBe('2/6 洱海骑行');

    // 备注：多行编辑 + 失焦保存 + 清空删除
    fireEvent.click(textHostOfEid(container, 'day:1:note'));
    fireEvent.click(screen.getByTestId('ti-inline-edit-trigger'));
    const noteInput = screen.getByTestId(DAY_NOTE_INPUT_TESTID) as HTMLTextAreaElement;
    expect(noteInput.value).toBe('带外套');
    fireEvent.change(noteInput, { target: { value: '带外套\n晚上降温' } });
    fireEvent.blur(noteInput);
    expect(textHostOfEid(container, 'day:1:note').textContent).toBe('带外套\n晚上降温');

    fireEvent.click(textHostOfEid(container, 'day:1:note'));
    fireEvent.click(screen.getByTestId('ti-inline-edit-trigger'));
    const clearInput = screen.getByTestId(DAY_NOTE_INPUT_TESTID) as HTMLTextAreaElement;
    fireEvent.change(clearInput, { target: { value: '   ' } });
    fireEvent.blur(clearInput);
    expect(container.querySelector('[data-eid="day:1:note"]')).toBeNull();
  });

  it('没有备注的一天可以点「添加备注」新增、失焦保存与删除', () => {
    const { container } = renderTab();

    // 第 2 天原本没有备注，页脚出现「添加备注」入口。
    const day2Card = container.querySelector('article.daycard[data-d="2"]')!;
    expect(day2Card.querySelector('[data-day-note-row]')).toBeNull();
    const addNote = day2Card.querySelector<HTMLElement>(`[data-testid="${DAY_NOTE_ADD_TESTID}"]`);
    expect(addNote).not.toBeNull();
    expect(addNote!.textContent).toBe('添加备注');
    fireEvent.click(addNote!);
    const editor = screen.getByTestId(DAY_NOTE_INPUT_TESTID) as HTMLTextAreaElement;
    expect(editor.value).toBe('');
    expect(day2Card.lastElementChild?.contains(editor)).toBe(true);
    // 不输入直接失焦：不产生备注。
    fireEvent.blur(editor);
    expect(screen.queryByTestId(DAY_NOTE_INPUT_TESTID)).toBeNull();
    expect(container.querySelector('[data-eid="day:2:note"]')).toBeNull();

    // 再次打开并失焦保存多行备注。
    fireEvent.click(addNote!);
    const input = screen.getByTestId(DAY_NOTE_INPUT_TESTID) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'D2 晚上八点集合\n带身份证' } });
    fireEvent.blur(input);
    expect(textHostOfEid(container, 'day:2:note').textContent).toBe('D2 晚上八点集合\n带身份证');

    // 删除备注。
    fireEvent.click(textHostOfEid(container, 'day:2:note'));
    fireEvent.click(screen.getByTestId('ti-inline-edit-trigger'));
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

  it('停在文字输入框时直接失焦只提交一次并保存（无需退出编辑模式）', async () => {
    vi.useFakeTimers();
    const saveMock = vi.mocked(saveItineraryVersion);
    saveMock.mockClear();
    const { container } = renderTab();

    fireEvent.click(textHostOfEid(container, 'day:1:slot:morning'));
    fireEvent.click(screen.getByTestId('ti-inline-edit-trigger'));
    const input = screen.getByTestId(TEXT_INPUT_TESTID) as HTMLInputElement;
    expect(input).toBe(document.activeElement);
    fireEvent.change(input, { target: { value: '清早飞往大理' } });

    fireEvent.blur(input);
    expect(screen.queryByTestId(TEXT_INPUT_TESTID)).toBeNull();
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('清早飞往大理');

    await act(async () => {
      vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);
    });
    await flushAsync();
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(saveMock.mock.calls[0]![0].mode).toBe('snapshot');
    expect(screen.getByTestId('itinerary-edit-saved').textContent).toBe('已保存');
  });

  it('停在备注输入框时失焦保存备注并触发一次快照保存', async () => {
    vi.useFakeTimers();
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
    fireEvent.blur(input);

    await act(async () => {
      vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);
    });
    await flushAsync();
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(textHostOfEid(container, 'day:2:note').textContent).toBe('D2 晚上八点集合');
  });

  it('地点 chip 与交通段不进入文字编辑（结构 / 属性级）', () => {
    const { container } = renderTab();
    const spot = container.querySelector('.spot[data-key="p3"]');
    expect(spot).not.toBeNull();
    fireEvent.click(spot!);
    expect(screen.queryByTestId(TEXT_INPUT_TESTID)).toBeNull();
    // 点地点 chip 只查看/定位，不打开编辑详情栏；详情由行内编辑按钮打开。
    expect(screen.queryByTestId('place-detail-panel')).toBeNull();
  });
});

/** 渲染第 1 天上午有两个步骤的行程（总览是合并文案「飞往大理；逛洱海生态廊道」）。 */
function renderMultiStepTab() {
  const trip = buildEditTripV1();
  trip.days[0]!.steps.splice(1, 0, {
    id: 's1b',
    place: 'p3',
    slot: 'morning',
    do: '逛洱海生态廊道',
  });
  const version = makeVersion(trip);
  const shell = makeShell(version);
  const utils = render(
    <ItineraryTab planId="plan_edit" plan={makePlan()} permissions={makePermissions(true)} shell={shell} />,
  );
  fireEvent.click(screen.getByTestId('itinerary-edit-toggle'));
  return { ...utils, trip, version, shell };
}

/** 打开第 1 天上午时段的逐步骤编辑器。 */
function openMorningStepsEditor(container: HTMLElement): HTMLTextAreaElement[] {
  fireEvent.click(textHostOfEid(container, 'day:1:slot:morning'));
  fireEvent.click(screen.getByTestId('ti-inline-edit-trigger'));
  return screen.getAllByTestId(SLOT_STEP_INPUT_TESTID) as HTMLTextAreaElement[];
}

describe('多步骤时段逐步骤编辑', () => {
  it('时段总览不再整段替换：按步骤展开输入框，保存只提交改动的步骤', async () => {
    vi.useFakeTimers();
    const saveMock = vi.mocked(saveItineraryVersion);
    saveMock.mockClear();
    const { container } = renderMultiStepTab();
    const host = textHostOfEid(container, 'day:1:slot:morning');
    expect(host.textContent).toBe('飞往大理；逛洱海生态廊道');

    fireEvent.click(host);
    fireEvent.click(screen.getByTestId('ti-inline-edit-trigger'));
    // 多步骤不再出现把合并文案整段编辑的单个输入框。
    expect(screen.queryByTestId(TEXT_INPUT_TESTID)).toBeNull();
    const editor = screen.getByTestId(SLOT_STEPS_EDITOR_TESTID);
    expect(editor.getAttribute('data-slot')).toBe('morning');
    const inputs = screen.getAllByTestId(SLOT_STEP_INPUT_TESTID) as HTMLTextAreaElement[];
    // 每步输入框初值是各自的步骤正文，不是合并文案。
    expect(inputs.map((input) => input.value)).toEqual(['飞往大理', '逛洱海生态廊道']);
    expect(inputs.map((input) => input.getAttribute('data-step-id'))).toEqual(['s1', 's1b']);
    expect(editor.textContent).toContain('第 1 步 · 长水机场');
    expect(editor.textContent).toContain('第 2 步 · 洱海生态廊道');

    // 只改第二步：第一步保持原值，旧文案不会残留在末尾（新增地点名后缀由编译器按步骤地点补全）。
    fireEvent.change(inputs[1]!, { target: { value: '逛大理古城' } });
    fireEvent.click(screen.getByTestId(SLOT_STEP_SAVE_TESTID));

    expect(screen.queryByTestId(SLOT_STEPS_EDITOR_TESTID)).toBeNull();
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe(
      '飞往大理；逛大理古城（洱海生态廊道）',
    );
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).not.toContain('逛洱海生态廊道');
    expect(textHostOfEid(container, 'day:1:slot:afternoon').textContent).toBe('入住客栈');

    await act(async () => {
      vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);
    });
    await flushAsync();
    expect(saveMock).toHaveBeenCalledTimes(1);
    const savedTrip = saveMock.mock.calls[0]![0].trip;
    expect(savedTrip?.days[0]?.steps.map((step) => step.do)).toEqual([
      '飞往大理',
      '逛大理古城',
      '入住客栈',
      '古城夜游',
    ]);
  });

  it('保存时校验空步骤并就近报错；回车依次跳步、最后一步回车提交，取消不写入', () => {
    vi.useFakeTimers();
    const saveMock = vi.mocked(saveItineraryVersion);
    saveMock.mockClear();
    const { container } = renderMultiStepTab();
    const before = textHostOfEid(container, 'day:1:slot:morning').textContent;
    const inputs = openMorningStepsEditor(container);

    // 清空第一步保存 → 保持编辑器打开、就近显示校验错误并聚焦该输入框。
    fireEvent.change(inputs[0]!, { target: { value: '   ' } });
    fireEvent.click(screen.getByTestId(SLOT_STEP_SAVE_TESTID));
    expect(screen.getByTestId(SLOT_STEPS_EDITOR_TESTID)).toBeTruthy();
    const error = screen.getByTestId(SLOT_STEP_ERROR_TESTID);
    expect(error.hidden).toBe(false);
    expect(error.textContent).toBe('步骤正文不能为空');
    expect(inputs[0]!.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(inputs[0]);

    // 补回第一步：输入即清掉校验态；回车先跳到第二步，不提交。
    fireEvent.input(inputs[0]!, { target: { value: '飞往大理' } });
    expect(error.hidden).toBe(true);
    expect(inputs[0]!.getAttribute('aria-invalid')).toBeNull();
    fireEvent.keyDown(inputs[0]!, { key: 'Enter' });
    expect(document.activeElement).toBe(inputs[1]);
    expect(screen.getByTestId(SLOT_STEPS_EDITOR_TESTID)).toBeTruthy();
    expect(inputs[0]!.getAttribute('aria-invalid')).toBeNull();

    // 修改第二步但点取消：不写入任何变更。
    fireEvent.change(inputs[1]!, { target: { value: '不保存的改动' } });
    fireEvent.click(screen.getByTestId(SLOT_STEP_CANCEL_TESTID));
    expect(screen.queryByTestId(SLOT_STEPS_EDITOR_TESTID)).toBeNull();
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe(before);
    expect(saveMock).not.toHaveBeenCalled();

    // 再次打开，改第二步后在该步回车：直接保存。
    const reopened = openMorningStepsEditor(container);
    fireEvent.change(reopened[1]!, { target: { value: '逛大理古城' } });
    fireEvent.keyDown(reopened[1]!, { key: 'Enter' });
    expect(screen.queryByTestId(SLOT_STEPS_EDITOR_TESTID)).toBeNull();
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe(
      '飞往大理；逛大理古城（洱海生态廊道）',
    );
  });

  it('失焦到编辑器外按保存处理，点击保存按钮不会先把编辑器关掉', () => {
    vi.useFakeTimers();
    const { container } = renderMultiStepTab();
    const inputs = openMorningStepsEditor(container);
    fireEvent.change(inputs[1]!, { target: { value: '逛大理古城' } });
    // 焦点在编辑器内部（如从第一步切到第二步或点保存按钮）不触发保存。
    fireEvent.focusOut(inputs[1]!, { relatedTarget: inputs[0] });
    expect(screen.getByTestId(SLOT_STEPS_EDITOR_TESTID)).toBeTruthy();
    // 焦点移到编辑器外：保存并关闭。
    fireEvent.focusOut(inputs[1]!, { relatedTarget: document.body });
    expect(screen.queryByTestId(SLOT_STEPS_EDITOR_TESTID)).toBeNull();
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe(
      '飞往大理；逛大理古城（洱海生态廊道）',
    );
  });
});
