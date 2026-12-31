/**
 * 「记一笔」整合进行程子 Tab 后：三级小计、本地 UI 态、expense:create 权限、真实记账落库。
 * ---------------------------------------------------------------
 * 真实挂载 `TripSurface`（渲染器同源 DOM）+ `RecordOverlay`，点真实按钮与芯片；
 * 仓储用内存桩（与记账 Tab 共用同一份 `Expense` 结构）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect, useRef, useState } from 'react';
import { buildLiveNodes } from '@tripatlas/core/live';
import { buildCostActualsForTrip } from '@tripatlas/core/renderer';
import type { Expense, Member, TripData } from '@tripatlas/core/types';

import { TripSurface } from '@tripatlas/ui/online';
import { RecordOverlay } from '@tripatlas/ui/online';
import { useLiveRecord } from '@tripatlas/ui/online';
import { webOnlineServices } from './support/webHarness';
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
      id: 'm2',
      plan_id: 'plan-1',
      user_id: 'u2',
      display_name: '同伴',
      role: 'participant',
      status: 'active',
      joined_at: '2031-05-01T00:00:00.000Z',
    },
  ] as Member[],
}));

vi.mock('../src/services/http/onlineApi', () => ({
  computeShares: (cents: number, _mode: string, participants: string[]) => {
    const base = Math.floor(cents / participants.length);
    let remainder = cents - base * participants.length;
    return participants.map((memberId) => {
      const extra = remainder > 0 ? 1 : 0;
      if (extra) remainder -= 1;
      return { member_id: memberId, amount: base + extra };
    });
  },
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
  updateExpense: vi.fn(async (_planId: string, expenseId: string, patch: Partial<Expense>) => {
    const hit = store.expenses.find((item) => item.id === expenseId);
    if (hit) Object.assign(hit, patch);
    return hit;
  }),
  deleteExpense: vi.fn(async (_planId: string, expenseId: string) => {
    store.expenses = store.expenses.filter((item) => item.id !== expenseId);
  }),
}));

/** 一条最小账单（分）。 */
function makeExpense(
  id: string,
  amount: number,
  note: string,
  occurredOn: string,
  extra: Partial<Expense> = {},
): Expense {
  return {
    id,
    occurred_on: occurredOn,
    phase_auto: true,
    category: '餐饮',
    payment_method: '未指定',
    payer_id: 'm1',
    amount,
    currency: 'CNY',
    unit_basis: 'per_group',
    split_mode: 'equal',
    participants: ['m1', 'm2'],
    shares: { m1: amount / 2, m2: amount / 2 },
    note,
    ...extra,
  } as Expense;
}

