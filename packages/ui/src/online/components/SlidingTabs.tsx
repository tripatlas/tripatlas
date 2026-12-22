import {
  forwardRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type HTMLAttributes,
  type MutableRefObject,
  type ReactNode,
} from 'react';

export type SlidingTabListProps = Omit<HTMLAttributes<HTMLDivElement>, 'children'> & {
  activeKey: string;
  variant?: 'glider' | 'underline';
  radius?: number | string;
  activeSelector?: string;
  children?: ReactNode;
};

const DEFAULT_ACTIVE_SELECTOR =
  '[role="tab"][aria-selected="true"], [role="tab"][aria-pressed="true"], [aria-selected="true"], [aria-pressed="true"]';
const SLIDE_MS = 320;
const UNDERLINE_WIDTH = 28;

/**
 * 带滑动指示器的 tablist 容器。
 * 指示器是绝对定位节点，不参与布局；位置由当前选中按钮的矩形实时测量，
 * 无布局数据（如 jsdom）时保持透明且不报错。
 */
export const SlidingTabList = forwardRef<HTMLDivElement, SlidingTabListProps>(function SlidingTabList(
  {
    activeKey,
    variant = 'glider',
    radius = 999,
    activeSelector = DEFAULT_ACTIVE_SELECTOR,
    className,
    style,
    children,
    ...rest
  },
  forwardedRef,
) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const previousKeyRef = useRef<string | null>(null);
  const timerRef = useRef<number | null>(null);
  const [sliding, setSliding] = useState(false);
  const [ready, setReady] = useState(false);

  const setRefs = useCallback(
    (node: HTMLDivElement | null) => {
      containerRef.current = node;
      if (typeof forwardedRef === 'function') forwardedRef(node);
      else if (forwardedRef) (forwardedRef as MutableRefObject<HTMLDivElement | null>).current = node;
    },
    [forwardedRef],
  );

  const measure = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const active = container.querySelector<HTMLElement>(activeSelector);
    const containerRect = container.getBoundingClientRect();
    const activeRect = active?.getBoundingClientRect();
    if (!active || !activeRect) {
      container.style.setProperty('--ta-tab-ind-w', '0px');
      container.style.setProperty('--ta-tab-ind-h', '0px');
      return;
    }
    if (variant === 'underline') {
      const width = UNDERLINE_WIDTH;
      const height = 3;
      const x = activeRect.left + activeRect.width / 2 - containerRect.left - width / 2 + container.scrollLeft;
      const y = activeRect.bottom - containerRect.top - 2 + container.scrollTop;
      container.style.setProperty('--ta-tab-ind-x', `${x}px`);
      container.style.setProperty('--ta-tab-ind-y', `${y}px`);
      container.style.setProperty('--ta-tab-ind-w', `${width}px`);
      container.style.setProperty('--ta-tab-ind-h', `${height}px`);
      return;
    }
    const x = activeRect.left - containerRect.left + container.scrollLeft;
    const y = activeRect.top - containerRect.top + container.scrollTop;
    container.style.setProperty('--ta-tab-ind-x', `${x}px`);
    container.style.setProperty('--ta-tab-ind-y', `${y}px`);
    container.style.setProperty('--ta-tab-ind-w', `${activeRect.width}px`);
    container.style.setProperty('--ta-tab-ind-h', `${activeRect.height}px`);
  }, [activeSelector, variant]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return undefined;
    measure();
    setReady(true);

    const previousKey = previousKeyRef.current;
    previousKeyRef.current = activeKey;
    if (previousKey !== null && previousKey !== activeKey) {
      setSliding(true);
      if (timerRef.current !== null && typeof window !== 'undefined') window.clearTimeout(timerRef.current);
      if (typeof window !== 'undefined') {
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          setSliding(false);
        }, SLIDE_MS);
      }
    }

    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => measure());
      observer.observe(container);
      const active = container.querySelector<HTMLElement>(activeSelector);
      if (active) observer.observe(active);
    }
    const onResize = (): void => measure();
    if (typeof window !== 'undefined') window.addEventListener('resize', onResize);

    return () => {
      observer?.disconnect();
      if (typeof window !== 'undefined') window.removeEventListener('resize', onResize);
    };
  }, [activeKey, activeSelector, measure, variant]);

  useEffect(
    () => () => {
      if (timerRef.current !== null && typeof window !== 'undefined') window.clearTimeout(timerRef.current);
    },
    [],
  );

  return (
    <div
      {...rest}
      ref={setRefs}
      className={`ta-sliding-tabs ta-sliding-tabs--${variant}${className ? ` ${className}` : ''}`}
      data-ready={ready ? 'true' : 'false'}
      data-sliding={sliding ? 'true' : undefined}
      style={
        {
          ...(style ?? {}),
          '--ta-tab-ind-radius': typeof radius === 'number' ? `${radius}px` : radius,
        } as CSSProperties
      }
    >
      {children}
      <span
        aria-hidden="true"
        className={`ta-sliding-tab-indicator ta-sliding-tab-indicator--${variant}`}
      />
    </div>
  );
});

export default SlidingTabList;
