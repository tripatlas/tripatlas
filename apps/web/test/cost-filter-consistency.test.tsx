/**
 * 费用子 Tab：日期 / 类型筛选联动一致性（4 格汇总 / 明细 / 分类汇总 / 地图事件）。
 * 真实挂载 + 真实点击 chip，覆盖组合筛选、空交集、切回全部。
 */
import { describe, expect, it } from 'vitest';
import { fireEvent, render, waitFor } from '@testing-library/react';
import { summarizeBudget } from '@tripatlas/core/budget';
import { formatYuan } from '@tripatlas/core/money';

import { TripSurface } from '@tripatlas/ui/online';
import { buildReferenceTrip } from './support/data/referenceTrip';
import type { TripFilterDetail } from '@tripatlas/ui/online';

const trip = buildReferenceTrip();

/** 当前费用明细里的预算项行。 */
function dataRows(host: HTMLElement): HTMLElement[] {
  return [...host.querySelectorAll<HTMLElement>('#costdetail .costitem')];
}

/** 当前分类汇总行。 */
function typeRows(host: HTMLElement): HTMLElement[] {
  return [...host.querySelectorAll<HTMLElement>('#costtypesum .costcatrow')];
}

/** 按筛选从原始预算行算出 4 格汇总应该显示的值（独立断言口径）。 */
function expectedSummary(dayNo: number, category: string): string[] {
  const rows = trip.budget_items.filter(
    (item) => (dayNo === 0 || item.day_no === dayNo) && (!category || item.category === category),
  );
  const summary = summarizeBudget(rows, trip.meta.travelers);
  return [formatYuan(summary.low), formatYuan(summary.high), formatYuan(summary.avg), formatYuan(summary.per_person)];
}

function summaryText(host: HTMLElement): string {
  return host.querySelector('#costsum')?.textContent ?? '';
}

/** 汇总卡必须同时展示均价、节俭、舒适、人均四个数字。 */
function expectSummary(host: HTMLElement, values: string[]): void {
  const text = summaryText(host);
  for (const value of values) expect(text).toContain(value);
}

