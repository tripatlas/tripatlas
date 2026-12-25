/**
 * Tab 切换后的内容面板 class。
 *
 * 历史实现会给面板加方向性滑入动画（translate + opacity），但计划工作区 DOM 很重，
 * 滑入期间整块内容（含行程列表 / 地图占位）每帧重绘，肉眼观感是「卡顿 + 闪跳」。
 * 顶部 / 底部 tab 本身已有明确的选中态，因此这里只保留稳定的面板 class，切页瞬时完成。
 */
export function useTabSlide(_activeKey: string, _order: readonly string[]): string {
  return 'ta-tab-panel';
}

export default useTabSlide;
