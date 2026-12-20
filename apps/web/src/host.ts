/**
 * Web 宿主端口实现：剪贴板、文件下载与分享地址解析。
 */

import type { OverlayHistoryPort, UiHostPort } from '@tripatlas/ui/online';

/** 浏览器历史实现的浮层历史端口。 */
export function createBrowserOverlayHistory(): OverlayHistoryPort {
  return {
    isPushed(): boolean {
      const current = window.history.state as { __taMapOverlay?: boolean } | null;
      return current?.__taMapOverlay === true;
    },
    push(): void {
      if (typeof window.history?.pushState !== 'function') return;
      window.history.pushState(
        { ...(window.history.state ?? {}), __taMapOverlay: true },
        '',
      );
    },
    back(): void {
      window.history.back();
    },
    subscribe(listener: () => void): () => void {
      window.addEventListener('popstate', listener);
      return () => window.removeEventListener('popstate', listener);
    },
  };
}

/** 桌面原生宿主注入的可选桥（Tauri 初始化脚本挂到 window）；纯 Web 不注入时退化为浏览器实现。 */
export interface NativeHostBridge {
  copyText?(text: string): Promise<boolean> | boolean;
  saveTextFile?(filename: string, text: string, mime?: string): Promise<string | void> | string | void;
  saveBlob?(filename: string, blob: Blob): Promise<string | void> | string | void;
  resolveUrl?(pathOrUrl: string): string;
  reloadApp?(): void;
}

declare global {
  interface Window {
    __TRIATLAS_NATIVE_HOST__?: NativeHostBridge;
  }
}

function nativeHostBridge(): NativeHostBridge | undefined {
  return typeof window !== 'undefined' ? window.__TRIATLAS_NATIVE_HOST__ : undefined;
}

function configuredShareOrigin(): string | null {
  const raw = (import.meta.env.VITE_API_BASE_URL as string | undefined)?.trim();
  if (!raw) return null;
  try {
    const absolute = raw.startsWith('/') ? `${window.location.origin}${raw}` : raw;
    return new URL(absolute).origin;
  } catch {
    return null;
  }
}

async function copyWithExecCommand(text: string): Promise<boolean> {
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.left = '-9999px';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    textarea.remove();
    return ok;
  } catch {
    return false;
  }
}

function triggerDownload(filename: string, url: string): void {
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 创建浏览器宿主端口实现。 */
export function createBrowserHostPort(): UiHostPort {
  return {
    async copyText(text: string): Promise<boolean> {
      const bridge = nativeHostBridge();
      if (bridge?.copyText) {
        try {
          if (await bridge.copyText(text)) return true;
        } catch {
          // 原生桥失败时继续浏览器降级路径。
        }
      }
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(text);
          return true;
        }
      } catch {
        // 继续走降级路径
      }
      return copyWithExecCommand(text);
    },
    async saveTextFile(
      filename: string,
      text: string,
      mime = 'text/plain;charset=utf-8',
    ): Promise<void> {
      const bridge = nativeHostBridge();
      if (bridge?.saveTextFile) {
        await bridge.saveTextFile(filename, text, mime);
        return;
      }
      const blob = new Blob([text], { type: mime });
      triggerDownload(filename, URL.createObjectURL(blob));
    },
    async saveBlob(filename: string, blob: Blob): Promise<void> {
      const bridge = nativeHostBridge();
      if (bridge?.saveBlob) {
        await bridge.saveBlob(filename, blob);
        return;
      }
      triggerDownload(filename, URL.createObjectURL(blob));
    },
    pickFiles(options = {}): Promise<File[]> {
      return new Promise((resolve) => {
        const input = document.createElement('input');
        input.type = 'file';
        if (options.accept) input.accept = options.accept;
        input.multiple = options.multiple === true;
        input.style.display = 'none';
        document.body.appendChild(input);
        let settled = false;
        const finish = (files: File[]): void => {
          if (settled) return;
          settled = true;
          input.remove();
          resolve(files);
        };
        input.addEventListener('change', () => finish(Array.from(input.files ?? [])));
        input.addEventListener('cancel', () => finish([]));
        input.click();
      });
    },
    resolveUrl(pathOrUrl: string): string {
      if (/^https?:\/\//.test(pathOrUrl)) return pathOrUrl;
      const configured = configuredShareOrigin();
      if (configured) return `${configured}${pathOrUrl}`;
      const bridge = nativeHostBridge();
      if (bridge?.resolveUrl) return bridge.resolveUrl(pathOrUrl);
      return `${window.location.origin}${pathOrUrl}`;
    },
    reloadApp(): void {
      const bridge = nativeHostBridge();
      if (bridge?.reloadApp) {
        bridge.reloadApp();
        return;
      }
      window.location.reload();
    },
    overlayHistory: createBrowserOverlayHistory(),
    getLocationHash: () => window.location.hash,
  };
}
