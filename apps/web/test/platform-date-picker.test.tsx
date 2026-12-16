/**
 * 平台统一日期字段：中文展示、日历选择回传 `YYYY-MM-DD`、范围限制、清空与今天。
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import dayjs from 'dayjs';
import PlatformDatePicker from '../src/components/PlatformDatePicker';

/** 打开桌面端日历弹层。 */
function openCalendar(): HTMLElement {
  fireEvent.click(screen.getByRole('button', { name: /选择日期/ }));
  return screen.getByRole('dialog');
}

describe('PlatformDatePicker', () => {
  it('展示中文日期，打开日历选择日期后回传 YYYY-MM-DD', async () => {
    const onChange = vi.fn();
    render(
      <PlatformDatePicker label="出发日期" value="2026-12-16" onChange={onChange} testId="depart" />,
    );
    const input = screen.getByTestId('depart') as HTMLInputElement;
    expect(input.value).toBe('2026年12月16日');

    openCalendar();
    fireEvent.click(screen.getByRole('gridcell', { name: '20' }));

    expect(onChange).toHaveBeenCalledWith('2026-12-20');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('min / max 之外的日期在日历中禁用且点击无效', () => {
    const onChange = vi.fn();
    render(
      <PlatformDatePicker
        label="日期"
        value="2026-12-16"
        onChange={onChange}
        min="2026-12-10"
        max="2026-12-20"
      />,
    );
    openCalendar();

    const beforeMin = screen.getByRole('gridcell', { name: '9' }) as HTMLButtonElement;
    const inRange = screen.getByRole('gridcell', { name: '15' }) as HTMLButtonElement;
    const afterMax = screen.getByRole('gridcell', { name: '21' }) as HTMLButtonElement;
    expect(beforeMin.disabled).toBe(true);
    expect(inRange.disabled).toBe(false);
    expect(afterMax.disabled).toBe(true);

    fireEvent.click(beforeMin);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('切换月份跨年并正确回传目标日期', () => {
    const onChange = vi.fn();
    render(<PlatformDatePicker label="日期" value="2026-12-16" onChange={onChange} />);
    openCalendar();
    fireEvent.click(screen.getByRole('button', { name: '下个月' }));
    // 月份切换过渡期间新旧两个月会短暂共存，按 data-timestamp 取目标月份的日期格。
    const target = screen.getAllByRole('gridcell', { name: '5' }).find((cell) => {
      const date = new Date(Number(cell.getAttribute('data-timestamp')));
      return date.getFullYear() === 2027 && date.getMonth() === 0;
    });
    expect(target).toBeTruthy();
    fireEvent.click(target!);
    expect(onChange).toHaveBeenLastCalledWith('2027-01-05');
  });

  it('闰年 2 月 29 日可选并回传正确日期', () => {
    const onChange = vi.fn();
    render(<PlatformDatePicker label="日期" value="2028-02-01" onChange={onChange} />);
    openCalendar();
    expect(screen.getByRole('dialog').textContent).toContain('2028');
    fireEvent.click(screen.getByRole('gridcell', { name: '29' }));
    expect(onChange).toHaveBeenLastCalledWith('2028-02-29');
  });

  it('支持清除与选择今天', () => {
    const onChange = vi.fn();
    render(<PlatformDatePicker label="日期" value="2026-12-16" onChange={onChange} />);
    openCalendar();
    fireEvent.click(screen.getByRole('button', { name: '清除' }));
    expect(onChange).toHaveBeenLastCalledWith('');

    if (screen.queryByRole('dialog') === null) openCalendar();
    fireEvent.click(screen.getByRole('button', { name: '今天' }));
    expect(onChange).toHaveBeenLastCalledWith(dayjs().format('YYYY-MM-DD'));
  });

  it('空值与非法日期按未选处理，不展示错误日期', () => {
    const { rerender } = render(
      <PlatformDatePicker label="日期" value="" onChange={vi.fn()} testId="date" />,
    );
    expect((screen.getByTestId('date') as HTMLInputElement).value).toBe('');

    rerender(<PlatformDatePicker label="日期" value="2026-02-30" onChange={vi.fn()} testId="date" />);
    expect((screen.getByTestId('date') as HTMLInputElement).value).toBe('');
  });
});
