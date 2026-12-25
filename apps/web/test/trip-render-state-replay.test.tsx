// @vitest-environment jsdom
/**
 * 行程渲染器日期/视图状态跨重挂回放：
 * - 点击日期 chip 与视图 tab 后写入按计划隔离的 store；
 * - TripSurface 重新挂载/数据更新 boot 后回放日期与视图；
 * - 旧状态超出新版本天数时回落「全部」并同步 store；
 * - 不同计划 scope 互不影响。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { TripSurface } from '@tripatlas/ui/online';
import {
  getPlanUiState,
  patchPlanUiState,
} from '../../../packages/ui/src/online/lib/planUiStore';
import { buildReferenceTrip } from './support/data/referenceTrip';

afterEach(() => {
  cleanup();
});

function hostOf(container: HTMLElement): HTMLElement {
  return container.querySelector<HTMLElement>('.trip-render-host')!;
}

describe('TripSurface 状态回放', () => {
  it('日期与视图状态写入 store，并在数据更新重挂后回放', async () => {
    const trip = buildReferenceTrip();
    const { container, rerender } = render(
      <TripSurface data={trip} enableMap={false} renderStateScope="plan-replay" />,
    );
    const host = hostOf(container);
    await waitFor(() => expect(host.querySelector('#daybar button[data-day="1"]')).toBeTruthy());

    fireEvent.click(host.querySelector<HTMLButtonElement>('#daybar button[data-day="1"]')!);
    fireEvent.click(host.querySelector<HTMLInputElement>('#tab-cost')!);

    expect(getPlanUiState('local-owner', 'plan-replay').rendererDay).toBe(1);
    expect(getPlanUiState('local-owner', 'plan-replay').rendererView).toBe('cost');

    const nextTrip = { ...trip, title: `${trip.title} · 更新` };
    rerender(<TripSurface data={nextTrip} enableMap={false} renderStateScope="plan-replay" />);
    const nextHost = hostOf(container);
    await waitFor(() =>
      expect(nextHost.querySelector('#daybar button[data-day="1"]')?.classList.contains('on')).toBe(
        true,
      ),
    );
    expect(nextHost.querySelector<HTMLInputElement>('#tab-cost')!.checked).toBe(true);
    expect(nextHost.querySelector('#daybar button[data-day="0"]')?.classList.contains('on')).toBe(
      false,
    );
  });

  it('不同计划 scope 互不串状态', async () => {
    const trip = buildReferenceTrip();
    const first = render(
      <TripSurface data={trip} enableMap={false} renderStateScope="plan-a" />,
    );
    const firstHost = hostOf(first.container);
    await waitFor(() => expect(firstHost.querySelector('#daybar button[data-day="1"]')).toBeTruthy());
    fireEvent.click(firstHost.querySelector<HTMLButtonElement>('#daybar button[data-day="1"]')!);
    fireEvent.click(firstHost.querySelector<HTMLInputElement>('#tab-stay')!);
    first.unmount();

    const second = render(
      <TripSurface data={buildReferenceTrip()} enableMap={false} renderStateScope="plan-b" />,
    );
    const secondHost = hostOf(second.container);
    await waitFor(() => expect(secondHost.querySelector('#daybar button[data-day="0"]')).toBeTruthy());
    expect(secondHost.querySelector('#daybar button[data-day="0"]')?.classList.contains('on')).toBe(
      true,
    );
    expect(secondHost.querySelector<HTMLInputElement>('#tab-trip')!.checked).toBe(true);
    expect(secondHost.querySelector<HTMLInputElement>('#tab-stay')!.checked).toBe(false);
  });

  it('版本天数变少导致持久化日期失效时回落「全部」并更新 store', async () => {
    const trip = buildReferenceTrip();
    patchPlanUiState('local-owner', 'plan-shrink', { rendererDay: 99, rendererView: 'stay' });
    const { container } = render(
      <TripSurface data={trip} enableMap={false} renderStateScope="plan-shrink" />,
    );
    const host = hostOf(container);
    await waitFor(() =>
      expect(host.querySelector('#daybar button[data-day="0"]')?.classList.contains('on')).toBe(
        true,
      ),
    );
    expect(getPlanUiState('local-owner', 'plan-shrink').rendererDay).toBe(0);
    expect(host.querySelector<HTMLInputElement>('#tab-stay')!.checked).toBe(true);
  });
});
