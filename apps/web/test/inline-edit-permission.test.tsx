import { withTestServices } from './support/webHarness';
/**
 * 权限：没有 itinerary:write 就完全无感；有写权限直接就地可编辑。
 * ---------------------------------------------------------------
 * 验收口径：
 * - participant / 匿名访客**看不到任何编辑入口**（输入框、添加地点、保存状态条、撤销 / 重做）；
 * - 「记一笔」（expense:create）独立于行程写权限，只读用户仍可记账；
 * - 拥有 itinerary:write 时没有全局编辑模式开关，打开即直接可编辑，也没有版本号 / 封存入口。
 */

import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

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
function renderTab(allowed: boolean, role: 'owner' | 'participant' | null) {
  const shell = makeShell(makeVersion(buildEditTrip()));
  return render(
    <ItineraryTab
      planId="plan_edit"
      plan={makePlan()}
      permissions={makePermissions(allowed, role)}
      shell={shell}
    />,
  );
}

/** 只读但可记账的权限（participant 拥有 expense:create）。 */
function viewerWithExpensePermission(): ReturnType<typeof makePermissions> {
  const base = makePermissions(false, 'participant');
  return {
    ...base,
    capabilities: ['itinerary:read', 'expense:create'],
    can: (id) => id === 'itinerary:read' || id === 'expense:create',
  };
}

describe('编辑权限（itinerary:write）', () => {
  it('participant：点正文不出输入框，也没有添加地点、保存条与撤销', () => {
    const { container } = renderTab(false, 'participant');

    // 行程本身照常渲染（只是不能编辑）。
    expect(container.querySelector('.daycard')).not.toBeNull();

    fireEvent.click(textHostOfEid(container, 'day:1:slot:morning'));
    expect(screen.queryByTestId(TEXT_INPUT_TESTID)).toBeNull();

    // 只读用户没有任何编辑入口，但保留操作条里的「地图」全屏入口。
    expect(screen.queryAllByTestId(ADD_PLACE_TESTID)).toHaveLength(0);
    expect(screen.queryByTestId('itinerary-map-toggle')).not.toBeNull();
    expect(screen.queryByTestId('itinerary-save-bar')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-toggle')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-undo')).toBeNull();

    // 地点 chip 不能拖。
    const spot = container.querySelector('.spot[data-key]');
    expect(spot?.getAttribute('draggable')).toBeNull();
  });

  it('匿名访客（role = null）同样完全无感', () => {
    const { container } = renderTab(false, null);
    fireEvent.click(textHostOfEid(container, 'day:2:title'));
    expect(screen.queryByTestId(TEXT_INPUT_TESTID)).toBeNull();
    expect(screen.queryAllByTestId(ADD_PLACE_TESTID)).toHaveLength(0);
    expect(screen.queryByTestId('itinerary-save-bar')).toBeNull();
  });

  it('只读用户仍保留「记一笔」（expense:create），但没有行程编辑入口', async () => {
    const shell = makeShell(makeVersion(buildEditTrip()));
    const { container } = render(
      <ItineraryTab
        planId="plan_edit"
        plan={makePlan()}
        permissions={viewerWithExpensePermission()}
        shell={shell}
      />,
    );

    await waitFor(() => {
      expect(container.querySelector('[data-testid="record-button"]')).not.toBeNull();
    });
    expect(screen.queryByTestId('itinerary-save-bar')).toBeNull();
    fireEvent.click(textHostOfEid(container, 'day:1:slot:morning'));
    expect(screen.queryByTestId(TEXT_INPUT_TESTID)).toBeNull();
    expect(screen.queryAllByTestId(ADD_PLACE_TESTID)).toHaveLength(0);
  });

  it('owner：没有全局编辑开关，点击正文后通过「编辑」按钮进入输入，添加地点与保存条直接出现', () => {
    const { container } = renderTab(true, 'owner');

    // 没有「编辑行程 / 完成编辑」开关，也没有版本号 / 封存 UI。
    expect(screen.queryByTestId('itinerary-edit-toggle')).toBeNull();
    expect(screen.queryByTestId('itinerary-seal-button')).toBeNull();
    expect(screen.queryByTestId('itinerary-unsealed-banner')).toBeNull();
    expect(screen.queryByText('编辑行程')).toBeNull();
    expect(screen.queryByText('完成编辑')).toBeNull();

    // 直接出现保存条与添加地点入口。
    expect(screen.getByTestId('itinerary-save-bar')).toBeTruthy();
    expect(screen.getByTestId('itinerary-edit-saved').textContent).toBe('已保存');
    expect(screen.queryAllByTestId(ADD_PLACE_TESTID).length).toBeGreaterThan(0);

    fireEvent.click(textHostOfEid(container, 'day:1:slot:morning'));
    // 单击只出现显式「编辑」触发按钮，避免误触进入编辑态。
    expect(screen.queryByTestId(TEXT_INPUT_TESTID)).toBeNull();
    fireEvent.click(screen.getByTestId('ti-inline-edit-trigger'));
    expect(screen.getByTestId(TEXT_INPUT_TESTID)).toBeTruthy();
  });
});
