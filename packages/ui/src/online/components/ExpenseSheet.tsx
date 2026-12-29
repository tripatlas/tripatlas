import { useEffect, useLayoutEffect, useId, useRef, useState, type ReactNode, type Ref } from 'react';
import DialogContent from '@mui/material/DialogContent';
import { BackDrawer } from './BackOverlays.js';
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
}

/** 记账与行程共用手机抽屉。表单的 body 是唯一滚动区，操作栏与其平级。 */
export function ExpenseSheet({
  open, title, busy, onBack, children, context, panelId, backRef, backLabel, backDisabled = false,
}: ExpenseSheetProps): JSX.Element {
  const heading = useId();
  const [sheet, setSheet] = useState<HTMLDivElement | null>(null);
  const dragStart = useRef<number | null>(null);
  const suppressClick = useRef(false);
  useLayoutEffect(() => {
    if (!sheet) return;
    const layer = getFloatingLayer();
    if (!layer) return;
    sheet.appendChild(layer);
    layer.removeAttribute('aria-hidden');
    return () => { document.body.appendChild(layer); };
  }, [sheet]);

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
    if (!backDisabled) onBack();
  }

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
        className: 'ta-expense-drawer',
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
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0) return;
          suppressClick.current = false;
          dragStart.current = event.clientY;
          event.currentTarget.setPointerCapture?.(event.pointerId);
        }}
        onPointerCancel={() => { dragStart.current = null; }}
        onPointerUp={(event) => {
          if (!event.isPrimary) return;
          const start = dragStart.current;
          dragStart.current = null;
          if (start === null) return;
          const distance = event.clientY - start;
          suppressClick.current = Math.abs(distance) > 10;
          if (distance >= 60) back();
        }}
        onClick={(event) => {
          if (event.detail === 0 || !suppressClick.current) back();
          suppressClick.current = false;
        }}
      />
      <h2 className="ta-sr-only" id={heading}>{title}{context && `：${context}`}</h2>
      <DialogContent className="ta-expense-dialog__content">{children}</DialogContent>
    </BackDrawer>
  );
}
