import { withTestServices } from './support/webHarness';
/**
 * 触屏长按拖动地点排序（问题 10）。
 * ---------------------------------------------------------------
 * 验收口径：
 * - 触屏按住地点 chip 约 320ms 后进入拖拽：出现跟手浮签与源高亮；
 * - 拖动到同天另一地点 → 当天重排；拖动到另一天卡片 → 跨天移动；
 * - 未长按就滑动（滚动页面）不触发拖拽；拖拽结束后的补发 click 不误开详情。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../src/services/http/onlineApi', () => ({
  listExpenses: vi.fn(async () => []),
  listExpensesAll: vi.fn(async () => []),
  listDrafts: vi.fn(async () => []),
  computeShares: vi.fn(() => []),
  createExpense: vi.fn(async () => undefined),
  sharesToRecord: vi.fn(() => ({})),
  listVersions: vi.fn(async () => []),
  listMembers: vi.fn(async () => []),
  saveItineraryVersion: vi.fn(async () => {
    throw new Error('本用例不等落库（窗口未到期）');
  }),
  restoreItineraryVersion: vi.fn(async () => {
    throw new Error('本用例不涉及撤销');
  }),
}));

const { ItineraryTab: SharedItineraryTab } = await import('@tripatlas/ui/online');
const ItineraryTab = withTestServices(SharedItineraryTab);
const { buildEditTripV1, expectNoEditToggle, makePermissions, makePlan, makeShell, makeVersion, spotTexts } =
  await import('./support/editHarness');

function renderTab(): { container: HTMLElement } {
  const shell = makeShell(makeVersion(buildEditTripV1()));
  const utils = render(
    <ItineraryTab planId="plan_edit" plan={makePlan()} permissions={makePermissions(true)} shell={shell} />,
  );
  expectNoEditToggle(utils.container);
  return utils;
}

function spotAt(container: HTMLElement, dayNo: number, index: number): HTMLElement {
  const card = container.querySelector(`article.daycard[data-d="${dayNo}"]`);
  if (!card) throw new Error(`找不到第 ${dayNo} 天`);
  const spots = card.querySelectorAll<HTMLElement>('.spot[data-key]');
  const spot = spots[index];
  if (!spot) throw new Error(`第 ${dayNo} 天没有第 ${index} 个看点`);
  return spot;
}

/** jsdom 没有完整 PointerEvent：构造带坐标与指针类型的事件。 */
function firePointer(target: Element, type: string, x: number, y: number): void {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    pointerId: { value: 7 },
    pointerType: { value: 'touch' },
    clientX: { value: x },
    clientY: { value: y },
    button: { value: 0 },
    isPrimary: { value: true },
  });
  fireEvent(target, event);
}

const originalElementFromPoint = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');

function stubElementFromPoint(hit: Element | null): void {
  Object.defineProperty(document, 'elementFromPoint', {
    configurable: true,
    writable: true,
    value: vi.fn(() => hit),
  });
}

afterEach(() => {
  vi.useRealTimers();
  if (originalElementFromPoint) {
    Object.defineProperty(document, 'elementFromPoint', originalElementFromPoint);
  } else {
    delete (document as { elementFromPoint?: unknown }).elementFromPoint;
  }
});

describe('触屏长按拖动地点', () => {
  it('长按后拖到同天另一地点 → 当天重排', () => {
    const { container } = renderTab();
    expect(spotTexts(container, 1)).toEqual(['长水机场', '听松客栈', '听松客栈']);

    vi.useFakeTimers();
    const from = spotAt(container, 1, 0);
    const to = spotAt(container, 1, 1);
    stubElementFromPoint(to);

    firePointer(from, 'pointerdown', 20, 20);
    act(() => {
      vi.advanceTimersByTime(320);
    });
    expect(from.classList.contains('ti-edit-dragging')).toBe(true);
    const ghost = document.querySelector('.ti-edit-drag-ghost');
    expect(ghost?.textContent).toContain('长水机场');

    firePointer(from, 'pointermove', 60, 120);
    expect(document.querySelector('.ti-edit-drop-line')).not.toBeNull();
    firePointer(from, 'pointerup', 60, 120);

    expect(document.querySelector('.ti-edit-drag-ghost')).toBeNull();
    expect(spotTexts(container, 1)).toEqual(['听松客栈', '长水机场', '听松客栈']);
    // 拖拽后补发的 click 被吞掉，不会误开详情面板。
    fireEvent.click(spotAt(container, 1, 0));
    expect(screen.queryByTestId('place-detail-panel')).toBeNull();
  });

  it('长按后拖到另一天卡片 → 跨天移动到目标天末尾', () => {
    const { container } = renderTab();
    vi.useFakeTimers();
    const from = spotAt(container, 1, 0);
    const card2 = container.querySelector('article.daycard[data-d="2"]')!;
    stubElementFromPoint(card2);

    firePointer(from, 'pointerdown', 20, 20);
    act(() => {
      vi.advanceTimersByTime(320);
    });
    firePointer(from, 'pointermove', 80, 400);
    firePointer(from, 'pointerup', 80, 400);

    expect(spotTexts(container, 1)).toEqual(['听松客栈', '听松客栈']);
    expect(spotTexts(container, 2)).toEqual(['洱海生态廊道', '长水机场']);
  });

  it('未长按就滑动（页面滚动）不会进入拖拽，也不影响正常点选', () => {
    const { container } = renderTab();
    vi.useFakeTimers();
    const from = spotAt(container, 1, 0);
    stubElementFromPoint(null);

    firePointer(from, 'pointerdown', 20, 20);
    firePointer(from, 'pointermove', 20, 40);
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(document.querySelector('.ti-edit-drag-ghost')).toBeNull();
    expect(from.classList.contains('ti-edit-dragging')).toBe(false);
    firePointer(from, 'pointerup', 20, 40);

    expect(spotTexts(container, 1)).toEqual(['长水机场', '听松客栈', '听松客栈']);
    fireEvent.click(spotAt(container, 1, 0));
    expect(screen.getByTestId('place-detail-panel')).toBeTruthy();
  });
});
