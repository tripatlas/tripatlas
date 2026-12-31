/**
 * 账单提交防重入：双击/连续回车只触发一次新增或更新，提交期间禁用保存，
 * 失败后恢复并可再次提交。
 */
import { getHostPort, setHostPort } from '@tripatlas/ui/online';
import { createBackHandlerController } from '../../../packages/ui/src/online/lib/backHandler';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Expense, Member } from '@tripatlas/core/types';
import {
  ExpenseForm,
  ExpenseTab,
  OnlineServicesProvider,
  type OnlineServices,
  type Permissions,
  type Plan,
} from '@tripatlas/ui/online';
import { createStubServices } from '../../../packages/ui/test/support/serviceStubs';

const defaultHost = getHostPort();
afterEach(() => {
  setHostPort(defaultHost);
  cleanup();
  vi.unstubAllGlobals();
});

const plan: Plan = {
  id: 'plan-x',
  owner_user_id: 'u1',
  title: '防重入计划',
  origin: '杭州',
  destinations: ['大理'],
  travelers: 2,
  preferences: [],
  accommodation_standard: '',
  member_roles: [],
  notes: '',
  sync_bound: false,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
};

const members: Member[] = [
  {
    id: 'm1',
    plan_id: 'plan-x',
    user_id: 'u1',
    display_name: '甲',
    role: 'owner',
    contact: 'none',
    status: 'active',
    joined_at: '2031-05-01T00:00:00.000Z',
  },
  {
    id: 'm2',
    plan_id: 'plan-x',
    user_id: 'u2',
    display_name: '乙',
    role: 'admin',
    contact: 'none',
    status: 'active',
    joined_at: '2031-05-01T00:00:00.000Z',
  },
];

const permissions: Permissions = {
  role: 'owner',
  isMember: true,
  isOwner: true,
  isAdmin: false,
  isParticipant: false,
  isSuperAdmin: false,
  capabilities: [],
  can: () => true,
  canEditExpense: () => true,
  canDeleteExpense: () => false,
  members,
  myMemberId: 'm1',
  userId: 'u1',
  loading: false,
  error: null,
  ready: true,
  forbidden: false,
  refresh: async () => undefined,
};

function makeExpense(overrides: Partial<Expense> = {}): Expense {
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
    participants: ['m1', 'm2'],
    shares: { m1: 500, m2: 500 },
    ...overrides,
  };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeServices(): {
  services: OnlineServices;
  listExpensesAll: ReturnType<typeof vi.fn>;
  createExpense: ReturnType<typeof vi.fn>;
  updateExpense: ReturnType<typeof vi.fn>;
} {
  const fail = vi.fn(async (): Promise<never> => {
    throw new Error('not mocked');
  });
  const base = createStubServices(fail);
  const listExpensesAll = vi.fn(async () => [makeExpense()]);
  const createExpense = vi.fn(async (_planId: string, expense: Expense): Promise<Expense> => expense);
  const updateExpense = vi.fn(
    async (_planId: string, _expenseId: string, patch: Partial<Expense>): Promise<Expense> => ({
      ...makeExpense(),
      ...patch,
    }),
  );
  const services: OnlineServices = {
    ...base,
    plans: {
      ...base.plans,
      listSyncConflicts: vi.fn(async () => []),
    },
    members: {
      ...base.members,
      listMembers: vi.fn(async () => members),
    },
    itinerary: {
      ...base.itinerary,
      getActiveItinerary: vi.fn(async () => null),
    },
    expenses: {
      ...base.expenses,
      listExpensesAll,
      createExpense,
      updateExpense,
    },
  };
  return { services, listExpensesAll, createExpense, updateExpense };
}

function renderExpenseTab(services: OnlineServices): void {
  render(
    <OnlineServicesProvider services={services}>
      <MemoryRouter initialEntries={['/plans/plan-x/expenses']}>
        <Routes>
          <Route
            path="/plans/:planId/expenses"
            element={<ExpenseTab planId="plan-x" plan={plan} permissions={permissions} />}
          />
        </Routes>
      </MemoryRouter>
    </OnlineServicesProvider>,
  );
}

