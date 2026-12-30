import { useEffect, useLayoutEffect, useId, useState, type ReactNode, type Ref } from 'react';
import { useSheetDrag } from '../hooks/useSheetDrag.js';
import DialogContent from '@mui/material/DialogContent';
import Button from '@mui/material/Button';
import DialogTitle from '@mui/material/DialogTitle';
import DialogActions from '@mui/material/DialogActions';
import { BackDialog, BackDrawer } from './BackOverlays.js';
import Icon from './Icon.js';
import { getFloatingLayer } from './FloatingNotice.js';
import { isTextEntry, isViewportShrunkByKeyboard } from '../lib/keyboard.js';
import './ExpenseSheet.css';

interface ExpenseSheetProps {
  open: boolean;
  title: string;
  busy: boolean;
  onBack: () => void;
  children: ReactNode;
  context?: string;
  panelId?: string;
  backRef?: Ref<HTMLButtonElement>;
  backLabel?: string;
  backDisabled?: boolean;
  detail?: boolean;
  nested?: boolean;
  dirty?: boolean;
}

/** 记账与行程共用手机抽屉。表单的 body 是唯一滚动区，操作栏与其平级。 */
export function ExpenseSheet({
  open, title, busy, onBack, children, context, panelId, backRef, backLabel, backDisabled = false, detail = false, nested = false, dirty = false,
}: ExpenseSheetProps): JSX.Element {
  const heading = useId();
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const needsConfirmation = dirty && !nested;
  const resume = (): void => setConfirmDiscard(false);
  useEffect(() => {
    if (!open || !needsConfirmation || busy) setConfirmDiscard(false);
  }, [open, needsConfirmation, busy]);
  const [sheet, setSheet] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (!sheet || !open) return;
    sheet.removeAttribute('data-drag-closed');
    const layer = getFloatingLayer();
    if (!layer) return;
    const previous = layer.parentElement;
    // 保留同一提示节点及其时限，放在滚动区与固定操作栏之间。
    const actions = sheet.querySelector('.ta-expense-form__actions, .ta-bill-detail__actions');
    const host = actions?.parentElement ?? sheet;
    host.insertBefore(layer, actions);
    const keepFocus = (event: MouseEvent): void => {
      if (event.target instanceof Element && event.target.closest('button')) event.preventDefault();
    };
    layer.addEventListener('mousedown', keepFocus);
    layer.removeAttribute('aria-hidden');
    return () => {
      layer.removeEventListener('mousedown', keepFocus);
      if (layer.parentElement === host) (previous?.isConnected ? previous : document.body).appendChild(layer);
    };
  }, [sheet, open]);

  useEffect(() => {
    const viewport = window.visualViewport;
    if (!open || !viewport) return;
    const resize = (): void => {
      const element = sheet;
      if (!element) return;
      const keyboard = isViewportShrunkByKeyboard() && viewport.scale === 1;
      element.style.bottom = keyboard ? `${Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop)}px` : '';
      element.style.maxHeight = keyboard ? `${viewport.height - 8}px` : '';
      const active = document.activeElement;
      if (keyboard && active instanceof HTMLElement && element.contains(active) && isTextEntry(active)) {
        active.scrollIntoView?.({ block: 'nearest' });
      }
    };
    resize();
    viewport.addEventListener('resize', resize);
    viewport.addEventListener('scroll', resize);
    return () => {
      viewport.removeEventListener('resize', resize);
      viewport.removeEventListener('scroll', resize);
    };
  }, [open, sheet]);

  function back(): void {
    if (busy) return;
    const active = document.activeElement;
    if (isViewportShrunkByKeyboard() && active instanceof HTMLElement && sheet?.contains(active) && isTextEntry(active)) {
      active.blur();
      return;
    }
    if (backDisabled) return;
    if (needsConfirmation) setConfirmDiscard(true);
    else onBack();
  }

  // 需要确认时下拉先回弹，不能让拖动动画提前隐藏整个抽屉。
  const suppressClick = useSheetDrag(sheet, open && !busy && !backDisabled && !confirmDiscard, back, nested || dirty);
  return (
    <BackDrawer anchor="bottom" open={open} onClose={back}
      ModalProps={{
        BackdropProps: {
          ...(panelId && { 'data-testid': 'record-backdrop' }),
          onMouseDown: (event) => event.preventDefault(),
        },
      }}
      PaperProps={{
        ref: setSheet,
        className: detail ? 'ta-expense-drawer ta-bill-detail' : 'ta-expense-drawer',
        role: 'dialog',
        'aria-modal': true,
        'aria-labelledby': heading,
        ...(panelId && { 'data-testid': panelId, 'data-ti-edit': 'rec', 'data-ta-overlay': 'panel' }),
      }}
    >
      <button type="button" className="ta-expense-sheet__handle" ref={backRef}
        disabled={busy || backDisabled} aria-label={backLabel ?? '返回'}
        data-testid={panelId ? 'record-close' : 'expense-dialog-close'}
        onMouseDown={(event) => event.preventDefault()}
        onClick={(event) => {
          if (event.detail === 0 || !suppressClick.current) back();
          suppressClick.current = false;
        }}
      >
        <Icon name="arrow-left" size={20} />
      </button>
      <h2 className="ta-sr-only" id={heading}>{title}{context && `：${context}`}</h2>
      <DialogContent className="ta-expense-dialog__content">{children}</DialogContent>
      {open && confirmDiscard && needsConfirmation && !busy && (
        <BackDialog open onClose={resume} maxWidth="xs" aria-labelledby={`${heading}-discard`}
          PaperProps={{ role: 'alertdialog' }}>
          <DialogTitle id={`${heading}-discard`}>放弃未保存的修改？</DialogTitle>
          <DialogActions>
            <Button autoFocus variant="contained" onClick={resume}>继续编辑</Button>
            <Button color="error" onClick={() => { resume(); onBack(); }}>放弃修改</Button>
          </DialogActions>
        </BackDialog>
      )}
    </BackDrawer>
  );
}
