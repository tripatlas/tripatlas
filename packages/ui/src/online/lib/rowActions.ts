/**
 * 行程卡片右上角操作槽（定位图标与编辑图标共用的唯一容器）。
 * ---------------------------------------------------------------
 * 坐标叠加层与行内编辑层都会在渲染器卡片上追加按钮。各自绝对定位会随
 * 「未定位 / 近似」标签、触屏 44px 点击区与记账按钮互相覆盖，因此统一收进
 * 卡片内的 `.ta-row-actions` flex 容器，卡片只按编辑状态预留右侧留白。
 */

/** 统一操作容器类名。 */
export const ROW_ACTIONS_CLASS = 'ta-row-actions';

/** 拥有操作容器的卡片类名（供 CSS 控制右侧留白）。 */
export const ROW_CARD_CLASS = 'ta-row-card';

/** 编辑模式下的卡片类名（编辑图标与定位图标同时常驻可见）。 */
export const ROW_EDITING_CLASS = 'ta-row-card--editing';

/** 直接在卡片子级里找操作容器（避免误取嵌套卡片）。 */
export function findRowActions(card: Element): HTMLElement | null {
  for (const child of Array.from(card.children)) {
    if (child instanceof HTMLElement && child.classList.contains(ROW_ACTIONS_CLASS)) return child;
  }
  return null;
}

/** 取得或创建卡片右上角操作容器；只加类名，不改动渲染器产出的正文。 */
export function ensureRowActions(card: HTMLElement): HTMLElement {
  let bar = findRowActions(card);
  if (!bar) {
    bar = document.createElement('div');
    bar.className = ROW_ACTIONS_CLASS;
    bar.setAttribute('data-ta-row-actions', '');
    card.appendChild(bar);
  }
  card.classList.add(ROW_CARD_CLASS);
  return bar;
}

/** 回收空容器与卡片类名（各叠加层 cleanup 时调用，互不误删对方仍在的按钮）。 */
export function trimRowActions(card: Element): void {
  const bar = findRowActions(card);
  if (bar && bar.childElementCount === 0) bar.remove();
  if (!findRowActions(card)) {
    card.classList.remove(ROW_CARD_CLASS);
    card.classList.remove(ROW_EDITING_CLASS);
  }
}