/** 等账单与成员加载完成（成员未到前付款人默认为空，表单无法通过校验）。 */
async function waitForExpenseData(): Promise<void> {
  await screen.findByTestId('edit-expense-e1');
  await waitFor(() => expect(screen.queryByText('未知成员')).toBeNull());
}

function fillAmount(value = '12'): void {
  fireEvent.change(screen.getByTestId('expense-unit-price'), { target: { value } });
}

function submitButton(): HTMLButtonElement {
  return screen.getByTestId('expense-submit') as HTMLButtonElement;
}

function stubNarrowViewport(): void {
  vi.stubGlobal('matchMedia', (media: string) => ({
    matches: media.includes('max-width'), media,
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    addListener: vi.fn(), removeListener: vi.fn(),
  }));
}

describe('账单提交防重入', () => {
  it.each(['系统返回', '遮罩', '下拉'])('手机记账：%s 先确认，继续编辑保留输入，放弃后重开为空', async (method) => {
    stubNarrowViewport();
    const controller = createBackHandlerController({ getHistoryIdx: () => 1, go: vi.fn() });
    setHostPort({ ...defaultHost, backHandler: controller });
    renderExpenseTab(makeServices().services);
    await screen.findByTestId('expense-card-e1');
    const trigger = screen.getByTestId('add-expense');
    fireEvent.click(trigger);
    const sheet = await screen.findByRole('dialog', { name: '记一笔' });
    const input = screen.getByTestId('expense-unit-price');
    fireEvent.change(input, { target: { value: '42' } });
    if (method === '系统返回') await act(() => controller.dispatchBack());
    else if (method === '遮罩') fireEvent.click(sheet.parentElement!.querySelector('.MuiBackdrop-root')!);
    else {
      const animate = vi.fn(() => ({ cancel: vi.fn() }));
      Object.assign(sheet, { animate });
      Object.assign(sheet.parentElement!.querySelector('.MuiBackdrop-root')!, { animate: () => ({ cancel: vi.fn() }) });
      const body = sheet.querySelector('.ta-expense-form__body')!;
      fireEvent.touchStart(body, { touches: [{ clientX: 0, clientY: 0 }] });
      fireEvent.touchEnd(body, { changedTouches: [{ clientX: 0, clientY: 180 }] });
      expect(animate).toHaveBeenCalledWith([{ translate: '0 180px' }, { translate: '0 0px' }], expect.anything());
    }
    expect(screen.getByRole('alertdialog', { name: '放弃未保存的修改？' })).toBeTruthy();
    expect(input.isConnected).toBe(true);
    expect(document.activeElement).toBe(screen.getByText('继续编辑'));
    if (method === '系统返回') await act(() => controller.dispatchBack());
    else fireEvent.click(screen.getByText('继续编辑'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByTestId('expense-unit-price')).toHaveProperty('value', '42');
    fireEvent.click(screen.getByTestId('expense-dialog-close'));
    fireEvent.click(screen.getByText('放弃修改'));
    await waitFor(() => expect(screen.queryByTestId('expense-unit-price')).toBeNull());
    fireEvent.click(trigger);
    expect(await screen.findByTestId('expense-unit-price')).toHaveProperty('value', '');
    if (method === '遮罩') {
      fillAmount();
      fireEvent.click(screen.getByTestId('expense-cancel'));
    } else {
      fireEvent.click(screen.getByTestId('expense-dialog-close'));
    }
    await waitFor(() => expect(screen.queryByTestId('expense-unit-price')).toBeNull());
  });

  it('手机抽屉保留拖动条、返回按钮和读屏标题，保存中返回和 Esc 都不会丢弃表单', async () => {
    stubNarrowViewport();
    const { services, createExpense } = makeServices();
    const pending = deferred<Expense>();
    createExpense.mockImplementationOnce(() => pending.promise);
    renderExpenseTab(services);
    await screen.findByTestId('expense-card-e1');
    await waitFor(() => expect(screen.queryByText('未知成员')).toBeNull());
    fireEvent.click(screen.getByTestId('add-expense'));
    const sheet = await screen.findByRole('dialog', { name: '记一笔' });
    const back = screen.getByRole('button', { name: '返回' }) as HTMLButtonElement;
    expect(sheet.querySelector('.ta-expense-sheet__handle')).toBe(back);
    expect(back.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    expect(sheet.querySelector('.MuiDialogTitle-root')).toBeNull();
    const body = sheet.querySelector<HTMLElement>('.ta-expense-form__body')!;
    const point = (clientY: number) => ({ clientX: 30, clientY });
    const pull = () => {
      fireEvent.touchStart(body, { touches: [point(10)] });
      fireEvent.touchMove(body, { touches: [point(170)] });
    };
    body.scrollTop = 50;
    pull();
    expect(sheet.style.translate).toBeFalsy();
    fireEvent.touchEnd(body, { changedTouches: [point(170)] });
    body.scrollTop = 0;
    pull();
    expect(sheet.style.translate).toBe('0 160px');
    fireEvent.touchCancel(body);
    expect(sheet.style.translate).toBeFalsy();
    expect(screen.getByRole('heading', { name: '记一笔' }).classList.contains('ta-sr-only')).toBe(true);
    fireEvent.click(back, { detail: 1 });
    expect(screen.getByTestId('expense-form')).toBeTruthy();
    fillAmount();
    fireEvent.click(submitButton());
    expect(back.disabled).toBe(true);
    pull();
    expect(sheet.style.translate).toBeFalsy();
    fireEvent.touchEnd(body, { changedTouches: [point(170)] });
    fireEvent.click(back);
    fireEvent.keyDown(sheet, { key: 'Escape' });
    expect(screen.getByTestId('expense-form')).toBeTruthy();
    await act(async () => pending.reject(new Error('保存失败')));
    expect(back.disabled).toBe(false);
    pull();
    fireEvent.touchEnd(body, { changedTouches: [point(170)] });
    fireEvent.click(screen.getByText('放弃修改'));
    await waitFor(() => expect(screen.queryByTestId('expense-form')).toBeNull());
  });

  it('新增账单双击与连续回车只调用一次创建，提交期间禁用保存', async () => {
    const { services, createExpense, listExpensesAll } = makeServices();
    const pending = deferred<Expense>();
    createExpense.mockImplementationOnce(() => pending.promise);
    renderExpenseTab(services);
    await waitForExpenseData();

    fireEvent.click(screen.getByTestId('add-expense'));
    const form = await screen.findByTestId('expense-form');
    fillAmount();
    fireEvent.click(submitButton());
    fireEvent.click(submitButton());
    fireEvent.submit(form);
    fireEvent.submit(form);

    expect(createExpense).toHaveBeenCalledTimes(1);
    expect(createExpense.mock.calls[0]?.[0]).toBe('plan-x');
    expect(submitButton().disabled).toBe(true);

    const saved = makeExpense({ id: 'e-new', amount: 1200, shares: { m1: 600, m2: 600 } });
    listExpensesAll.mockResolvedValue([saved, makeExpense()]);
    await act(async () => {
      pending.resolve(saved);
    });
    await waitFor(() => expect(screen.queryByTestId('expense-form')).toBeNull());
    expect(createExpense).toHaveBeenCalledTimes(1);
    const row = await screen.findByTestId('expense-row-e-new');
    expect(row.hasAttribute('data-expense-highlight')).toBe(true);
    expect(screen.getByTestId('expense-row-e1').hasAttribute('data-expense-highlight')).toBe(false);
    expect(screen.queryByText('已记 ¥12.00 · 餐饮')).toBeNull();
    expect(screen.queryByText('查看这笔')).toBeNull();
    fireEvent.click(row.querySelector('button')!);
    const detail = await screen.findByTestId('expense-detail');
    expect(detail.textContent).toContain('整笔金额¥12.00');
    expect(detail.textContent).toContain('本笔净垫付¥6.00');
    fireEvent.click(screen.getByLabelText('返回账单'));
    expect(screen.queryByTestId('expense-detail')).toBeNull();
  });

  it('保存后刷新未返回该记录时，不从写入响应绕过可见范围打开明细', async () => {
    const { services, createExpense } = makeServices();
    createExpense.mockResolvedValueOnce(makeExpense({ id: 'hidden', note: '不可见明细' }));
    renderExpenseTab(services);
    await waitForExpenseData();
    fireEvent.click(screen.getByTestId('add-expense'));
    await screen.findByTestId('expense-form');
    fillAmount('10');
    fireEvent.click(submitButton());
    expect(await screen.findByText('已记 ¥10.00 · 餐饮')).toBeTruthy();
    expect(screen.queryByText('查看这笔')).toBeNull();
    expect(screen.queryByText('不可见明细')).toBeNull();
  });

  it('手机新增保留类别筛选，未命中时只给短消息，清除筛选后不重复定位', async () => {
    stubNarrowViewport();
    const { services, createExpense, listExpensesAll } = makeServices();
    const saved = makeExpense({ id: 'shopping', category: '购物' });
    createExpense.mockResolvedValueOnce(saved);
    renderExpenseTab(services);
    await screen.findByTestId('expense-card-e1');
    fireEvent.click(screen.getByText('筛选'));
    fireEvent.change(screen.getByTestId('expense-category-filter'), { target: { value: '餐饮' } });
    listExpensesAll.mockResolvedValueOnce([saved, makeExpense()]);
    fireEvent.click(screen.getByTestId('add-expense'));
    await screen.findByTestId('expense-form');
    fillAmount('10');
    fireEvent.click(submitButton());
    await screen.findByText('已记 ¥10.00 · 购物');
    expect(screen.getByTestId('expense-category-filter')).toHaveProperty('value', '餐饮');
    expect(screen.queryByTestId('expense-card-shopping')).toBeNull();
    fireEvent.click(screen.getByText('清除筛选'));
    expect(screen.getByTestId('expense-card-shopping').hasAttribute('data-expense-highlight')).toBe(false);
  });

  it('新增保存失败后恢复可再次提交', async () => {
    const { services, createExpense } = makeServices();
    createExpense
      .mockRejectedValueOnce(new Error('网络异常'))
      .mockImplementationOnce(async (_planId: string, expense: Expense) => expense);
    renderExpenseTab(services);
    await waitForExpenseData();

    fireEvent.click(screen.getByTestId('add-expense'));
    await screen.findByTestId('expense-form');
    fillAmount();
    fireEvent.click(submitButton());

    await waitFor(() => expect(screen.getByText('网络异常')).toBeTruthy());
    expect(screen.getByTestId('expense-form').querySelector('[role="alert"]')?.textContent).toContain('网络异常');
    expect((screen.getByTestId('expense-unit-price') as HTMLInputElement).value).toBe('12');
    expect(submitButton().textContent).toContain('重试保存');
    await waitFor(() => expect(submitButton().disabled).toBe(false));
    expect(screen.getByTestId('expense-form')).toBeTruthy();
    expect(createExpense).toHaveBeenCalledTimes(1);

    fireEvent.click(submitButton());
    await waitFor(() => expect(createExpense).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId('expense-form')).toBeNull());
  });

  it('编辑账单连续回车只调用一次更新，提交期间禁用保存', async () => {
    const { services, updateExpense, listExpensesAll } = makeServices();
    const pending = deferred<Expense>();
    updateExpense.mockImplementationOnce(() => pending.promise);
    renderExpenseTab(services);
    await waitForExpenseData();

    fireEvent.click(screen.getByTestId('edit-expense-e1'));
    const form = await screen.findByTestId('expense-form');
    fireEvent.submit(form);
    fireEvent.submit(form);

    expect(updateExpense).toHaveBeenCalledTimes(1);
    expect(updateExpense.mock.calls[0]?.[1]).toBe('e1');
    expect(submitButton().disabled).toBe(true);

    const refresh = deferred<Expense[]>();
    listExpensesAll.mockReturnValueOnce(refresh.promise);
    const row = screen.getByTestId('expense-row-e1');
    const list = row.closest<HTMLElement>('.ta-ledger__main')!;
    Object.defineProperties(list, { clientHeight: { value: 400 }, scrollHeight: { value: 900 } });
    list.getBoundingClientRect = () => new DOMRect(0, 100, 800, 400);
    row.getBoundingClientRect = () => new DOMRect(0, 485, 800, 60);
    list.scrollBy = vi.fn();
    row.scrollIntoView = vi.fn();
    await act(async () => {
      pending.resolve(makeExpense());
    });
    await waitFor(() => expect(screen.queryByTestId('expense-form')).toBeNull());
    expect(updateExpense).toHaveBeenCalledTimes(1);
    expect(list.scrollBy).not.toHaveBeenCalled();
    expect(row.scrollIntoView).not.toHaveBeenCalled();
    expect(row.hasAttribute('data-expense-highlight')).toBe(false);
    vi.useFakeTimers();
    try {
      await act(async () => refresh.resolve([makeExpense({ note: '刷新后' })]));
      expect(row.textContent).toContain('刷新后');
      expect(list.scrollBy).toHaveBeenCalledTimes(1);
      expect(list.scrollBy).toHaveBeenCalledWith({ top: 45, behavior: 'smooth' });
      expect(row.scrollIntoView).not.toHaveBeenCalled();
      expect(row.hasAttribute('data-expense-highlight')).toBe(true);
      act(() => vi.advanceTimersByTime(2500));
      expect(row.hasAttribute('data-expense-highlight')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('编辑保存失败后恢复可再次提交', async () => {
    const { services, updateExpense } = makeServices();
    updateExpense
      .mockRejectedValueOnce(new Error('更新失败'))
      .mockImplementationOnce(
        async (_planId: string, _expenseId: string, patch: Partial<Expense>) => ({
          ...makeExpense(),
          ...patch,
        }),
      );
    renderExpenseTab(services);
    await waitForExpenseData();

    fireEvent.click(screen.getByTestId('edit-expense-e1'));
    await screen.findByTestId('expense-form');
    fireEvent.click(submitButton());

    await waitFor(() => expect(screen.getByText('更新失败')).toBeTruthy());
    await waitFor(() => expect(submitButton().disabled).toBe(false));
    expect(updateExpense).toHaveBeenCalledTimes(1);

    fireEvent.click(submitButton());
    await waitFor(() => expect(updateExpense).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId('expense-form')).toBeNull());
  });

  it('ExpenseForm.busy 为真时禁用保存并短路提交', () => {
    const onSubmit = vi.fn();
    render(
      <ExpenseForm members={members} defaultDate="2027-02-05" busy onSubmit={onSubmit} />,
    );
    fillAmount();
    expect(submitButton().disabled).toBe(true);
    fireEvent.click(submitButton());
    fireEvent.submit(screen.getByTestId('expense-form'));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('ExpenseForm 同步提交锁挡住重渲染前的重复提交，失败后可再次提交', async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    const onSubmit = vi.fn((_expense: Expense): Promise<void> => second.promise);
    onSubmit.mockImplementationOnce(() => first.promise);
    render(<ExpenseForm members={members} defaultDate="2027-02-05" onSubmit={onSubmit} />);
    fillAmount();
    const form = screen.getByTestId('expense-form');

    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(onSubmit).toHaveBeenCalledTimes(1);

    await act(async () => {
      first.reject(new Error('保存失败'));
    });
    fireEvent.submit(form);
    expect(onSubmit).toHaveBeenCalledTimes(2);
  });
});
