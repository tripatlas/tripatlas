import { App as CapacitorApp } from '@capacitor/app';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import {
  OnlineApp,
  TOKENS_CSS,
  createOnlineRouter,
  setHostPort,
} from '@tripatlas/ui/online';

import { createMobileServices } from './services.js';
import { installSyncTriggers } from './syncTriggers.js';

const bootMark = performance.now();
const log = (line: string) => {
  console.log(`[PROBE] ${line}`);
};

/** 注入共享设计令牌（与 Web 同源，来自 core BASE_TOKENS）。 */
function injectTokens(): void {
  if (document.getElementById('ta-tokens')) return;
  const style = document.createElement('style');
  style.id = 'ta-tokens';
  style.textContent = TOKENS_CSS;
  document.head.appendChild(style);
}

async function boot(): Promise<void> {
  const container = document.getElementById('root');
  if (!container) throw new Error('缺少 #root 挂载点');
  const { services, ui } = await createMobileServices(log);
  if (services.sync && services.platform) {
    installSyncTriggers({ sync: services.sync, platform: services.platform });
  }

  // 本地宿主端口：剪贴板与文件保存走原生适配器，分享链接在未绑定服务端时保持相对路径。
  setHostPort({
    async copyText(text: string): Promise<boolean> {
      try {
        if (!services.platform?.writeClipboardText) return false;
        await services.platform.writeClipboardText(text);
        return true;
      } catch {
        return false;
      }
    },
    async saveTextFile(filename, text, mime = 'text/plain;charset=utf-8'): Promise<void> {
      if (!services.platform) throw new Error('当前平台未配置文件保存能力');
      await services.platform.saveTextFile({ name: filename, mimeType: mime, content: text });
    },
    async saveBlob(filename, blob): Promise<void> {
      if (!services.platform) throw new Error('当前平台未配置文件保存能力');
      if (blob.type.startsWith('text/') || blob.type === 'application/json') {
        await services.platform.saveTextFile({
          name: filename,
          mimeType: blob.type || 'text/plain',
          content: await blob.text(),
        });
        return;
      }
      throw new Error('本地模式暂不支持直接保存该类型的二进制文件');
    },
    resolveUrl(pathOrUrl: string): string {
      return pathOrUrl;
    },
    reloadApp(): void {
      window.location.reload();
    },
    overlayHistory: {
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
    },
    getLocationHash: () => window.location.hash,
  });

  injectTokens();

  const capabilities = services.capabilities;
  const router = createOnlineRouter({ capabilities, history: 'hash' });

  // Android 返回键：优先回退共享路由历史，已到根路由时退出应用。
  void CapacitorApp.addListener('backButton', () => {
    const state = window.history.state as { idx?: number } | null;
    if (typeof state?.idx === 'number' && state.idx > 0) {
      window.history.back();
      return;
    }
    void CapacitorApp.exitApp();
  });
  log('native.backButton=registered');

  createRoot(container).render(
    <StrictMode>
      <OnlineApp services={ui} capabilities={capabilities} router={router} />
    </StrictMode>,
  );
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      log(`boot.toDoubleRafMs=${Math.round(performance.now() - bootMark)}`);
    });
  });
}

boot().catch((error: unknown) => {
  log(`boot ERROR ${error instanceof Error ? error.message : String(error)}`);
  const container = document.getElementById('root');
  if (container) {
    container.textContent = `启动失败：${error instanceof Error ? error.message : String(error)}`;
  }
});
