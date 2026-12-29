// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ItineraryTab } from '@tripatlas/ui/online';
import { getPlanUiState, patchPlanUiState } from '../../../packages/ui/src/online/lib/planUiStore';
import { makePermissions, makePlan, makeShell, makeVersion } from './support/editHarness';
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
  vi.useRealTimers();
});

function open(id: string, search = '', to = '2031-05-02') {
  const shell = makeShell(makeVersion());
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
