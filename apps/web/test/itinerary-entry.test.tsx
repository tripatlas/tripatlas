// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ItineraryTab } from '@tripatlas/ui/online';
import { getPlanUiState, patchPlanUiState } from '../../../packages/ui/src/online/lib/planUiStore';
import { buildEditTripV1, makePermissions, makePlan, makeShell, makeVersion } from './support/editHarness';
import { TestServices } from './support/webHarness';

vi.mock('../src/services/http/onlineApi', () => ({
  listExpenses: async () => [],
  listExpensesAll: async () => [],
  listMembers: async () => [],
}));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2031, 4, 1, 23, 59));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function mapTrip() {
  const trip = buildEditTripV1();
  trip.places.p2!.coords = { lat: 25.69, lng: 100.16, crs: 'gcj02' };
  trip.places.p3!.coords = { lat: 25.72, lng: 100.18, crs: 'gcj02' };
  return trip;
}

function open(id: string, search = '', to = '2031-05-02', trip = mapTrip()) {
  const shell = makeShell(makeVersion(trip));
  const plan = { ...makePlan(), id, date_to: to };
  const permissions = makePermissions(false, 'participant');
  const page = (active: boolean) => (
    <TestServices>
      <MemoryRouter initialEntries={[`/plans/${id}/itinerary${search}`]}>
        <ItineraryTab planId={id} plan={plan} permissions={permissions} shell={shell} active={active} />
      </MemoryRouter>
    </TestServices>
  );
  const { container, rerender } = render(page(true));
  const host = container.querySelector<HTMLElement>('.trip-render-host')!;
  const chip = (day: number) => host.querySelector<HTMLButtonElement>(`#daybar button[data-day="${day}"]`)!;
  const state = () => window.__tripRendererGetState?.(host);
  return { host, chip, state, activate: (active: boolean) => rerender(page(active)) };
}

