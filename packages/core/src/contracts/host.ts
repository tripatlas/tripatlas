/**
 * 共享 UI 宿主端口：剪贴板、文件保存与外链基址由宿主注入实现。
 * 页面与共享库不直接调用 navigator.clipboard、DOM 下载或 window.location.origin。
 */

/** 浮层历史端口（地图全屏浮层用返回键关闭；宿主可基于浏览器历史或路由实现）。 */
export interface OverlayHistoryPort {
  /** 当前历史记录是否已是浮层压入的标记（严格模式重复挂载时复用）。 */
  isPushed(): boolean;
  /** 压入一条浮层历史记录。 */
  push(): void;
  /** 回退一条历史记录。 */
  back(): void;
  /** 订阅历史回退事件（popstate），返回取消订阅函数。 */
  subscribe(listener: () => void): () => void;
}

export interface UiHostPort {
  /** 复制文本；返回是否成功。 */
  copyText(text: string): Promise<boolean>;
  /** 保存文本文件（下载/导出）。 */
  saveTextFile(filename: string, text: string, mime?: string): Promise<void>;
  /** 保存二进制文件（票据等）。 */
  saveBlob(filename: string, blob: Blob): Promise<void>;
  /** 选择本地文件；由宿主实现系统文件选择器，共享 UI 不直接渲染文件输入框。 */
  pickFiles?(options?: { accept?: string; multiple?: boolean; maxBytes?: number }): Promise<File[]>;
  /**
   * 把相对路径（如 `/s/<token>`）解析成可分享的绝对地址。
   * 在线端基于当前站点 origin，本地端可返回配置的服务端地址或原样返回。
   */
  resolveUrl(pathOrUrl: string): string;
  /** 在数据恢复等场景下重新加载应用（宿主实现页面刷新）。 */
  reloadApp?: () => void;
  /** 浮层历史端口；未注入时浮层关闭不写历史，直接回调关闭。 */
  overlayHistory?: OverlayHistoryPort;
  /** 当前地址 hash（供页面内锚点定位；未注入时返回空串）。 */
  getLocationHash?: () => string;
}
