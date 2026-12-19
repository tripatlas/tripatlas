import { withTestServices } from './support/webHarness';
/**
 * 权限：没有 itinerary:write 就完全无感。
 * ---------------------------------------------------------------
 * 验收口径（规格 可编辑判定）：participant / 匿名访客**看不到任何编辑入口** ——
 * 不出现输入框、不出现行内「+」、不出现顶部编辑状态条与「撤销」。
 *
 * 【为什么要专门测"连 hover 提示都不该出现"】注入的按钮是 DOM 里的真实节点，
 * 一旦「按权限隐藏」写成「按权限禁用」，participant 仍然会看到虚线「+」。
 * 这里断言的是**节点根本不存在**。
 */

import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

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
    throw new Error('无权限用户不该触发落库');
  }),
  restoreItineraryVersion: vi.fn(async () => {
    throw new Error('无权限用户不该触发撤销');
  }),
}));

const { ItineraryTab: SharedItineraryTab } = await import('@tripatlas/ui/online');
const ItineraryTab = withTestServices(SharedItineraryTab);
const { ADD_PLACE_TESTID, TEXT_INPUT_TESTID } = await import('@tripatlas/ui/online');
const { buildEditTrip, makePermissions, makePlan, makeShell, makeVersion, textHostOfEid } =
  await import('./support/editHarness');

/** 渲染行程 Tab（权限可配）。 */
function renderTab(allowed: boolean, role: 'owner' | 'participant' | null): HTMLElement {
  const shell = makeShell(makeVersion(buildEditTrip()));
  const { container } = render(
    <ItineraryTab planId="plan_edit" plan={makePlan()} permissions={makePermissions(allowed, role)} shell={shell} />,
  );
  return container;
}

describe('编辑权限（itinerary:write）', () => {
  it('participant：点正文不出输入框，也没有「+」与撤销条', () => {
    const container = renderTab(false, 'participant');

    // 行程本身照常渲染（只是不能编辑）。
    expect(container.querySelector('.daycard')).not.toBeNull();

    fireEvent.click(textHostOfEid(container, 'day:1:slot:morning'));
    expect(screen.queryByTestId(TEXT_INPUT_TESTID)).toBeNull();

    // 只读用户没有任何编辑入口，但保留操作条里的「地图」全屏入口。
    expect(screen.queryAllByTestId(ADD_PLACE_TESTID)).toHaveLength(0);
    expect(screen.queryByTestId('itinerary-edit-bar')).not.toBeNull();
    expect(screen.queryByTestId('itinerary-map-toggle')).not.toBeNull();
    expect(screen.queryByTestId('itinerary-edit-toggle')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-undo')).toBeNull();

    // 地点 chip 不能拖。
    const spot = container.querySelector('.spot[data-key]');
    expect(spot?.getAttribute('draggable')).toBeNull();
  });

  it('匿名访客（role = null）同样完全无感', () => {
    const container = renderTab(false, null);
    fireEvent.click(textHostOfEid(container, 'day:2:title'));
    expect(screen.queryByTestId(TEXT_INPUT_TESTID)).toBeNull();
    expect(screen.queryAllByTestId(ADD_PLACE_TESTID)).toHaveLength(0);
  });

  it('owner：默认只读，点「编辑行程」后才会出现输入框与「+」', () => {
    const container = renderTab(true, 'owner');
    fireEvent.click(textHostOfEid(container, 'day:1:slot:morning'));
    expect(screen.queryByTestId(TEXT_INPUT_TESTID)).toBeNull();
    expect(screen.queryAllByTestId(ADD_PLACE_TESTID)).toHaveLength(0);
    expect(screen.queryByTestId('itinerary-readonly-hint')).toBeNull();
    // 编辑入口挂在行程子 Tab 吸顶头部的宿主槽位里（不再有独立提示条）。
    expect(container.querySelector('#trip-actions [data-testid="itinerary-edit-toggle"]')).not.toBeNull();

    fireEvent.click(screen.getByTestId('itinerary-edit-toggle'));
    fireEvent.click(textHostOfEid(container, 'day:1:slot:morning'));
    expect(screen.getByTestId(TEXT_INPUT_TESTID)).toBeTruthy();
    expect(screen.queryAllByTestId(ADD_PLACE_TESTID).length).toBeGreaterThan(0);
  });
});
