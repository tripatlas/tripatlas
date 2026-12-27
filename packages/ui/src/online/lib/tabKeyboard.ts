import type { KeyboardEvent as ReactKeyboardEvent } from 'react';

/**
 * 在水平 tablist 中处理方向键与 Home/End：循环切换并移动焦点。
 * 调用方需将每个 tab 的 id 设为 `${tabIdPrefix}-${key}`，并由 activeKey 控制选中状态。
 */
export function handleHorizontalTabKeys<T extends string>(
  event: ReactKeyboardEvent<HTMLElement>,
  keys: readonly T[],
  activeKey: T,
  onSelect: (key: T) => void,
  tabIdPrefix: string,
): void {
  if (keys.length === 0) return;
  const currentIndex = keys.indexOf(activeKey);
  let nextIndex: number | null = null;
  if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % keys.length;
  else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + keys.length) % keys.length;
  else if (event.key === 'Home') nextIndex = 0;
  else if (event.key === 'End') nextIndex = keys.length - 1;
  if (nextIndex === null) return;

  event.preventDefault();
  const nextKey = keys[nextIndex];
  if (!nextKey) return;
  if (nextKey !== activeKey) onSelect(nextKey);
  document.getElementById(`${tabIdPrefix}-${nextKey}`)?.focus();
}
