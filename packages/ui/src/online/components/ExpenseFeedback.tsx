import { useEffect, useId, useRef, useState } from 'react';
import Button from '@mui/material/Button';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogContentText from '@mui/material/DialogContentText';
import DialogTitle from '@mui/material/DialogTitle';
import type { Expense } from '@tripatlas/core/types';
import { billMoney } from '../lib/format.js';
import { BackDialog } from './BackOverlays.js';
import { FloatingNotice, FloatingNotices } from './FloatingNotice.js';
import './expenseFeedback.css';

/** 只滚动账单所在的内容区，避免 scrollIntoView 同时滚动抽屉背后的工作区。 */
function revealExpense(row: HTMLElement): void {
  const drawer = row.closest('.ta-expense-drawer');
  const side = row.closest<HTMLElement>('[data-sk="side"]');
  const scroller = drawer ? row.closest<HTMLElement>('.ta-expense-form__body')
    : side ? (side.scrollHeight > side.clientHeight ? side : side.closest<HTMLElement>('.trip-render-host'))
    : ['.ta-ledger__main', '.ta-ledger', '.ta-plan-body']
      .map((selector) => row.closest<HTMLElement>(selector))
      .find((element) => element && element.scrollHeight > element.clientHeight);
  if (!scroller || row.closest('[hidden], [inert]')) return;

  const rect = row.getBoundingClientRect();
  const bounds = scroller.getBoundingClientRect();
  const viewport = window.visualViewport;
  const viewportTop = viewport?.offsetTop ?? 0;
  // 行程吸顶栏覆盖滚动区；抽屉操作栏和工作区导航在各自滚动区外。
  const header = side?.querySelector('[data-sk="sidehead"]')?.getBoundingClientRect();
  const top = Math.max(bounds.top + scroller.clientTop, viewportTop, header?.bottom ?? 0);
  const bottom = Math.min(bounds.bottom, bounds.top + scroller.clientTop + scroller.clientHeight,
    viewportTop + (viewport?.height ?? window.innerHeight));
  if (bottom <= top || rect.height <= 0) return;
  // 超高行已经覆盖整个可视区时不跳动；其余情况只移动最近的边缘。
  const start = rect.top - top;
  const end = rect.bottom - bottom;
  if ((start >= 0 && end <= 0) || (start <= 0 && end >= 0)) return;
  const delta = Math.abs(start) < Math.abs(end) ? start : end;
  scroller.scrollBy({
    top: delta,
    behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
  });
}

/** 只定位刷新后真正渲染且可读的行。不缓存写入响应中的账单明细。 */
export function useExpenseFeedback(scope: object | null, loading: boolean, failed: boolean) {
  const [saved, setSaved] = useState<{
    scope: object; id?: string; message: string; state: 'pending' | 'highlight' | 'fallback';
  } | null>(null);
  const target = useRef<HTMLElement | null>(null);
  const current = saved && saved.scope === scope ? saved : null;
  if (saved && !current) setSaved(null);
  const ready = current && (current.state === 'highlight' || (current.state === 'pending' && !loading && !failed));
  useEffect(() => {
    if (current?.state !== 'pending' || loading) return;
    if (!target.current || failed) {
      setSaved({ ...current, state: 'fallback' });
      return;
    }
    revealExpense(target.current);
    setSaved({ ...current, state: 'highlight' });
  }, [current, loading, failed]);
  useEffect(() => {
    if (current?.state !== 'highlight') return;
    const timer = setTimeout(() => setSaved(null), 2000);
    return () => clearTimeout(timer);
  }, [current]);
  return {
    clear: () => setSaved(null),
    show: (id: string | undefined, message: string) => {
      if (!scope) return;
      setSaved({ scope, id, message, state: 'pending' });
    },
    row: (id: string) => ready && current.id === id ? {
      ref: (element: HTMLElement | null) => { target.current = element; },
      'data-expense-highlight': true,
    } : {},
    notice: current?.state === 'fallback' ? (
      <FloatingNotices>
        <FloatingNotice open tone="success" onClose={() => setSaved(null)}>{current.message}</FloatingNotice>
      </FloatingNotices>
    ) : null,
  };
}

/** 失败留在确认框内，可重新确认或返回原账单。 */
export function ExpenseDeleteDialog({ expense, disabled, onCancel, onConfirm }: {
  expense: Expense;
  disabled: boolean;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
}): JSX.Element {
  const id = useId();
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const confirm = async (): Promise<void> => {
    if (lock.current || disabled) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      await onConfirm();
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : '删除账单失败');
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  return (
    <BackDialog open maxWidth="xs" fullWidth onClose={() => { if (!lock.current) onCancel(); }}
      aria-labelledby={`${id}-title`} aria-describedby={`${id}-summary`}
      PaperProps={{ role: 'alertdialog' }}>
      <DialogTitle id={`${id}-title`}>删除这笔账单？</DialogTitle>
      <DialogContent sx={{ overflowWrap: 'anywhere' }}>
        <DialogContentText id={`${id}-summary`}>
          <strong>{billMoney(expense.amount_cny ?? expense.amount)}</strong> · {expense.category} · {expense.occurred_on}
          {expense.note?.trim() && <><br />{expense.note.trim()}</>}
        </DialogContentText>
        {error && <DialogContentText role="alert" color="error">{error}</DialogContentText>}
      </DialogContent>
      <DialogActions>
        <Button autoFocus disabled={busy} onClick={onCancel}>取消</Button>
        <Button color="error" variant="contained" disabled={busy || disabled} data-testid="expense-delete-confirm"
          onClick={() => void confirm()}>{busy ? '删除中…' : error ? '重试删除' : '确认删除'}</Button>
      </DialogActions>
    </BackDialog>
  );
}
