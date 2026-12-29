// @vitest-environment jsdom
/**
 * 行程渲染器日期/视图状态跨重挂回放：
 * - 点击日期 chip 与视图 tab 后写入按计划隔离的 store；
 * - TripSurface 重新挂载/数据更新 boot 后回放日期与视图；
 * - 旧状态超出新版本天数时回落「全部」并同步 store；
 * - 不同计划 scope 互不影响。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { TripSurface } from '@tripatlas/ui/online';
import {
  getPlanUiState,
  patchPlanUiState,
} from '../../../packages/ui/src/online/lib/planUiStore';
import { buildReferenceTrip } from './support/data/referenceTrip';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function hostOf(container: HTMLElement): HTMLElement {
  return container.querySelector<HTMLElement>('.trip-render-host')!;
}

describe('TripSurface 状态回放', () => {
  it('链接定位后手选其他日期，结构变化导致运行时重启时按手选结果回放', () => {
    const trip = buildReferenceTrip();
    const props = {
      enableMap: false,
      renderStateScope: 'plan-link-once',
      itineraryEntry: { today: 1, day: 2, spot: '' },
    };
    const { container, rerender } = render(<TripSurface {...props} data={trip} />);
    const host = hostOf(container);
    expect(window.__tripRendererGetState?.(host)?.day).toBe(2);
    const third = host.querySelector<HTMLButtonElement>('#daybar button[data-day="3"]')!;
    const bar = third.parentElement!;
    Object.defineProperties(bar, { clientWidth: { value: 120 }, scrollWidth: { value: 300 } });
    bar.getBoundingClientRect = () => new DOMRect(10, 0, 120, 44);
    third.getBoundingClientRect = () => new DOMRect(100 - bar.scrollLeft, 6, 44, 32);
    third.focus();
    expect(bar.scrollLeft).toBe(14);
    expect(window.__tripRendererGetState?.(host)?.day).toBe(2);
    fireEvent.click(third);
    rerender(<TripSurface {...props} data={{ ...trip, title: `${trip.title} · 更新` }} />);
    expect(third.isConnected).toBe(false);
    expect(window.__tripRendererGetState?.(host)?.day).toBe(3);
    expect(host.querySelector('#daybar [aria-current="date"]')?.getAttribute('data-day')).toBe('1');
  });

  it('日期与视图状态写入 store，并在数据更新重挂后回放', async () => {
    const trip = buildReferenceTrip();
    const { container, rerender } = render(
      <TripSurface data={trip} enableMap={false} renderStateScope="plan-replay" />,
    );
    const host = hostOf(container);
    await waitFor(() => expect(host.querySelector('#daybar button[data-day="1"]')).toBeTruthy());

    fireEvent.click(host.querySelector<HTMLButtonElement>('#daybar button[data-day="1"]')!);
    fireEvent.click(host.querySelector<HTMLInputElement>('[data-tab-key="tab-cost"]')!);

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
    expect(nextHost.querySelector<HTMLInputElement>('[data-tab-key="tab-cost"]')!.checked).toBe(true);
    expect(nextHost.querySelector('#daybar button[data-day="0"]')?.classList.contains('on')).toBe(
      false,
    );
  });

  it('预算回放到最后一个类别时，重建的横向筛选条自动滚到完整可见', () => {
    const trip = buildReferenceTrip();
    const props = { enableMap: false, renderStateScope: 'plan-cost-category-replay' };
    const { container, rerender } = render(<TripSurface {...props} data={trip} />);
    const host = hostOf(container);
    fireEvent.click(host.querySelector<HTMLInputElement>('[data-tab-key="tab-cost"]')!);
    const previousBar = host.querySelector<HTMLElement>('#costtypebar')!;
    const last = previousBar.querySelector<HTMLButtonElement>('button:last-child')!;
    const category = last.getAttribute('data-ctype');
    expect(category).toBeTruthy();
    fireEvent.click(last);
    expect(window.__tripRendererGetState?.(host)?.ctype).toBe(category);

    const width = Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth')!.get!;
    const scrollWidth = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollWidth')!.get!;
    const rect = Element.prototype.getBoundingClientRect;
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
      return this.id === 'costtypebar' && !this.parentElement?.classList.contains('hidden') ? 120 : width.call(this);
    });
    vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockImplementation(function (this: Element) {
      return this.id === 'costtypebar' ? 300 : scrollWidth.call(this);
    });
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this.id === 'costtypebar') return new DOMRect(10, 0, 120, 44);
      if (this.matches('#costtypebar > button:last-child')) {
        return new DOMRect(266 - this.parentElement!.scrollLeft, 6, 44, 32);
      }
      return rect.call(this);
    });

    rerender(<TripSurface {...props} data={{ ...trip, title: `${trip.title} · 更新` }} />);
    const bar = host.querySelector<HTMLElement>('#costtypebar')!;
    const selected = bar.querySelector('button[aria-pressed="true"]')!;
    expect(previousBar.isConnected).toBe(false);
    expect(host.querySelector<HTMLInputElement>('[data-tab-key="tab-cost"]')!.checked).toBe(true);
    expect(selected).toBe(bar.lastElementChild);
    expect(selected.getAttribute('data-ctype')).toBe(category);
    expect(bar.scrollLeft).toBe(180);
    expect(selected.getBoundingClientRect().left).toBeGreaterThanOrEqual(bar.getBoundingClientRect().left);
    expect(selected.getBoundingClientRect().right).toBeLessThanOrEqual(bar.getBoundingClientRect().right);
  });

  it('不同计划 scope 互不串状态', async () => {
    const trip = buildReferenceTrip();
    const first = render(
      <TripSurface data={trip} enableMap={false} renderStateScope="plan-a" />,
    );
    const firstHost = hostOf(first.container);
    await waitFor(() => expect(firstHost.querySelector('#daybar button[data-day="1"]')).toBeTruthy());
    fireEvent.click(firstHost.querySelector<HTMLButtonElement>('#daybar button[data-day="1"]')!);
    fireEvent.click(firstHost.querySelector<HTMLInputElement>('[data-tab-key="tab-stay"]')!);
    first.unmount();

    const second = render(
      <TripSurface data={buildReferenceTrip()} enableMap={false} renderStateScope="plan-b" />,
    );
    const secondHost = hostOf(second.container);
    await waitFor(() => expect(secondHost.querySelector('#daybar button[data-day="0"]')).toBeTruthy());
    expect(secondHost.querySelector('#daybar button[data-day="0"]')?.classList.contains('on')).toBe(
      true,
    );
    expect(secondHost.querySelector<HTMLInputElement>('[data-tab-key="tab-trip"]')!.checked).toBe(true);
    expect(secondHost.querySelector<HTMLInputElement>('[data-tab-key="tab-stay"]')!.checked).toBe(false);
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
    expect(host.querySelector<HTMLInputElement>('[data-tab-key="tab-stay"]')!.checked).toBe(true);
  });

  it('两个渲染实例同屏（工作区 + 存档/草稿覆盖层）时 tab 互不干扰，点 B 的 tab 不会取消 A 的选中', async () => {
    const first = render(
      <TripSurface data={buildReferenceTrip()} enableMap={false} renderStateScope="plan-a" />,
    );
    const second = render(
      <TripSurface data={buildReferenceTrip()} enableMap={false} renderStateScope="plan-b" />,
    );
    const hostA = hostOf(first.container);
    const hostB = hostOf(second.container);
    await waitFor(() => {
      expect(hostA.querySelector('[data-tab-key="tab-trip"]')).toBeTruthy();
      expect(hostB.querySelector('[data-tab-key="tab-trip"]')).toBeTruthy();
    });

    // 多实例下 radio 的 name 必须按实例隔离，否则同组互斥会取消另一实例的选中态。
    const tripA = hostA.querySelector<HTMLInputElement>('[data-tab-key="tab-trip"]')!;
    const tripB = hostB.querySelector<HTMLInputElement>('[data-tab-key="tab-trip"]')!;
    expect(tripA.checked).toBe(true);
    expect(tripB.checked).toBe(true);
    expect(tripA.getAttribute('name')).not.toBe(tripB.getAttribute('name'));
    // 实例级 id / label[for] 同样隔离，不能产生重复 DOM id 或跨实例 label 关联。
    expect(tripA.id).not.toBe(tripB.id);
    expect(document.querySelectorAll(`#${tripA.id}`).length).toBe(1);
    expect(hostA.querySelector(`label[for="${tripA.id}"]`)).toBeTruthy();
    expect(hostA.querySelector(`label[for="${tripB.id}"]`)).toBeNull();

    // 点 B 实例的「预算」标签：只切 B；A 仍停在「每日行程」。
    const costLabelB = hostB.querySelector<HTMLLabelElement>('label.tab[data-tab-key="tab-cost"]')!;
    fireEvent.click(costLabelB);
    await waitFor(() =>
      expect(hostB.querySelector<HTMLInputElement>('[data-tab-key="tab-cost"]')!.checked).toBe(true),
    );
    expect(hostA.querySelector<HTMLInputElement>('[data-tab-key="tab-trip"]')!.checked).toBe(true);
    expect(hostA.querySelector<HTMLInputElement>('[data-tab-key="tab-cost"]')!.checked).toBe(false);
    expect(hostA.querySelector('label.tab[data-tab-key="tab-trip"]')!.classList.contains('on')).toBe(true);
    expect(hostA.querySelector('label.tab[data-tab-key="tab-cost"]')!.classList.contains('on')).toBe(false);
    expect(hostB.querySelector('label.tab[data-tab-key="tab-cost"]')!.classList.contains('on')).toBe(true);
    // A 的作用域 CSS 仍按本实例 radio 选中「每日行程」面板。
    const scopeA = hostA.getAttribute('data-trip-scope') ?? '';
    expect(scopeA).not.toBe('');
    expect(hostA.parentElement?.querySelector('style[data-testid="trip-scoped-css"]')?.textContent).toContain(
      `#${tripA.id}:checked`,
    );

    // 覆盖层卸载后，保活工作区 A 的选中态与内容仍在（不得回到空面板）。
    second.unmount();
    expect(hostA.querySelector<HTMLInputElement>('[data-tab-key="tab-trip"]')!.checked).toBe(true);
    expect(hostA.querySelectorAll('.daycard').length).toBeGreaterThan(0);
    expect(hostA.querySelector('label.tab[data-tab-key="tab-trip"]')!.classList.contains('on')).toBe(true);
  });
});
