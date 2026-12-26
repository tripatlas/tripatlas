/**
 * Web 宿主端口实现：剪贴板、文件下载与分享地址解析。
 */

import type { BackHandlerPort, OverlayHistoryPort, UiHostPort } from '@tripatlas/ui/online';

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
    clear(): void {
      const current = window.history.state as Record<string, unknown> | null;
      if (!current || current.__taMapOverlay !== true) return;
      if (typeof window.history?.replaceState !== 'function') return;
      const next = { ...current };
      delete next.__taMapOverlay;
      window.history.replaceState(next, '');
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

/**
 * 解析配置的 API 公共基地址（保留部署路径前缀，去掉尾斜杠）。
 * 分享/邀请链接拼接在基地址之后，不能把带前缀的反向代理部署截断成 origin。
 */
function configuredShareBase(): string | null {
  const raw = (import.meta.env.VITE_API_BASE_URL as string | undefined)?.trim();
  if (!raw) return null;
  try {
    const absolute = raw.startsWith('/') ? `${window.location.origin}${raw}` : raw;
    const url = new URL(absolute);
    const pathname = url.pathname.replace(/\/+$/, '');
    return `${url.origin}${pathname}`;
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

function browserHistoryIdx(): number {
  const state = window.history.state as { idx?: unknown } | null;
  return typeof state?.idx === 'number' && Number.isFinite(state.idx) ? state.idx : 0;
}

function browserKeyboardOpen(): boolean {
  const active = document.activeElement as HTMLElement | null;
  const editable =
    active !== null &&
    (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable === true);
  if (!editable) return false;
  const vv = window.visualViewport;
  return Boolean(vv && window.innerHeight - vv.height > 120);
}

/** 创建浏览器返回端口（集中顺序；单飞窗口避免连按跨多层）。 */
export function createBrowserBackHandler(overlayHistory: OverlayHistoryPort): BackHandlerPort {
  const layers: Array<{ id: string; close: () => void; token: symbol }> = [];
  let routeResolver: (() => boolean | Promise<boolean>) | null = null;
  let inFlight: Promise<void> | null = null;
  const waitForSettle = (): Promise<void> =>
    new Promise((resolve) => {
      let done = false;
      let unsubscribe: (() => void) | null = null;
      const finish = (): void => {
        if (done) return;
        done = true;
        unsubscribe?.();
        clearTimeout(timer);
        resolve();
      };
      unsubscribe = overlayHistory.subscribe(finish);
      const timer = setTimeout(finish, 220);
    });
  const dispatchBack = (): Promise<void> => {
    if (inFlight) return inFlight;
    const pending = (async () => {
      if (browserKeyboardOpen()) {
        const active = document.activeElement as HTMLElement | null;
        active?.blur?.();
        return;
      }
      const layer = layers[layers.length - 1];
      if (layer) {
        try {
          await Promise.resolve(layer.close());
        } catch {
          // 关闭回调异常不阻断返回链路。
        }
        return;
      }
      if (overlayHistory.isPushed()) {
        const wait = waitForSettle();
        overlayHistory.back();
        await wait;
        return;
      }
      if (routeResolver) {
        try {
          if (await routeResolver()) return;
        } catch {
          // 继续走历史兜底。
        }
      }
      if (browserHistoryIdx() > 0) {
        const wait = waitForSettle();
        window.history.go(-1);
        await wait;
      }
    })().finally(() => {
      if (inFlight === pending) inFlight = null;
    });
    inFlight = pending;
    return pending;
  };
  return {
    pushLayer(id, close) {
      const token = Symbol(id);
      const index = layers.findIndex((layer) => layer.id === id);
      if (index >= 0) layers.splice(index, 1);
      layers.push({ id, close, token });
      return () => {
        const current = layers.findIndex((layer) => layer.token === token);
        if (current >= 0) layers.splice(current, 1);
      };
    },
    setRouteResolver(resolver) {
      routeResolver = resolver;
    },
    dispatchBack,
    historyIdx: browserHistoryIdx,
    go: (delta) => window.history.go(delta),
  };
}

/** 创建浏览器宿主端口实现。 */
export function createBrowserHostPort(): UiHostPort {
  const overlayHistory = createBrowserOverlayHistory();
  const backHandler = createBrowserBackHandler(overlayHistory);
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
      const configured = configuredShareBase();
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
    subscribeForeground(listener: () => void): () => void {
      const onVisibility = (): void => {
        if (document.visibilityState === 'visible') listener();
      };
      window.addEventListener('focus', listener);
      window.addEventListener('pageshow', listener);
      document.addEventListener('visibilitychange', onVisibility);
      return () => {
        window.removeEventListener('focus', listener);
        window.removeEventListener('pageshow', listener);
        document.removeEventListener('visibilitychange', onVisibility);
      };
    },
    subscribeOnline(listener: () => void): () => void {
      window.addEventListener('online', listener);
      return () => window.removeEventListener('online', listener);
    },
    vibrate(durationMs: number): void {
      try {
        navigator.vibrate?.(durationMs);
      } catch {
        // 不支持震动：忽略。
      }
    },
    overlayHistory,
    backHandler,
    getLocationHash: () => window.location.hash,
    replaceUrlHash(hash: string): void {
      const nextHash = hash.startsWith('#') ? hash : `#${hash}`;
      window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}${nextHash}`);
    },
    registerBeforeUnloadGuard(shouldWarn: () => boolean): () => void {
      const handler = (event: BeforeUnloadEvent): void => {
        if (!shouldWarn()) return;
        event.preventDefault();
        event.returnValue = '';
      };
      window.addEventListener('beforeunload', handler);
      return () => window.removeEventListener('beforeunload', handler);
    },
  };
}
