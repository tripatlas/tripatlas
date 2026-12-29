// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { calendarDay, planEntry, useCalendarDate } from '../src/online/lib/planEntry.js';
import { getPlanUiState, patchPlanUiState, resetPlanUiStoreForTests } from '../src/online/lib/planUiStore.js';

const plan = { date_from: '2031-05-01', date_to: '2031-05-09', latest_version_no: 1 };

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetPlanUiStoreForTests();
});

describe('计划入口的设备日历与会话', () => {
  it.each([
    ['2031-04-28', '距出发 3 天 · 5 月 1 日出发', '打开行程'],
    ['2031-05-01', '今天 D1 / 9 · 5 月 1 日', '查看今天'],
    ['2031-05-09', '今天 D9 / 9 · 5 月 9 日', '查看今天'],
    ['2031-05-10', '5 月 1 日至 9 日 · 共 9 天', '打开行程'],
  ])('%s 的阶段', (date, dateLabel, action) => {
    expect(planEntry(plan, date, {})).toMatchObject({ dateLabel, action });
  });

  it('缺少可靠依据时不推算天数', () => {
    for (const input of [{ ...plan, date_from: '' }, { ...plan, date_to: '2031-05-00' }, { ...plan, latest_version_no: 0 }]) {
      const entry = planEntry(input, '2031-05-03', {});
      expect(entry.action).toBe('打开行程');
      expect(entry.dateLabel).not.toMatch(/D\d|天/);
    }
    vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(() => { throw new Error('no timezone'); });
    const { result } = renderHook(useCalendarDate);
    expect(result.current).toBeNull();
    expect(planEntry(plan, result.current, {}).todayDay).toBeNull();
  });

  it('重叠计划独立计算日期，切换用户再返回也不恢复前一会话', () => {
    patchPlanUiState('a', 'p1', { rendererDay: 4 });
    const today = '2031-05-03';
    expect(planEntry(plan, today, getPlanUiState('a', 'p1'))).toMatchObject({ todayDay: 3, action: '继续看 D4' });
    expect(planEntry({ ...plan, date_from: today }, today, getPlanUiState('a', 'p2'))).toMatchObject({ todayDay: 1, action: '查看今天' });
    expect(getPlanUiState('b', 'p1').rendererDay).toBeUndefined();
    expect(getPlanUiState('a', 'p1').rendererDay).toBeUndefined();
  });

  it('本地跨午夜刷新，后台恢复后重新读取日期', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2031, 4, 3, 23, 59, 59));
    const { result } = renderHook(useCalendarDate);
    expect(result.current).toBe('2031-05-03');
    act(() => vi.advanceTimersByTime(1000));
    expect(result.current).toBe('2031-05-04');
    vi.setSystemTime(new Date(2031, 4, 6, 12));
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(calendarDay(plan.date_from, plan.date_to, result.current)).toBe(6);
  });
});
