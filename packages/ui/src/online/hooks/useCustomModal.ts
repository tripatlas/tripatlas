/**
 * 自定义模态弹层（非 MUI Portal）的返回层 + 背景 inert + 焦点圈定 + 关闭归还焦点。
 * ---------------------------------------------------------------
 * - 不给整个 `.ta-shell` 设置 inert，只沿弹层所在 DOM 分支向 body 逐级标记兄弟节点；
 *   Portal 到 body 的弹层不受影响；
 * - 返回层通过 useBackOverlay 注册到 BackHandlerPort，由宿主统一 LIFO 消费。
 */
import { useEffect, useRef, type RefObject } from 'react';
import { useBackOverlay } from '../components/BackOverlays.js';

const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  '[href]',
  'input:not([disabled])',
  'textarea:not([disabled])',
  'select:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

function markSiblingsInert(container: Element | null): () => void {
  if (!container || typeof document === 'undefined') return () => undefined;
  const changed: Array<{ element: Element; hadAttribute: boolean; previous: string | null }> = [];
  let current: Element | null = container;
  while (current !== null && current !== document.body) {
    const parent: HTMLElement | null = current.parentElement;
    if (parent === null) break;
    const children = Array.from(parent.children);
    for (const sibling of children) {
      if (sibling === current) continue;
      if ((sibling as HTMLElement).dataset?.taModalRoot === 'true') continue;
      const hadAttribute = sibling.hasAttribute('inert');
      const previous = sibling.getAttribute('inert');
      if (!hadAttribute) {
        sibling.setAttribute('inert', '');
        changed.push({ element: sibling, hadAttribute, previous });
      }
    }
    // 不把整个应用壳设置为 inert：到达 .ta-shell 后停止向上标记。
    if (parent.classList.contains('ta-shell') || parent === document.body) break;
    current = parent;
  }
  return () => {
    for (const item of changed) {
      if (item.hadAttribute && item.previous !== null) item.element.setAttribute('inert', item.previous);
      else item.element.removeAttribute('inert');
    }
  };
}

export interface UseCustomModalOptions {
  /** 是否同时做背景 inert 与焦点圈定（非模态的桌面内联面板可只注册返回层）。 */
  modal?: boolean;
  /** 是否注册到 BackHandlerPort；由宿主统一处理历史/返回的浮层可设为 false，只复用焦点约束。 */
  registerBack?: boolean;
  id?: string;
}

export function useCustomModal(
  open: boolean,
  containerRef: RefObject<HTMLElement | null>,
  onClose: (() => void) | undefined,
  options: UseCustomModalOptions = {},
): void {
  const { modal = true, registerBack = true, id } = options;
  useBackOverlay(open && registerBack, onClose, id);
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open || !modal || typeof document === 'undefined') return undefined;
    const container = containerRef.current;
    if (!container) return undefined;
    restoreFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const cleanupInert = markSiblingsInert(container);
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Tab') return;
      const focusables = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
        (el) => !el.hasAttribute('disabled') && el.getAttribute('aria-hidden') !== 'true',
      );
      if (focusables.length === 0) {
        event.preventDefault();
        container.focus?.({ preventScroll: true });
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !container.contains(active)) {
          event.preventDefault();
          last.focus({ preventScroll: true });
        }
      } else if (active === last || !container.contains(active)) {
        event.preventDefault();
        first.focus({ preventScroll: true });
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    const timer = setTimeout(() => {
      if (document.activeElement && container.contains(document.activeElement)) return;
      const target =
        container.querySelector<HTMLElement>(FOCUSABLE_SELECTOR) ?? container;
      target.focus?.({ preventScroll: true });
    }, 0);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('keydown', onKeyDown, true);
      cleanupInert();
      const restore = restoreFocusRef.current;
      if (restore && restore.isConnected) restore.focus?.({ preventScroll: true });
    };
  }, [open, modal, containerRef]);
}