describe('费用筛选联动（日期 / 类型）', () => {
  it('日期筛选：4 格汇总、明细、分类汇总与事件 days 同源一致', async () => {
    const { container } = render(<TripSurface data={trip} enableMap={false} />);
    const host = container.querySelector<HTMLElement>('.trip-render-host')!;
    fireEvent.click(host.querySelector<HTMLInputElement>('input[data-tab-key="tab-cost"]')!);
    const events: TripFilterDetail[] = [];
    host.addEventListener('trip:filter', (event) => {
      events.push((event as CustomEvent<TripFilterDetail>).detail);
    });

    const day2 = trip.days[1]!.day_no;
    fireEvent.click(host.querySelector<HTMLButtonElement>(`#costdaybar button[data-cday="${day2}"]`)!);

    const expectedRows = trip.budget_items.filter((item) => item.day_no === day2);
    expect(dataRows(host).length).toBe(expectedRows.length);
    expectSummary(host, expectedSummary(day2, ''));
    const expectedCats = new Set(expectedRows.map((item) => item.category));
    expect(new Set(typeRows(host).map((row) => row.querySelector('.costcatname')?.textContent))).toEqual(
      expectedCats,
    );
    const last = events.at(-1)!;
    expect(last.cost_day_no).toBe(day2);
    expect(last.days).toEqual([day2]);
    // 费用概览标注与可见行数一致，明细表不再重复合计行
    expect(host.querySelector('#costoverviewmeta')?.textContent).toContain(
      `预算项 ${expectedRows.length} 项`,
    );
  });

  it('类型筛选与日期取交集；切换日期不覆盖已选类型', async () => {
    const { container } = render(<TripSurface data={trip} enableMap={false} />);
    const host = container.querySelector<HTMLElement>('.trip-render-host')!;
    fireEvent.click(host.querySelector<HTMLInputElement>('input[data-tab-key="tab-cost"]')!);
    const day1 = trip.days[0]!.day_no;
    const category = '餐饮';
    expect(
      trip.budget_items.some((item) => item.day_no === day1 && item.category === category),
    ).toBe(true);

    fireEvent.click(host.querySelector<HTMLButtonElement>(`#costtypebar button[data-ctype="${category}"]`)!);
    const categoryOnly = trip.budget_items.filter((item) => item.category === category);
    expect(dataRows(host).length).toBe(categoryOnly.length);
    expectSummary(host, expectedSummary(0, category));
    expect(typeRows(host).length).toBe(1);
    expect(host.querySelector('#costtypesum .costcatname')?.textContent).toBe(category);

    // 加日期 → 交集
    fireEvent.click(host.querySelector<HTMLButtonElement>(`#costdaybar button[data-cday="${day1}"]`)!);
    const intersection = categoryOnly.filter((item) => item.day_no === day1);
    expect(dataRows(host).length).toBe(intersection.length);
    expectSummary(host, expectedSummary(day1, category));
    // 类型 chip 仍高亮、未被日期点击覆盖
    expect(
      host.querySelector(`#costtypebar button[data-ctype="${category}"]`)?.classList.contains('on'),
    ).toBe(true);
    expect(
      host.querySelector(`#costdaybar button[data-cday="${day1}"]`)?.classList.contains('on'),
    ).toBe(true);

    // “类型 + 全部日期”与“类型 + D1”结果不同且都正确
    fireEvent.click(host.querySelector<HTMLButtonElement>('#costdaybar button[data-cday="0"]')!);
    expect(dataRows(host).length).toBe(categoryOnly.length);
    expect(
      host.querySelector(`#costtypebar button[data-ctype="${category}"]`)?.classList.contains('on'),
    ).toBe(true);
  });

  it('交集为空：明细空态 + 合计 0，事件 days 为空数组（地图不回落全量）', async () => {
    // 找一个「有预算行的天 + 全部类型里该天没有的类型」组合，保证点击后交集为空。
    const allCategories = [...new Set(trip.budget_items.map((item) => item.category))];
    let emptyDay = 0;
    let emptyCategory = '';
    for (const day of trip.days) {
      const dayCats = new Set(
        trip.budget_items.filter((item) => item.day_no === day.day_no).map((item) => item.category),
      );
      const missing = allCategories.find((category) => !dayCats.has(category));
      if (missing && trip.budget_items.some((item) => item.day_no === day.day_no)) {
        emptyDay = day.day_no;
        emptyCategory = missing;
        break;
      }
    }
    expect(emptyCategory, '参考数据应存在某天缺失的预算类型').toBeTruthy();

    const { container } = render(<TripSurface data={trip} enableMap={false} />);
    const host = container.querySelector<HTMLElement>('.trip-render-host')!;
    fireEvent.click(host.querySelector<HTMLInputElement>('input[data-tab-key="tab-cost"]')!);
    const events: TripFilterDetail[] = [];
    host.addEventListener('trip:filter', (event) => {
      events.push((event as CustomEvent<TripFilterDetail>).detail);
    });

    // 先选一个有数据的组合，确认不是残留上一次的值
    fireEvent.click(
      host.querySelector<HTMLButtonElement>(`#costdaybar button[data-cday="${emptyDay}"]`)!,
    );
    expect(dataRows(host).length).toBeGreaterThan(0);

    fireEvent.click(
      host.querySelector<HTMLButtonElement>(
        `#costtypebar button[data-ctype="${emptyCategory}"]`,
      )!,
    );
    await waitFor(() => {
      expect(host.querySelector('#costdetail .cost-empty')?.textContent).toContain('当前筛选下没有预算条目');
    });
    expect(dataRows(host).length).toBe(0);
    expect(host.querySelector('#costoverviewmeta')?.textContent).toContain('预算项 0 项');
    expect(summaryText(host)).toContain('¥0');
    const last = events.at(-1)!;
    expect(last.cost_day_no).toBe(emptyDay);
    expect(last.category).toBe(emptyCategory);
    expect(last.days).toEqual([]);
  });

  it('切走子 Tab 再回来：筛选状态与内容保持一致', () => {
    const { container } = render(<TripSurface data={trip} enableMap={false} />);
    const host = container.querySelector<HTMLElement>('.trip-render-host')!;
    fireEvent.click(host.querySelector<HTMLInputElement>('input[data-tab-key="tab-cost"]')!);
    const day2 = trip.days[1]!.day_no;
    fireEvent.click(host.querySelector<HTMLButtonElement>(`#costdaybar button[data-cday="${day2}"]`)!);

    // 切到行程子 Tab 再切回费用（radio change 只切显隐，不应丢状态）
    fireEvent.click(host.querySelector('[data-tab-key="tab-trip"]')!);
    fireEvent.click(host.querySelector('[data-tab-key="tab-cost"]')!);
    expect(host.querySelector(`#costdaybar button[data-cday="${day2}"]`)?.classList.contains('on')).toBe(true);
    expect([...host.querySelectorAll('#costdetail .costday')].map((el) => el.getAttribute('data-day'))).toEqual([String(day2)]);
  });
});
