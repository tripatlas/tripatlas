import { useLayoutEffect, useRef } from 'react';
import { isViewportShrunkByKeyboard } from '../lib/keyboard.js';

/** 只在滚动区顶部向下拉时接管触摸。用独立 translate，避免覆盖 Drawer 的入场 transform。 */
export function useSheetDrag(element: HTMLElement | null, enabled: boolean, back: () => void, nested: boolean) {
  const latest = useRef(back);
  const suppressClick = useRef(false);
  useLayoutEffect(() => { latest.current = back; });
  useLayoutEffect(() => {
    if (!element || !enabled) return;
    const sheet = element;
    const handle = sheet.querySelector<HTMLButtonElement>('.ta-expense-sheet__handle');
    if (!handle) return;
    const shade = sheet.parentElement?.querySelector<HTMLElement>('.MuiBackdrop-root');
    let start: { x: number; y: number; time: number } | undefined;
    let sample = { y: 0, time: 0 };
    let offset = 0;
    let speed = 0;
    let closing = false;
    let animation: Animation | undefined;
    let fade: Animation | undefined;
    function begin(point: { clientX: number; clientY: number }, time: number) {
      if (closing) return;
      animation?.cancel();
      fade?.cancel();
      suppressClick.current = false;
      start = { x: point.clientX, y: point.clientY, time };
      sample = start;
      speed = 0;
    }
    function move(point: { clientX: number; clientY: number }, time: number) {
      if (!start) return;
      const dy = point.clientY - start.y;
      if (!offset && Math.abs(dy) < 5) return;
      if (!offset && (dy < 0 || Math.abs(point.clientX - start.x) > dy)) {
        suppressClick.current = true;
        start = undefined;
        return;
      }
      suppressClick.current = true;
      const elapsed = time - sample.time;
      if (elapsed >= 12 || (!offset && dy > 0)) {
        speed = (point.clientY - sample.y) / Math.max(12, elapsed);
        sample = { y: point.clientY, time };
      }
      const height = sheet.offsetHeight || 480;
      offset = Math.min(height, Math.max(0, dy));
      sheet.style.translate = `0 ${offset}px`;
      if (shade) {
        shade.style.transition = 'none';
        shade.style.opacity = String(1 - offset / height);
      }
    }
    function finish(cancel = false) {
      if (!start) return;
      start = undefined;
      const height = sheet.offsetHeight || 480;
      const dismiss = !cancel && (offset >= Math.min(140, height * 0.28) || (offset >= 24 && speed > 0.55));
      const y = offset;
      offset = 0;
      sheet.style.removeProperty('translate');
      if (shade) {
        shade.style.opacity = '1';
        shade.style.removeProperty('transition');
      }
      if (!y || !sheet.animate || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
        if (dismiss) latest.current();
        return;
      }
      closing = dismiss && !nested && !isViewportShrunkByKeyboard();
      const timing: KeyframeAnimationOptions = { duration: closing ? 165 : 210, easing: 'cubic-bezier(.2,.8,.2,1)' };
      animation = sheet.animate([{ translate: `0 ${y}px` }, { translate: `0 ${closing ? height : 0}px` }], timing);
      fade = shade?.animate([{ opacity: 1 - y / height }, { opacity: closing ? 0 : 1 }], timing);
      if (closing) animation.onfinish = () => {
        sheet.setAttribute('data-drag-closed', '');
        if (shade) shade.style.opacity = '0';
        latest.current();
      };
      else if (dismiss) latest.current();
    }
    const down = (e: PointerEvent) => {
      if (!e.isPrimary || e.button !== 0) return;
      begin(e, e.timeStamp);
      handle.setPointerCapture?.(e.pointerId);
    };
    const drag = (e: PointerEvent) => { if (e.isPrimary) move(e, e.timeStamp); };
    const up = (e: PointerEvent) => {
      if (!e.isPrimary) return;
      move(e, e.timeStamp);
      finish();
    };
    const cancel = () => finish(true);
    const touchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) return cancel();
      if (!(e.target instanceof Element) || e.target.closest('button, input, textarea, select, a, [role="button"], [role="combobox"], [contenteditable]')) return;
      const body = e.target.closest('.ta-expense-form__body, .ta-bill-detail__body');
      if (body && body.scrollTop <= 0) begin(e.touches[0]!, e.timeStamp);
    };
    const touchMove = (e: TouchEvent) => {
      if (!start || handle.contains(e.target as Node)) return;
      if (!e.cancelable || e.touches.length !== 1) return cancel();
      move(e.touches[0]!, e.timeStamp);
      if (offset) e.preventDefault();
    };
    const touchEnd = (e: TouchEvent) => {
      if (!start || handle.contains(e.target as Node)) return;
      move(e.changedTouches[0]!, e.timeStamp);
      finish();
    };
    handle.addEventListener('pointerdown', down);
    handle.addEventListener('pointermove', drag);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', cancel);
    sheet.addEventListener('touchstart', touchStart, { passive: true });
    sheet.addEventListener('touchmove', touchMove, { passive: false });
    sheet.addEventListener('touchend', touchEnd);
    sheet.addEventListener('touchcancel', cancel);
    return () => {
      animation?.cancel();
      fade?.cancel();
      sheet.style.removeProperty('translate');
      if (start && shade) {
        shade.style.opacity = '1';
        shade.style.removeProperty('transition');
      }
      handle.removeEventListener('pointerdown', down);
      handle.removeEventListener('pointermove', drag);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', cancel);
      sheet.removeEventListener('touchstart', touchStart);
      sheet.removeEventListener('touchmove', touchMove);
      sheet.removeEventListener('touchend', touchEnd);
      sheet.removeEventListener('touchcancel', cancel);
    };
  }, [element, enabled, nested]);
  return suppressClick;
}
