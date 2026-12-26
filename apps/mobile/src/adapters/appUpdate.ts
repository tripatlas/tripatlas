/**
 * Android 更新宿主适配器：把 `AppUpdatePort` 接到原生 `TriAtlasUpdater` 插件。
 *
 * 原生层只做通用能力（读取版本、HTTPS 文本/流式下载与校验、调起系统安装器）；
 * 版本清单解析、线路排序与状态机位于 `@tripatlas/core`。
 */
import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import type {
  AppUpdatePort,
  AppUpdatePreferencesStore,
  AppUpdateProbeResult,
  AppUpdateSource,
} from '@tripatlas/core';

export interface NativeUpdaterBridge {
  getAppInfo(): Promise<{ versionName: string; versionCode: number }>;
  probe(options: { url: string; timeoutMs: number; rangeBytes: number }): Promise<AppUpdateProbeResult>;
  fetchText(options: {
    url: string;
    timeoutMs: number;
    maxBytes: number;
    allowedHosts: string[];
  }): Promise<{ text: string }>;
  downloadApk(options: {
    downloadId: string;
    url: string;
    fileName: string;
    expectedSha256: string;
    expectedSize?: number;
    maxBytes: number;
    timeoutMs: number;
    allowedHosts: string[];
  }): Promise<{ fileRef: string; sha256: string; size: number }>;
  canRequestPackageInstalls(): Promise<{ allowed: boolean }>;
  openInstallPermissionSettings(): Promise<void>;
  installApk(options: { fileRef: string; expectedSha256?: string }): Promise<void>;
  removeDownload(options: { fileRef: string }): Promise<void>;
  addListener(
    eventName: 'downloadProgress',
    listener: (event: { downloadId: string; received: number; total?: number | null }) => void,
  ): Promise<PluginListenerHandle>;
}

interface NativeUpdaterPlugin extends NativeUpdaterBridge {
  addListener: NativeUpdaterBridge['addListener'];
}

let cachedPlugin: NativeUpdaterPlugin | null = null;

function nativeUpdater(): NativeUpdaterPlugin {
  cachedPlugin ??= registerPlugin<NativeUpdaterPlugin>('TriAtlasUpdater');
  return cachedPlugin;
}

/** 原生 reject 文本形如 `CODE: 说明`；还原为带 code 的错误供控制器分类。 */
function mapNativeError(cause: unknown): Error {
  const raw = cause instanceof Error ? cause.message : String(cause ?? '');
  const match = /^([A-Z][A-Z0-9_]+):\s*(.*)$/.exec(raw.trim());
  if (match) {
    return Object.assign(new Error(match[2] || raw), { code: match[1] });
  }
  return cause instanceof Error ? cause : new Error(raw || '原生更新插件调用失败');
}

