/**
 * 窄屏视口判定（≤768px，与全局 CSS 断点一致）。
 *
 * 行程卡片上的坐标图标只在桌面端显示；手机端的坐标编辑放在「地图」按钮
 * 打开的全屏地图抽屉里。无 `matchMedia` 的环境（测试默认）按桌面处理。
 */
import { useEffect, useState } from 'react';

/** 当前是否窄屏视口。 */
export function isNarrowViewportNow(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(max-width: 768px)').matches
  );
}

/** 订阅窄屏视口变化。 */
export function useIsNarrowViewport(): boolean {
  const [narrow, setNarrow] = useState(isNarrowViewportNow);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const query = window.matchMedia('(max-width: 768px)');
    const onChange = (): void => setNarrow(query.matches);
    onChange();
    if (typeof query.addEventListener === 'function') {
      query.addEventListener('change', onChange);
      return () => query.removeEventListener('change', onChange);
    }
    if (typeof query.addListener === 'function') {
      query.addListener(onChange);
      return () => query.removeListener(onChange);
    }
    return undefined;
  }, []);

  return narrow;
}

export default useIsNarrowViewport;
