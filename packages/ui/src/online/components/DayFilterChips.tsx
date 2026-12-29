import { useLayoutEffect, useRef, type ReactNode } from 'react';

/** 地图和草稿只横移日期条，避免 scrollIntoView 带动正文。 */
export function DayFilterChips({ children }: { children: ReactNode }): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const bar = ref.current!;
    function reveal() {
      const chip = bar.querySelector('button:focus-visible') ?? bar.querySelector('[aria-pressed="true"]');
      if (!chip || !bar.clientWidth) return;
      const bounds = bar.getBoundingClientRect();
      const rect = chip.getBoundingClientRect();
      if (rect.left < bounds.left) bar.scrollLeft += Math.floor(rect.left - bounds.left);
      else if (rect.right > bounds.right) bar.scrollLeft += Math.ceil(rect.right - bounds.right);
    }
    reveal();
    bar.addEventListener('focusin', reveal);
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(reveal) : undefined;
    observer?.observe(bar);
    return () => {
      observer?.disconnect();
      bar.removeEventListener('focusin', reveal);
    };
  }, [children]);
  return <div className="ta-day-filter__chips" ref={ref}>{children}</div>;
}
