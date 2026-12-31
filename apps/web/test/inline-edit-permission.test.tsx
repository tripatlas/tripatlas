import { withTestServices } from './support/webHarness';
/**
 * 权限：没有 itinerary:write 就完全无感；有写权限默认仅查看，点「编辑」后就地可编辑。
 * ---------------------------------------------------------------
 * 验收口径：
 * - participant / 匿名访客**看不到任何编辑入口**（输入框、添加地点、保存状态条、撤销 / 重做）；
 * - 「记一笔」（expense:create）独立于行程写权限，只读用户仍可记账；
 * - 拥有 itinerary:write 时显示「编辑」开关，默认仅查看，进入编辑后出现行内编辑 / 添加地点与取消 / 保存，也没有版本号 / 封存入口。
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
const { buildEditTrip, buildEditTripV1, makePermissions, makePlan, makeShell, makeVersion, textHostOfEid } =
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

  it('owner：默认仅查看不显示行内编辑与保存条，点「编辑」后才出现输入、添加地点与保存条', () => {
    const { container } = renderTab(true, 'owner');

    const toggle = screen.getByTestId('itinerary-edit-toggle');
    expect(toggle.getAttribute('aria-label')).toBe('开启编辑');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByTestId('itinerary-seal-button')).toBeNull();
    expect(screen.queryByTestId('itinerary-unsealed-banner')).toBeNull();
    // 仅查看态：没有保存条、添加地点与行内编辑按钮。
    expect(screen.queryByTestId('itinerary-save-bar')).toBeNull();
    expect(screen.queryAllByTestId(ADD_PLACE_TESTID)).toHaveLength(0);
    expect(container.querySelector('[data-testid="ti-edit-row-edit"]')).toBeNull();

    fireEvent.click(toggle);
    // 进入编辑态后「编辑」开关换成「取消 / 保存」，保存按钮在无改动时禁用。
    expect(screen.queryByTestId('itinerary-edit-toggle')).toBeNull();
    expect(screen.getByTestId('itinerary-edit-cancel')).toBeTruthy();
    expect((screen.getByTestId('itinerary-edit-save') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByTestId('itinerary-save-bar')).toBeNull();
    expect(screen.queryByTestId('itinerary-edit-saved')).toBeNull();
    expect(screen.queryAllByTestId(ADD_PLACE_TESTID).length).toBeGreaterThan(0);

    fireEvent.click(textHostOfEid(container, 'day:1:slot:morning'));
    // 单击只出现显式「编辑」触发按钮，避免误触进入编辑态。
    expect(screen.queryByTestId(TEXT_INPUT_TESTID)).toBeNull();
    fireEvent.click(screen.getByTestId('ti-inline-edit-trigger'));
    expect(screen.getByTestId(TEXT_INPUT_TESTID)).toBeTruthy();

    // 没有未保存改动时点「取消」直接恢复仅查看并收起编辑入口，不弹放弃确认。
    fireEvent.click(screen.getByTestId('itinerary-edit-cancel'));
    expect(screen.queryByTestId('itinerary-discard-dialog')).toBeNull();
    expect(screen.getByTestId('itinerary-edit-toggle')).toBeTruthy();
    expect(screen.queryByTestId('itinerary-save-bar')).toBeNull();
    expect(screen.queryAllByTestId(ADD_PLACE_TESTID)).toHaveLength(0);
    expect(container.querySelector('[data-testid="ti-edit-row-edit"]')).toBeNull();
  });

  it('owner：浏览只定位，进入编辑后在卡片改坐标，退出编辑收起坐标入口', async () => {
    const trip = buildEditTripV1();
    trip.places.p2 = {
      ...trip.places.p2!,
      coords: { lat: 25.7, lng: 100.1, crs: 'gcj02' },
    };
    const shell = makeShell(makeVersion(trip));
    const { container } = render(
      <ItineraryTab
        planId="plan_edit"
        plan={makePlan()}
        permissions={makePermissions(true, 'owner')}
        shell={shell}
      />,
    );

    expect(container.querySelector('.ta-coord-overlay__btn')).toBeNull();
    const locateButtons = () => screen.getAllByRole('button', { name: '在地图上查看听松客栈' });
    const locate = locateButtons()[0]!;
    const row = locate.closest('.nodebody')!;
    expect(row.querySelector('[data-coord-overlay]')).toBeNull();
    fireEvent.click(locate);
    expect(screen.getByLabelText('行程站点').textContent).toContain('听松客栈');
    expect(row.querySelector('[data-coord-overlay]')).toBeNull();
    expect(screen.queryByRole('button', { name: '修改坐标' })).toBeNull();
    fireEvent.click(screen.getByTestId('itinerary-edit-toggle'));
    await waitFor(() => expect(row.querySelector('[data-coord-overlay]')).not.toBeNull());
    expect(locate.hasAttribute('role')).toBe(false);
    fireEvent.click(screen.getByTestId('itinerary-edit-cancel'));
    await waitFor(() => expect(container.querySelector('.ta-coord-overlay__btn')).toBeNull());
    expect(locateButtons()[0]).toBe(locate);
    fireEvent.click(screen.getByTestId('itinerary-edit-toggle'));
    fireEvent.click(row.querySelector('[data-coord-overlay]')!);
    await waitFor(() => expect(screen.getByText(/修改坐标.*听松客栈/)).toBeTruthy());
  });
});
