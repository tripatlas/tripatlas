/** 独立 HTML 和 React 共用：箭头在滚动区外占位，不覆盖首尾选项。 */
export const chipRailDesktop = '(min-width: 769px) and (hover: hover) and (pointer: fine)';
export const chipRailCss = `
.ta-chip-rail{display:flex;align-items:center;flex:1;min-width:0}
.ta-chip-rail>div{flex:1;min-width:0}
.ta-chip-rail>button.ta-chip-arrow{display:none}
@media ${chipRailDesktop}{
  .ta-chip-rail>div{user-select:none}
  .ta-chip-rail>div[data-dragging],.ta-chip-rail>div[data-dragging] button{cursor:grabbing}
  .ta-chip-rail>button.ta-chip-arrow{display:grid;place-items:center;flex:none;box-sizing:border-box;width:30px;height:32px;min-height:0;border:1px solid var(--line);padding:0;border-radius:10px;color:var(--accent);background:var(--card);cursor:pointer}
  .ta-chip-rail>.ta-chip-arrow:first-child{margin-right:4px}
  .ta-chip-rail>.ta-chip-arrow:last-child{margin-left:4px}
  .ta-chip-rail>button.ta-chip-arrow::before{content:'';width:7px;height:7px;border-top:2px solid currentColor;border-right:2px solid currentColor;transform:translateX(-2px) rotate(45deg)}
  .ta-chip-rail>button.ta-chip-arrow:first-child::before{transform:translateX(2px) rotate(-135deg)}
  .ta-chip-rail>button.ta-chip-arrow:enabled:hover{background:var(--soft);border-color:var(--accent)}
  .ta-chip-rail>button.ta-chip-arrow:focus-visible{outline:2px solid var(--accent);outline-offset:-3px}
  .ta-chip-rail>button.ta-chip-arrow:disabled{opacity:.4;cursor:default}
}`;

/** 只滚动本栏，不用 scrollIntoView 带动正文。 */
export function revealChip(bar: HTMLElement, chip: Element | null): void {
  if (!chip || !bar.clientWidth || bar.scrollWidth <= bar.clientWidth) return;
  const bounds = bar.getBoundingClientRect();
  const rect = chip.getBoundingClientRect();
  if (rect.left < bounds.left) bar.scrollLeft += Math.floor(rect.left - bounds.left);
  else if (rect.right > bounds.right) bar.scrollLeft += Math.ceil(rect.right - bounds.right);
}

/** bar 的直接子项为 aria-pressed 按钮；返回卸载函数。运行时按函数源码内联。 */
export function bindChipRail(bar: HTMLElement, media: string): () => void {
  const frame = bar.parentElement!;
  const view = bar.ownerDocument.defaultView!;
  const wide = view.matchMedia?.(media);
  const controller = new view.AbortController();
  const options = { signal: controller.signal };
  const limit = () => Math.max(0, bar.scrollWidth - bar.clientWidth);
  function arrow(direction: number) {
    const button = bar.ownerDocument.createElement('button');
    button.type = 'button';
    button.className = 'ta-chip-arrow';
    button.setAttribute('aria-label', direction < 0 ? '向左滚动' : '向右滚动');
    button.onclick = () => move(direction * Math.ceil(bar.clientWidth * 0.8));
    return button;
  }
  const back = arrow(-1);
  const forward = arrow(1);
  function edges() {
    back.disabled = bar.scrollLeft <= 0.5;
    forward.disabled = bar.scrollLeft >= limit() - 0.5;
  }
  function move(delta: number) {
    const before = bar.scrollLeft;
    bar.scrollLeft = Math.max(0, Math.min(limit(), before + delta));
    edges();
    return bar.scrollLeft !== before;
  }
  function layout() {
    // 与整栏宽度比较，避免箭头自己占用的宽度导致溢出状态无法解除。
    if (wide?.matches && bar.clientWidth && bar.scrollWidth > frame.clientWidth) {
      if (!back.parentNode) {
        bar.before(back);
        bar.after(forward);
      }
    } else {
      back.remove();
      forward.remove();
    }
    revealChip(bar, bar.querySelector('button:focus-visible') ?? bar.querySelector('[aria-pressed="true"]'));
    edges();
  }
  bar.addEventListener('scroll', edges, options);
  bar.addEventListener('focusin', event => revealChip(bar, event.target as Element), options);
  bar.addEventListener('keydown', event => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const target = (event.target as Element).closest('button');
    if (!target) return;
    let next: Element | null;
    if (event.key === 'ArrowLeft') next = target.previousElementSibling;
    else if (event.key === 'ArrowRight') next = target.nextElementSibling;
    else if (event.key === 'Home') next = bar.firstElementChild;
    else if (event.key === 'End') next = bar.lastElementChild;
    else return;
    event.preventDefault();
    if (next instanceof view.HTMLButtonElement && next !== target) {
      next.focus({ preventScroll: true });
      next.click();
    }
  }, options);
  frame.addEventListener('wheel', event => {
    if (!wide?.matches || event.ctrlKey || event.metaKey || !event.cancelable || event.defaultPrevented) return;
    const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? bar.clientWidth : 1;
    if (move(delta * unit)) event.preventDefault();
  }, { ...options, passive: false });

  let start: { id: number; x: number; left: number } | undefined;
  let dragged = false;
  bar.addEventListener('pointerdown', event => {
    dragged = false;
    if (event.pointerType !== 'mouse' || event.button !== 0 || !wide?.matches || !limit()) return;
    start = { id: event.pointerId, x: event.clientX, left: bar.scrollLeft };
  }, options);
  bar.addEventListener('pointermove', event => {
    if (!start || start.id !== event.pointerId || !(event.buttons & 1)) return;
    const dx = start.x - event.clientX;
    if (!dragged) {
      if (Math.abs(dx) < 5) return;
      dragged = true;
      bar.setPointerCapture?.(event.pointerId);
      bar.setAttribute('data-dragging', '');
    }
    move(start.left + dx - bar.scrollLeft);
  }, options);
  function end() {
    start = undefined;
    bar.removeAttribute('data-dragging');
  }
  bar.addEventListener('pointerup', end, options);
  bar.addEventListener('pointercancel', end, options);
  bar.addEventListener('lostpointercapture', end, options);
  bar.addEventListener('click', event => {
    if (!dragged || !event.detail) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    dragged = false;
  }, { ...options, capture: true });

  const resize = view.ResizeObserver && new view.ResizeObserver(layout);
  function observe() {
    resize?.disconnect();
    resize?.observe(frame);
    for (const item of bar.children) resize?.observe(item);
    layout();
  }
  const changes = new view.MutationObserver(observe);
  changes.observe(bar, { childList: true });
  wide?.addEventListener?.('change', layout, options);
  observe();
  return () => {
    controller.abort();
    changes.disconnect();
    resize?.disconnect();
    end();
    back.remove();
    forward.remove();
  };
}