function downloadId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `dl-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/** 创建原生更新端口适配器；默认使用 Capacitor 注册的 `TriAtlasUpdater`。 */
export function createNativeAppUpdatePort(bridge?: Partial<NativeUpdaterBridge>): AppUpdatePort {
  // 记录已通过下载校验的缓存文件哈希，安装时回传原生层重新核对 APK 内容。
  const verifiedShaByFileRef = new Map<string, string>();
  const plugin = () => {
    const native = nativeUpdater();
    return {
      getAppInfo: bridge?.getAppInfo ? bridge.getAppInfo.bind(bridge) : native.getAppInfo.bind(native),
      probe: bridge?.probe ? bridge.probe.bind(bridge) : native.probe.bind(native),
      fetchText: bridge?.fetchText ? bridge.fetchText.bind(bridge) : native.fetchText.bind(native),
      downloadApk: bridge?.downloadApk
        ? (options: Parameters<NativeUpdaterBridge['downloadApk']>[0]) => bridge.downloadApk!(options)
        : native.downloadApk.bind(native),
      canRequestPackageInstalls: bridge?.canRequestPackageInstalls
        ? bridge.canRequestPackageInstalls.bind(bridge)
        : native.canRequestPackageInstalls.bind(native),
      openInstallPermissionSettings: bridge?.openInstallPermissionSettings
        ? bridge.openInstallPermissionSettings.bind(bridge)
        : native.openInstallPermissionSettings.bind(native),
      installApk: bridge?.installApk ? bridge.installApk.bind(bridge) : native.installApk.bind(native),
      removeDownload: bridge?.removeDownload
        ? bridge.removeDownload.bind(bridge)
        : native.removeDownload.bind(native),
      addListener: bridge?.addListener
        ? bridge.addListener.bind(bridge)
        : native.addListener.bind(native),
    };
  };

  return {
    async getAppInfo() {
      try {
        const info = await plugin().getAppInfo();
        return { versionName: info.versionName, versionCode: Number(info.versionCode) };
      } catch (cause) {
        throw mapNativeError(cause);
      }
    },
    async probe(url, options) {
      try {
        return await plugin().probe({ url, timeoutMs: options.timeoutMs, rangeBytes: options.rangeBytes });
      } catch (cause) {
        throw mapNativeError(cause);
      }
    },
    async fetchText(url, options) {
      try {
        const result = await plugin().fetchText({
          url,
          timeoutMs: options.timeoutMs,
          maxBytes: options.maxBytes,
          allowedHosts: [...options.allowedHosts],
        });
        return result.text;
      } catch (cause) {
        throw mapNativeError(cause);
      }
    },
    async downloadApk(request) {
      const id = downloadId();
      let progressHandle: PluginListenerHandle | null = null;
      if (request.onProgress) {
        try {
          progressHandle = await plugin().addListener('downloadProgress', (event) => {
            if (event.downloadId !== id) return;
            request.onProgress?.(Number(event.received) || 0, typeof event.total === 'number' ? event.total : null);
          });
        } catch {
          progressHandle = null;
        }
      }
      try {
        const result = await plugin().downloadApk({
          downloadId: id,
          url: request.url,
          fileName: request.fileName,
          expectedSha256: request.expectedSha256,
          ...(request.expectedSize !== undefined ? { expectedSize: request.expectedSize } : {}),
          maxBytes: request.maxBytes,
          timeoutMs: request.timeoutMs,
          allowedHosts: [...request.allowedHosts],
        });
        const sha256 = String(result.sha256 ?? '').toLowerCase();
        if (result.fileRef && sha256) verifiedShaByFileRef.set(result.fileRef, sha256);
        return { fileRef: result.fileRef, sha256, size: Number(result.size) };
      } catch (cause) {
        throw mapNativeError(cause);
      } finally {
        if (progressHandle) await progressHandle.remove().catch(() => undefined);
      }
    },
    async canRequestPackageInstalls() {
      try {
        return Boolean((await plugin().canRequestPackageInstalls()).allowed);
      } catch (cause) {
        throw mapNativeError(cause);
      }
    },
    async openInstallPermissionSettings() {
      try {
        await plugin().openInstallPermissionSettings();
      } catch (cause) {
        throw mapNativeError(cause);
      }
    },
    async installApk(fileRef) {
      const expectedSha256 = verifiedShaByFileRef.get(fileRef);
      try {
        await plugin().installApk({ fileRef, ...(expectedSha256 ? { expectedSha256 } : {}) });
      } catch (cause) {
        throw mapNativeError(cause);
      }
    },
    async removeDownload(fileRef) {
      try {
        await plugin().removeDownload({ fileRef });
      } catch (cause) {
        throw mapNativeError(cause);
      } finally {
        verifiedShaByFileRef.delete(fileRef);
      }
    },
  };
}

/** 设备级更新偏好存储（WebView localStorage 跨本地空间共享）。 */
export function createLocalStorageUpdatePrefsStore(): AppUpdatePreferencesStore {
  return {
    async get(key) {
      try {
        return window.localStorage.getItem(key);
      } catch {
        return null;
      }
    },
    async set(key, value) {
      try {
        window.localStorage.setItem(key, value);
      } catch {
        // 存储不可用时偏好仅在本次运行生效。
      }
    },
  };
}

/** 解析构建期镜像前缀配置；未配置时返回 undefined，使用核心默认 GitHub + 公开镜像。 */
export function resolveMobileUpdateSources(raw: string | undefined): AppUpdateSource[] | undefined {
  if (raw === undefined) return undefined;
  const sources: AppUpdateSource[] = [{ id: 'github', label: 'GitHub', prefix: '' }];
  const seen = new Set<string>(['']);
  for (const item of raw.split(',')) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    let prefix: string;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') continue;
      prefix = trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
    } catch {
      continue;
    }
    if (seen.has(prefix)) continue;
    seen.add(prefix);
    const host = (() => {
      try {
        return new URL(prefix).hostname;
      } catch {
        return prefix;
      }
    })();
    const id = `mirror-${host.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`;
    sources.push({ id, label: host, prefix });
  }
  return sources;
}
