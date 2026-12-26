/**
 * Web 宿主客户端下载服务：浏览器平台推断、镜像线路测速、下载与打开已安装 App。
 *
 * 共享 UI 只读取本服务发布的状态，不直接访问 navigator / window / fetch。
 * 打开 App 时若 Web 已登录，先向当前自托管服务申请一次性移交码，再通过深链打开；
 * 深链只携带短时 code 与服务端公共基地址（含部署路径前缀），不携带会话令牌或设备凭证。
 */
import {
  buildClientDownloadRoutes,
  detectClientPlatform,
  rankAppUpdateRoutes,
  selectArtifactForPlatform,
  type AppUpdateProbeResult,
  type ClientDownloadConfig,
  type ClientDownloadRoute,
  type ClientPlatformId,
} from '@tripatlas/core';
import type { ClientDownloadServices, ClientDownloadView } from '@tripatlas/core/contracts/services';
import { API_BASE_URL, getAuthToken, request } from './services/http/client';

const ANDROID_PACKAGE = 'com.tripatlas.app';
const CACHE_KEY = 'tripatlas.clientDownload.v1';
const PROBE_TIMEOUT_MS = 2500;
const PROBE_RANGE_BYTES = 128 * 1024;
const APP_FALLBACK_DELAY_MS = 1600;

export interface WebClientDownloadDeps {
  readonly requestHandoffCode?: () => Promise<string | null>;
  readonly apiOrigin?: () => string;
  readonly now?: () => number;
  readonly random?: () => number;
  readonly cache?: Pick<Storage, 'getItem' | 'setItem'>;
  /** 可选的 HTTPS App Links 落地页 URL（例如 https://trip.example.com/app/open）。 */
  readonly appLinkUrl?: () => string;
}

interface BrowserNavigator extends Navigator {
  readonly userAgentData?: { readonly platform?: string };
  readonly connection?: { readonly saveData?: boolean; readonly effectiveType?: string };
}

function browserHints(): {
  userAgentDataPlatform?: string;
  platform?: string;
  userAgent?: string;
  maxTouchPoints?: number;
} {
  if (typeof navigator === 'undefined') return {};
  const nav = navigator as BrowserNavigator;
  return {
    ...(nav.userAgentData?.platform ? { userAgentDataPlatform: nav.userAgentData.platform } : {}),
    ...(nav.platform ? { platform: nav.platform } : {}),
    ...(nav.userAgent ? { userAgent: nav.userAgent } : {}),
    ...(typeof nav.maxTouchPoints === 'number' ? { maxTouchPoints: nav.maxTouchPoints } : {}),
  };
}

function isChromiumAndroid(ua: string): boolean {
  return /android/i.test(ua) && /chrome|chromium|crios/i.test(ua) && !/firefox|fxios|opr\//i.test(ua);
}

function isWeakNetwork(): boolean {
  if (typeof navigator === 'undefined') return false;
  const connection = (navigator as BrowserNavigator).connection;
  if (!connection) return false;
  if (connection.saveData === true) return true;
  return connection.effectiveType === 'slow-2g' || connection.effectiveType === '2g';
}

function withTimeout(ms: number): { signal: AbortSignal; cancel: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { signal: controller.signal, cancel: () => clearTimeout(timer) };
}

