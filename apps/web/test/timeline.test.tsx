/**
 * 时间轴测试。
 * ---------------------------------------------------------------
 * 时间轴只做两件事：切换「按天 / 按阶段」视图、选某一天。
 * 筛选动作由 `useTripShell` 转发给**渲染器自己的 chip**（筛选只有一份状态机）。
 */

import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { ItineraryDay, Phase } from '@tripatlas/shared/types';
import { Timeline } from '../src/components/Timeline';



/** 行程日。 */
const DAYS: ItineraryDay[] = [
  {
    day_no: 1,
    date: '2031-05-01',
    title: 'D1',
    place_keys: [],
    slots: { morning: '', afternoon: '', evening: '' },
  },
  {
    day_no: 2,
    date: '2031-05-02',
    title: 'D2',
    place_keys: [],
    slots: { morning: '', afternoon: '', evening: '' },
  },
  {
    day_no: 3,
    date: '2031-05-03',
    title: 'D3',
    place_keys: [],
    slots: { morning: '', afternoon: '', evening: '' },
  },
];

/** 阶段。 */
const PHASES: Phase[] = [
  { id: 'p1', name: '黄山 2 晚', start_day_no: 1, end_day_no: 2, source: 'auto_derived' },
  { id: 'p2', name: '上饶 1 晚', start_day_no: 3, end_day_no: 3, source: 'auto_derived' },
];

describe('Timeline', () => {
  it('按天视图渲染 D1..Dn 与「全部」', () => {
    render(
      <Timeline
        days={DAYS}
        phases={PHASES}
        mode="day"
        onModeChange={() => undefined}
        selectedDay={null}
        onSelectDay={() => undefined}
      />,
    );
    expect(screen.getByTestId('timeline-day-1')).toBeTruthy();
    expect(screen.getByTestId('timeline-day-3')).toBeTruthy();
    expect(screen.getByTestId('timeline-day-all')).toBeTruthy();
    expect(screen.queryByTestId('timeline-phase-p1')).toBeNull();
  });

  it('点击某一天触发 onSelectDay', () => {
    const onSelectDay = vi.fn();
    render(
      <Timeline
        days={DAYS}
        phases={PHASES}
        mode="day"
        onModeChange={() => undefined}
        selectedDay={null}
        onSelectDay={onSelectDay}
      />,
    );
    fireEvent.click(screen.getByTestId('timeline-day-2'));
    expect(onSelectDay).toHaveBeenCalledWith(2);
  });

  it('再次点击已选中的天 → 取消筛选（回到全部）', () => {
    const onSelectDay = vi.fn();
    render(
      <Timeline
        days={DAYS}
        phases={PHASES}
        mode="day"
        onModeChange={() => undefined}
        selectedDay={2}
        onSelectDay={onSelectDay}
      />,
    );
    fireEvent.click(screen.getByTestId('timeline-day-2'));
    expect(onSelectDay).toHaveBeenCalledWith(null);
  });

  it('切换到按阶段视图渲染阶段条', () => {
    const onModeChange = vi.fn();
    render(
      <Timeline
        days={DAYS}
        phases={PHASES}
        mode="day"
        onModeChange={onModeChange}
        selectedDay={null}
        onSelectDay={() => undefined}
      />,
    );
    fireEvent.click(screen.getByTestId('timeline-mode-phase'));
    expect(onModeChange).toHaveBeenCalledWith('phase');
  });

  it('标出「今天」', () => {
    render(
      <Timeline
        days={DAYS}
        phases={PHASES}
        mode="day"
        onModeChange={() => undefined}
        selectedDay={null}
        onSelectDay={() => undefined}
        todayDayNo={3}
      />,
    );
    expect(screen.getByTestId('timeline-today').textContent).toContain('D3');
  });
});
