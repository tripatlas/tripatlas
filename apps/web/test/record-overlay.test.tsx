/**
 * 「记一笔」叠加层：筛选重画后仍可用、面板输入不丢、与 inlineEdit 点击不冲突。
 */
import { getHostPort, setHostPort } from '@tripatlas/ui/online';
import { createBackHandlerController } from '../../../packages/ui/src/online/lib/backHandler';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, waitFor, within } from '@testing-library/react';
import { createExpense, deleteExpense, listExpensesAll, listMembers } from '../src/services/http/onlineApi';
import { useEffect, useRef, useState } from 'react';
import { buildLiveNodes } from '@tripatlas/core/live';
import { todayIso } from '@tripatlas/core/format';
import type { Expense, Member, TripData } from '@tripatlas/core/types';

import { TripSurface } from '@tripatlas/ui/online';
import { RecordOverlay } from '@tripatlas/ui/online';
import { useLiveRecord } from '@tripatlas/ui/online';
import { webOnlineServices } from './support/webHarness';
import { attachInlineEdit } from '@tripatlas/ui/online';
import { buildReferenceTrip } from './support/data/referenceTrip';

const store = vi.hoisted(() => ({
  expenses: [] as Expense[],
  members: [
    {
      id: 'm1',
      plan_id: 'plan-1',
      user_id: 'u1',
      display_name: '我',
      role: 'owner',
      status: 'active',
      joined_at: '2031-05-01T00:00:00.000Z',
    },
    {
      id: 'm2', plan_id: 'plan-1', user_id: 'u2', display_name: '小林',
      role: 'participant', status: 'active', joined_at: '2031-05-01T00:00:00.000Z',
    },
    {
      id: 'm3', plan_id: 'plan-1', user_id: 'u3', display_name: '小周',
      role: 'participant', status: 'active', joined_at: '2031-05-01T00:00:00.000Z',
    },
    {
      id: 'm4', plan_id: 'plan-1', user_id: 'u4', display_name: '已退出的成员',
      role: 'participant', status: 'exited', joined_at: '2031-05-01T00:00:00.000Z',
    },
  ] as Member[],
}));

vi.mock('../src/services/http/onlineApi', () => ({
  computeShares: (cents: number, _mode: string, participants: string[]) =>
    participants.map((memberId) => ({ member_id: memberId, amount: cents })),
  sharesToRecord: (shares: Array<{ member_id: string; amount: number }>) =>
    Object.fromEntries(shares.map((share) => [share.member_id, share.amount])),
  listMembers: vi.fn(async () => [...store.members]),
  listExpenses: vi.fn(async () => [...store.expenses]),
  listExpensesAll: vi.fn(async () => [...store.expenses]),
  listDrafts: vi.fn(async () => []),
  createExpense: vi.fn(async (_planId: string, expense: Expense) => {
    store.expenses.push(expense);
    return expense;
  }),
  deleteExpense: vi.fn(),
}));

function Harness({ trip, planId = 'plan-1', selfMemberId = 'm1', canRecord = true, canReadOthersDetail = true, onSetDate }: {
  trip: TripData;
  planId?: string;
  selfMemberId?: string;
  canRecord?: boolean;
  canReadOthersDetail?: boolean;
  onSetDate?: () => void;
}): JSX.Element {
  const hostRef = useRef<HTMLDivElement>(null);
  const [host, setHost] = useState<HTMLElement | null>(null);
  const [openKey, setOpenKey] = useState('');
  const live = useLiveRecord({ planId, trip, userId: selfMemberId === 'm2' ? 'u2' : 'u1', canRecord, myMemberId: selfMemberId }, webOnlineServices);
  useEffect(() => {
    setHost(hostRef.current);
  });
  return (
    <div>
      <TripSurface data={trip} hostRef={hostRef} enableMap={false} />
      <RecordOverlay
        host={host}
        trip={trip}
        nodes={live.nodes}
        canRecord={canRecord}
        canReadOthersDetail={canReadOthersDetail}
        canEditBill={() => true}
        canDeleteBill={() => true}
        expenseMembers={live.expenseMembers}
        expenseSelfMemberId={live.expenseSelfMemberId}
        expenseRecordBlockedReason={live.expenseRecordBlockedReason}
        expensePayerId={live.expensePayerId}
        setExpensePayerId={live.setExpensePayerId}
        expenseParticipantIds={live.expenseParticipantIds}
        setExpenseParticipantIds={live.setExpenseParticipantIds}
        resetExpenseDraft={live.resetExpenseDraft}
        currentKey={live.currentNode?.key ?? null}
        spendOfNode={live.spendOfNode}
        spendOfDay={live.spendOfDay}
        spendOfGroup={live.spendOfGroup}
        billsOfNode={live.billsOfNode}
        billsOfDay={live.billsOfDay}
        expensesLoading={live.expensesLoading}
        expensesError={live.expensesError}
        reloadExpenses={live.reload}
        onUpdateBill={live.updateBill}
        onDeleteBill={live.deleteBill}
        openKey={openKey}
        onOpenChange={setOpenKey}
        onRecord={live.record}
        onRecordDay={live.recordDay}
        onSetDate={onSetDate}
        modes={live.modes}
        skipped={live.skipped}
        others={live.others}
        onMode={live.setMode}
        onToggleSkip={live.toggleSkip}
        onOther={live.setOther}
      />
    </div>
  );
}

beforeEach(() => {
  localStorage.clear();
  store.expenses = [];
  vi.mocked(createExpense).mockClear();
  vi.mocked(deleteExpense).mockReset();
});

const defaultHost = getHostPort();
afterEach(() => {
  setHostPort(defaultHost);
  vi.unstubAllGlobals();
});

/** 模拟手机窄屏视口（≤768px）。 */
function stubNarrowViewport(): void {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('max-width: 768px'),
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
}

