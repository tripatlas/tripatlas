/**
 * 账单表单：执行计划内手动记账时日期默认落在行程日，日期范围限制与提示。
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { BudgetItem, Member } from '@tripatlas/shared/types';
import { ExpenseForm } from '../src/components/ExpenseForm';

const members: Member[] = [
  {
    id: 'm1',
    plan_id: 'plan-1',
    user_id: 'u1',
    display_name: '我',
    role: 'owner',
    contact: 'none',
    status: 'active',
    joined_at: '2031-05-01T00:00:00.000Z',
  },
];

const budgetItems = [
  { id: 'b1', day_no: 1, category: '餐饮', item: '午餐', low: 30, high: 60, node_key: 'd1-meal-lunch' },
  { id: 'b2', day_no: 1, category: '门票', item: '公园门票', low: 40, high: 40 },
] as BudgetItem[];

/** 打开账单日期日历。 */
function openCalendar(): void {
  fireEvent.click(screen.getByRole('button', { name: /选择日期/ }));
}

describe('ExpenseForm · 日期默认落在行程日', () => {
  it('传入 defaultDate / dayDates 时默认值取行程日，日历限制在行程日期内', () => {
    const { unmount } = render(
      <ExpenseForm
        members={members}
        budgetItems={budgetItems}
        defaultDate="2027-02-05"
        dayDates={['2027-02-05', '2027-02-06']}
        onSubmit={vi.fn()}
      />,
    );
    const input = screen.getByTestId('expense-date') as HTMLInputElement;
    expect(input.value).toBe('2027年02月05日');
    expect(screen.queryByText('不在本次行程日期内，将计入「其他日期记账」')).toBeNull();

    openCalendar();
    expect((screen.getByRole('gridcell', { name: '4' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('gridcell', { name: '5' }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole('gridcell', { name: '6' }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole('gridcell', { name: '7' }) as HTMLButtonElement).disabled).toBe(true);
    unmount();
  });

  it('编辑超出范围的旧账单保留原日期并提示归入「其他日期记账」', () => {
    render(
      <ExpenseForm
        members={members}
        budgetItems={budgetItems}
        dayDates={['2027-02-05', '2027-02-06']}
        initial={{
          id: 'e1',
          occurred_on: '2027-03-01',
          phase_auto: true,
          category: '餐饮',
          payment_method: '未指定',
          payer_id: 'm1',
          amount: 3000,
          currency: 'CNY',
          unit_basis: 'per_group',
          split_mode: 'equal',
          participants: ['m1'],
          shares: { m1: 3000 },
        }}
        onSubmit={vi.fn()}
      />,
    );
    const input = screen.getByTestId('expense-date') as HTMLInputElement;
    expect(input.value).toBe('2027年03月01日');
    expect(screen.getByText('不在本次行程日期内，将计入「其他日期记账」')).toBeTruthy();
  });
});
