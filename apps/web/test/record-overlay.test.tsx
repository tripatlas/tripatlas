/**
 * 「记一笔」叠加层：筛选重画后仍可用、面板输入不丢、与 inlineEdit 点击不冲突。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, waitFor, within } from '@testing-library/react';
import { createExpense } from '../src/services/http/onlineApi';
import { useEffect, useRef, useState } from 'react';
import { buildLiveNodes } from '@tripatlas/core/live';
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
}));

function Harness({ trip }: { trip: TripData }): JSX.Element {
  const hostRef = useRef<HTMLDivElement>(null);
  const [host, setHost] = useState<HTMLElement | null>(null);
  const [openKey, setOpenKey] = useState('');
  const live = useLiveRecord({ planId: 'plan-1', trip, userId: 'u1', canRecord: true, myMemberId: 'm1' }, webOnlineServices);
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
        canRecord
        currentKey={live.currentNode?.key ?? null}
        spendOfNode={live.spendOfNode}
        spendOfDay={live.spendOfDay}
        spendOfGroup={live.spendOfGroup}
        billsOfNode={live.billsOfNode}
        billsOfDay={live.billsOfDay}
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

beforeEach(() => {
  localStorage.clear();
  store.expenses = [];
});

afterEach(() => {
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
  it('当天记账失败保留输入，重试按单价和数量保存，查看后继续同类录入', async () => {
    const view = render(<Harness trip={buildReferenceTrip()} />);
    const buttons = await view.findAllByTestId('record-day-button');
    fireEvent.click(buttons[0]!);
    const panel = within(await view.findByTestId('record-day-panel'));
    const fill = (field: string, value: string): void => {
      fireEvent.change(panel.getByTestId(`record-${field}`), { target: { value } });
    };
    fill('category', '餐饮');
    fill('qty', '2');
    fill('unit-price', '134');
    fill('note', '午饭');
    vi.mocked(createExpense).mockRejectedValueOnce(new Error('保存未完成'));
    fireEvent.click(panel.getByTestId('record-submit'));
    expect((await panel.findByRole('alert')).textContent).toContain('保存未完成');
    expect((panel.getByTestId('record-note') as HTMLInputElement).value).toBe('午饭');
    fireEvent.click(panel.getByText('重试'));
    await view.findByText('已记 ¥268.00 · 餐饮');
    expect(store.expenses).toHaveLength(1);
    fireEvent.click(view.getByText('查看这笔'));
    expect(panel.getByTestId('record-bill').textContent).toContain('午饭');
    fireEvent.click(panel.getByText('返回当天'));
    expect((panel.getByTestId('record-category') as HTMLInputElement).value).toBe('餐饮');
    expect((panel.getByTestId('record-unit-price') as HTMLInputElement).value).toBe('');
    expect(panel.queryByRole('alert')).toBeNull();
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
    fireEvent.click(panel.querySelector<HTMLButtonElement>('[data-testid="record-submit"]')!);
    await waitFor(() => {
      expect(store.expenses.length).toBe(1);
    });
    expect(store.expenses[0]?.note).toContain('手机记一笔');
    const sheet = within(panel);
    const inspect = await sheet.findByText('查看这笔');
    expect(inspect.closest('[role="dialog"]')).toBe(panel);
    expect(inspect.closest('.ta-expense-form__body, header')).toBeNull();
    expect(amount.value).toBe('');
    fireEvent.change(amount, { target: { value: '25' } });
    fireEvent.click(inspect);
    expect(sheet.getByTestId('record-bill').getAttribute('data-expense-id')).toBe(store.expenses[0]?.id);
    fireEvent.click(sheet.getByText('返回原地点'));
    expect((sheet.getByTestId('record-amount') as HTMLInputElement).value).toBe('25');
    expect(document.activeElement).toBe(sheet.getByTestId('record-amount'));

    fireEvent.click(panel.querySelector<HTMLButtonElement>('[data-testid="record-close"]')!);
    await waitFor(() => {
      expect(document.querySelector('[data-testid="record-panel"]')).toBeNull();
      expect(document.querySelector('[data-testid="record-backdrop"]')).toBeNull();
    });
  });
});
