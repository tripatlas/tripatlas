// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { Expense, Member } from '@tripatlas/core/types';
import type { ExpenseSettlementSnapshot } from '@tripatlas/core/contracts/services';
import { ReceiptDialog } from '../src/online/components/ReceiptDialog.js';
import { getHostPort, setHostPort } from '../src/online/host.js';
import { createBackHandlerController } from '../src/online/lib/backHandler.js';
import { usePermissionsWithSession } from '../src/online/hooks/usePermissions.js';
import { ExpenseTab } from '../src/online/pages/ExpenseTab.js';
import { OnlineServicesProvider, type OnlineServices } from '../src/online/services.js';
import type { Plan } from '../src/online/types/domain.js';
import type { Receipt } from '../src/online/types/expenses.js';
import { createStubServices } from './support/serviceStubs.js';

const originalHost = getHostPort();
afterEach(() => {
  cleanup();
  setHostPort(originalHost);
  vi.unstubAllGlobals();
});

const plan: Plan = {
  id: 'plan', title: '票据计划', origin: '杭州', destinations: ['大理'], owner_user_id: 'owner',
  travelers: 2, preferences: [], accommodation_standard: '', member_roles: [], notes: '',
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
};
const members: Member[] = (['owner', 'participant'] as const).map((role) => ({
  id: `member-${role}`, user_id: role, plan_id: plan.id, display_name: role,
  role, status: 'active', contact: 'none', joined_at: plan.created_at,
}));
const expenseA: Expense = {
  phase_auto: true,
  id: 'expense-a', occurred_on: '2026-01-01', category: '餐饮', payment_method: '未指定',
  payer_id: 'member-owner', amount: 2000, currency: 'CNY', unit_basis: 'per_group',
  split_mode: 'equal', participants: members.map(({ id }) => id),
  shares: { 'member-owner': 1000, 'member-participant': 1000 }, receipts: ['receipt-a'],
};
const expenseB: Expense = {
  ...expenseA, id: 'expense-b', category: '住宿', payer_id: 'member-participant', receipts: ['receipt-b'],
};
const fileA = new File(['A'], 'meal.png', { type: 'image/png' });
const fileB = new File(['B'], `${'longfilename'.repeat(20)}.png`, { type: 'image/png' });
const createdA: Receipt = {
  id: 'created-a', expense_id: expenseA.id, mime: 'image/png', size_bytes: fileA.size,
  created_at: plan.created_at,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function createServices() {
  const base = createStubServices(async () => { throw new Error('not mocked'); });
  const uploadReceipt = vi.fn<OnlineServices['expenses']['uploadReceipt']>();
  const deleteReceipt = vi.fn<OnlineServices['expenses']['deleteReceipt']>();
  const snapshot: ExpenseSettlementSnapshot = { balances: [], transfers: [], balanced: true, complete: true };
  const services: OnlineServices = {
    ...base,
    expenses: { ...base.expenses, uploadReceipt, deleteReceipt,
      listExpensesAll: async () => [expenseA, expenseB], getSettlementSnapshot: async () => snapshot },
    members: { ...base.members, listMembers: async () => members },
    itinerary: { ...base.itinerary, getActiveItinerary: async () => null },
  };
  return { services, uploadReceipt, deleteReceipt };
}

function mountDialog({ services }: ReturnType<typeof createServices>, canWrite = true) {
  const back = createBackHandlerController({ getHistoryIdx: () => 0, go: vi.fn(), settleMs: 1 });
  const pickFiles = vi.fn().mockResolvedValueOnce([fileA]).mockResolvedValueOnce([fileB]);
  setHostPort({ ...originalHost, backHandler: back, pickFiles });
  const onUploaded = vi.fn();
  function Harness() {
    const [expense, setExpense] = useState<Expense | null>(expenseA);
    return (
      <OnlineServicesProvider services={services}>
        <button type="button" onClick={() => setExpense(expenseB)}>打开下一笔票据</button>
        <ReceiptDialog open={expense !== null} planId={plan.id} expense={expense}
          canUpload={canWrite} canDelete={canWrite} onClose={() => setExpense(null)} onUploaded={onUploaded} />
      </OnlineServicesProvider>
    );
  }
  render(<Harness />);
  return { back, onUploaded };
}

async function selectAndUpload(file: File) {
  fireEvent.click(screen.getByTestId('receipt-file-pick'));
  await screen.findByText(`已选择：${file.name}`);
  const submit = screen.getByTestId<HTMLButtonElement>('receipt-upload-submit');
  expect(submit.disabled).toBe(false);
  fireEvent.click(submit);
  return submit;
}

it.each(['成功', '失败'])('关闭后前一笔上传%s，不覆盖下一笔文件、列表、错误或忙碌状态', async (outcome) => {
  const harness = createServices();
  const first = deferred<Receipt[]>();
  const second = deferred<Receipt[]>();
  harness.uploadReceipt.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const { onUploaded } = mountDialog(harness);

  await selectAndUpload(fileA);
  fireEvent.click(screen.getByRole('button', { name: '关闭' }));
  fireEvent.click(screen.getByRole('button', { name: '打开下一笔票据' }));
  const nextSubmit = await selectAndUpload(fileB);
  expect(harness.uploadReceipt.mock.calls).toEqual([
    [plan.id, expenseA.id, [fileA]], [plan.id, expenseB.id, [fileB]],
  ]);
  await act(async () => {
    if (outcome === '成功') first.resolve([createdA]);
    else first.reject(new Error('前一笔上传失败'));
  });

  expect(nextSubmit.disabled).toBe(true);
  expect(nextSubmit.textContent).toBe('上传中…');
  expect(screen.getByText(`已选择：${fileB.name}`)).toBeTruthy();
  expect(screen.getByTestId('receipt-item-receipt-b')).toBeTruthy();
  expect(screen.queryByTestId('receipt-item-created-a')).toBeNull();
  expect(screen.queryByTestId('receipt-error')).toBeNull();
  expect(onUploaded).toHaveBeenCalledTimes(outcome === '成功' ? 1 : 0);

  await act(async () => { second.resolve([{ ...createdA, id: 'created-b', expense_id: expenseB.id }]); });
  expect(screen.getByTestId('receipt-item-created-b')).toBeTruthy();
});

it.each(['成功', '失败'])('系统返回后前一笔删除%s，不覆盖下一笔列表、错误或忙碌状态', async (outcome) => {
  const harness = createServices();
  const first = deferred<void>();
  const second = deferred<void>();
  harness.deleteReceipt.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const { back, onUploaded } = mountDialog(harness);

  fireEvent.click(screen.getByTestId('receipt-delete-receipt-a'));
  await act(async () => { await back.dispatchBack(); });
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '打开下一笔票据' }));
  const nextDelete = screen.getByTestId<HTMLButtonElement>('receipt-delete-receipt-b');
  fireEvent.click(nextDelete);
  expect(harness.deleteReceipt.mock.calls).toEqual([
    [plan.id, expenseA.id, 'receipt-a'], [plan.id, expenseB.id, 'receipt-b'],
  ]);
  await act(async () => {
    if (outcome === '成功') first.resolve(undefined);
    else first.reject(new Error('前一笔删除失败'));
  });

  expect(nextDelete.disabled).toBe(true);
  expect(screen.getByTestId('receipt-item-receipt-b')).toBeTruthy();
  expect(screen.queryByTestId('receipt-error')).toBeNull();
  expect(onUploaded).toHaveBeenCalledTimes(outcome === '成功' ? 1 : 0);

  await act(async () => { second.resolve(undefined); });
  expect(screen.getByTestId('receipt-empty')).toBeTruthy();
});

