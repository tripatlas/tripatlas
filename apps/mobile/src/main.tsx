import { App as CapacitorApp } from '@capacitor/app';
import { registerPlugin } from '@capacitor/core';
import { StrictMode, useEffect, useMemo, useState, useSyncExternalStore, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';

import {
  OnlineApp,
  TOKENS_CSS,
  createOnlineRouter,
  setHostPort,
  setMapCredentialProvider,
  type OnlineServices,
} from '@tripatlas/ui/online';

import {
  capabilityProfileKey,
  normalizeCapabilityHash,
  type MobileOnlineRuntime,
} from './onlineRuntime.js';
import { createMobileServices } from './services.js';
import { installSyncTriggers } from './syncTriggers.js';
import { bytesToBase64 } from './adapters/attachmentFileStore.js';

const BinaryFileNative = registerPlugin<{
  saveBinaryFile(options: { name: string; mimeType: string; base64: string }): Promise<{ uri: string }>;
}>('TriAtlasPlatform');

// 在线底图凭证走构建期 Vite 环境变量；未配置时共享地图自动降级为示意图。
setMapCredentialProvider(() => ({
  amapKey: (import.meta.env.VITE_AMAP_KEY as string | undefined) ?? '',
  tmapKey: (import.meta.env.VITE_TMAP_KEY as string | undefined) ?? '',
  amapSecurityCode: (import.meta.env.VITE_AMAP_SECURITY_CODE as string | undefined) ?? '',
}));

/** 共享 UI 根：能力档案或账号身份变化时重建路由器，并保留各自可用的入口。 */
function MobileOnlineRoot({
  runtime,
  services,
}: {
  runtime: MobileOnlineRuntime;
  services: OnlineServices;
}): ReactElement {
  const snapshot = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot);
  const [syncRevision, setSyncRevision] = useState(0);
  const profileKey = capabilityProfileKey(snapshot.capabilities);
  const sessionKey = `${snapshot.session.user.id}:${snapshot.session.user.platform_role}`;
  useEffect(() => {
    const sync = services.sync;
    if (!sync) return undefined;
    return sync.subscribe((event) => {
      if (
        event.type === 'data-changed'
        && (event.reason === 'pull' || event.reason === 'bootstrap' || event.reason === 'purge')
      ) {
        setSyncRevision((value) => value + 1);
      }
    });
  }, [services]);
  const router = useMemo(() => {
    const current = runtime.getSnapshot();
    const target = normalizeCapabilityHash(window.location.hash, current.capabilities);
    if (target) window.location.hash = target;
    return createOnlineRouter({ capabilities: current.capabilities, history: 'hash', localSettings: true });
  }, [profileKey, runtime]);
  return (
    <OnlineApp
      key={`${profileKey}:${sessionKey}:${syncRevision}`}
      auth={runtime.auth}
      services={services}
      capabilities={snapshot.capabilities}
      router={router}
    />
  );
}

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
  const { services, ui, runtime } = await createMobileServices(log);
  let shareOrigin = '';
  const syncService = services.sync;
  const refreshShareOrigin = async (): Promise<void> => {
    if (!syncService) return;
    try {
      const connection = await syncService.readConnection();
      shareOrigin = connection.serverUrl ? new URL(connection.serverUrl).origin : '';
    } catch {
      shareOrigin = '';
    }
  };
  if (services.sync && services.platform) {
    void refreshShareOrigin();
    runtime.subscribe(() => {
      void refreshShareOrigin();
    });
    installSyncTriggers({ sync: services.sync, platform: services.platform });
  }

  const overlayHistory = {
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
      const bytes = new Uint8Array(await blob.arrayBuffer());
      await BinaryFileNative.saveBinaryFile({
        name: filename,
        mimeType: blob.type || 'application/octet-stream',
        base64: bytesToBase64(bytes),
      });
    },
    async pickFiles(options = {}): Promise<File[]> {
      if (!services.platform?.pickFile) return [];
      const picked = await services.platform.pickFile({
        maxBytes: options.maxBytes ?? 5 * 1024 * 1024,
      });
      if (!picked) return [];
      return [new File([new Uint8Array(picked.bytes).buffer], picked.name, { type: picked.mimeType })];
    },
    resolveUrl(pathOrUrl: string): string {
      if (/^https?:\/\//.test(pathOrUrl)) return pathOrUrl;
      return shareOrigin ? `${shareOrigin}${pathOrUrl}` : pathOrUrl;
    },
    reloadApp(): void {
      window.location.reload();
    },
    overlayHistory,
    getLocationHash: () => window.location.hash,
  });

  injectTokens();

  // Android 返回键：优先关闭压入历史的浮层，其次回退共享路由历史，已到根路由时退出应用。
  void CapacitorApp.addListener('backButton', () => {
    if (overlayHistory.isPushed()) {
      overlayHistory.back();
      return;
    }
    const state = window.history.state as { idx?: number } | null;
    if (typeof state?.idx === 'number' && state.idx > 0) {
      window.history.back();
      return;
    }
    void CapacitorApp.exitApp();
  });
  log('native.backButton=registered');

  // 客户端更新：启动后静默检查（24 小时节流、可关闭），回到前台再次检查；失败不打扰用户。
  void services.appUpdate
    .initialize()
    .then(() => services.appUpdate.autoCheckIfDue())
    .catch((error: unknown) => log(`appUpdate.autoCheck.failed=${error instanceof Error ? error.message : String(error)}`));
  // 深链登录移交：冷启动与已在运行时的 appUrlOpen 都交给共享确认弹窗，用户确认后才兑换。
  void CapacitorApp.getLaunchUrl()
    .then((launch) => {
      if (launch?.url) return services.appHandoff.receive(launch.url);
      return undefined;
    })
    .catch(() => undefined);
  void CapacitorApp.addListener('appUrlOpen', (event) => {
    if (event.url) void services.appHandoff.receive(event.url);
  });
  void CapacitorApp.addListener('appStateChange', (state) => {
    if (state.isActive) void services.appUpdate.autoCheckIfDue();
  });

  createRoot(container).render(
    <StrictMode>
      <MobileOnlineRoot runtime={runtime} services={ui} />
    </StrictMode>,
  );
  void runtime.start();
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
