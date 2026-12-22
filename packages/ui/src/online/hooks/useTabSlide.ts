import { useLayoutEffect, useRef, useState } from 'react';

type SlideState = {
  direction: 'forward' | 'backward';
  turn: number;
};

/**
 * 为 tab 切换后的内容面板生成方向性滑入 class。
 * 不重挂载面板，适合保留滚动位置、地图实例或同源渲染结果的场景。
 */
export function useTabSlide(activeKey: string, order: readonly string[]): string {
  const orderRef = useRef(order);
  orderRef.current = order;
  const previousKeyRef = useRef(activeKey);
  const turnRef = useRef(0);
  const [slide, setSlide] = useState<SlideState | null>(null);

  useLayoutEffect(() => {
    const previousKey = previousKeyRef.current;
    if (previousKey === activeKey) return;
    previousKeyRef.current = activeKey;
    const keys = orderRef.current;
    const from = keys.indexOf(previousKey);
    const to = keys.indexOf(activeKey);
    const direction = from !== -1 && to !== -1 && to < from ? 'backward' : 'forward';
    turnRef.current += 1;
    setSlide({ direction, turn: turnRef.current % 2 });
  }, [activeKey]);

  if (!slide) return 'ta-tab-panel';
  return `ta-tab-panel ta-tab-panel--in ta-tab-panel--${slide.direction} ta-tab-panel--turn-${slide.turn}`;
}

export default useTabSlide;
