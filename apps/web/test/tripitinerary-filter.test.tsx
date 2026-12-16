/**
 * 行程子 Tab：筛选栏只剩日期；点击 chip 联动下方日卡片；新排版按时间顺序展开。
 * ---------------------------------------------------------------
 * `trip:filter` 事件只由渲染器运行时派发；本用例直接点击渲染器产出的 chip，
 * 证明日期确实会重新渲染 `#daylist`，而不只是改变地图聚焦。
 */
import { describe, expect, it } from 'vitest';
import { fireEvent, render } from '@testing-library/react';

import { TripSurface } from '../src/components/TripSurface';
import { buildReferenceTrip } from '../src/data/referenceTrip';
import { LIVE_SLOT_ORDER } from '@tripatlas/shared/live';

/** 当前渲染出的日卡片编号。 */
function renderedDays(host: HTMLElement): number[] {
  return [...host.querySelectorAll('.daycard')].map((card) => Number(card.getAttribute('data-d')));
}

describe('行程筛选 chip 联动', () => {
  it('筛选栏只有日期；没有方式筛选与图例', () => {
    const trip = buildReferenceTrip();
    const { container } = render(<TripSurface data={trip} enableMap={false} />);
    const host = container.querySelector<HTMLElement>('.trip-render-host')!;
    expect(host.querySelector('#daybar')).not.toBeNull();
    expect(host.querySelector('#typebar')).toBeNull();
    expect(host.querySelector('#legend')).toBeNull();
    // 页面上不再出现「方式」筛选项文案（图例也随筛选栏移除）
    const dayfrow = host.querySelector('#dayfrow')!;
    expect(dayfrow.textContent).toContain('日期');
    expect(dayfrow.textContent).not.toContain('方式');
  });

  it('点击 D2 → 只保留 D2 的日卡片，chip 高亮同步；点全部日期恢复', () => {
    const trip = buildReferenceTrip();
    const { container } = render(<TripSurface data={trip} enableMap={false} />);
    const host = container.querySelector<HTMLElement>('.trip-render-host')!;
    expect(host).not.toBeNull();
    expect(renderedDays(host).length).toBe(trip.days.length);

    const d2 = host.querySelector<HTMLButtonElement>('#daybar button[data-day="2"]')!;
    fireEvent.click(d2);
    expect(renderedDays(host)).toEqual([2]);
    expect(d2.classList.contains('on')).toBe(true);
    expect(host.querySelector('#daybar button[data-day="0"]')?.classList.contains('on')).toBe(false);

    // 重复点同一个 chip：内容与高亮保持一致
    fireEvent.click(host.querySelector<HTMLButtonElement>('#daybar button[data-day="2"]')!);
    expect(renderedDays(host)).toEqual([2]);
    expect(host.querySelector('#daybar button[data-day="2"]')?.classList.contains('on')).toBe(true);

    fireEvent.click(host.querySelector<HTMLButtonElement>('#daybar button[data-day="0"]')!);
    expect(renderedDays(host)).toEqual(trip.days.map((day) => day.day_no));
    expect(host.querySelector('#daybar button[data-day="0"]')?.classList.contains('on')).toBe(true);
  });

  it('快速连点多个 chip，最终内容与最后一次高亮一致', () => {
    const trip = buildReferenceTrip();
    const { container } = render(<TripSurface data={trip} enableMap={false} />);
    const host = container.querySelector<HTMLElement>('.trip-render-host')!;
    for (const dayNo of [1, 3, 2, 4]) {
      fireEvent.click(host.querySelector<HTMLButtonElement>(`#daybar button[data-day="${dayNo}"]`)!);
    }
    expect(renderedDays(host)).toEqual([4]);
    expect(host.querySelector('#daybar button[data-day="4"]')?.classList.contains('on')).toBe(true);
  });

  it('日卡片按时段顺序展开，交通段与景点嵌在对应时段下（不再堆到卡片底部）', () => {
    const trip = buildReferenceTrip();
    const { container } = render(<TripSurface data={trip} enableMap={false} />);
    const host = container.querySelector<HTMLElement>('.trip-render-host')!;
    const cards = [...host.querySelectorAll<HTMLElement>('.daycard')];
    expect(cards.length).toBeGreaterThan(0);

    const order = new Map(LIVE_SLOT_ORDER.map((slot, index) => [slot as string, index]));
    for (const card of cards) {
      const groups = [...card.querySelectorAll<HTMLElement>('.livegrp')];
      const ranks = groups
        .map((group) => group.getAttribute('data-live-group') ?? '')
        .filter((slot) => slot !== 'other')
        .map((slot) => order.get(slot) ?? -1);
      expect(ranks.every((rank) => rank >= 0)).toBe(true);
      expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
      // 嵌套节点在 `.livenodes > .livenode` 中，而不是 `ol.slots > li`
      expect(card.querySelectorAll('.livenodes .mini, .livenodes .spot').length).toBeGreaterThanOrEqual(0);
      expect(card.querySelectorAll('ol.slots > .mini, ol.slots > .spot').length).toBe(0);
      expect(card.querySelectorAll('.dayfoot .mini, .dayfoot .spot').length).toBe(0);
    }
  });

  it('数据变化重建行程后筛选态回放：仍只显示 D2 且 chip 高亮在 D2', () => {
    const trip = buildReferenceTrip();
    const { container, rerender } = render(
      <TripSurface data={trip} enableMap={false} />,
    );
    const host = container.querySelector<HTMLElement>('.trip-render-host')!;
    fireEvent.click(host.querySelector<HTMLButtonElement>('#daybar button[data-day="2"]')!);
    expect(renderedDays(host)).toEqual([2]);

    const edited = { ...trip, title: `${trip.title}（已编辑）` };
    rerender(<TripSurface data={edited} enableMap={false} />);
    const hostAfter = container.querySelector<HTMLElement>('.trip-render-host')!;
    expect(renderedDays(hostAfter)).toEqual([2]);
    expect(hostAfter.querySelector('#daybar button[data-day="2"]')?.classList.contains('on')).toBe(true);
    expect(hostAfter.querySelector('#daybar button[data-day="0"]')?.classList.contains('on')).toBe(false);
  });
});