it('只读票据对话框保留查看和下载，不渲染写操作', () => {
  const harness = createServices();
  mountDialog(harness, false);
  const dialog = within(screen.getByRole('dialog'));
  expect(dialog.getByRole('button', { name: '查看' })).toBeTruthy();
  expect(dialog.getByRole('button', { name: '下载' })).toBeTruthy();
  expect(dialog.queryByRole('button', { name: '删除' })).toBeNull();
  expect(dialog.queryByTestId('receipt-file-pick')).toBeNull();
  expect(dialog.queryByTestId('receipt-upload-submit')).toBeNull();
});

it.each([1280, 390])('参与者在 %ipx 可管理自己付款的票据，但无他人付款账单的票据入口', async (width) => {
  vi.stubGlobal('matchMedia', (media: string) => ({ media, matches: width <= 768 && media.includes('max-width:768px'),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn() }));
  const { services, uploadReceipt, deleteReceipt } = createServices();
  function Ledger() {
    const permissions = usePermissionsWithSession(plan.id, plan.owner_user_id, 'participant', false, services);
    return <ExpenseTab planId={plan.id} plan={plan} permissions={permissions} />;
  }
  render(<MemoryRouter><OnlineServicesProvider services={services}><Ledger /></OnlineServicesProvider></MemoryRouter>);

  const prefix = width === 390 ? 'expense-card-' : 'expense-row-';
  const otherRow = await screen.findByTestId(prefix + expenseA.id);
  expect(otherRow.textContent).toContain('我承担 ¥10.00');
  expect(within(otherRow).queryByRole('button')).toBeNull();

  if (width === 390) fireEvent.click(screen.getByTestId(prefix + expenseB.id));
  fireEvent.click(await screen.findByTestId(`receipt-expense-${expenseB.id}`));
  const dialog = within(await screen.findByRole('dialog', { name: '账单票据' }));
  expect(dialog.getByTestId('receipt-item-receipt-b')).toBeTruthy();
  expect(dialog.getByTestId('receipt-file-pick')).toBeTruthy();
  expect(dialog.getByRole('button', { name: '删除' })).toBeTruthy();
  expect(uploadReceipt).not.toHaveBeenCalled();
  expect(deleteReceipt).not.toHaveBeenCalled();
});

it('切换为无权读取该账单的参与者时关闭已打开的票据', async () => {
  const { services } = createServices();
  function Ledger({ userId }: { userId: string }) {
    const permissions = usePermissionsWithSession(plan.id, plan.owner_user_id, userId, false, services);
    return <ExpenseTab planId={plan.id} plan={plan} permissions={permissions} />;
  }
  const contents = (userId: string) => (
    <MemoryRouter><OnlineServicesProvider services={services}><Ledger userId={userId} /></OnlineServicesProvider></MemoryRouter>
  );
  const view = render(contents('owner'));
  fireEvent.click(await screen.findByTestId(`receipt-expense-${expenseA.id}`));
  expect(screen.getByTestId('receipt-item-receipt-a')).toBeTruthy();

  view.rerender(contents('participant'));
  await screen.findByTestId(`receipt-expense-${expenseB.id}`);
  expect(screen.queryByRole('dialog', { name: '账单票据' })).toBeNull();
  expect(screen.queryByTestId(`receipt-expense-${expenseA.id}`)).toBeNull();
});