describe('主行程打开意图', () => {
  it('并排地图仅在每日行程显示站序，切到预算再返回不会丢失日期', () => {
    const { host, state } = open('map-tab');
    expect(screen.getByLabelText('行程站点')).toBeTruthy();
    fireEvent.click(host.querySelector<HTMLInputElement>('input[data-tab-key="tab-cost"]')!);
    expect(screen.queryByLabelText('行程站点')).toBeNull();
    fireEvent.click(host.querySelector<HTMLInputElement>('input[data-tab-key="tab-trip"]')!);
    expect(screen.getByLabelText('行程站点')).toBeTruthy();
    expect(state()?.day).toBe(1);
  });

  it('窄屏仅用独立按钮打开地图，返回重复地点的原入口并保留展开与阅读位置', async () => {
    vi.stubGlobal('matchMedia', (media: string) => ({
      media, matches: media.includes('max-width'), addEventListener() {}, removeEventListener() {},
      addListener() {}, removeListener() {},
    }));
    const { host, state } = open('map-return');
    const side = host.querySelector<HTMLElement>('#side')!;
    const stop = host.querySelectorAll<HTMLElement>('#daylist .spot[data-key="p2"]')[1]!;
    const details = host.querySelector<HTMLDetailsElement>('details[data-segment-details]')!;
    fireEvent.click(details.querySelector('summary')!);
    expect(details.open).toBe(true);
    expect(screen.queryByTestId('trip-map-overlay')).toBeNull();
    side.scrollTop = 230;
    fireEvent.click(stop);
    expect(screen.queryByTestId('trip-map-overlay')).toBeNull();
    expect(state()?.spot).toBe('');
    const locate = await within(stop.closest<HTMLElement>('.nodebody')!).findByRole('button', { name: '在地图上查看听松客栈' });
    expect(locate.getAttribute('aria-haspopup')).toBe('dialog');
    const type = stop.nextElementSibling!;
    expect(type.matches('[data-place-type]')).toBe(true);
    expect(locate.closest('.ta-row-actions')?.parentElement).toBe(stop.closest('.nodebody'));
    expect(stop.getAttribute('role')).toBeNull();
    expect(stop.tabIndex).toBe(-1);
    fireEvent.click(type);
    expect(screen.queryByTestId('trip-map-overlay')).toBeNull();
    fireEvent.click(locate.querySelector('svg')!);
    expect(await screen.findByTestId('trip-map-overlay')).toBeTruthy();
    expect(state()?.spot).toBe('p2');
    expect([...host.querySelectorAll('#daylist .spot.on')]).toEqual([stop]);
    fireEvent.click(screen.getByText('返回原位'));
    await waitFor(() => expect(screen.queryByTestId('trip-map-overlay')).toBeNull());
    expect(stop.isConnected).toBe(true);
    expect(document.activeElement).toBe(locate);
    expect(side.scrollTop).toBe(230);
    expect(details.open).toBe(true);
    fireEvent.click(locate);
    expect(await screen.findByTestId('trip-map-overlay')).toBeTruthy();
    fireEvent.click(screen.getByTestId('trip-map-days').querySelector('[data-day-no="2"]')!);
    const next = screen.getAllByTestId('map-directory-item').find(item => item.dataset.entryKind === 'spot')!;
    fireEvent.click(next);
    expect(state()?.day).toBe(1);
    expect(host.querySelector('#daylist .spot.on')).toBeNull();
    expect(details.open).toBe(true);
    fireEvent.click(screen.getByText('跳到 D2 · 第 1 站'));
    await waitFor(() => expect(screen.queryByTestId('trip-map-overlay')).toBeNull());
    expect(state()).toMatchObject({ day: 2, spot: 'p3' });
    expect(document.activeElement).toBe(host.querySelector('#daylist .spot[data-key="p3"]'));
  });

  it('桌面未定位地点也可选择站序并提示暂无坐标，有坐标的地点只聚焦并排地图', async () => {
    const { host, state } = open('map-inline');
    const unlocated = host.querySelector<HTMLElement>('[data-place-key="p1"]')!;
    const located = host.querySelector<HTMLElement>('[data-place-key="p2"]')!;
    const locate = await within(located).findByRole('button', { name: '在地图上查看听松客栈' });
    expect(locate.hasAttribute('aria-haspopup')).toBe(false);
    expect(within(unlocated).queryByRole('button', { name: /在地图上查看/ })).toBeNull();
    const status = within(unlocated).getByRole('img', { name: '未定位' });
    expect(status.title).toBe('未定位');
    expect(status.textContent).toBe('未定位');
    expect(status.closest('.ta-row-actions')?.parentElement).toBe(unlocated);
    expect(unlocated.querySelector('.spot')?.textContent).not.toContain('未定位');
    expect(status.querySelector('svg')).toBeTruthy();
    expect(status.tabIndex).toBe(-1);
    fireEvent.click(unlocated);
    expect(state()?.spot).toBe('p1');
    expect(screen.getByLabelText('行程站点').textContent).toContain('暂无坐标');
    fireEvent.click(unlocated.querySelector('.spot')!);
    expect(state()?.spot).toBe('');
    expect(located.querySelector('.ta-place-unlocated')).toBeNull();
    expect(locate).toBe(located.querySelector('.spot'));
    expect(host.querySelector('.ta-place-map-action')).toBeNull();
    fireEvent.click(located);
    expect(locate.getAttribute('aria-pressed')).toBe('true');
    fireEvent.keyDown(locate, { key: 'Enter' });
    expect(state()?.spot).toBe('');
    fireEvent.keyDown(locate, { key: ' ' });
    expect(state()?.spot).toBe('p2');
    fireEvent.click(host.querySelector('#daylist')!);
    expect(locate.getAttribute('aria-pressed')).toBe('false');
    expect(state()?.spot).toBe('');
    fireEvent.click(locate);
    expect(state()?.spot).toBe('p2');
    expect(screen.queryByTestId('trip-map-overlay')).toBeNull();
    expect(within(screen.getByLabelText('行程站点')).getByText('跳到 D1 · 第 2 站')).toBeTruthy();
    expect(host.querySelectorAll('#daylist .spot.on')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: /第1天 第1站/ }));
    expect(state()?.spot).toBe('p1');
    expect([...host.querySelectorAll('#daylist .spot.on')]).toEqual([unlocated.querySelector('.spot')]);
    fireEvent.click(screen.getByRole('button', { name: '看全程' }));
    expect(state()?.spot).toBe('');
    expect(host.querySelector('#daylist .spot.on')).toBeNull();
  });

  it('地点与交通的标题、展开文字、标签及空白可反复切换；展开按钮与拖选不触发定位', () => {
    const trip = mapTrip();
    trip.places.p1!.coords = { lat: 25.68, lng: 100.14, crs: 'gcj02' };
    const { host, state } = open('map-switch', '', '2031-05-02', trip);
    const titles = host.querySelectorAll<HTMLElement>('#daylist .spot[data-key="p2"]');
    const segment = host.querySelector<HTMLElement>('#daylist .mini')!;
    const details = segment.querySelector<HTMLDetailsElement>('details')!;
    const single = (target: Element) => expect([...host.querySelectorAll('#daylist .spot.on, #daylist .mini.on')]).toEqual([target]);
    for (const title of titles) {
      fireEvent.click(title);
      single(title);
      fireEvent.click(details);
      single(segment);
      expect(state()?.spot).toBe('');
      fireEvent.click(title.closest('.nodebody')!);
      single(title);
      fireEvent.click(details.querySelector('summary')!);
      single(title);
      if (details.open) {
        fireEvent.click(details.querySelector('.how2 b')!);
        single(segment);
        fireEvent.click(title.closest('.nodebody')!.querySelector('[data-place-type]')!);
        single(title);
        fireEvent.click(details.querySelector('.how2')!);
        single(segment);
        fireEvent.click(title);
        single(title);
      }
      fireEvent.click(segment.querySelector('.mini-route')!);
      single(segment);
    }
    const selection = document.getSelection()!;
    fireEvent.pointerDown(titles[0]!);
    selection.selectAllChildren(titles[0]!);
    fireEvent.click(titles[0]!);
    single(segment);
    const card = titles[0]!.closest('.nodebody')!;
    fireEvent.pointerDown(card);
    fireEvent.click(card);
    single(titles[0]!);
    fireEvent.keyDown(titles[0]!, { key: 'Enter' });
    expect(state()?.spot).toBe('');
    selection.removeAllRanges();
  });

  it('同日重复到访在正文重画后仍与站序一致，点本次取消、点另一次只切换', async () => {
    const { host, chip, state } = open('map-visit-repaint');
    const rows = () => host.querySelectorAll<HTMLElement>('#daylist .spot[data-key="p2"]');
    fireEvent.click(rows()[1]!);
    fireEvent.click(chip(1));
    await waitFor(() => expect(rows()[1]!.getAttribute('aria-pressed')).toBe('true'));
    expect(screen.getByRole('button', { name: /第3站 听松客栈/ }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(rows()[0]!);
    expect(rows()[0]!.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(rows()[0]!);
    expect(state()?.spot).toBe('');
  });

  it('同日再次到访：站序和正文只选中本次到访，跳转精确回到该行', async () => {
    const { host } = open('map-repeat-within-day');
    const rows = host.querySelectorAll<HTMLElement>('#daylist .spot[data-key="p2"]');
    const rail = within(screen.getByLabelText('行程站点'));
    const first = rail.getByRole('button', { name: /第2站 听松客栈/ });
    const second = rail.getByRole('button', { name: /第3站 听松客栈/ });
    fireEvent.click((await screen.findAllByRole('button', { name: '在地图上查看听松客栈' }))[1]!);
    expect(second.getAttribute('aria-pressed')).toBe('true');
    expect(first.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(first);
    expect([...host.querySelectorAll('#daylist .spot.on')]).toEqual([rows[0]]);
    fireEvent.click(second);
    expect([...host.querySelectorAll('#daylist .spot.on')]).toEqual([rows[1]]);
    // 底图同名落点不携带到访时段，站序与正文共同回到该地点首站。
    fireEvent.click(host.querySelector('circle[data-key="p2"]')!);
    expect([...host.querySelectorAll('#daylist .spot.on')]).toEqual([rows[0]]);
    expect(first.getAttribute('aria-pressed')).toBe('true');
    expect(second.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(rows[1]!);
    expect(second.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(rail.getByText('跳到 D1 · 第 3 站'));
    expect(document.activeElement).toBe(rows[1]);
  });

  it('手机目录对同日不同时段的客栈分别编号、单选，关闭后跳到正确时段', async () => {
    vi.stubGlobal('matchMedia', (media: string) => ({
      media, matches: media.includes('max-width'), addEventListener() {}, removeEventListener() {},
      addListener() {}, removeListener() {},
    }));
    const { host } = open('map-repeat-mobile');
    const rows = host.querySelectorAll<HTMLElement>('#daylist .spot[data-key="p2"]');
    fireEvent.click((await screen.findAllByRole('button', { name: '在地图上查看听松客栈' }))[1]!);
    const map = await screen.findByTestId('trip-map-overlay');
    const hotels = within(map).getAllByTestId('map-directory-item').filter(item =>
      item.dataset.entryKind === 'spot' && item.textContent?.includes('听松客栈'));
    expect(hotels.map(item => item.textContent)).toEqual(['第2站听松客栈', '第3站听松客栈']);
    const selected = () => hotels.filter(item => item.getAttribute('aria-pressed') === 'true');
    expect(selected()).toEqual([hotels[1]]);
    fireEvent.click(hotels[0]!);
    expect(selected()).toEqual([hotels[0]]);
    expect([...host.querySelectorAll('#daylist .spot.on')]).toEqual([rows[0]]);
    fireEvent.click(hotels[1]!);
    expect(selected()).toEqual([hotels[1]]);
    expect([...host.querySelectorAll('#daylist .spot.on')]).toEqual([rows[1]]);
    fireEvent.click(within(map).getByText('跳到 D1 · 第 3 站'));
    await waitFor(() => expect(document.activeElement).toBe(rows[1]));
  });

  it('从全部日期打开重复站点时，浮层默认显示定位按钮所在的那天', async () => {
    vi.stubGlobal('matchMedia', (media: string) => ({
      media, matches: media.includes('max-width'), addEventListener() {}, removeEventListener() {},
      addListener() {}, removeListener() {},
    }));
    const trip = mapTrip();
    trip.days[1]!.steps.unshift({ id: 'd2-p2', place: 'p2', slot: 'morning', do: '回客栈取行李' });
    const { host, chip, state } = open('map-repeated-across-days', '', '2031-05-02', trip);
    fireEvent.click(chip(0));
    const day2 = host.querySelector<HTMLElement>('.daycard[data-d="2"]')!;
    fireEvent.click(await within(day2).findByRole('button', { name: '在地图上查看听松客栈' }));
    expect([...host.querySelectorAll('#daylist .spot.on')]).toEqual([day2.querySelector('.spot[data-key="p2"]')]);
    const map = await screen.findByTestId('trip-map-overlay');
    expect(within(map).getByRole('button', { name: 'D2' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(map).getByLabelText('行程站点').textContent).toContain('第2天');
    expect(state()?.day).toBe(0);
  });

  it('首次打开今天，跨午夜只更新日期栏，点原按钮即可切到新的一天', () => {
    const { chip, state, host } = open('entry-midnight');
    const first = chip(1);
    expect(state()?.day).toBe(1);
    expect(first.textContent).toContain('今天');
    expect(getPlanUiState('local-owner', 'entry-midnight').rendererDay).toBe(1);
    vi.setSystemTime(new Date(2031, 4, 2));
    fireEvent.focus(window);
    expect(chip(1)).toBe(first);
    expect(first.textContent).toBe('D1');
    expect(state()?.day).toBe(1);
    expect(host.querySelector('[aria-current="date"]')).toBe(chip(2));
    fireEvent.click(chip(2));
    expect(state()?.day).toBe(2);
    expect(host.querySelector('.daycard[data-d="2"]')).not.toBeNull();
    expect(host.querySelector('.daycard[data-d="1"]')).toBeNull();
  });

  it.each(['?day=2', '?place=p3'])('%s 优先于已记住的视图，切到记账再回来不重放链接', (search) => {
    const id = search.includes('place') ? 'entry-place' : 'entry-day';
    patchPlanUiState('local-owner', id, { rendererDay: 1, rendererView: 'cost' });
    const { chip, state, host, activate } = open(id, search);
    expect(state()?.day).toBe(2);
    expect(host.querySelector<HTMLInputElement>('input[data-tab-key="tab-trip"]')?.checked).toBe(true);
    if (search.includes('place')) expect(state()?.spot).toBe('p3');
    fireEvent.click(chip(0));
    activate(false);
    activate(true);
    expect(state()).toMatchObject({ day: 0, spot: '' });
    expect(getPlanUiState('local-owner', id).rendererDay).toBe(0);
  });

  it.each([{ rendererDay: 0 }, { rendererDay: 2 }, { rendererView: 'stay' }])('恢复已选日期或其他视图 %o', (saved) => {
    const id = `entry-${JSON.stringify(saved)}`;
    patchPlanUiState('local-owner', id, saved);
    const { host, state } = open(id);
    expect(state()?.day).toBe('rendererDay' in saved ? saved.rendererDay : 0);
    if ('rendererView' in saved) {
      expect(host.querySelector<HTMLInputElement>('input[data-tab-key="tab-stay"]')?.checked).toBe(true);
    }
  });

  it('计划日期覆盖今天，但实际行程没有 D3 时不标记、不筛选', () => {
    vi.setSystemTime(new Date(2031, 4, 3));
    const { host, state } = open('entry-short', '', '2031-05-03');
    expect(state()?.day).toBe(0);
    expect(host.querySelector('#daybar [aria-current="date"]')).toBeNull();
  });
});
