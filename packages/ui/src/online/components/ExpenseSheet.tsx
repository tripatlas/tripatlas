import { useEffect, useLayoutEffect, useId, useRef, useState, type ReactNode, type Ref } from 'react';
import IconButton from '@mui/material/IconButton';
import DialogContent from '@mui/material/DialogContent';
import { BackDrawer } from './BackOverlays.js';
import { getFloatingLayer } from './FloatingNotice.js';
import Icon from './Icon.js';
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
}

/** 记账与行程共用手机抽屉。表单的 body 是唯一滚动区，操作栏与其平级。 */
export function ExpenseSheet({
  open, title, busy, onBack, children, context, panelId, backRef, backLabel,
}: ExpenseSheetProps): JSX.Element {
  const heading = useId();
  const [sheet, setSheet] = useState<HTMLDivElement | null>(null);
  const dragStart = useRef<number | null>(null);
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
    onBack();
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
      <div className="ta-sheet-handle" aria-hidden="true"
        onPointerDown={(event) => {
          dragStart.current = event.clientY;
          event.currentTarget.setPointerCapture?.(event.pointerId);
        }}
        onPointerCancel={() => { dragStart.current = null; }}
        onPointerUp={(event) => {
          const start = dragStart.current;
          dragStart.current = null;
          if (start !== null && event.clientY - start >= 60) back();
        }}
      />
      <header className="ta-sheet-head ta-expense-sheet__header">
        <IconButton className="ta-sheet-head__close" ref={backRef} disabled={busy}
          aria-label={backLabel ?? '返回'} data-testid={panelId ? 'record-close' : 'expense-dialog-close'}
          onMouseDown={(event) => event.preventDefault()} onClick={back}>
          <Icon name="arrow-left" size={20} />
          {backLabel && <span className="ta-sr-only">{backLabel}</span>}
        </IconButton>
        <h2 className="ta-sr-only" id={heading}>{title}{context && `：${context}`}</h2>
      </header>
      <DialogContent className="ta-expense-dialog__content">{children}</DialogContent>
    </BackDrawer>
  );
}
