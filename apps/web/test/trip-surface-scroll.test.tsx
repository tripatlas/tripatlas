/**
 * 换 data 时保住 `#side`（同一元素、滚动位置不丢）。
 * ---------------------------------------------------------------
 * 【为什么这条必须存在】以前每次编辑都会整体替换 `host.innerHTML` —— 新的 `#side`
 * 是全新元素、`scrollTop` 归零（「改到第 5 天被弹回第 1 天」），`#map` 也会被重建。
 * 现在数据更新走渲染器运行时增量重画：外壳（`#side` / `#map`）保持同一个元素，
 * 只重画依赖数据的区块。
 *
 * 验收：挂载 → `#side` 滚到 300 → 换 data → 仍是同一个 `#side`、滚动位置 300，且新内容已渲染。
 */

import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';

import { TripSurface } from '@tripatlas/ui/online';
import { buildEditTrip } from './support/editHarness';

/** 取渲染宿主的 `#side` 元素。 */
function sideOf(container: HTMLElement): HTMLElement {
  const side = container.querySelector<HTMLElement>('.trip-render-host #side');
  expect(side).not.toBeNull();
  return side!;
}

describe('行程侧栏滚动位置保持', () => {
  it('换 data 前滚到 300 → 换完仍是 300，外壳不重挂', () => {
    const trip = buildEditTrip();
    const { container, rerender } = render(<TripSurface data={trip} enableMap={false} />);

    const before = sideOf(container);
    const mapBefore = container.querySelector('.trip-render-host #map');
    before.scrollTop = 300;
    expect(before.scrollTop).toBe(300);

    // 模拟一次就地编辑提交：换一份新的 data（内容确实变了）。
    const edited = {
      ...trip,
      days: trip.days.map((day) =>
        day.day_no === 1 ? { ...day, slots: { ...day.slots, morning: '清早飞大理' } } : day,
      ),
    };
    rerender(<TripSurface data={edited} enableMap={false} />);

    const after = sideOf(container);
    expect(after).toBe(before);
    expect(after.scrollTop).toBe(300);
    expect(container.querySelector('.trip-render-host #map')).toBe(mapBefore);
    expect(after.textContent).toContain('清早飞大理');
  });

  it('没有滚动过（0）时不做多余写入，行为与之前一致', () => {
    const trip = buildEditTrip();
    const { container, rerender } = render(<TripSurface data={trip} enableMap={false} />);
    expect(sideOf(container).scrollTop).toBe(0);

    rerender(<TripSurface data={{ ...trip, title: '换个标题' }} enableMap={false} />);
    expect(sideOf(container).scrollTop).toBe(0);
    expect(container.querySelector('.trip-render-host h1')?.textContent).toBe('换个标题');
  });
});
