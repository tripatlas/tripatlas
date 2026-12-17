/**
 * 地图看板定位（共享几何算法）。
 * ---------------------------------------------------------------
 * 导出 HTML 的瓦片地图与平台 MapView 共用同一份摆位规则：
 * 默认放在落点上方并水平居中，贴近边界时夹在容器内，上方空间不足时翻到下方。
 */

/** 落点相对地图容器的坐标。 */
export interface PopupAnchor {
  x: number;
  y: number;
}

/** 地图容器尺寸。 */
export interface PopupRootSize {
  width: number;
  height: number;
}

/** 看板尺寸。 */
export interface PopupSize {
  width: number;
  height: number;
}

/** 看板摆放结果（相对地图容器）。 */
export interface PopupPosition {
  left: number;
  top: number;
  /** 箭头相对看板左边缘的像素位置，始终指向落点。 */
  arrowX: number;
  placement: 'top' | 'bottom';
}

/**
 * 计算信息看板位置：默认放在落点正上方，超出容器时贴边；
 * 上方空间不足则翻到落点下方，仍放不下时夹在容器内。
 */
export function positionMapPopup(
  anchor: PopupAnchor,
  root: PopupRootSize,
  popup: PopupSize,
  margin = 8,
  gap = 16,
): PopupPosition {
  const width = popup.width > 0 ? popup.width : Math.min(300, Math.max(0, root.width - margin * 2));
  const height = popup.height;
  const maxLeft = Math.max(margin, root.width - width - margin);
  const left = Math.min(Math.max(margin, anchor.x - width / 2), maxLeft);
  let placement: 'top' | 'bottom' = 'top';
  let top = anchor.y - height - gap;
  if (top < margin) {
    placement = 'bottom';
    top = anchor.y + gap;
  }
  const maxTop = Math.max(margin, root.height - height - margin);
  top = Math.min(Math.max(margin, top), maxTop);
  const arrowX = Math.min(Math.max(12, anchor.x - left), Math.max(12, width - 12));
  return { left, top, arrowX, placement };
}
