/**
 * 共享 UI 宿主端口：剪贴板、文件保存与外链基址由宿主注入实现。
 * 页面与共享库不直接调用 navigator.clipboard、DOM 下载或 window.location.origin。
 */
export interface UiHostPort {
  /** 复制文本；返回是否成功。 */
  copyText(text: string): Promise<boolean>;
  /** 保存文本文件（下载/导出）。 */
  saveTextFile(filename: string, text: string, mime?: string): Promise<void>;
  /** 保存二进制文件（票据等）。 */
  saveBlob(filename: string, blob: Blob): Promise<void>;
  /**
   * 把相对路径（如 `/s/<token>`）解析成可分享的绝对地址。
   * 在线端基于当前站点 origin，本地端可返回配置的服务端地址或原样返回。
   */
  resolveUrl(pathOrUrl: string): string;
  /** 在数据恢复等场景下重新加载应用（宿主实现页面刷新）。 */
  reloadApp?: () => void;
}
