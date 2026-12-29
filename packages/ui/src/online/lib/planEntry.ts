import { useEffect, useState } from 'react';
import type { OnlinePlanSummary } from '../services.js';
import { daysBetween, parseIsoDate, todayIso } from './date.js';
import type { PlanUiState } from './planUiStore.js';

// 计划只有日历日期，没有目的地时区。与日期输入一致，采用设备当地日历，不按 UTC 截日。
function localDate(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone ? todayIso() : null;
  } catch {
    return null;
  }
}

/** 只刷新日期标记；打开意图由行程页在进入时读取一次。 */
export function useCalendarDate(): string | null {
  const [date, setDate] = useState(localDate);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    function refresh() {
      clearTimeout(timer);
      setDate(localDate());
      const midnight = new Date();
      midnight.setHours(24, 0, 0, 0);
      timer = setTimeout(refresh, Math.max(1, midnight.getTime() - Date.now()));
    }
    refresh();
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);
  return date;
}

export function calendarDay(from: string | null | undefined, to: string | null | undefined, today: string | null): number | null {
  if (!from || !to || !today) return null;
  const count = daysBetween(from, to);
  const day = daysBetween(from, today);
  return count && day && day <= count ? day : null;
}

function monthDay(iso: string): string {
  return `${Number(iso.slice(5, 7))} 月 ${Number(iso.slice(8))} 日`;
}

export function planEntry(
  plan: Pick<OnlinePlanSummary, 'date_from' | 'date_to' | 'latest_version_no'>,
  today: string | null,
  saved: PlanUiState,
): { dateLabel: string; action: string; todayDay: number | null } {
  const { date_from: from, date_to: to } = plan;
  const fallback = (dateLabel: string) => ({ dateLabel, action: '打开行程', todayDay: null });
  const count = from && to ? daysBetween(from, to) : null;
  if (!from || !to || !count || !today || !parseIsoDate(today) || !(plan.latest_version_no > 0)) {
    const dates = [from, to].filter(value => value && parseIsoDate(value));
    return fallback(dates.join(' 至 ') || '日期待定');
  }
  const until = daysBetween(today, from);
  if (until && until > 1) {
    return fallback(`距出发 ${until - 1} 天 · ${monthDay(from)}出发`);
  }
  const day = calendarDay(from, to, today);
  if (!day) {
    const end = from.slice(0, 7) === to.slice(0, 7) ? `${Number(to.slice(8))} 日` : monthDay(to);
    const range = count === 1 ? monthDay(from) : `${monthDay(from)}至 ${end}`;
    return fallback(`${range} · 共 ${count} 天`);
  }
  const { rendererDay, rendererView } = saved;
  let action = rendererDay === undefined && !rendererView ? '查看今天' : '打开行程';
  if ((!rendererView || rendererView === 'trip') && rendererDay && Number.isInteger(rendererDay) && rendererDay > 0 && rendererDay <= count) {
    action = `继续看 D${rendererDay}`;
  }
  return { dateLabel: `今天 D${day} / ${count} · ${monthDay(today)}`, action, todayDay: day };
}
