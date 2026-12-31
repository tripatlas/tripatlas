import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { bindChipRail, chipRailCss, chipRailDesktop, revealChip } from '@tripatlas/core/renderer';

/** 地图和草稿的日期按钮使用 aria-pressed 标记选中项。 */
export function DayFilterChips({ children }: { children: ReactNode }): JSX.Element {
  return <ChipRail className="ta-day-filter__chips">{children}</ChipRail>;
}

export function ChipRail({ children, className }: { children: ReactNode; className: string }): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => bindChipRail(ref.current!, chipRailDesktop), []);
  const selected = useRef<Element | null>(null);
  useLayoutEffect(() => {
    const bar = ref.current!;
    const next = bar.querySelector('[aria-pressed="true"]');
    if (next !== selected.current) revealChip(bar, next);
    selected.current = next;
  }, [children]);
  return <>
    <style>{chipRailCss}</style>
    <div className="ta-chip-rail"><div className={className} ref={ref}>{children}</div></div>
  </>;
}
