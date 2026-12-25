/**
 * 页面级悬浮提示。
 * ---------------------------------------------------------------
 * - 非阻断状态/成功提示自动消失（缺省 4000ms，悬停或聚焦时暂停计时），不占文档流、不跨页常驻；
 * - 警告、错误、冲突、带撤销等重要提示默认保留到手动关闭或处理（调用方可显式传 `autoHideMs` 覆盖）；
 * - 所有页面与全局同步提示通过 Portal 挂到同一个固定层（`.ta-floating-layer`），纵向堆叠，互不重叠；
 * - 样式全部在 global.css 的 `.ta-floating-layer` / `.ta-floating-notice` 中，使用共享 token。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Icon, type IconName } from './Icon.js';

export type FloatingTone = 'info' | 'success' | 'warn' | 'danger';

const LAYER_ID = 'ta-floating-layer';

const TONE_ICONS: Record<FloatingTone, IconName> = {
  info: 'info',
  success: 'check',
  warn: 'alert',
  danger: 'alert',
};

/** 取得（或创建）全站唯一的悬浮提示层；非浏览器环境返回 null。 */
function getFloatingLayer(): HTMLElement | null {
  if (typeof document === 'undefined' || !document.body) return null;
  let layer = document.getElementById(LAYER_ID);
  if (!layer) {
    layer = document.createElement('div');
    layer.id = LAYER_ID;
    layer.className = 'ta-floating-layer';
    document.body.appendChild(layer);
  }
  return layer;
}

export interface FloatingNoticesProps {
  children: ReactNode;
  testId?: string;
}

/** 悬浮提示分组容器（内容 Portal 到统一悬浮层，纵向堆叠不重叠）。 */
export function FloatingNotices({ children, testId }: FloatingNoticesProps): JSX.Element {
  const layer = getFloatingLayer();
  if (!layer) {
    return (
      <div className="ta-floating-notices" data-testid={testId}>
        {children}
      </div>
    );
  }
  return createPortal(
    <div className="ta-floating-notices" data-testid={testId}>
      {children}
    </div>,
    layer,
  );
}

export interface FloatingNoticeProps {
  open: boolean;
  tone?: FloatingTone;
  /** 自动消失毫秒数；不传时 info/success 4000ms、warn/danger 保留到手动关闭；0 表示保留到手动关闭。 */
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
  autoHideMs,
  onClose,
  action,
  closeLabel = '关闭提示',
  closeTestId,
  testId,
  children,
}: FloatingNoticeProps): JSX.Element | null {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const [paused, setPaused] = useState(false);

  const effectiveAutoHideMs = autoHideMs ?? (tone === 'info' || tone === 'success' ? 4000 : 0);

  useEffect(() => {
    if (!open) setPaused(false);
  }, [open]);

  useEffect(() => {
    if (!open || effectiveAutoHideMs <= 0 || !onClose || paused) return undefined;
    const timer = setTimeout(() => closeRef.current?.(), effectiveAutoHideMs);
    return () => clearTimeout(timer);
  }, [open, effectiveAutoHideMs, paused]);

  if (!open) return null;
  return (
    <div
      className="ta-floating-notice"
      data-tone={tone}
      role={tone === 'danger' ? 'alert' : 'status'}
      data-testid={testId}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      <span className="ta-floating-notice__icon" aria-hidden="true">
        <Icon name={TONE_ICONS[tone]} size={14} />
      </span>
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
          <Icon name="close" size={14} />
        </button>
      ) : null}
    </div>
  );
}

export default FloatingNotice;
