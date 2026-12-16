/**
 * 换 data 时保住 `#side` 的滚动位置。
 * ---------------------------------------------------------------
 * 【为什么这条必须存在】`TripSurface` 的 effect 依赖 `artifacts.fragment`，
 * `data` 一变就整体替换 `host.innerHTML` —— 新的 `#side` 是全新元素，`scrollTop` 归零。
 * 就地编辑每提交一处都会换一次 data，于是「改到第 5 天会被弹回第 1 天」。
 *
 * 验收：挂载 → `#side` 滚到 300 → 换 data → 仍是 300。
 */

import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';

import { TripSurface } from '../src/components/TripSurface';
import { buildEditTrip } from './support/editHarness';

/** 取渲染宿主的 `#side` 元素。 */
function sideOf(container: HTMLElement): HTMLElement {
  const side = container.querySelector<HTMLElement>('.trip-render-host #side');
  expect(side).not.toBeNull();
  return side!;
}

describe('行程侧栏滚动位置保持', () => {
  it('换 data 前滚到 300 → 换完仍是 300', () => {
    const trip = buildEditTrip();
    const { container, rerender } = render(<TripSurface data={trip} enableMap={false} />);

    const before = sideOf(container);
    before.scrollTop = 300;
    expect(before.scrollTop).toBe(300);

    // 模拟一次就地编辑提交：换一份新的 data（内容确实变了，fragment 必然不同）。
    const edited = {
      ...trip,
      days: trip.days.map((day) =>
        day.day_no === 1 ? { ...day, slots: { ...day.slots, morning: '清早飞大理' } } : day,
      ),
    };
    rerender(<TripSurface data={edited} enableMap={false} />);

    const after = sideOf(container);
    // 是**新元素**（innerHTML 整体替换过），但滚动位置被恢复。
    expect(after).not.toBe(before);
    expect(after.scrollTop).toBe(300);
  });

  it('没有滚动过（0）时不做多余写入，行为与之前一致', () => {
    const trip = buildEditTrip();
    const { container, rerender } = render(<TripSurface data={trip} enableMap={false} />);
    expect(sideOf(container).scrollTop).toBe(0);

    rerender(<TripSurface data={{ ...trip, title: '换个标题' }} enableMap={false} />);
    expect(sideOf(container).scrollTop).toBe(0);
  });
});
