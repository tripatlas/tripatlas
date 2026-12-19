import { useCallback, useEffect, useId, useRef, useState } from 'react';

export interface ConfirmOptions {
  message: string;
  title?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** 危险操作：确认按钮使用危险样式，默认焦点放在取消按钮。 */
  danger?: boolean;
}

/** 壳内统一确认对话框（替代 window.confirm，支持可及性属性、Esc 取消与焦点回落）。 */
export function ConfirmDialog({
  options,
  onConfirm,
  onCancel,
}: {
  options: ConfirmOptions;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const titleId = useId();
  const messageId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (options.danger) cancelRef.current?.focus();
    else confirmRef.current?.focus();
  }, [options.danger]);

  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }
    };
    document.addEventListener('keydown', handleKey, true);
    return () => document.removeEventListener('keydown', handleKey, true);
  }, [onCancel]);

  return (
    <div className="ta-modal-backdrop" onClick={onCancel}>
      <div
        className="ta-modal"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={messageId}
        data-testid="local-confirm-dialog"
        onClick={(event) => event.stopPropagation()}
      >
        <h3 id={titleId} className="ta-modal-title">{options.title ?? '确认操作'}</h3>
        <p id={messageId} className="ta-modal-message">{options.message}</p>
        <div className="ta-modal-actions">
          <button type="button" ref={cancelRef} onClick={onCancel}>
            {options.cancelLabel ?? '取消'}
          </button>
          <button
            type="button"
            ref={confirmRef}
            className={options.danger ? 'ta-danger' : 'ta-primary'}
            data-testid="local-confirm-accept"
            onClick={onConfirm}
          >
            {options.confirmLabel ?? '确定'}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * 组件内确认对话框 hook：`const { confirm, dialog } = useConfirm()`，
 * 调用 `await confirm({ message, danger: true })` 并在 JSX 中渲染 `{dialog}`。
 * 不依赖全局 Provider，独立渲染的组件也能使用。
 */
export function useConfirm() {
  const [pending, setPending] = useState<ConfirmOptions | null>(null);
  const resolverRef = useRef<((value: boolean) => void) | null>(null);

  const confirm = useCallback((options: ConfirmOptions): Promise<boolean> => {
    return new Promise<boolean>((resolve) => {
      resolverRef.current?.(false);
      resolverRef.current = resolve;
      setPending(options);
    });
  }, []);

  const settle = useCallback((result: boolean) => {
    const resolve = resolverRef.current;
    resolverRef.current = null;
    setPending(null);
    resolve?.(result);
  }, []);

  useEffect(() => {
    return () => {
      resolverRef.current?.(false);
      resolverRef.current = null;
    };
  }, []);

  const dialog = pending ? (
    <ConfirmDialog
      options={pending}
      onConfirm={() => settle(true)}
      onCancel={() => settle(false)}
    />
  ) : null;

  return { confirm, dialog };
}
