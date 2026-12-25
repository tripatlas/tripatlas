/**
 * 计划壳（工作区/专注子页）的文档级作用域与高度变量。
 * ---------------------------------------------------------------
 * - 挂载时写入 `document.body.dataset.planShell`，卸载时恢复；
 * - `--ta-plan-bottom-nav-h` 默认 0px，工作区底栏由 ResizeObserver 实测写入，
 *   专注壳固定为 0px，Portal 浮层统一按该变量避让，避免重复叠加安全区。
 */
import { useEffect, useRef, type ReactNode, type RefObject } from 'react';

export type PlanShellKind = 'workspace' | 'focus';

/** 设置 body 上的计划壳作用域并清理。 */
export function usePlanShellDocument(kind: PlanShellKind): void {
  useEffect(() => {
    const previous = document.body.dataset.planShell;
    document.body.dataset.planShell = kind;
    const body = document.body;
    const previousVar = body.style.getPropertyValue('--ta-plan-bottom-nav-h');
    if (kind === 'focus') body.style.setProperty('--ta-plan-bottom-nav-h', '0px');
    else body.style.removeProperty('--ta-plan-bottom-nav-h');
    return () => {
      if (previous === undefined) delete document.body.dataset.planShell;
      else document.body.dataset.planShell = previous;
      if (previousVar) body.style.setProperty('--ta-plan-bottom-nav-h', previousVar);
      else body.style.removeProperty('--ta-plan-bottom-nav-h');
    };
  }, [kind]);
}

/** 专注子页壳：无顶栏/底栏；flush 用于草稿工作台与存档预览，scroll 用于资料与冲突页。 */
export function FocusShell({
  variant,
  children,
}: {
  variant: 'flush' | 'scroll';
  children: ReactNode;
}): JSX.Element {
  usePlanShellDocument('focus');
  return (
    <div className="ta-shell ta-focus-shell">
      <main className={variant === 'flush' ? 'ta-content ta-content--flush' : 'ta-content'}>
        {children}
      </main>
    </div>
  );
}

/** 工作区底栏高度实测写入 `--ta-plan-bottom-nav-h`（含大字体长高）。 */
export function usePlanBottomNavHeight(
  ref: RefObject<Element | null>,
  active: boolean,
): void {
  const observerRef = useRef<ResizeObserver | null>(null);
  useEffect(() => {
    const body = document.body;
    const write = (height: number): void => {
      body.style.setProperty('--ta-plan-bottom-nav-h', `${Math.max(0, Math.round(height))}px`);
    };
    const element = ref.current;
    if (!active || !element) {
      if (!active) write(0);
      return undefined;
    }
    const measure = (): void => {
      const rect = element.getBoundingClientRect();
      write(rect.height || (element as HTMLElement).offsetHeight || 60);
    };
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      observerRef.current = new ResizeObserver(() => measure());
      observerRef.current.observe(element);
    }
    return () => {
      observerRef.current?.disconnect();
      observerRef.current = null;
      if (active) body.style.removeProperty('--ta-plan-bottom-nav-h');
      else write(0);
    };
  }, [ref, active]);
}
