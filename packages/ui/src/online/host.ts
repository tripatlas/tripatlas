/**
 * 宿主端口注册表（剪贴板 / 文件保存 / 分享地址解析）。
 * 共享 UI 只调用这里的端口，真实浏览器或原生物理实现由宿主启动时注入。
 */

import type { OverlayHistoryPort, UiHostPort } from '@tripatlas/core/contracts/host';

/** 安全兜底：未注入宿主时保持可渲染，但不执行任何浏览器 API。 */
const FALLBACK_HOST: UiHostPort = {
  async copyText() {
    return false;
  },
  async saveTextFile() {
    // 未注入宿主时静默忽略
  },
  async saveBlob() {
    // 未注入宿主时静默忽略
  },
  resolveUrl(pathOrUrl) {
    return pathOrUrl;
  },
  reloadApp() {
    // 未注入宿主时忽略
  },
  getLocationHash() {
    return '';
  },
};

let activeHost: UiHostPort = FALLBACK_HOST;

/** 宿主启动时注入平台实现。 */
export function setHostPort(port: UiHostPort): void {
  activeHost = port;
}

/** 取当前宿主端口（未注入时返回无副作用兜底实现）。 */
export function getHostPort(): UiHostPort {
  return activeHost;
}

/** 解析分享/邀请链接地址。 */
export function resolveShareUrl(pathOrUrl: string): string {
  return /^https?:\/\//.test(pathOrUrl) ? pathOrUrl : activeHost.resolveUrl(pathOrUrl);
}

/** 经宿主端口选择文件；宿主未实现时返回空列表。 */
export async function pickHostFiles(options?: {
  accept?: string;
  multiple?: boolean;
  maxBytes?: number;
}): Promise<File[]> {
  if (!activeHost.pickFiles) return [];
  return activeHost.pickFiles(options);
}

export type { OverlayHistoryPort, UiHostPort };
