/**
 * 页面级悬浮提示。
 * 自动提示只显示最新一条，悬停或聚焦时暂停，不随路由迁移；常驻提示可与它并存。
 * 自动提示在倒数 120ms 退出，结束时通知调用方；手动关闭仍同步通知。
 */
import { Children, isValidElement, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useOptionalLocation } from '../hooks/useOptionalLocation.js';
import { getCurrentRouteEntry, subscribePlanUiStore } from '../lib/planUiStore.js';
import { Icon, type IconName } from './Icon.js';

export type FloatingTone = 'info' | 'success' | 'warn' | 'danger';

const LAYER_ID = 'ta-floating-layer';
const EXIT_MS = 120;

// 替换只针对自动提示，不保留候选队列；同一页面的多个分组也遵循此规则。
let latestAutomatic: (() => void) | undefined;

function pathnameOutsideRouter(): string | undefined {
  return getCurrentRouteEntry()?.path.split(/[?#]/, 1)[0];
}

function noticeText(content: ReactNode): string {
  return Children.toArray(content).map((node) => {
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    return isValidElement<{ children?: ReactNode }>(node) ? noticeText(node.props.children) : '';
  }).join('');
}

const TONE_ICONS: Record<FloatingTone, IconName> = {
  info: 'info',
  success: 'check',
  warn: 'alert',
  danger: 'alert',
};

/** 取得（或创建）全站唯一的悬浮提示层；非浏览器环境返回 null。 */
export function getFloatingLayer(): HTMLElement | null {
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
  /** 默认普通 success 1800ms，info 或含普通动作的 success 3000ms；warn/danger 或显式 0 常驻。 */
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
  const pathname = useOptionalLocation()?.pathname;
  const outsideRouter = pathname === undefined;
  const closeRef = useRef(onClose);
  const hasAction = Boolean(action);
  const duration = tone === 'warn' || tone === 'danger'
    ? 0
    : autoHideMs ?? (tone === 'success' && !hasAction ? 1800 : 3000);

  // children 可以是每次 render 都重建的 React 节点，不能拿引用重置计时。
  // 同一组件若发布同文案的新事件，调用方仍可用 key 区分（如记账/同步）。
  const message = noticeText(children);
  const lifetime = useMemo(() => ({ remaining: duration, consumed: false }), [
    open, tone, duration, hasAction, message,
  ]);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [phase, setPhase] = useState<'open' | 'exiting' | 'closed'>('open');
  const stopTimer = useRef<(() => void) | undefined>(undefined);
  const consume = useRef<(() => void) | undefined>(undefined);
  const priorRoute = useRef({ pathname, open, hideAfterMs: duration, lifetime, onClose });

  useLayoutEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);

  useLayoutEffect(() => {
    const before = priorRoute.current;
    priorRoute.current = { pathname, open, hideAfterMs: duration, lifetime, onClose };
    if (before.pathname === undefined || pathname === before.pathname ||
        !before.open || !(before.hideAfterMs > 0) || before.lifetime.consumed) return;
    if (before.lifetime === lifetime) consume.current?.();
    // 保活分区在同一帧把 open 设为 false 时，仍消费离开的自动提示。
    else if (!open) before.onClose?.();
  }, [pathname, open, duration, lifetime, onClose]);

  useLayoutEffect(() => {
    setPhase(lifetime.consumed ? 'closed' : 'open');
    if (!open) {
      setHovered(false);
      setFocused(false);
      return;
    }
    if (!(duration > 0) || lifetime.consumed) return;

    const dismiss = (): void => {
      // 已替换、导航或手动关闭的实例不会留下计时器或再次消费。
      if (consume.current !== dismiss) return;
      consume.current = undefined;
      lifetime.consumed = true;
      stopTimer.current?.();
      setHovered(false);
      setFocused(false);
      setPhase('closed');
      closeRef.current?.();
    };
    consume.current = dismiss;
    const replace = latestAutomatic;
    latestAutomatic = dismiss;
    replace?.();

    // 根部全局提示在 Router 外，复用现有会话路由栈的当前条目。
    let previous = outsideRouter ? pathnameOutsideRouter() : undefined;
    const unsubscribe = outsideRouter ? subscribePlanUiStore(() => {
      const outside = pathnameOutsideRouter();
      const before = previous;
      previous = outside;
      if (before !== undefined && outside !== before) dismiss();
    }) : undefined;

    return () => {
      if (consume.current === dismiss) consume.current = undefined;
      if (latestAutomatic === dismiss) latestAutomatic = undefined;
      unsubscribe?.();
    };
  }, [open, duration, lifetime, outsideRouter]);

  const paused = hovered || focused;
  const closed = phase === 'closed';
  useLayoutEffect(() => {
    const dismiss = consume.current;
    if (!open || !dismiss || closed || paused) return;

    const reduceMotion = typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const started = Date.now();
    const exitTimer = reduceMotion ? undefined : setTimeout(
      () => setPhase('exiting'), Math.max(0, lifetime.remaining - EXIT_MS),
    );
    const closeTimer = setTimeout(dismiss, lifetime.remaining);
    const stop = (): void => {
      clearTimeout(exitTimer);
      clearTimeout(closeTimer);
    };
    stopTimer.current = stop;
    return () => {
      stop();
      lifetime.remaining = Math.max(0, lifetime.remaining - (Date.now() - started));
      if (stopTimer.current === stop) stopTimer.current = undefined;
    };
  }, [open, lifetime, closed, paused]);

  if (!open || closed) return null;
  return (
    <div
      className="ta-floating-notice"
      data-tone={tone}
      data-exiting={phase === 'exiting' && !paused ? 'true' : undefined}
      role={tone === 'danger' ? 'alert' : 'status'}
      data-testid={testId}
      onMouseEnter={() => {
        setHovered(true);
        setPhase('open');
      }}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => {
        setFocused(true);
        setPhase('open');
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
    >
      <span className="ta-floating-notice__icon" aria-hidden="true">
        <Icon name={TONE_ICONS[tone]} size={14} />
      </span>
      <div className="ta-floating-notice__body">{children}</div>
      {hasAction ? <div className="ta-floating-notice__action">{action}</div> : null}
      {onClose ? (
        <button
          type="button"
          className="ta-floating-notice__close"
          aria-label={closeLabel}
          onClick={() => {
            if (duration > 0) consume.current?.();
            else closeRef.current?.();
          }}
          data-testid={closeTestId}
        >
          <Icon name="close" size={14} />
        </button>
      ) : null}
    </div>
  );
}

export default FloatingNotice;
