import { useLayoutEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import useMediaQuery from '@mui/material/useMediaQuery';
import { buildBudgetReview, type ReviewAmounts } from '@tripatlas/core/renderer';
import { collectExpenseConflicts } from '@tripatlas/core/sync';
import type { Expense, Phase, TripData } from '@tripatlas/core/types';
import { BackDialog } from '../components/BackOverlays.js';
import { ExpenseSheet } from '../components/ExpenseSheet.js';
import { useAsyncData } from '../hooks/useAsyncData.js';
import type { Permissions } from '../hooks/usePermissions.js';
import { useRefreshOnFocus, useSyncPortRefresh } from '../hooks/useRefreshOnFocus.js';
import { money } from '../lib/format.js';
import { useOnlineServices } from '../services.js';
import { ExpenseDetail } from './ExpenseDetail.js';
import './expenseLedger.css';
import './budgetReview.css';

interface ReviewProps {
  planId: string;
  bound: boolean;
  data: TripData;
  phases: Phase[];
  liveExpenses: readonly Expense[] | null;
  permissions: Pick<Permissions, 'members' | 'myMemberId'>;
}

function original(cents: number, currency: string): string {
  return currency === 'CNY' ? money(cents) : money(cents).replace('¥', `${currency} `);
}

function paid(row: ReviewAmounts): string {
  return row.totals.map(({ currency, cents }) => original(cents, currency)).join(' · ');
}

/** 阶段与项目共用比较口径：方向与绝对金额一起强调，持平不重复零值，不可比时说明原因。 */
function Amounts({ row }: { row: ReviewAmounts }): JSX.Element {
  return <span className="ta-review__amounts">
    <span>{row.budget === null ? '未设预算' : `预算 ${money(row.budget)}`}</span>
    {row.bills.length > 0 && <span>已关联 <b>{paid(row)}</b></span>}
    {row.difference !== null ? <strong>
      {row.difference === 0 ? '与预算持平' : `${row.difference > 0 ? '超出预算' : '低于预算'} ${money(Math.abs(row.difference))}`}
    </strong>
      : row.reason && <span>{row.reason}</span>}
  </span>;
}

function ReviewContent({ planId, bound, data, phases, permissions, liveExpenses }: ReviewProps): JSX.Element {
  const services = useOnlineServices();
  const mobile = useMediaQuery('(max-width:768px)');
  const [detailId, select] = useState<string | null>(null);
  // 快记的后台轮询会保留上次成功结果，不足以判断失败或同步冲突；按需核对完整列表。
  // 跟随行程中的记账变动，但相同内容的定时轮询不再触发额外请求。
  const liveKey = JSON.stringify(liveExpenses);
  const snapshot = useAsyncData(async () => {
    const [expenses, conflicts] = await Promise.all([
      services.expenses.listExpensesAll(planId), bound ? services.plans.listSyncConflicts(planId) : [],
    ]);
    const { hasUnknown, expenseIds } = collectExpenseConflicts(conflicts);
    return { expenses, conflict: hasUnknown || expenseIds.size > 0 };
  }, [planId, bound, services, liveKey]);
  useRefreshOnFocus(snapshot.reload);
  useSyncPortRefresh(snapshot.reload, bound);
  const retry = <button type="button" onClick={() => void snapshot.reload()}>重新加载</button>;
  if (snapshot.error) return <div role="alert">账单加载失败。{retry}</div>;
  if (!snapshot.data) return <div role="status">正在核对账单…</div>;
  if (snapshot.data.conflict) return <div role="alert">账单冲突尚未解决，请先在记账中核对。{retry}</div>;
  const { expenses } = snapshot.data;
  const review = buildBudgetReview(data, phases, expenses);
  if (!review) return <div role="alert">无法读取完整账单，暂不能复盘。{retry}</div>;
  const bill = expenses.find(entry => entry.id === detailId);
  const close = (): void => select(null);
  const memberName = (id: string): string => permissions.members.find(member => member.id === id)?.display_name ?? '未知成员';
  const ledger = (rows: Expense[]): JSX.Element[] => rows.map(entry => (
    <button key={entry.id} type="button" className="ta-review__bill" onClick={() => select(entry.id)}>
      <span>{entry.occurred_on} · {entry.note?.trim() || entry.category}</span>
      <b>{original(entry.amount, entry.currency)} ›</b>
    </button>
  ));
  const detail = bill && (bill.currency === 'CNY' ? (
    <ExpenseDetail expense={bill} mobile={mobile} memberName={memberName} showOthers
      {...(permissions.myMemberId && { myId: permissions.myMemberId })} actions={null} onClose={close} />
  ) : (
    <div className="ta-bill-detail__body" data-testid="expense-detail">
      <strong>{bill.note || bill.category}</strong>
      <p>{bill.occurred_on} · {bill.category} · {bill.payment_method}</p>
      <p>付款人：{memberName(bill.payer_id)}</p>
      <b>原币金额 {original(bill.amount, bill.currency)}</b>
      {bill.amount_cny !== undefined && <p>折合人民币 {money(bill.amount_cny)}</p>}
      {!mobile && <p><button type="button" onClick={close}>返回复盘</button></p>}
    </div>
  ));
  const { unlinked, groups } = review;
  return <>
    <div className="ta-review__note">按预算项目所在阶段归类，不受日期和类型筛选影响。差额为已关联支出减预算均价。</div>
    {!groups.length && <div>未设预算</div>}
    {!expenses.length && <div>暂无账单</div>}
    {groups.map(({ phase, items, ...group }) => (
      <details key={phase ? `phase:${phase.id}` : 'other'}>
        <summary>
          <span><b>{phase?.name ?? (phases.length ? '未分阶段' : '全程')}</b> · {items.length} 项 · {group.bills.length} 笔</span>
          <Amounts row={group} />
        </summary>
        {items.map(row => <div className="ta-review__item" key={row.item.id}>
          <b>D{row.item.day_no} · {row.item.category} · {row.item.item}</b>
          {items.length > 1 ? <Amounts row={row} /> : row.reason && row.reason !== group.reason && (
            <span className="ta-review__item-reason">{row.reason}</span>
          )}
          {ledger(row.bills)}
        </div>)}
      </details>
    ))}
    {unlinked.bills.length ? <details>
      <summary>未关联支出 · {unlinked.bills.length} 笔 <b>{paid(unlinked)}</b></summary>
      <div className="ta-review__note">以下账单未关联预算项目，不计入阶段差额。</div>
      {ledger(unlinked.bills)}
    </details> : <div className="ta-review__note">没有未关联支出</div>}
    {detail && (mobile ? bill.currency === 'CNY' ? detail : (
      <ExpenseSheet open busy={false} detail title="账单详情" onBack={close}>{detail}</ExpenseSheet>
    ) : <BackDialog open fullWidth maxWidth="xs" aria-label="账单详情" onClose={close}>{detail}</BackDialog>)}
  </>;
}

/** 仅挂到当前实例的费用概览。渲染器重建骨架后重新定位，不改分享与导出内容。 */
export function BudgetReview({ host, ...props }: ReviewProps & { host: HTMLElement }): JSX.Element | null {
  const [slot, setSlot] = useState<Element | null>(null);
  const [expanded, setExpanded] = useState(false);
  useLayoutEffect(() => {
    const attach = (): void => setSlot(host.querySelector('#costpanel > .ovcard'));
    attach();
    const observer = new MutationObserver(attach);
    observer.observe(host, { childList: true });
    return () => observer.disconnect();
  }, [host]);
  return slot ? createPortal(<div className="ta-review" data-testid="budget-review">
    <button type="button" className="ta-review__toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      <b>预算复盘 · 全程</b><span>{expanded ? '收起' : '展开'}</span>
    </button>
    {expanded && <ReviewContent {...props} />}
  </div>, slot) : null;
}