/** 真实挂载：同源渲染 + 叠加层。 */
function Harness({
  trip,
  planId = 'plan-1',
  canRecord = true,
}: {
  trip: TripData;
  planId?: string;
  canRecord?: boolean;
}): JSX.Element {
  const hostRef = useRef<HTMLDivElement>(null);
  const [host, setHost] = useState<HTMLElement | null>(null);
  const [openKey, setOpenKey] = useState('');
  const live = useLiveRecord({
    planId,
    trip,
    userId: 'u1',
    canRecord,
    myMemberId: 'm1',
  }, webOnlineServices);
  useEffect(() => {
    setHost(hostRef.current);
  });
  return (
    <div>
      {live.loading ? null : <span data-testid="live-ready" hidden />}
      <TripSurface
        data={trip}
        hostRef={hostRef}
        enableMap={false}
        actuals={buildCostActualsForTrip(trip, live.expenses, live.members)}
      />
      <RecordOverlay
        host={host}
        trip={trip}
        nodes={live.nodes}
        canRecord={canRecord}
        canReadOthersDetail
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

let trip: TripData;
let nodes: ReturnType<typeof buildLiveNodes>;
let morningKey: string;
let segmentNode: ReturnType<typeof buildLiveNodes>[number];
let spotNode: ReturnType<typeof buildLiveNodes>[number];

beforeEach(() => {
  localStorage.clear();
  store.expenses = [];
  trip = buildReferenceTrip();
  nodes = buildLiveNodes(trip);
  morningKey = nodes.find((node) => node.day_no === 1 && node.slot === 'morning' && node.kind === 'slot')!.key;
  segmentNode = nodes.find((node) => node.kind === 'segment' && (node.modes?.length ?? 0) > 0)!;
  spotNode = nodes.find((node) => node.kind === 'spot' && node.place_type === 'spot')!;
});

describe('记一笔 · 三级小计', () => {
  it('节点按 expense.node_key 归集，当天按 occurred_on 归集（未绑定节点的账单只进当天）', async () => {
    const day1 = trip.days.find((day) => day.day_no === 1)!;
    store.expenses = [
      makeExpense('e1', 5000, 'D1 上午 打车', day1.date!, { node_key: morningKey }),
      makeExpense('e2', 2000, '手写午饭（未绑定节点）', day1.date!),
      makeExpense('e3', 1000, 'D1 上午 水', day1.date!, { node_key: morningKey }),
    ];
    const { container } = render(<Harness trip={trip} />);

    await waitFor(() => {
      const nodeSpend = container.querySelector(
        `[data-live-node="${morningKey}"] [data-testid="record-spend"]`,
      );
      expect(nodeSpend?.textContent).toContain('2 笔');
      expect(nodeSpend?.textContent).toContain('¥60');
    });

    const groupSum = container.querySelector(
      '[data-d="1"] .livegrp[data-live-group="morning"] [data-live-group-sum]',
    );
    expect(groupSum?.textContent).toContain('2 笔');
    expect(groupSum?.textContent).toContain('¥60');

    const daySum = container.querySelector('[data-d="1"] [data-live-day-sum]');
    expect(daySum?.textContent).toContain('3 笔');
    expect(daySum?.textContent).toContain('¥80');
  });

  it('本地 UI 态存于 tripatlas.live.<planId>：跳过 / 出行方式 / 其他说明刷新后仍在', async () => {
    const segmentKey = segmentNode.key;
    const spotKey = spotNode.key;
    localStorage.setItem(
      'tripatlas.live.plan-1',
      JSON.stringify({
        current: segmentKey,
        modes: { [segmentKey]: '其他' },
        skipped: { [spotKey]: true },
        others: { [segmentKey]: '朋友来接' },
      }),
    );

    const { container, unmount } = render(<Harness trip={trip} />);
    await waitFor(() => {
      expect(container.querySelector(`[data-live-node="${spotKey}"] [data-testid="record-skipped"]`)).not.toBeNull();
    });

    const segButton = container.querySelector<HTMLButtonElement>(
      `[data-live-node="${segmentKey}"] [data-testid="record-button"]`,
    )!;
    fireEvent.click(segButton);
    await waitFor(() => {
      expect(container.querySelector('[data-testid="record-other"]')).not.toBeNull();
    });
    const otherInput = container.querySelector<HTMLInputElement>('[data-testid="record-other"]')!;
    expect(otherInput.value).toBe('朋友来接');

    // 切换出行方式后立刻持久化到同一个本地键。
    fireEvent.click(container.querySelector<HTMLButtonElement>('[data-testid="record-mode-打车"]')!);
    const saved = JSON.parse(localStorage.getItem('tripatlas.live.plan-1') ?? '{}') as {
      modes?: Record<string, string>;
      skipped?: Record<string, boolean>;
      others?: Record<string, string>;
    };
    expect(saved.modes?.[segmentKey]).toBe('打车');
    expect(saved.others?.[segmentKey]).toBe('朋友来接');
    expect(saved.skipped?.[spotKey]).toBe(true);

    unmount();
    localStorage.setItem(
      'tripatlas.live.plan-1',
      JSON.stringify({
        modes: { [segmentKey]: '打车' },
        skipped: { [spotKey]: true },
        others: { [segmentKey]: '朋友来接' },
      }),
    );
    const second = render(<Harness trip={trip} />);
    await waitFor(() => {
      expect(
        second.container.querySelector(`[data-live-node="${spotKey}"] [data-testid="record-skipped"]`),
      ).not.toBeNull();
    });
  });

  it('页脚「记一笔（当天）」始终排在「添加地点」之前，叠加层重挂不交换按钮顺序', async () => {
    const { container } = render(<Harness trip={trip} />);
    await waitFor(() => {
      expect(container.querySelector('[data-testid="live-ready"]')).not.toBeNull();
      expect(
        container.querySelector('article.daycard[data-d="1"] .dayfoot [data-testid="record-day-button"]'),
      ).toBeTruthy();
    });

    // 生产环境中「添加地点」由就地编辑叠加层维护；渲染器重画页脚时它也会被清掉后重挂。
    // 这里用观察器模拟该行为，验证两个叠加层无论谁先重挂，顺序都保持稳定。
    const ensureAddPlace = (): void => {
      const foot = container.querySelector<HTMLElement>('article.daycard[data-d="1"] .dayfoot');
      if (!foot || foot.querySelector('[data-testid="ti-edit-add-place"]')) return;
      const addPlace = document.createElement('button');
      addPlace.type = 'button';
      addPlace.setAttribute('data-testid', 'ti-edit-add-place');
      addPlace.textContent = '添加地点';
      foot.appendChild(addPlace);
    };
    ensureAddPlace();
    const observer = new MutationObserver(ensureAddPlace);
    observer.observe(container, { childList: true, subtree: true });

    try {
      // 模拟渲染器重画页脚：两个叠加按钮同时丢失，由各自叠加层重新挂载。
      const foot = container.querySelector<HTMLElement>('article.daycard[data-d="1"] .dayfoot')!;
      foot.querySelector('[data-testid="record-day-button"]')?.remove();
      foot.querySelector('[data-testid="ti-edit-add-place"]')?.remove();

      await waitFor(() => {
        const currentFoot = container.querySelector<HTMLElement>('article.daycard[data-d="1"] .dayfoot')!;
        const currentRecord = currentFoot.querySelector('[data-testid="record-day-button"]');
        expect(currentRecord).toBeTruthy();
        const currentAdd = currentFoot.querySelector('[data-testid="ti-edit-add-place"]');
        expect(currentAdd).toBeTruthy();
        expect(
          currentRecord!.compareDocumentPosition(currentAdd!) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
      });
    } finally {
      observer.disconnect();
    }
  });

  it('无 expense:create 权限：不注入「记一笔」按钮，但仍显示节点 / 当天小计', async () => {
    const day1 = trip.days.find((day) => day.day_no === 1)!;
    store.expenses = [makeExpense('e1', 5000, 'D1', day1.date!, { node_key: morningKey })];
    const { container } = render(<Harness trip={trip} canRecord={false} />);
    await waitFor(() => {
      expect(container.querySelector(`[data-live-node="${morningKey}"] [data-testid="record-spend"]`)?.textContent).toContain('¥50');
    });
    expect(container.querySelectorAll('[data-testid="record-button"]').length).toBe(0);
    expect(container.querySelectorAll('[data-testid="record-day-button"]').length).toBe(0);
    expect(container.querySelector('[data-d="1"] [data-live-day-sum]')?.textContent).toContain('¥50');
  });
});

describe('记一笔 · 真实点击记账', () => {
  it('打开面板输入 50 元并提交 → 写入带 node_key 的 Expense（备注不再塞前缀），三级小计同步 +50', async () => {
    const repo = await import('../src/services/http/onlineApi');
    const { container } = render(<Harness trip={trip} />);

    const button = await waitFor(() => {
      const hit = container.querySelector<HTMLButtonElement>(
        `[data-live-node="${morningKey}"] [data-testid="record-button"]`,
      );
      expect(hit).not.toBeNull();
      return hit!;
    });
    fireEvent.click(button);

    const amount = await waitFor(() => {
      const input = container.querySelector<HTMLInputElement>('[data-testid="record-amount"]');
      expect(input).not.toBeNull();
      return input!;
    });
    fireEvent.change(amount, { target: { value: '50' } });
    fireEvent.click(container.querySelector<HTMLButtonElement>('[data-testid="record-submit"]')!);

    await waitFor(() => {
      expect(repo.createExpense).toHaveBeenCalledTimes(1);
      expect(container.querySelector(`[data-live-node="${morningKey}"] [data-testid="record-spend"]`)?.textContent).toContain('¥50');
    });
    const created = store.expenses[0]!;
    expect(created.amount).toBe(5000);
    expect(created.node_key).toBe(morningKey);
    expect(created.note?.startsWith('[')).toBe(false);
    expect(created.occurred_on).toBe(trip.days[0]!.date);
    expect(created.category).toBe('其他');

    await waitFor(() => {
      expect(container.querySelector('[data-d="1"] [data-live-day-sum]')?.textContent).toContain('¥50');
    });
    const groupSum = container.querySelector(
      '[data-d="1"] .livegrp[data-live-group="morning"] [data-live-group-sum]',
    );
    expect(groupSum?.textContent).toContain('¥50');
  });

  it('景点记一笔：默认分类门票、自动推荐同日同类别预算项；保存后在费用面板可见并关联', async () => {
    const item = trip.budget_items.find(
      (budget) => budget.day_no === spotNode.day_no && budget.category === '门票',
    );
    expect(item?.id).toBeTruthy();
    const { container } = render(<Harness trip={trip} />);

    const button = await waitFor(() => {
      const hit = container.querySelector<HTMLButtonElement>(
        `[data-live-node="${spotNode.key}"] [data-testid="record-button"]`,
      );
      expect(hit).not.toBeNull();
      return hit!;
    });
    fireEvent.click(button);

    const select = await waitFor(() => {
      const hit = container.querySelector<HTMLSelectElement>('[data-testid="record-budget-item"]');
      expect(hit).not.toBeNull();
      return hit!;
    });
    expect(select.value).toBe(item!.id);

    const amount = container.querySelector<HTMLInputElement>('[data-testid="record-amount"]')!;
    fireEvent.change(amount, { target: { value: '30' } });
    fireEvent.click(container.querySelector<HTMLButtonElement>('[data-testid="record-submit"]')!);

    await waitFor(() => expect(store.expenses.length).toBe(1));
    expect(store.expenses[0]).toMatchObject({
      category: '门票',
      budget_item_id: item!.id,
      node_key: spotNode.key,
      amount: 3000,
    });

    await waitFor(() => {
      const detail = container.querySelector('#costdetail')?.textContent ?? '';
      expect(detail).toContain('已记 ¥30');
      expect(detail).toContain('¥30');
      expect(detail).toContain('已记');
    });
    // 关联账单内嵌进预算明细行，不再有独立的「实际记账」区块。
    expect(container.querySelector('#costdetail .costitem-acts')).not.toBeNull();
    expect(container.querySelector('#costactual')).toBeNull();
  });

  it('关联预算项选择「不关联」时标签保持收起，不与显示的「不关联」重叠', async () => {
    const { container } = render(<Harness trip={trip} />);
    const button = await waitFor(() => {
      const hit = container.querySelector<HTMLButtonElement>(
        `[data-live-node="${spotNode.key}"] [data-testid="record-button"]`,
      );
      expect(hit).not.toBeNull();
      return hit!;
    });
    fireEvent.click(button);
    const select = await waitFor(() => {
      const hit = container.querySelector<HTMLSelectElement>('[data-testid="record-budget-item"]');
      expect(hit).not.toBeNull();
      return hit!;
    });
    fireEvent.change(select, { target: { value: '' } });
    await waitFor(() => expect(select.value).toBe(''));
    const field = select.closest('.MuiFormControl-root');
    expect(field?.querySelector('.MuiSelect-select')?.textContent).toBe('不关联');
    const label = field?.querySelector('label');
    expect(label?.textContent).toBe('关联预算项');
    expect(label?.getAttribute('data-shrink')).toBe('true');
  });

  it('当天视角的手写账单不带节点前缀，只进当天合计', async () => {
    const { container } = render(<Harness trip={trip} />);
    const dayButton = await waitFor(() => {
      const hit = container.querySelector<HTMLButtonElement>(
        '[data-d="1"] [data-testid="record-day-button"]',
      );
      expect(hit).not.toBeNull();
      return hit!;
    });
    fireEvent.click(dayButton);
    await waitFor(() => {
      expect(container.querySelector('[data-testid="record-day-panel"]')).not.toBeNull();
    });
    // 当天视角默认分类「其他」、不自动关联预算；切到「餐饮」也不自动挂到任意一条餐饮预算项（如早餐）。
    fireEvent.change(container.querySelector<HTMLSelectElement>('[data-testid="record-category"]')!, {
      target: { value: '餐饮' },
    });
    await waitFor(() => {
      expect(container.querySelector<HTMLSelectElement>('[data-testid="record-budget-item"]')?.value).toBe('');
    });
    const amount = container.querySelector<HTMLInputElement>('[data-testid="record-amount"]')!;
    fireEvent.change(amount, { target: { value: '12.5' } });
    fireEvent.click(container.querySelector<HTMLButtonElement>('[data-testid="record-submit"]')!);

    await waitFor(() => {
      expect(store.expenses.length).toBe(1);
      expect(container.querySelector('[data-d="1"] [data-live-day-sum]')?.textContent).toContain('¥12.50');
    });
    expect(store.expenses[0]!.note?.startsWith('[')).toBe(false);
    expect(store.expenses[0]!.amount).toBe(1250);
    expect(store.expenses[0]).toMatchObject({ category: '餐饮' });
    expect(store.expenses[0]!.budget_item_id ?? null).toBeNull();
  });

  it('节点预算绑定：默认带出绑定预算项，切分类联动预算项与归属；面板可改分类移出原节点，当天面板可删除', async () => {
    const repo = await import('../src/services/http/onlineApi');
    const day2Spot = nodes.find(
      (node) => node.day_no === 2 && node.kind === 'spot' && node.place_type === 'spot',
    )!;
    const ticketItem = trip.budget_items.find((item) => item.day_no === 2 && item.category === '门票')!;
    const foodItem = trip.budget_items.find((item) => item.day_no === 2 && item.category === '餐饮')!;
    expect(ticketItem.id).toBeTruthy();
    expect(foodItem.id).toBeTruthy();
    trip = {
      ...trip,
      budget_items: trip.budget_items.map((item) =>
        item.id === ticketItem.id || item.id === foodItem.id
          ? { ...item, node_key: day2Spot.key }
          : item,
      ),
    };
    const { container } = render(<Harness trip={trip} />);
    const btn = await waitFor(() => {
      const hit = container.querySelector<HTMLButtonElement>(
        `[data-live-node="${day2Spot.key}"] [data-testid="record-button"]`,
      );
      expect(hit).not.toBeNull();
      return hit!;
    });
    fireEvent.click(btn);
    await waitFor(() => {
      expect(container.querySelector<HTMLSelectElement>('[data-testid="record-category"]')?.value).toBe('门票');
      expect(container.querySelector<HTMLSelectElement>('[data-testid="record-budget-item"]')?.value).toBe(
        ticketItem.id!,
      );
    });
    fireEvent.change(container.querySelector<HTMLSelectElement>('[data-testid="record-category"]')!, {
      target: { value: '餐饮' },
    });
    await waitFor(() => {
      expect(container.querySelector<HTMLSelectElement>('[data-testid="record-budget-item"]')?.value).toBe(
        foodItem.id!,
      );
    });
    // 重复的「记到」归属摘要行已去掉：分类 + 关联预算项本身已表达归属。
    expect(container.querySelector('[data-testid="record-attribution"]')).toBeNull();
    fireEvent.change(container.querySelector<HTMLSelectElement>('[data-testid="record-category"]')!, {
      target: { value: '门票' },
    });
    await waitFor(() => {
      expect(container.querySelector<HTMLSelectElement>('[data-testid="record-budget-item"]')?.value).toBe(
        ticketItem.id!,
      );
    });
    fireEvent.change(container.querySelector<HTMLInputElement>('[data-testid="record-amount"]')!, {
      target: { value: '30' },
    });
    fireEvent.click(container.querySelector<HTMLButtonElement>('[data-testid="record-submit"]')!);
    await waitFor(() => expect(store.expenses.length).toBe(1));
    expect(store.expenses[0]).toMatchObject({
      category: '门票',
      budget_item_id: ticketItem.id,
      node_key: day2Spot.key,
      amount: 3000,
    });
    await waitFor(() =>
      expect(container.querySelectorAll('[data-testid="record-bill"]').length).toBe(1),
    );

    // 已记账单改为没有绑定预算项的「购物」：不关联预算，但有效节点仍是该景点，账单留在节点下
    fireEvent.change(container.querySelector<HTMLSelectElement>('[data-testid="record-bill-category"]')!, {
      target: { value: '购物' },
    });
    await waitFor(() => expect(repo.updateExpense).toHaveBeenCalled());
    expect(store.expenses[0]).toMatchObject({ category: '购物', budget_item_id: null });
    await waitFor(() =>
      expect(container.querySelectorAll('[data-testid="record-bill"]').length).toBe(1),
    );

    // 当天面板能看到该账单并删除
    fireEvent.click(
      container.querySelector<HTMLButtonElement>('[data-d="2"] [data-testid="record-day-button"]')!,
    );
    await waitFor(() => {
      expect(
        container.querySelector('[data-testid="record-day-panel"] [data-testid="record-bill"]'),
      ).not.toBeNull();
    });
    fireEvent.click(
      container.querySelector<HTMLButtonElement>(
        '[data-testid="record-day-panel"] [data-testid="record-bill-delete"]',
      )!,
    );
    expect(repo.deleteExpense).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(store.expenses.length).toBe(0));
    expect(repo.deleteExpense).toHaveBeenCalled();
  });

  it('当天面板有多笔账单时删除一笔，账单刷新重画后弹窗保持展开并显示剩余账单', async () => {
    const repo = await import('../src/services/http/onlineApi');
    vi.mocked(repo.deleteExpense).mockClear();
    const day1 = trip.days.find((day) => day.day_no === 1)!;
    store.expenses = [
      makeExpense('e1', 1000, '第一笔', day1.date!),
      makeExpense('e2', 2000, '第二笔', day1.date!),
    ];
    const { container } = render(<Harness trip={trip} />);
    fireEvent.click(
      await waitFor(() => {
        const hit = container.querySelector<HTMLButtonElement>(
          '[data-d="1"] [data-testid="record-day-button"]',
        );
        expect(hit).not.toBeNull();
        return hit!;
      }),
    );
    await waitFor(() => {
      expect(container.querySelectorAll('[data-testid="record-day-panel"] [data-testid="record-bill"]').length).toBe(2);
    });
    fireEvent.click(
      container.querySelector<HTMLButtonElement>(
        '[data-testid="record-day-panel"] [data-testid="record-bill-delete"]',
      )!,
    );
    const dialog = screen.getByRole('alertdialog');
    expect(dialog.textContent).toContain('第一笔');
    expect(dialog.textContent).toContain('¥10.00');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(repo.deleteExpense).not.toHaveBeenCalled();
    expect(store.expenses).toHaveLength(2);
    vi.mocked(repo.deleteExpense).mockRejectedValueOnce(new Error('未能删除'));
    fireEvent.click(screen.getAllByTestId('record-bill-delete')[0]!);
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    expect((await screen.findByRole('alert')).textContent).toContain('未能删除');
    expect(store.expenses).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: '重试删除' }));
    await waitFor(() => expect(store.expenses.length).toBe(1));
    await waitFor(() => {
      const panel = container.querySelector('[data-testid="record-day-panel"]');
      expect(panel).not.toBeNull();
      expect(panel!.querySelectorAll('[data-testid="record-bill"]').length).toBe(1);
    });
  });

  it('节点面板有多笔账单时删除一笔，账单刷新重画后弹窗保持展开并显示剩余账单', async () => {
    const day1 = trip.days.find((day) => day.day_no === 1)!;
    store.expenses = [
      {
        ...makeExpense('e1', 1000, '第一笔', day1.date!),
        category: '门票',
        node_key: spotNode.key,
      },
      {
        ...makeExpense('e2', 2000, '第二笔', day1.date!),
        category: '门票',
        node_key: spotNode.key,
      },
    ];
    const { container } = render(<Harness trip={trip} />);
    fireEvent.click(
      await waitFor(() => {
        const hit = container.querySelector<HTMLButtonElement>(
          `[data-live-node="${spotNode.key}"] [data-testid="record-button"]`,
        );
        expect(hit).not.toBeNull();
        return hit!;
      }),
    );
    await waitFor(() => {
      expect(container.querySelectorAll('[data-testid="record-panel"] [data-testid="record-bill"]').length).toBe(2);
    });
    fireEvent.click(
      container.querySelector<HTMLButtonElement>(
        '[data-testid="record-panel"] [data-testid="record-bill-delete"]',
      )!,
    );
    expect(store.expenses).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(store.expenses.length).toBe(1));
    await waitFor(() => {
      const panel = container.querySelector('[data-testid="record-panel"]');
      expect(panel).not.toBeNull();
      expect(panel!.querySelectorAll('[data-testid="record-bill"]').length).toBe(1);
    });
  });
});
