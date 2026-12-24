/**
 * 页面级悬浮提示。
 * ---------------------------------------------------------------
 * - 非阻断状态/成功提示自动消失，不占文档流、不跨页常驻；
 * - 错误、冲突、带撤销等重要提示由调用方传 `autoHideMs={0}`，保留到手动关闭或处理；
 * - 容器固定在底部安全区上方，移动端避开底部导航；样式全部在 global.css 的
 *   `.ta-floating-notices` / `.ta-floating-notice` 中，使用共享 token。
 */
import { useEffect, useRef, type ReactNode } from 'react';

export type FloatingTone = 'info' | 'success' | 'warn' | 'danger';

export interface FloatingNoticesProps {
  children: ReactNode;
  testId?: string;
}

/** 悬浮提示容器（固定定位，多个提示纵向堆叠）。 */
export function FloatingNotices({ children, testId }: FloatingNoticesProps): JSX.Element {
  return (
    <div className="ta-floating-notices" data-testid={testId}>
      {children}
    </div>
  );
}

export interface FloatingNoticeProps {
  open: boolean;
  tone?: FloatingTone;
  /** 自动消失毫秒数；0 表示保留到手动关闭。 */
  autoHideMs?: number;
  onClose?: () => void;
  action?: ReactNode;
  closeLabel?: string;
  closeTestId?: string;
  testId?: string;
  children: ReactNode;
}

/** 单条悬浮提示。 */
export function FloatingNotice({
  open,
  tone = 'info',
  autoHideMs = 4000,
  onClose,
  action,
  closeLabel = '关闭提示',
  closeTestId,
  testId,
  children,
}: FloatingNoticeProps): JSX.Element | null {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!open || autoHideMs <= 0 || !onClose) return undefined;
    const timer = setTimeout(() => closeRef.current?.(), autoHideMs);
    return () => clearTimeout(timer);
  }, [open, autoHideMs]);

  if (!open) return null;
  return (
    <div
      className="ta-floating-notice"
      data-tone={tone}
      role={tone === 'danger' ? 'alert' : 'status'}
      data-testid={testId}
    >
      <div className="ta-floating-notice__body">{children}</div>
      {action ? <div className="ta-floating-notice__action">{action}</div> : null}
      {onClose ? (
        <button
          type="button"
          className="ta-floating-notice__close"
          aria-label={closeLabel}
          onClick={onClose}
          data-testid={closeTestId}
        >
          ×
        </button>
      ) : null}
    </div>
  );
}

export default FloatingNotice;
