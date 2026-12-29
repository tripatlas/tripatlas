/**
 * 账单表单：金额按字符串精确解析到分、编辑时回填分摊配置并原样保存、无效份额阻止提交。
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { Expense, Member } from '@tripatlas/core/types';
import { ExpenseForm } from '@tripatlas/ui/online';

const members: Member[] = [
  {
    id: 'm1',
    plan_id: 'plan-1',
    user_id: 'u1',
    display_name: '甲',
    role: 'owner',
    contact: 'none',
    status: 'active',
    joined_at: '2031-05-01T00:00:00.000Z',
  },
  {
    id: 'm2',
    plan_id: 'plan-1',
    user_id: 'u2',
    display_name: '乙',
    role: 'admin',
    contact: 'none',
    status: 'active',
    joined_at: '2031-05-01T00:00:00.000Z',
  },
  {
    id: 'm3',
    plan_id: 'plan-1',
    user_id: 'u3',
    display_name: '丙',
    role: 'participant',
    contact: 'none',
    status: 'active',
    joined_at: '2031-05-01T00:00:00.000Z',
  },
];

function baseExpense(overrides: Partial<Expense> = {}): Expense {
  return {
    id: 'e1',
    occurred_on: '2027-02-05',
    phase_auto: true,
    category: '餐饮',
    payment_method: '未指定',
    payer_id: 'm1',
    amount: 1000,
    currency: 'CNY',
    unit_basis: 'per_group',
    split_mode: 'equal',
    participants: ['m1', 'm2', 'm3'],
    shares: { m1: 340, m2: 330, m3: 330 },
    ...overrides,
  };
}

function chooseOption(testId: string, label: string): void {
  const input = screen.getByTestId(testId);
  const combobox =
    input.closest('[role="combobox"]') ??
    input.closest('.MuiInputBase-root')?.querySelector<HTMLElement>('[role="combobox"]') ??
    input;
  fireEvent.mouseDown(combobox);
  const option = screen.getAllByRole('option').find((item) => (item.textContent ?? '').includes(label));
  if (!option) throw new Error(`未找到选项：${label}`);
  fireEvent.click(option);
}

function fillPrice(value: string): void {
  fireEvent.change(screen.getByTestId('expense-unit-price'), { target: { value } });
}

describe('ExpenseForm · 金额精度与分摊回填', () => {
  it.each([
    ['12.50', 1250],
    ['0.50', 50],
    ['0.01', 1],
  ])('金额 %s 精确解析为 %i 分', (input, expected) => {
    const onSubmit = vi.fn();
    render(<ExpenseForm members={members} defaultDate="2027-02-05" onSubmit={onSubmit} />);
    fillPrice(input);
    fireEvent.click(screen.getByTestId('expense-submit'));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ amount: expected, currency: 'CNY' });
  });

  it('按人计价的单价同样精确到分并乘以人数', () => {
    const onSubmit = vi.fn();
    render(<ExpenseForm members={members} defaultDate="2027-02-05" onSubmit={onSubmit} />);
    chooseOption('expense-basis', '按人');
    fillPrice('12.50');
    fireEvent.change(screen.getByTestId('expense-quantity'), { target: { value: '3' } });
    fireEvent.click(screen.getByTestId('expense-submit'));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      amount: 3750,
      unit_basis: 'per_person',
      unit_price: 1250,
      quantity: 3,
    });
  });

  it('编辑整组账单时回填金额，原样保存不改变金额', () => {
    const onSubmit = vi.fn();
    const initial = baseExpense({ amount: 1234, shares: { m1: 412, m2: 411, m3: 411 } });
    render(<ExpenseForm members={members} initial={initial} onSubmit={onSubmit} />);
    expect((screen.getByTestId('expense-unit-price') as HTMLInputElement).value).toBe('12.34');
    fireEvent.click(screen.getByTestId('expense-submit'));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      amount: 1234,
      shares: { m1: 412, m2: 411, m3: 411 },
      split_mode: 'equal',
    });
  });

  it('编辑按金额分摊账单时回填指定金额并原样保存份额', () => {
    const onSubmit = vi.fn();
    const initial = baseExpense({
      amount: 1000,
      unit_price: 1000,
      split_mode: 'by_amount',
      shares: { m1: 600, m2: 300, m3: 100 },
    });
    render(<ExpenseForm members={members} initial={initial} onSubmit={onSubmit} />);
    const inputs = screen.getAllByLabelText('指定金额（元）') as HTMLInputElement[];
    expect(inputs.map((input) => input.value)).toEqual(['6', '3', '1']);
    fireEvent.click(screen.getByTestId('expense-submit'));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      amount: 1000,
      split_mode: 'by_amount',
      shares: { m1: 600, m2: 300, m3: 100 },
    });
  });

  it('编辑按比例分摊账单时回填比例并原样保存份额（不被百分比舍入改写）', () => {
    const onSubmit = vi.fn();
    const initial = baseExpense({
      amount: 1000,
      unit_price: 1000,
      split_mode: 'by_ratio',
      shares: { m1: 333, m2: 333, m3: 334 },
    });
    render(<ExpenseForm members={members} initial={initial} onSubmit={onSubmit} />);
    const inputs = screen.getAllByLabelText('比例（%）') as HTMLInputElement[];
    expect(inputs.map((input) => input.value)).toEqual(['33.3', '33.3', '33.4']);
    fireEvent.click(screen.getByTestId('expense-submit'));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      amount: 1000,
      split_mode: 'by_ratio',
      shares: { m1: 333, m2: 333, m3: 334 },
    });
  });

  it('均分整行可切换且只改变对应成员，尾差与保存一致', () => {
    const onSubmit = vi.fn();
    render(<ExpenseForm members={members} defaultDate="2027-02-05" onSubmit={onSubmit} />);
    fillPrice('10.01');
    const boxes = ['甲', '乙', '丙'].map(name => screen.getByRole('checkbox', { name: `${name}参与分摊` }) as HTMLInputElement);
    const checked = () => boxes.map(box => box.checked);
    expect(checked()).toEqual([true, true, true]);
    fireEvent.click(screen.getByText('乙'));
    expect(checked()).toEqual([true, false, true]);
    fireEvent.click(boxes[1]!);
    expect(checked()).toEqual([true, true, true]);
    fireEvent.click(screen.getByTestId('expense-share-m2'));
    expect(checked()).toEqual([true, false, true]);
    expect(screen.getByText('参与分摊（2 人）')).toBeTruthy();
    expect(screen.getByTestId('expense-share-m1').textContent).toContain('5.01');
    fireEvent.click(screen.getByTestId('expense-submit'));
    const saved = onSubmit.mock.calls[0]?.[0];
    expect(saved).toMatchObject({ amount: 1001, participants: ['m1', 'm3'] });
    expect(saved.shares).toEqual({ m1: 501, m3: 500 });
  });

  it('编辑部分成员均分的账单时勾选参与人并原样保存', () => {
    const onSubmit = vi.fn();
    const initial = baseExpense({
      amount: 900,
      unit_price: 900,
      split_mode: 'equal',
      participants: ['m1', 'm3'],
      shares: { m1: 450, m2: 0, m3: 450 },
    });
    render(<ExpenseForm members={members} initial={initial} onSubmit={onSubmit} />);
    const checkboxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
    expect(checkboxes.map((box) => box.checked)).toEqual([true, false, true]);
    fireEvent.click(screen.getByTestId('expense-submit'));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      amount: 900,
      split_mode: 'equal',
      participants: ['m1', 'm3'],
      shares: { m1: 450, m2: 0, m3: 450 },
    });
  });

  it('按金额分摊合计不符时阻止提交并提示，补足后允许提交', () => {
    const onSubmit = vi.fn();
    render(<ExpenseForm members={members} defaultDate="2027-02-05" onSubmit={onSubmit} />);
    fillPrice('10');
    chooseOption('expense-split-mode', '按金额');
    let inputs = screen.getAllByLabelText('指定金额（元）') as HTMLInputElement[];
    fireEvent.change(inputs[0]!, { target: { value: '6' } });
    fireEvent.change(inputs[1]!, { target: { value: '3' } });
    fireEvent.click(screen.getByTestId('expense-submit'));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByTestId('expense-share-error').textContent).toContain('不一致');

    inputs = screen.getAllByLabelText('指定金额（元）') as HTMLInputElement[];
    fireEvent.change(inputs[2]!, { target: { value: '1' } });
    expect(screen.queryByTestId('expense-share-error')).toBeNull();
    fireEvent.click(screen.getByTestId('expense-submit'));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      amount: 1000,
      shares: { m1: 600, m2: 300, m3: 100 },
    });
  });

  it('按比例分摊输入无效或比例为非正数时提示并阻止提交', () => {
    const onSubmit = vi.fn();
    render(<ExpenseForm members={members} defaultDate="2027-02-05" onSubmit={onSubmit} />);
    fillPrice('10');
    chooseOption('expense-split-mode', '按比例');
    fireEvent.click(screen.getByTestId('expense-submit'));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByTestId('expense-share-error').textContent).toContain('比例必须为正数');

    const inputs = screen.getAllByLabelText('比例（%）') as HTMLInputElement[];
    fireEvent.change(inputs[0]!, { target: { value: '-5' } });
    expect(screen.getByTestId('expense-share-error').textContent).toContain('比例格式不正确');
  });

  it('均分时排除全部成员会阻止提交，改为个人支出后按零份额保存', () => {
    const onSubmit = vi.fn();
    render(<ExpenseForm members={members} defaultDate="2027-02-05" onSubmit={onSubmit} />);
    fillPrice('10');
    chooseOption('expense-split-mode', '均分');
    for (const checkbox of screen.getAllByRole('checkbox')) fireEvent.click(checkbox);
    fireEvent.click(screen.getByTestId('expense-submit'));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByTestId('expense-share-error').textContent).toContain('至少保留一位参与分摊的成员');
    chooseOption('expense-split-mode', '个人支出');
    expect(screen.queryByRole('checkbox')).toBeNull();
    fireEvent.click(screen.getByTestId('expense-submit'));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      split_mode: 'exclude_all', shares: { m1: 0, m2: 0, m3: 0 },
    });
  });

  it('编辑历史个人支出时不沿用残留的共同份额', () => {
    const onSubmit = vi.fn();
    const initial = baseExpense({ split_mode: 'exclude_all' });
    render(<ExpenseForm members={members} initial={initial} onSubmit={onSubmit} />);
    fireEvent.click(screen.getByTestId('expense-submit'));
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      amount: 1000, split_mode: 'exclude_all', shares: { m1: 0, m2: 0, m3: 0 },
    });
  });

  it('金额超过两位小数时提示并阻止提交', () => {
    const onSubmit = vi.fn();
    render(<ExpenseForm members={members} defaultDate="2027-02-05" onSubmit={onSubmit} />);
    fillPrice('12.345');
    fireEvent.click(screen.getByTestId('expense-submit'));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByText('请输入正确的金额（最多两位小数）')).toBeTruthy();
  });
});
