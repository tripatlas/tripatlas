import { withTestServices } from './support/webHarness';
/**
 * 手机窄屏：默认仅查看，点「编辑」进入编辑与底部抽屉。
 * ---------------------------------------------------------------
 * 验收口径：
 * - 窄屏默认仅查看并显示「编辑」开关；进入编辑后工具栏变为取消 / 保存与行内入口；
 * - 改动不自动保存，保存条只在点「保存」后展示真实状态（保存中… / 已保存 / 失败重试），并带会话内撤销 / 重做；
 * - 添加地点在窄屏为底部抽屉（默认时段未定）；
 * - 不再有封存版本提示 / 版本号提示。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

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
const {
  ADD_PLACE_CONFIRM_TESTID,
  ADD_PLACE_INPUT_TESTID,
  ADD_PLACE_SLOT_TESTID,
  ADD_PLACE_TESTID,
  TEXT_INPUT_TESTID,
} = await import('@tripatlas/ui/online');
const {
  buildEditTrip,
  enterEditMode,
  makePermissions,
  makePlan,
  makeShell,
  makeVersion,
  saveEdits,
  spotTexts,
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
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  });
}

function renderTab(): { container: HTMLElement } {
  const version = makeVersion(buildEditTrip());
  const shell = makeShell(version);
  return render(
    <ItineraryTab planId="plan_edit" plan={makePlan()} permissions={makePermissions(true)} shell={shell} />,
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  saveMock.mockClear();
});

describe('手机窄屏：编辑模式、紧凑保存条与底部抽屉', () => {
  it('默认仅查看不显示保存条；点「编辑」后变为取消 / 保存，改动不自动保存，点保存才显示状态', async () => {
    stubNarrowViewport();
    const { container } = renderTab();

    // 默认仅查看：有编辑开关，但没有保存条、移动 dock、封存 / 版本号 UI。
    const toggle = screen.getByTestId('itinerary-edit-toggle');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByTestId('itinerary-save-bar')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-dock')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-bar')).toBeNull();
    expect(screen.queryByTestId('itinerary-saved-toast')).toBeNull();
    expect(screen.queryByText('编辑行程')).toBeNull();

    enterEditMode(container);
    // 编辑态不再显示「编辑」开关，改为「取消」与默认禁用的「保存」。
    expect(screen.queryByTestId('itinerary-edit-toggle')).toBeNull();
    expect(screen.getByTestId('itinerary-edit-cancel')).toBeTruthy();
    expect((screen.getByTestId('itinerary-edit-save') as HTMLButtonElement).disabled).toBe(true);

    // 刚进入编辑态且没有修改时，不显示「已保存」提示；撤销/重做按钮仅在有历史时出现。
    expect(screen.queryByTestId('itinerary-save-bar')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-saved')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-undo')).toBeNull();

    fireEvent.click(textHostOfEid(container, 'day:1:slot:morning'));
    fireEvent.click(screen.getByTestId('ti-inline-edit-trigger'));
    const input = screen.getByTestId(TEXT_INPUT_TESTID) as HTMLInputElement;
    fireEvent.change(input, { target: { value: '清早飞大理' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    // 有改动时只标记未保存：不出现「保存中…」，保存按钮可点；撤销在工具栏，不出现重做。
    expect(screen.queryByTestId('itinerary-edit-saving')).toBeNull();
    expect(saveMock).not.toHaveBeenCalled();
    expect((screen.getByTestId('itinerary-edit-save') as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByTestId('itinerary-edit-undo')).toBeTruthy();
    expect(screen.queryByTestId('itinerary-edit-redo')).toBeNull();

    // 撤销后出现重做，保存按钮回到禁用，不误报「已保存」。
    fireEvent.click(screen.getByTestId('itinerary-edit-undo'));
    expect(screen.queryByTestId('itinerary-edit-undo')).toBeNull();
    expect(screen.getByTestId('itinerary-edit-redo')).toBeTruthy();
    expect((screen.getByTestId('itinerary-edit-save') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByTestId('itinerary-edit-saved')).toBeNull();

    // 重做恢复改动后仍不自动保存；点「保存」才保存为快照。
    fireEvent.click(screen.getByTestId('itinerary-edit-redo'));
    expect(screen.queryByTestId('itinerary-edit-saving')).toBeNull();
    expect(saveMock).not.toHaveBeenCalled();
    await act(async () => {
      saveEdits(container);
    });
    await flushAsync();

    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(saveMock.mock.calls[0]![0].mode).toBe('snapshot');
    expect(screen.getByTestId('itinerary-edit-saved').textContent).toBe('已保存');
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('清早飞大理');
    expect((screen.getByTestId('itinerary-edit-save') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByTestId('itinerary-saved-toast')).toBeNull();
    expect(screen.queryByText(/已保存为 v\d+/)).toBeNull();
  });

  it('改动后撤销回原样 → 保存按钮禁用，不保存快照、不显示「已保存」', async () => {
    stubNarrowViewport();
    const { container } = renderTab();
    enterEditMode(container);

    fireEvent.click(textHostOfEid(container, 'day:1:slot:morning'));
    fireEvent.click(screen.getByTestId('ti-inline-edit-trigger'));
    const input = screen.getByTestId(TEXT_INPUT_TESTID) as HTMLInputElement;
    fireEvent.change(input, { target: { value: '临时修改' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    fireEvent.click(screen.getByTestId('itinerary-edit-undo'));
    expect(textHostOfEid(container, 'day:1:slot:morning').textContent).toBe('飞往大理');
    expect(screen.getByTestId('itinerary-edit-redo')).toBeTruthy();
    await flushAsync();

    expect((screen.getByTestId('itinerary-edit-save') as HTMLButtonElement).disabled).toBe(true);
    expect(saveMock).not.toHaveBeenCalled();
    // 撤销回原样且未保存过快照时回到空闲态，不显示常驻「已保存」。
    expect(screen.queryByTestId('itinerary-edit-saved')).toBeNull();
  });

  it('窄屏「添加地点」是带拖拽条的底部抽屉，默认时段未定并可提交', async () => {
    stubNarrowViewport();
    const { container } = renderTab();
    enterEditMode(container);

    const card = container.querySelector('article.daycard[data-d="2"]')!;
    const addButton = within(card as HTMLElement).getByTestId(ADD_PLACE_TESTID);
    expect(addButton.textContent).toBe('添加地点');
    fireEvent.click(addButton);

    const addPanel = screen.getByTestId('add-place-panel');
    expect(addPanel.closest('.MuiDrawer-paper')?.className).toContain('ta-place-drawer--bottom');
    expect(addPanel.querySelector('.ta-sheet-handle')).not.toBeNull();
    const slot = screen.getByTestId(ADD_PLACE_SLOT_TESTID) as HTMLInputElement;
    expect(slot.value).toBe('unspecified');

    fireEvent.change(slot, { target: { value: 'evening' } });
    fireEvent.change(screen.getByTestId(ADD_PLACE_INPUT_TESTID), {
      target: { value: '古城夜市' },
    });
    fireEvent.click(screen.getByTestId(ADD_PLACE_CONFIRM_TESTID));
    await waitFor(() => expect(screen.queryByTestId(ADD_PLACE_INPUT_TESTID)).toBeNull());

    expect(spotTexts(container, 2)).toEqual(['洱海生态廊道', '古城夜市']);
    const freshCard = container.querySelector('article.daycard[data-d="2"]')!;
    expect(freshCard.querySelector('[data-live-group="evening"]')?.textContent).toContain('古城夜市');
  });
});