describe('RecordOverlay · 筛选重画与面板', () => {
  it.each(['手机', '桌面'])('%s无日期不提供当天快记，节点按今天入账并更新已关联小计', async (viewport) => {
    if (viewport === '手机') stubNarrowViewport();
    const trip = buildReferenceTrip();
    for (const day of trip.days) delete day.date;
    const view = render(<Harness trip={trip} />);
    const trigger = (await view.findAllByTestId('record-button'))[0]!;
    const foot = trigger.closest('article')!.querySelector('.dayfoot')!;
    expect(view.queryByTestId('record-day-button')).toBeNull();
    expect(view.queryByText('设置日期')).toBeNull();
    expect(foot.textContent).toContain('已关联 0 笔');
    fireEvent.click(trigger);
    const submit = await view.findByTestId('record-submit');
    await waitFor(() => expect(submit).toHaveProperty('disabled', false));
    fireEvent.change(view.getByTestId('record-amount'), { target: { value: '23' } });
    fireEvent.click(submit);
    await waitFor(() => expect(foot.textContent).toContain('已关联 1 笔 · ¥23'));
    expect(store.expenses[0]).toMatchObject({ occurred_on: todayIso(), node_key: trigger.dataset.liveRecord });
  });

  it('清除日期后旧当天入口和面板失效，设置日期按权限更新，改期不复用旧草稿', async () => {
    const trip = buildReferenceTrip();
    const onSetDate = vi.fn();
    const view = render(<Harness trip={trip} onSetDate={onSetDate} />);
    const old = (await view.findAllByTestId('record-day-button'))[0]!;
    fireEvent.click(old);
    fireEvent.change(await view.findByTestId('record-amount'), { target: { value: '13' } });
    const next = { ...trip, days: trip.days.map(day => ({ ...day })) };
    delete next.days[0]!.date;
    view.rerender(<Harness trip={next} onSetDate={onSetDate} />);
    fireEvent.click(old);
    expect(view.queryByTestId('record-day-panel')).toBeNull();
    const setDate = await view.findByRole('button', { name: '设置日期' });
    expect(setDate.closest('.dayfoot')!.querySelector('[data-day-record]')).toBeNull();
    fireEvent.click(setDate);
    expect(onSetDate).toHaveBeenCalledTimes(1);
    view.rerender(<Harness trip={next} />);
    expect(view.queryByText('设置日期')).toBeNull();
    fireEvent.click(setDate);
    expect(onSetDate).toHaveBeenCalledTimes(1);
    const dated = { ...next, days: [{ ...next.days[0]!, date: '2035-01-01' }, ...next.days.slice(1)] };
    view.rerender(<Harness trip={dated} onSetDate={onSetDate} />);
    expect(view.queryByText('设置日期')).toBeNull();
    fireEvent.click((await view.findAllByTestId('record-day-button'))[0]!);
    expect(await view.findByTestId('record-amount')).toHaveProperty('value', '');
    expect(view.getByTestId('record-context').textContent).toContain('2035-01-01');
  });

  it.each(['系统返回', '遮罩', '下拉'])('手机快记：%s 先确认，继续编辑保留输入，放弃后重开为空', async (method) => {
    stubNarrowViewport();
    const controller = createBackHandlerController({ getHistoryIdx: () => 1, go: vi.fn() });
    setHostPort({ ...defaultHost, backHandler: controller });
    const view = render(<Harness trip={buildReferenceTrip()} />);
    const trigger = (await view.findAllByTestId('record-day-button'))[0]!;
    fireEvent.click(trigger);
    const sheet = await view.findByTestId('record-day-panel');
    const input = view.getByTestId('record-note');
    fireEvent.change(input, { target: { value: '42' } });
    if (method === '系统返回') await act(() => controller.dispatchBack());
    else if (method === '遮罩') fireEvent.click(sheet.parentElement!.querySelector('.MuiBackdrop-root')!);
    else {
      const body = sheet.querySelector('.ta-expense-form__body')!;
      fireEvent.touchStart(body, { touches: [{ clientX: 0, clientY: 0 }] });
      fireEvent.touchEnd(body, { changedTouches: [{ clientX: 0, clientY: 180 }] });
    }
    expect(view.getByRole('alertdialog', { name: '放弃未保存的修改？' })).toBeTruthy();
    expect(input.isConnected).toBe(true);
    expect(document.activeElement).toBe(view.getByText('继续编辑'));
    if (method === '系统返回') await act(() => controller.dispatchBack());
    else fireEvent.click(view.getByText('继续编辑'));
    expect(view.queryByRole('alertdialog')).toBeNull();
    expect(view.getByTestId('record-note')).toHaveProperty('value', '42');
    fireEvent.click(view.getByTestId('record-close'));
    fireEvent.click(view.getByText('放弃修改'));
    await waitFor(() => expect(view.queryByTestId('record-note')).toBeNull());
    fireEvent.click(trigger);
    expect(await view.findByTestId('record-note')).toHaveProperty('value', '');
    fireEvent.click(view.getByTestId('record-close'));
    await waitFor(() => expect(view.queryByTestId('record-note')).toBeNull());
  });

  it('当天记账失败保留输入，重试按单价和数量保存，高亮后继续同类录入', async () => {
    const view = render(<Harness trip={buildReferenceTrip()} />);
    const buttons = await view.findAllByTestId('record-day-button');
    fireEvent.click(buttons[0]!);
    const panel = within(await view.findByTestId('record-day-panel'));
    const fill = (field: string, value: string): void => {
      fireEvent.change(panel.getByTestId(`record-${field}`), { target: { value } });
    };
    fill('category', '餐饮');
    await waitFor(() => expect((panel.getByRole('button', { name: '修改' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(panel.getByRole('button', { name: '修改' }));
    fill('qty', '2');
    fill('unit-price', '134');
    fill('note', '午饭');
    expect((panel.getByRole('button', { name: '返回快记' }) as HTMLButtonElement).disabled).toBe(true);
    expect(panel.getByRole('note').textContent).toContain('按单价 × 数量');
    vi.mocked(createExpense).mockRejectedValueOnce(new Error('保存未完成'));
    fireEvent.click(panel.getByTestId('record-submit'));
    expect((await panel.findByRole('alert')).textContent).toContain('暂未确认是否已记账');
    expect((panel.getByTestId('record-note') as HTMLInputElement).value).toBe('午饭');
    fill('note', '午饭和咖啡');
    expect(panel.getByRole('alert').textContent).toContain('上一笔可能已经记账');
    fill('note', '午饭');
    fireEvent.click(panel.getByText('重试'));
    expect((await panel.findByTestId('record-bill')).hasAttribute('data-expense-highlight')).toBe(true);
    expect(store.expenses).toHaveLength(1);
    expect(vi.mocked(createExpense).mock.calls[1]?.[1].id).toBe(vi.mocked(createExpense).mock.calls[0]?.[1].id);
    expect(view.queryByText('查看这笔')).toBeNull();
    expect(panel.getByTestId('record-bill').textContent).toContain('午饭');
    expect((panel.getByTestId('record-category') as HTMLInputElement).value).toBe('餐饮');
    fireEvent.click(panel.getByRole('button', { name: '修改' }));
    expect((panel.getByTestId('record-unit-price') as HTMLInputElement).value).toBe('');
    expect(panel.queryByRole('alert')).toBeNull();
  });

  it('快记写入成功但列表刷新失败时只重读，不重复提交或覆盖下一笔', async () => {
    const view = render(<Harness trip={buildReferenceTrip()} />);
    fireEvent.click((await view.findAllByTestId('record-day-button'))[0]!);
    const panel = within(await view.findByTestId('record-day-panel'));
    const submit = panel.getByTestId('record-submit') as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    vi.mocked(listExpensesAll).mockRejectedValueOnce(new Error('暂时离线'));
    fireEvent.change(panel.getByTestId('record-amount'), { target: { value: '13' } });
    fireEvent.click(submit);
    expect((await panel.findByRole('alert')).textContent).toContain('暂时离线');
    expect(panel.queryByTestId('record-bill')).toBeNull();
    fireEvent.change(panel.getByTestId('record-amount'), { target: { value: '27' } });
    fireEvent.click(panel.getByRole('button', { name: '重新加载' }));
    expect((await panel.findByTestId('record-bill')).textContent).toContain('¥13.00');
    expect(panel.getByTestId('record-amount')).toHaveProperty('value', '27');
    expect(panel.queryByRole('alert')).toBeNull();
    expect(createExpense).toHaveBeenCalledTimes(1);
  });

  it('手机付款人变更后保留待确认警示，只有显式确认才另记一笔', async () => {
    stubNarrowViewport();
    const view = render(<Harness trip={buildReferenceTrip()} />);
    fireEvent.click((await view.findAllByTestId('record-day-button'))[0]!);
    const panel = within(await view.findByTestId('record-day-panel'));
    const submit = panel.getByTestId('record-submit') as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.change(panel.getByTestId('record-amount'), { target: { value: '42' } });
    vi.mocked(createExpense).mockImplementationOnce(async (_planId, expense) => {
      store.expenses.push(expense);
      throw new Error('连接已断开');
    });
    fireEvent.click(submit);
    await panel.findByRole('alert');
    fireEvent.click(panel.getByRole('button', { name: '修改' }));
    fireEvent.change(panel.getByRole('combobox', { name: '付款人' }), { target: { value: 'm2' } });
    fireEvent.click(panel.getByRole('button', { name: '返回快记' }));
    expect(panel.getByRole('alert').textContent).toContain('上一笔可能已经记账');

    fireEvent.click(panel.getByRole('button', { name: '另记一笔' }));
    const confirmation = await view.findByRole('alertdialog', { name: '另记一笔？' });
    expect(confirmation.textContent).toContain('不会更新上一笔');
    expect(vi.mocked(createExpense)).toHaveBeenCalledTimes(1);
    fireEvent.click(within(confirmation).getByRole('button', { name: '继续修改' }));
    expect(panel.getByRole('alert').textContent).toContain('上一笔可能已经记账');
    expect(vi.mocked(createExpense)).toHaveBeenCalledTimes(1);

    fireEvent.click(panel.getByRole('button', { name: '另记一笔' }));
    fireEvent.click(within(await view.findByRole('alertdialog')).getByRole('button', { name: '确认另记一笔' }));
    await waitFor(() => expect(panel.getAllByTestId('record-bill')).toHaveLength(2));
    expect(document.querySelector('[data-expense-highlight]')?.getAttribute('data-expense-id')).toBe(store.expenses[1]?.id);
    expect(store.expenses).toMatchObject([{ payer_id: 'm1', amount: 4200 }, { payer_id: 'm2', amount: 4200 }]);
    expect(store.expenses[1]?.id).not.toBe(store.expenses[0]?.id);
    expect(panel.queryByRole('alert')).toBeNull();
  });

  it.each(['取消后重开', '换节点'])('%s不会沿用待确认警示和提交标识', async (action) => {
    const view = render(<Harness trip={buildReferenceTrip()} />);
    const day = (await view.findAllByTestId('record-day-button'))[0]!;
    fireEvent.click(day);
    const first = within(await view.findByTestId('record-day-panel'));
    const submit = first.getByTestId('record-submit') as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.change(first.getByTestId('record-amount'), { target: { value: '42' } });
    vi.mocked(createExpense).mockRejectedValueOnce(new Error('连接已断开'));
    fireEvent.click(submit);
    await first.findByRole('alert');

    if (action === '取消后重开') {
      fireEvent.click(first.getByRole('button', { name: '修改' }));
      fireEvent.click(first.getByRole('button', { name: '取消' }));
      fireEvent.click(day);
    } else {
      fireEvent.click((await view.findAllByTestId('record-button'))[0]!);
    }
    const next = within(await view.findByTestId(action === '取消后重开' ? 'record-day-panel' : 'record-panel'));
    expect(next.queryByRole('alert')).toBeNull();
    fireEvent.change(next.getByTestId('record-amount'), { target: { value: '42' } });
    fireEvent.click(next.getByTestId('record-submit'));
    await waitFor(() => expect(store.expenses).toHaveLength(1));
    expect(view.queryByRole('alertdialog')).toBeNull();
    expect(store.expenses[0]?.id).not.toBe(vi.mocked(createExpense).mock.calls[0]?.[1].id);
  });

  it('无权查看他人明细仍可代记，提交前提示且不渲染该账单的查看和写入口', async () => {
    const view = render(<Harness trip={buildReferenceTrip()} canReadOthersDetail={false} />);
    fireEvent.click((await view.findAllByTestId('record-day-button'))[0]!);
    const panel = within(await view.findByTestId('record-day-panel'));
    const submit = panel.getByTestId('record-submit') as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.change(panel.getByTestId('record-amount'), { target: { value: '10' } });
    fireEvent.change(panel.getByTestId('record-note'), { target: { value: '本人付款可查看' } });
    fireEvent.click(submit);
    expect((await panel.findByTestId('record-bill')).hasAttribute('data-expense-highlight')).toBe(true);
    await panel.findByText(/本人付款可查看/);
    expect(panel.getAllByTestId('record-bill-category')).toHaveLength(1);

    fireEvent.change(panel.getByTestId('record-amount'), { target: { value: '12' } });
    fireEvent.change(panel.getByTestId('record-note'), { target: { value: '他人付款不可查看' } });
    fireEvent.click(panel.getByRole('button', { name: '修改' }));
    fireEvent.change(panel.getByRole('combobox', { name: '付款人' }), { target: { value: 'm2' } });
    expect(panel.getByRole('note').textContent).toContain('保存后无法查看或修改这笔账单的明细');
    fireEvent.click(panel.getByRole('button', { name: '返回快记' }));
    expect(panel.getByRole('note').textContent).toContain('保存后无法查看或修改这笔账单的明细');
    fireEvent.click(submit);
    await view.findByText('已记 ¥12.00 · 其他');
    expect(view.queryByRole('button', { name: '查看这笔' })).toBeNull();
    await waitFor(() => expect(view.container.querySelector('[data-d="1"] [data-live-day-sum]')?.textContent).toContain('2 笔'));
    expect(panel.queryByText(/他人付款不可查看/)).toBeNull();
    expect(panel.getAllByTestId('record-bill')).toHaveLength(1);
    expect(panel.getAllByTestId('record-bill-category')).toHaveLength(1);
    expect(panel.getAllByTestId('record-bill-delete')).toHaveLength(1);
    expect(store.expenses[1]?.payer_id).toBe('m2');
  });

  it.each(['确认删除中', '高亮中'])('管理员降为参与者时清除%s的他人账单反馈，恢复权限不复活，且保留输入', async (state) => {
    stubNarrowViewport();
    const trip = buildReferenceTrip();
    const view = render(<Harness trip={trip} />);
    fireEvent.click((await view.findAllByTestId('record-day-button'))[0]!);
    const panel = within(await view.findByTestId('record-day-panel'));
    const modify = panel.getByRole('button', { name: '修改' });
    await waitFor(() => expect((modify as HTMLButtonElement).disabled).toBe(false));
    fireEvent.change(panel.getByTestId('record-amount'), { target: { value: '12' } });
    fireEvent.click(modify);
    fireEvent.change(panel.getByRole('combobox', { name: '付款人' }), { target: { value: 'm2' } });
    fireEvent.click(panel.getByRole('button', { name: '返回快记' }));
    fireEvent.click(panel.getByRole('button', { name: '保存' }));
    expect((await panel.findByTestId('record-bill')).hasAttribute('data-expense-highlight')).toBe(true);
    fireEvent.change(panel.getByTestId('record-amount'), { target: { value: '26.' } });
    if (state === '确认删除中') fireEvent.click(panel.getByTestId('record-bill-delete'));

    view.rerender(<Harness trip={trip} canReadOthersDetail={false} />);
    expect(panel.queryByRole('button', { name: '查看这笔' })).toBeNull();
    expect(panel.queryByTestId('record-bill')).toBeNull();
    view.rerender(<Harness trip={trip} />);
    expect(panel.queryByRole('button', { name: '查看这笔' })).toBeNull();
    expect(panel.getByTestId('record-bill').hasAttribute('data-expense-highlight')).toBe(false);
    expect(view.queryByRole('alertdialog')).toBeNull();
    expect(deleteExpense).not.toHaveBeenCalled();
    expect((panel.getByTestId('record-amount') as HTMLInputElement).value).toBe('26.');
  });

  it('降级再恢复期间晚到的他人记账结果不会恢复查看入口', async () => {
    const trip = buildReferenceTrip();
    const view = render(<Harness trip={trip} />);
    fireEvent.click((await view.findAllByTestId('record-day-button'))[0]!);
    const panel = within(await view.findByTestId('record-day-panel'));
    const modify = panel.getByRole('button', { name: '修改' });
    await waitFor(() => expect((modify as HTMLButtonElement).disabled).toBe(false));
    fireEvent.change(panel.getByTestId('record-amount'), { target: { value: '12' } });
    fireEvent.click(modify);
    fireEvent.change(panel.getByRole('combobox', { name: '付款人' }), { target: { value: 'm2' } });
    fireEvent.click(panel.getByRole('button', { name: '返回快记' }));
    let complete!: (expense: Expense) => void;
    vi.mocked(createExpense).mockReturnValueOnce(new Promise((resolve) => { complete = resolve; }));
    fireEvent.click(panel.getByTestId('record-submit'));
    await waitFor(() => expect(createExpense).toHaveBeenCalledTimes(1));
    view.rerender(<Harness trip={trip} canReadOthersDetail={false} />);
    view.rerender(<Harness trip={trip} />);
    await act(async () => complete(vi.mocked(createExpense).mock.calls[0]![1]));
    expect(view.queryByText('已记 ¥12.00 · 其他')).toBeNull();
    expect(view.queryByRole('button', { name: '查看这笔' })).toBeNull();
    expect((panel.getByTestId('record-submit') as HTMLButtonElement).disabled).toBe(false);
  });

  it('撤销再恢复记账权限不自动打开原面板或复活高亮，明确重开仍有未提交内容', async () => {
    stubNarrowViewport();
    const trip = buildReferenceTrip();
    const view = render(<Harness trip={trip} />);
    fireEvent.click((await view.findAllByTestId('record-day-button'))[0]!);
    const panel = within(await view.findByTestId('record-day-panel'));
    const submit = panel.getByTestId('record-submit') as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.change(panel.getByTestId('record-amount'), { target: { value: '12' } });
    fireEvent.click(submit);
    expect((await panel.findByTestId('record-bill')).hasAttribute('data-expense-highlight')).toBe(true);
    fireEvent.change(panel.getByTestId('record-amount'), { target: { value: '34.' } });

    view.rerender(<Harness trip={trip} canRecord={false} />);
    expect(view.queryByTestId('record-day-panel')).toBeNull();
    expect(view.queryByTestId('record-day-button')).toBeNull();
    view.rerender(<Harness trip={trip} />);
    expect(view.queryByTestId('record-day-panel')).toBeNull();
    fireEvent.click((await view.findAllByTestId('record-day-button'))[0]!);
    const reopened = within(await view.findByTestId('record-day-panel'));
    expect(reopened.getByTestId('record-bill').hasAttribute('data-expense-highlight')).toBe(false);
    expect((reopened.getByTestId('record-amount') as HTMLInputElement).value).toBe('34.');
    fireEvent.click(reopened.getByTestId('record-close'));
    fireEvent.click(view.getByText('继续编辑'));
    expect(reopened.getByTestId('record-amount')).toHaveProperty('value', '34.');
  });

  it.each(['切计划', '切账号'])('%s后旧删除结果不串到相同当天的快记面板', async (kind) => {
    const trip = buildReferenceTrip();
    const view = render(<Harness trip={trip} />);
    fireEvent.click((await view.findAllByTestId('record-day-button'))[0]!);
    const panel = within(await view.findByTestId('record-day-panel'));
    await waitFor(() => expect((panel.getByTestId('record-submit') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.change(panel.getByTestId('record-amount'), { target: { value: '12' } });
    fireEvent.click(panel.getByTestId('record-submit'));
    const remove = await panel.findByTestId('record-bill-delete');
    let complete!: () => void;
    vi.mocked(deleteExpense).mockReturnValueOnce(new Promise((resolve) => { complete = resolve; }));
    fireEvent.click(remove);
    expect(deleteExpense).not.toHaveBeenCalled();
    fireEvent.click(view.getByRole('button', { name: '确认删除' }));
    expect(deleteExpense).toHaveBeenCalledTimes(1);

    store.expenses = [];
    view.rerender(<Harness planId={kind === '切计划' ? 'plan-2' : 'plan-1'} selfMemberId={kind === '切账号' ? 'm2' : 'm1'} trip={trip} />);
    const trigger = (await view.findAllByTestId('record-day-button'))[0]!;
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(trigger);
    const next = within(await view.findByTestId('record-day-panel'));
    await act(async () => complete());
    expect(view.queryByText('已删除账单')).toBeNull();
    expect((next.getByTestId('record-submit') as HTMLButtonElement).disabled).toBe(false);
  });

  it.each(['地点', '日期'])('删除打开的%s使原面板失效，原目标恢复也不会自动打开', async (kind) => {
    stubNarrowViewport();
    const trip = buildReferenceTrip();
    const day = trip.days[0]!;
    const node = buildLiveNodes(trip).find((item) => item.day_no === day.day_no && item.kind === 'spot')!;
    const view = render(<Harness trip={trip} />);
    const getTrigger = async (): Promise<HTMLElement> => kind === '日期'
      ? (await view.findAllByTestId('record-day-button'))[0]!
      : (await view.findAllByTestId('record-button')).find((button) => button.getAttribute('data-live-record') === node.key)!;
    fireEvent.click(await getTrigger());
    const panelId = kind === '日期' ? 'record-day-panel' : 'record-panel';
    const panel = within(await view.findByTestId(panelId));
    await waitFor(() => expect((panel.getByTestId('record-submit') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.change(panel.getByTestId('record-amount'), { target: { value: '26.' } });
    const nextTrip = {
      ...trip,
      days: kind === '日期'
        ? trip.days.slice(1).map((entry, index) => ({ ...entry, day_no: index + 1 }))
        : [{ ...day, timeline: day.timeline!.filter((entry) => entry.key !== node.key) }, ...trip.days.slice(1)],
    };
    view.rerender(<Harness trip={nextTrip} />);
    expect(view.queryByTestId('record-submit')).toBeNull();
    expect(createExpense).not.toHaveBeenCalled();

    view.rerender(<Harness trip={trip} />);
    expect(view.queryByTestId(panelId)).toBeNull();
    const trigger = await getTrigger();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(trigger);
    const restored = within(await view.findByTestId(panelId));
    expect((restored.getByTestId('record-amount') as HTMLInputElement).value).toBe('26.');
  });

  it('当天所有节点清空时保留快记原文和待确认操作，原样重试仍可保存', async () => {
    const trip = buildReferenceTrip();
    const view = render(<Harness trip={trip} />);
    fireEvent.click((await view.findAllByTestId('record-day-button'))[0]!);
    const panel = within(await view.findByTestId('record-day-panel'));
    const submit = panel.getByTestId('record-submit') as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.change(panel.getByTestId('record-amount'), { target: { value: '26.' } });
    vi.mocked(createExpense).mockRejectedValueOnce(new Error('连接已断开'));
    fireEvent.click(submit);
    await panel.findByRole('alert');

    view.rerender(<Harness trip={{ ...trip, days: [{ ...trip.days[0]!, timeline: [] }, ...trip.days.slice(1)] }} />);
    const current = within(await view.findByTestId('record-day-panel'));
    expect((current.getByTestId('record-amount') as HTMLInputElement).value).toBe('26.');
    fireEvent.click(current.getByRole('button', { name: '重试' }));
    expect((await current.findByTestId('record-bill')).hasAttribute('data-expense-highlight')).toBe(true);
    expect(vi.mocked(createExpense).mock.calls[1]?.[1].id).toBe(vi.mocked(createExpense).mock.calls[0]?.[1].id);
  });

  it('手机同一抽屉往返付款与分摊，保留金额原文和归属，重复点击只保存一笔', async () => {
    stubNarrowViewport();
    const trip = buildReferenceTrip();
    const node = buildLiveNodes(trip).find((item) => item.day_no === 1 && item.kind === 'spot')!;
    const date = trip.days[0]!.date!;
    trip.budget_items.push({ id: 'test-meal', day_no: 1, category: '餐饮', item: '青川老街午餐', low: 250, high: 280, node_key: node.key });
    const view = render(<Harness trip={trip} />);
    const nodeRecord = await view.findAllByTestId('record-button');
    fireEvent.click(nodeRecord.find((button) => button.getAttribute('data-live-record') === node.key)!);
    const drawer = await view.findByTestId('record-panel');
    const panel = within(drawer);
    const amount = panel.getByRole('textbox', { name: '金额（元）' }) as HTMLInputElement;
    const note = panel.getByRole('textbox', { name: '备注（可选）' }) as HTMLInputElement;
    fireEvent.change(amount, { target: { value: '268.' } });
    fireEvent.change(note, { target: { value: '午餐' } });
    fireEvent.change(panel.getByTestId('record-category'), { target: { value: '餐饮' } });
    expect((panel.getByTestId('record-budget-item') as HTMLInputElement).value).toBe('test-meal');
    expect(panel.getByText(node.text)).toBeTruthy();
    expect(panel.getByTestId('record-context').textContent).toBe(`入账日期：${date} · 关联位置：第 1 天 · 景点`);
    expect(panel.getByRole('textbox', { name: '金额（元）', description: '人民币（CNY）' })).toBe(amount);

    const showDetails = (): void => { fireEvent.click(panel.getByRole('button', { name: '修改' })); };
    await waitFor(() => expect((panel.getByRole('button', { name: '修改' }) as HTMLButtonElement).disabled).toBe(false));
    expect(panel.getByTestId('record-payment-summary').textContent).toContain('我付款 · 全员参与');
    showDetails();
    const payer = panel.getByRole('combobox', { name: '付款人' }) as HTMLSelectElement;
    expect(document.activeElement).toBe(payer);
    expect(within(payer).queryByRole('option', { name: '已退出的成员' })).toBeNull();
    fireEvent.change(payer, { target: { value: 'm2' } });
    fireEvent.click(panel.getByRole('checkbox', { name: '小周' }));
    fireEvent.click(panel.getByRole('button', { name: '返回快记' }));

    expect(view.getByTestId('record-panel')).toBe(drawer);
    expect(document.activeElement).toBe(panel.getByRole('button', { name: '修改' }));
    expect(panel.getByTestId('record-payment-summary').textContent).toBe('小林付款 · 2 人参与 · 每人 ¥134.00');
    expect(amount.value).toBe('268.');
    expect(note.value).toBe('午餐');
    expect(store.expenses).toHaveLength(0);
    showDetails();
    expect((panel.getByRole('combobox', { name: '付款人' }) as HTMLSelectElement).value).toBe('m2');
    expect((panel.getByRole('checkbox', { name: '小周' }) as HTMLInputElement).checked).toBe(false);
    expect(amount.value).toBe('268.');
    expect((panel.getByTestId('record-budget-item') as HTMLInputElement).value).toBe('test-meal');
    fireEvent.click(panel.getByRole('button', { name: '返回快记' }));
    const submit = panel.getByRole('button', { name: '保存' });
    fireEvent.click(submit);
    fireEvent.click(submit);
    expect((await panel.findByTestId('record-bill')).hasAttribute('data-expense-highlight')).toBe(true);
    expect(vi.mocked(createExpense)).toHaveBeenCalledTimes(1);
    expect(store.expenses).toMatchObject([{
      occurred_on: date, node_key: node.key, budget_item_id: 'test-meal', payer_id: 'm2',
      amount: 26800, currency: 'CNY', category: '餐饮', unit_basis: 'per_group',
      participants: ['m1', 'm2'], shares: { m1: 13400, m2: 13400 },
    }]);
    await waitFor(() => expect(view.getAllByTestId('record-spend').some((spend) => spend.textContent?.includes('¥268'))).toBe(true));
    expect(panel.getByTestId('record-payment-summary').textContent).toBe('我付款 · 全员参与');
    fireEvent.click(panel.getByTestId('record-close'));
    expect(view.queryByRole('alertdialog')).toBeNull();
    expect(view.queryByTestId('record-panel')).toBeNull();
  });

  it('桌面改绑跨日预算时保留原节点标题和入账日期，显示目标日和地点', async () => {
    const trip = buildReferenceTrip();
    const nodes = buildLiveNodes(trip);
    const source = nodes.find((item) => item.day_no === 1)!;
    const target = nodes.find((item) => item.day_no === 2)!;
    trip.budget_items.push({ id: 'next-day', day_no: 1, category: '餐饮', item: '次日预订', low: 100, high: 120, node_key: target.key });
    const view = render(<Harness trip={trip} />);
    const buttons = await view.findAllByTestId('record-button');
    fireEvent.click(buttons.find((button) => button.getAttribute('data-live-record') === source.key)!);
    const panel = within(await view.findByTestId('record-panel'));
    expect(panel.getByTestId('record-context').textContent).not.toContain(source.text);
    fireEvent.change(panel.getByTestId('record-category'), { target: { value: '餐饮' } });
    fireEvent.change(panel.getByTestId('record-budget-item'), { target: { value: 'next-day' } });
    expect(panel.getByText(source.text)).toBeTruthy();
    expect(panel.getByTestId('record-context').textContent).toBe(`入账日期：${trip.days[0]!.date} · 关联位置：第 2 天 · ${target.text}`);
  });

  it('桌面取消明细不写入，换天重新使用该天日期和付款默认值', async () => {
    const trip = buildReferenceTrip();
    const view = render(<Harness trip={trip} />);
    const days = await view.findAllByTestId('record-day-button');
    fireEvent.click(days[0]!);
    const panel = within(await view.findByTestId('record-day-panel'));
    const modify = panel.getByRole('button', { name: '修改' });
    await waitFor(() => expect((modify as HTMLButtonElement).disabled).toBe(false));
    fireEvent.change(panel.getByTestId('record-amount'), { target: { value: '10' } });
    fireEvent.click(modify);
    fireEvent.change(panel.getByRole('combobox', { name: '付款人' }), { target: { value: 'm2' } });
    fireEvent.click(panel.getByRole('button', { name: '取消' }));
    expect(view.queryByTestId('record-day-panel')).toBeNull();
    expect(document.activeElement).toBe(days[0]);
    expect(vi.mocked(createExpense)).not.toHaveBeenCalled();
    fireEvent.click(days[1]!);
    const next = within(await view.findByTestId('record-day-panel'));
    expect(next.getByTestId('record-context').textContent).toContain(`入账日期：${trip.days[1]!.date} · 关联位置：不关联具体行程节点`);
    expect(next.getByTestId('record-payment-summary').textContent).toBe('我付款 · 全员参与');
    expect((next.getByTestId('record-amount') as HTMLInputElement).value).toBe('');
  });

  it.each([
    { members: 'nonempty', selfMemberId: '', error: '无法确认你的成员身份' },
    { members: 'empty', selfMemberId: 'm1', error: '还没有有效成员' },
  ])('不能确认付款人时不借用首位成员（$members）', async ({ members, selfMemberId, error }) => {
    if (members === 'empty') vi.mocked(listMembers).mockResolvedValueOnce([]);
    const view = render(<Harness trip={buildReferenceTrip()} selfMemberId={selfMemberId} />);
    fireEvent.click((await view.findAllByTestId('record-day-button'))[0]!);
    const panel = within(await view.findByTestId('record-day-panel'));
    await waitFor(() => expect(panel.getByRole('status').textContent).toContain(error));
    expect(panel.getByTestId('record-payment-summary').textContent).toContain('付款人未确认');
    expect((panel.getByRole('button', { name: '修改' }) as HTMLButtonElement).disabled).toBe(true);
    expect((panel.getByTestId('record-submit') as HTMLButtonElement).disabled).toBe(true);
    expect(vi.mocked(createExpense)).not.toHaveBeenCalled();
  });

  it('打开面板输入备注后点日期筛选：面板不丢输入；筛掉再筛回仍保留', async () => {
    const trip = buildReferenceTrip();
    const nodes = buildLiveNodes(trip);
    const target = nodes.find((node) => node.day_no === 2 && node.kind === 'slot')!;
    const { container } = render(<Harness trip={trip} />);

    const button = await waitFor(() => {
      const hit = container.querySelector<HTMLButtonElement>(
        `[data-live-node="${target.key}"] [data-testid="record-button"]`,
      );
      expect(hit).not.toBeNull();
      return hit!;
    });
    fireEvent.click(button);
    const note = await waitFor(() => {
      const input = container.querySelector<HTMLInputElement>('[data-testid="record-note"]');
      expect(input).not.toBeNull();
      return input!;
    });
    fireEvent.change(note, { target: { value: '保留这条备注' } });

    // 点 D2（仍包含该节点）→ 渲染器重画 #daylist，叠加层必须重挂且输入不丢
    fireEvent.click(container.querySelector<HTMLButtonElement>('#daybar button[data-day="2"]')!);
    await waitFor(() => {
      expect(container.querySelectorAll('.daycard').length).toBe(1);
      expect(container.querySelector<HTMLInputElement>('[data-testid="record-note"]')?.value).toBe('保留这条备注');
    });

    // 筛到 D1（节点被筛掉）→ 面板暂时收起但不抛错
    fireEvent.click(container.querySelector<HTMLButtonElement>('#daybar button[data-day="1"]')!);
    await waitFor(() => {
      expect(container.querySelector('[data-testid="record-panel"]')).toBeNull();
    });
    // 筛回 D2 → 面板恢复，输入仍在
    fireEvent.click(container.querySelector<HTMLButtonElement>('#daybar button[data-day="2"]')!);
    await waitFor(() => {
      expect(container.querySelector<HTMLInputElement>('[data-testid="record-note"]')?.value).toBe('保留这条备注');
    });
  });

  it('注入按钮带 data-ti-edit / data-ta-overlay，位于卡片右上角共享操作槽且不在 .spot 内；与 inlineEdit 点击不冲突', async () => {
    const trip = buildReferenceTrip();
    const nodes = buildLiveNodes(trip);
    const segment = nodes.find((node) => node.kind === 'segment' && (node.modes?.length ?? 0) > 0)!;
    const { container } = render(<Harness trip={trip} />);
    const host = container.querySelector<HTMLElement>('.trip-render-host')!;

    const detach = attachInlineEdit(host, {
      enabled: true,
      getData: () => trip,
      onTextCommit: () => undefined,
      onReorder: () => undefined,
      onMoveToDay: () => undefined,
      onRequestAddPlace: () => undefined,
      onCycleSegmentMode: () => undefined,
      onSelectPlace: () => undefined,
    });

    const button = await waitFor(() => {
      const hit = host.querySelector<HTMLButtonElement>(
        `[data-live-node="${segment.key}"] [data-testid="record-button"]`,
      );
      expect(hit).not.toBeNull();
      return hit!;
    });
    expect(button.getAttribute('data-ti-edit')).toBe('rec');
    expect(button.getAttribute('data-ta-overlay')).toBe('act');
    // 记一笔固定为节点行（noderow）的最后一列，位于正文/卡片右侧；不在可点击的 .spot 内，
    // 也不进入卡片内的编辑/定位操作槽（分列两栏，不会互相叠压）。
    expect(button.parentElement?.classList.contains('noderow')).toBe(true);
    expect(button.parentElement?.classList.contains('ta-row-actions')).toBe(false);
    expect(button.closest('.spot')).toBeNull();
    const editButton = await waitFor(() => {
      const hit = host.querySelector<HTMLButtonElement>(
        `[data-live-node="${segment.key}"] [data-testid="ti-edit-row-edit"]`,
      );
      expect(hit).not.toBeNull();
      return hit!;
    });
    expect(editButton.closest('.ta-row-actions')).not.toBeNull();
    expect(editButton.parentElement).not.toBe(button.parentElement);

    fireEvent.click(button);
    await waitFor(() => {
      expect(host.querySelector('[data-testid="record-panel"]')).not.toBeNull();
    });
    // 点记账按钮不应被 inlineEdit 当成文字编辑
    expect(host.querySelector('[data-testid="ti-edit-text-input"]')).toBeNull();

    // 在面板输入框里输入也不触发文本编辑
    const amount = host.querySelector<HTMLInputElement>('[data-testid="record-amount"]')!;
    fireEvent.click(amount);
    fireEvent.change(amount, { target: { value: '25' } });
    expect(amount.value).toBe('25');
    expect(host.querySelector('[data-testid="ti-edit-text-input"]')).toBeNull();
    detach();
  });

  it('景点跳过 / 出行方式「其他」说明：点击后持久化到设备本地键', async () => {
    const trip = buildReferenceTrip();
    trip.places.push({
      key: 'test-hotel',
      name: '测试客栈',
      type: 'hotel',
      place_type: 'hotel',
      lat: 22.01,
      lng: 100.8,
      crs: 'gcj02',
      geo_status: 'exact',
    });
    trip.days[0]!.timeline!.push({
      key: 'd1-spot-test-hotel',
      kind: 'place',
      slot: 'evening',
      ref: 'place:test-hotel',
    });
    const nodes = buildLiveNodes(trip);
    const spot = nodes.find((node) => node.kind === 'spot' && node.place_type === 'spot')!;
    const nonSpot = nodes.find((node) => node.kind === 'spot' && node.place_type === 'hotel')!;
    const segment = nodes.find((node) => node.kind === 'segment' && (node.modes?.length ?? 0) > 0)!;
    const { container } = render(<Harness trip={trip} />);
    const host = container.querySelector<HTMLElement>('.trip-render-host')!;

    // 非景点地点节点（机场 / 车站 / 酒店 / 片区）不提供「跳过景点」。
    fireEvent.click(
      await waitFor(() => {
        const hit = host.querySelector<HTMLButtonElement>(
          `[data-live-node="${nonSpot.key}"] [data-testid="record-button"]`,
        );
        expect(hit).not.toBeNull();
        return hit!;
      }),
    );
    await waitFor(() => {
      expect(host.querySelector('[data-testid="record-panel"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="record-skip"]')).toBeNull();
    });
    expect(host.querySelector<HTMLSelectElement>('[data-testid="record-category"]')?.value).toBe('住宿');
    fireEvent.click(host.querySelector<HTMLButtonElement>('[data-testid="record-close"]')!);

    fireEvent.click(
      await waitFor(() => {
        const hit = host.querySelector<HTMLButtonElement>(
          `[data-live-node="${spot.key}"] [data-testid="record-button"]`,
        );
        expect(hit).not.toBeNull();
        return hit!;
      }),
    );
    fireEvent.click(
      await waitFor(() => {
        const hit = host.querySelector<HTMLButtonElement>('[data-testid="record-skip"]');
        expect(hit).not.toBeNull();
        return hit!;
      }),
    );
    await waitFor(() => {
      expect(host.querySelector(`[data-live-node="${spot.key}"] [data-testid="record-skipped"]`)).not.toBeNull();
    });

    fireEvent.click(
      host.querySelector<HTMLButtonElement>(`[data-live-node="${segment.key}"] [data-testid="record-button"]`)!,
    );
    fireEvent.click(await waitFor(() => {
      const chip = host.querySelector<HTMLButtonElement>('[data-testid="record-mode-其他"]');
      expect(chip).not.toBeNull();
      return chip!;
    }));
    const other = await waitFor(() => {
      const input = host.querySelector<HTMLInputElement>('[data-testid="record-other"]');
      expect(input).not.toBeNull();
      return input!;
    });
    fireEvent.change(other, { target: { value: '朋友来接' } });

    const saved = JSON.parse(localStorage.getItem('tripatlas.live.plan-1') ?? '{}') as {
      modes?: Record<string, string>;
      skipped?: Record<string, boolean>;
      others?: Record<string, string>;
    };
    expect(saved.skipped?.[spot.key]).toBe(true);
    expect(saved.modes?.[segment.key]).toBe('其他');
    expect(saved.others?.[segment.key]).toBe('朋友来接');
  });

  it('手机窄屏：共享抽屉挂到 body，返回先收键盘，保留行程上下文并可提交', async () => {
    stubNarrowViewport();
    const viewport = Object.assign(new EventTarget(), { height: window.innerHeight, scale: 1, offsetTop: 0 });
    vi.stubGlobal('visualViewport', viewport);
    const trip = buildReferenceTrip();
    const nodes = buildLiveNodes(trip);
    const target = nodes.find((node) => node.day_no === 2 && node.kind === 'slot')!;
    const { container } = render(<Harness trip={trip} />);
    const host = container.querySelector<HTMLElement>('.trip-render-host')!;

    const button = await waitFor(() => {
      const hit = host.querySelector<HTMLButtonElement>(
        `[data-live-node="${target.key}"] [data-testid="record-button"]`,
      );
      expect(hit).not.toBeNull();
      return hit!;
    });
    // 圆形按钮的文字由 CSS 隐藏，仅保留 aria-label 与符号。
    expect(button.textContent).toBe('记一笔');
    expect(button.getAttribute('aria-label')).toBe('记一笔');
    expect(button.classList.contains('ta-rec__node-act')).toBe(true);

    fireEvent.click(button);
    const panel = await waitFor(() => {
      const hit = document.querySelector<HTMLElement>('[data-testid="record-panel"]');
      expect(hit).not.toBeNull();
      return hit!;
    });
    expect(panel.closest('.MuiDrawer-root')?.parentElement).toBe(document.body);
    expect(panel.classList.contains('ta-expense-drawer')).toBe(true);
    expect(within(panel).getByRole('heading').textContent).toContain(target.text);
    expect(within(panel).getByRole('button', { name: '保存' })).toBe(within(panel).getByTestId('record-submit'));
    expect(host.querySelector('[data-testid="record-panel"]')).toBeNull();
    expect(document.querySelector('[data-testid="record-backdrop"]')).not.toBeNull();

    const note = panel.querySelector<HTMLInputElement>('[data-testid="record-note"]')!;
    fireEvent.change(note, { target: { value: '手机记一笔' } });
    note.focus();
    viewport.height -= 280;
    viewport.dispatchEvent(new Event('resize'));
    expect(panel.style.bottom).toBe('280px');
    fireEvent.click(within(panel).getByRole('button', { name: '返回' }));
    expect(document.activeElement).not.toBe(note);
    expect(note.isConnected).toBe(true);
    expect(note.value).toBe('手机记一笔');
    viewport.height = window.innerHeight;
    viewport.dispatchEvent(new Event('resize'));
    expect(panel.style.bottom).toBe('');
    const amount = panel.querySelector<HTMLInputElement>('[data-testid="record-amount"]')!;
    fireEvent.change(amount, { target: { value: '12' } });
    const saveButton = within(panel).getByTestId('record-submit');
    saveButton.focus();
    fireEvent.click(saveButton);
    await waitFor(() => {
      expect(store.expenses.length).toBe(1);
    });
    expect(store.expenses[0]?.note).toContain('手机记一笔');
    const sheet = within(panel);
    const bill = await sheet.findByTestId('record-bill');
    expect(bill.getAttribute('data-expense-id')).toBe(store.expenses[0]?.id);
    expect(bill.hasAttribute('data-expense-highlight')).toBe(true);
    expect(sheet.queryByText('查看这笔')).toBeNull();
    expect(document.activeElement).toBe(saveButton);
    expect(amount.value).toBe('');
    fireEvent.change(amount, { target: { value: '25' } });
    fireEvent.click(sheet.getByRole('button', { name: '修改' }));
    const handle = sheet.getByRole('button', { name: '返回快记' });
    for (const [type, clientY] of [['pointerdown', 10], ['pointerup', 80]] as const) {
      const event = new MouseEvent(type, { bubbles: true, clientY, button: 0 });
      Object.assign(event, { pointerId: 1, isPrimary: true });
      fireEvent(handle, event);
    }
    expect(sheet.getByTestId('record-amount')).toBeTruthy();
    fireEvent.click(handle, { detail: 1 });
    expect((sheet.getByTestId('record-amount') as HTMLInputElement).value).toBe('25');
    expect(document.activeElement).toBe(sheet.getByRole('button', { name: '修改' }));

    fireEvent.click(panel.querySelector<HTMLButtonElement>('[data-testid="record-close"]')!);
    fireEvent.click(within(document.body).getByText('放弃修改'));
    await waitFor(() => {
      expect(document.querySelector('[data-testid="record-panel"]')).toBeNull();
      expect(document.querySelector('[data-testid="record-backdrop"]')).toBeNull();
    });
  });
});
