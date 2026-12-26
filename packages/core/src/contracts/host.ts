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
  /**
   * 当前历史记录若仍是浮层压入的标记，就原地清除该标记（不触发回退或导航）。
   * 用于失活/路由切换导致浮层直接卸载时，避免遗留的 `__taMapOverlay` 标记吞掉下一次返回。
   */
  clear?(): void;
  /** 订阅历史回退事件（popstate），返回取消订阅函数。 */
  subscribe(listener: () => void): () => void;
}

/** 路由返回解析器：返回 true 表示已消费本次返回，false 交给宿主继续处理（历史回退/退出）。 */
export type BackRouteResolver = () => boolean | Promise<boolean>;

/**
 * 集中式返回/硬件返回端口。
 * 宿主按固定顺序处理：键盘 → 模态层 LIFO → 地图浮层历史 → 路由 resolver → 历史回退 → 退出。
 * 共享 UI 只通过该端口注册模态层、查询历史游标与执行多步回退，不直接触碰 window.history。
 */
export interface BackHandlerPort {
  /** 注册一个打开的模态层，返回注销函数；同一 id 重复注册时只保留最新关闭回调。 */
  pushLayer(id: string, close: () => void): () => void;
  /** 注册路由级返回解析器（null 清除）。 */
  setRouteResolver(resolver: BackRouteResolver | null): void;
  /** 消费一次系统返回键；实现必须单飞，避免连续按键跨层/多退历史。 */
  dispatchBack(): Promise<void>;
  /** 当前路由历史游标（可用于判断是否存在可回退的上一条目）。 */
  historyIdx(): number;
  /** 相对当前历史游标跳转（支持 go(-N) 一次回退多层）。 */
  go(delta: number): void;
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
  /** 集中式返回端口；未注入时由共享 UI 兜底维护模态层栈。 */
  backHandler?: BackHandlerPort;
  /** 当前地址 hash（供页面内锚点定位；未注入时返回空串）。 */
  getLocationHash?: () => string;
  /** 仅替换当前地址 hash，不新增历史条目（用于能力档案规范化重定向）。 */
  replaceUrlHash?: (hash: string) => void;
  /** 注册 beforeunload 尽力提示；返回注销函数。 */
  registerBeforeUnloadGuard?: (shouldWarn: () => boolean) => () => void;
  /** 订阅应用回到前台（窗口聚焦、页面恢复可见、pageshow）；返回取消订阅函数。 */
  subscribeForeground?: (listener: () => void) => () => void;
  /** 订阅系统网络恢复事件；返回取消订阅函数。 */
  subscribeOnline?: (listener: () => void) => () => void;
  /** 宿主触觉反馈（拖动排序等）；不支持时无操作。 */
  vibrate?: (durationMs: number) => void;
}