function triggerBrowserDownload(filename: string, url: string): void {
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener noreferrer';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

function openLink(url: string): void {
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

/** 创建 Web 下载服务（导出工厂便于测试注入 fetch / 存储 / 移交码）。 */
function resolveAppLinkUrl(deps: WebClientDownloadDeps): string | null {
  const raw = deps.appLinkUrl?.().trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw, window.location.origin);
    if (parsed.protocol !== 'https:') return null;
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${pathname}`;
  } catch {
    return null;
  }
}

function readConfiguredAppLinkUrl(): string {
  const env = import.meta.env as Record<string, string | undefined>;
  const raw = env.VITE_ANDROID_APP_LINK_URL;
  return typeof raw === 'string' ? raw.trim() : '';
}

export function createWebClientDownloadService(
  config: ClientDownloadConfig,
  deps: WebClientDownloadDeps = {},
): ClientDownloadServices {
  const now = deps.now ?? (() => Date.now());
  const cache = deps.cache ?? (typeof sessionStorage !== 'undefined' ? sessionStorage : null);
  const platform: ClientPlatformId | null = detectClientPlatform(browserHints());
  const artifact = selectArtifactForPlatform(config, platform);
  const canOpenApp = platform === 'android';
  const routes = artifact ? buildClientDownloadRoutes(artifact, config.sources) : [];
  const cacheKey = CACHE_KEY;
  const listeners = new Set<() => void>();
  let inflightProbe: Promise<void> | null = null;
  let manualSourceId: string | null = null;

  let view: ClientDownloadView = {
    status: artifact && platform ? 'idle' : 'unsupported',
    platform,
    artifact: artifact
      ? {
          platform: artifact.platform,
          kind: artifact.kind,
          fileName: artifact.fileName,
          version: artifact.version,
          ...(artifact.sha256 ? { sha256: artifact.sha256 } : {}),
          ...(artifact.size ? { size: artifact.size } : {}),
          ...(artifact.notesUrl ? { notesUrl: artifact.notesUrl } : {}),
        }
      : null,
    routes,
    selectedSourceId: null,
    selectedUrl: null,
    canOpenApp,
    appOpening: false,
    error: null,
  };

  function emit(patch: Partial<ClientDownloadView>): void {
    view = { ...view, ...patch };
    for (const listener of [...listeners]) listener();
  }

  function selectedRoute(): ClientDownloadRoute | null {
    return routes.find((route) => route.sourceId === view.selectedSourceId) ?? routes[0] ?? null;
  }

  function readCachedSource(): string | null {
    try {
      const raw = cache?.getItem(cacheKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as { sourceId?: unknown };
      if (typeof parsed.sourceId !== 'string') return null;
      return routes.some((route) => route.sourceId === parsed.sourceId) ? parsed.sourceId : null;
    } catch {
      return null;
    }
  }

  function writeCachedSource(sourceId: string): void {
    try {
      cache?.setItem(cacheKey, JSON.stringify({ sourceId, cachedAt: now() }));
    } catch {
      // 会话存储不可用时仅失去缓存。
    }
  }

  function selectRoute(sourceId: string): void {
    const route = routes.find((item) => item.sourceId === sourceId);
    if (!route) return;
    emit({ selectedSourceId: route.sourceId, selectedUrl: route.url, error: null });
  }

  async function probeRoute(route: ClientDownloadRoute): Promise<AppUpdateProbeResult | null> {
    const probeUrl = config.probe?.url;
    const prefix = route.direct ? '' : route.url.slice(0, route.url.length - (artifact?.url.length ?? 0));
    const target = !route.direct && probeUrl ? `${prefix}${probeUrl}` : probeUrl ?? route.url;
    if (!target) return null;
    const weak = isWeakNetwork();
    const rangeEnd = weak ? 0 : Math.min(config.probe?.size ?? PROBE_RANGE_BYTES, PROBE_RANGE_BYTES) - 1;
    const started = performance.now();
    const timeout = withTimeout(PROBE_TIMEOUT_MS);
    try {
      const response = await fetch(target, {
        method: 'GET',
        headers: { Range: `bytes=0-${Math.max(0, rangeEnd)}` },
        cache: 'no-store',
        credentials: 'omit',
        signal: timeout.signal,
      });
      if (!response.ok && response.status !== 206) throw new Error(`HTTP ${response.status}`);
      const headersAt = performance.now();
      const buffer = weak ? new ArrayBuffer(0) : await response.arrayBuffer();
      const finishedAt = performance.now();
      timeout.cancel();
      const latencyMs = Math.max(1, headersAt - started);
      if (weak) return { ok: true, latencyMs };
      const totalMs = Math.max(1, finishedAt - started);
      return { ok: true, latencyMs, bytesPerSecond: Math.round((buffer.byteLength * 1000) / totalMs) };
    } catch {
      timeout.cancel();
      // CORS 不允许读取响应时退回 no-cors 可送达性计时（只测延迟）。
      if (typeof fetch !== 'function') return null;
      const weakTimeout = withTimeout(PROBE_TIMEOUT_MS);
      const weakStart = performance.now();
      try {
        await fetch(target, {
          method: 'GET',
          mode: 'no-cors',
          cache: 'no-store',
          credentials: 'omit',
          signal: weakTimeout.signal,
        });
        const elapsed = Math.max(1, performance.now() - weakStart);
        weakTimeout.cancel();
        return { ok: true, latencyMs: elapsed };
      } catch {
        weakTimeout.cancel();
        return null;
      }
    }
  }

  async function runProbe(force: boolean): Promise<void> {
    if (!artifact || !routes.length) return;
    if (!force) {
      const cached = readCachedSource();
      if (cached) {
        selectRoute(cached);
        emit({ status: 'ready', error: null });
        return;
      }
    }
    emit({ status: 'probing', error: null });
    const probes = new Map<string, AppUpdateProbeResult | null>();
    await Promise.all(
      routes.map(async (route) => {
        probes.set(route.sourceId, await probeRoute(route));
      }),
    );
    const ranked = rankAppUpdateRoutes(
      routes.map((route) => ({ ...route, id: route.sourceId, prefix: route.direct ? '' : route.sourceId })),
      probes,
    );
    const reachable = ranked.filter((route) => probes.get(route.id)?.ok === true);
    const preferredManual = manualSourceId ? routes.find((route) => route.sourceId === manualSourceId) : null;
    const manualReachable = preferredManual && probes.get(preferredManual.sourceId)?.ok === true ? preferredManual : null;
    const chosen =
      manualReachable ?? reachable[0] ?? routes.find((route) => route.direct) ?? routes[0];
    if (!chosen) {
      emit({ status: 'ready', error: '没有可用的下载线路。' });
      return;
    }
    writeCachedSource(chosen.sourceId);
    const allFailed = reachable.length === 0;
    emit({
      status: 'ready',
      selectedSourceId: chosen.sourceId,
      selectedUrl: chosen.url,
      error: allFailed ? '线路探测均未响应，已默认使用 GitHub 直连，可直接尝试下载。' : null,
    });
  }

  async function requestHandoff(): Promise<string | null> {
    if (deps.requestHandoffCode) {
      try {
        return await deps.requestHandoffCode();
      } catch {
        return null;
      }
    }
    if (!getAuthToken()) return null;
    try {
      const result = await request<{ code?: unknown }>('/api/auth/handoff-codes', {
        method: 'POST',
        body: {},
      });
      return typeof result.code === 'string' && result.code ? result.code : null;
    } catch {
      return null;
    }
  }

  /** API 公共基地址（含部署路径前缀，去掉尾斜杠），供 App 深链与服务端交接码兑换使用。 */
  function serverBase(): string {
    const raw = deps.apiOrigin ? deps.apiOrigin() : API_BASE_URL;
    try {
      const url = new URL(raw, window.location.origin);
      return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
    } catch {
      return window.location.origin;
    }
  }

  function downloadSelected(): void {
    const route = selectedRoute();
    const target = route?.url ?? artifact?.url;
    if (!target) return;
    triggerBrowserDownload(artifact?.fileName ?? 'tripatlas-latest.apk', target);
  }

  return {
    getView: () => view,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async probe(force = false) {
      if (view.status === 'unsupported' || !artifact) return;
      if (inflightProbe) return inflightProbe;
      inflightProbe = runProbe(force).finally(() => {
        inflightProbe = null;
      });
      return inflightProbe;
    },
    selectSource(sourceId) {
      manualSourceId = sourceId;
      selectRoute(sourceId);
      writeCachedSource(sourceId);
    },
    download() {
      if (!artifact) return;
      downloadSelected();
    },
    async openApp() {
      if (!canOpenApp || !artifact) return;
      emit({ appOpening: true, error: null });
      const code = await requestHandoff();
      const server = serverBase();
      const params = new URLSearchParams();
      if (code) params.set('code', code);
      params.set('server', server);
      const query = params.toString();
      const fallbackUrl = selectedRoute()?.url ?? artifact.url;
      const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
      try {
        const appLinkBase = resolveAppLinkUrl(deps);
        if (appLinkBase) {
          const target = new URL(appLinkBase);
          if (code) target.searchParams.set('code', code);
          else target.searchParams.delete('code');
          target.searchParams.set('server', server);
          let launched = false;
          const onVisibility = (): void => {
            if (document.visibilityState === 'hidden') launched = true;
          };
          document.addEventListener('visibilitychange', onVisibility);
          openLink(target.toString());
          setTimeout(() => {
            document.removeEventListener('visibilitychange', onVisibility);
            emit({ appOpening: false });
            if (!launched && document.visibilityState === 'visible') downloadSelected();
          }, APP_FALLBACK_DELAY_MS);
          return;
        }
        if (isChromiumAndroid(ua)) {
          const intent =
            `intent://open?${query}#Intent;scheme=tripatlas;package=${ANDROID_PACKAGE};` +
            `S.browser_fallback_url=${encodeURIComponent(fallbackUrl)};end`;
          openLink(intent);
          setTimeout(() => emit({ appOpening: false }), 800);
          return;
        }
        let launched = false;
        const onVisibility = (): void => {
          if (document.visibilityState === 'hidden') launched = true;
        };
        document.addEventListener('visibilitychange', onVisibility);
        openLink(`tripatlas://open?${query}`);
        setTimeout(() => {
          document.removeEventListener('visibilitychange', onVisibility);
          emit({ appOpening: false });
          if (!launched && document.visibilityState === 'visible') {
            downloadSelected();
          }
        }, APP_FALLBACK_DELAY_MS);
      } catch (cause) {
        emit({
          appOpening: false,
          error: cause instanceof Error ? `无法打开 App：${cause.message}` : '无法打开 App，请直接下载安装包。',
        });
      }
    },
  };
}

/** 浏览器环境默认单例（供 Web 服务注入）。 */
export function createDefaultWebClientDownloadService(
  config: ClientDownloadConfig,
): ClientDownloadServices {
  return createWebClientDownloadService(config, {
    apiOrigin: () => API_BASE_URL,
    appLinkUrl: readConfiguredAppLinkUrl,
  });
}
