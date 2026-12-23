import { registerPlugin } from '@capacitor/core';
import {
  SYNC_DEFAULTS,
  SyncTransportError,
  type SyncBlobDownloadResult,
  type SyncPort,
  type SyncTransport,
  type SyncTransportRequest,
  type SyncTransportResponse,
} from '@tripatlas/core';

import { base64ToBytes, bytesToBase64 } from './attachmentFileStore.js';

/** 原生 `TriAtlasSyncHttp` 插件桥接形状（便于测试替换）。 */
export interface NativeSyncHttpBridge {
  request(options: {
    requestId: string;
    url: string;
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    headers: Record<string, string>;
    bodyBase64?: string;
    responseBinary?: boolean;
    timeoutMs: number;
    maxResponseBytes: number;
    allowInsecureLocalhost: boolean;
  }): Promise<{
    status: number;
    headers?: Record<string, string>;
    bodyText?: string;
    bodyBase64?: string;
  }>;
  cancel?(options: { requestId: string }): Promise<void> | void;
}

interface NativeSyncHttpPlugin extends NativeSyncHttpBridge {
  request: NativeSyncHttpBridge['request'];
  cancel: NonNullable<NativeSyncHttpBridge['cancel']>;
}

function defaultBridge(): NativeSyncHttpBridge {
  return registerPlugin<NativeSyncHttpPlugin>('TriAtlasSyncHttp');
}

export interface NativeSyncTransportOptions {
  /** 可注入的原生桥（测试替身）；默认使用 Capacitor 注册的 `TriAtlasSyncHttp`。 */
  readonly bridge?: NativeSyncHttpBridge;
  /** 仅调试：显式允许 http://localhost|127.0.0.1|::1，生产构建必须为 false。 */
  readonly allowInsecureLocalhost?: boolean;
  /** 解析当前活动设备凭证 token，仅用于 `auth: 'device'` 请求的 Authorization 头。 */
  readonly getDeviceToken?: () => Promise<string | null>;
  /** 同步协议版本头值，与协议协商的 `client_version` 使用同一来源。 */
  readonly clientVersion?: string;
  readonly defaultTimeoutMs?: number;
  readonly defaultMaxResponseBytes?: number;
}

export interface MobileSyncTransport extends SyncTransport {
  /** 由组合根在 `SyncPort.connect(url)` 前设置；空字符串表示尚未连接。 */
  setBaseUrl(url: string): void;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function createAbortError(): Error {
  const error = new Error('同步请求已取消');
  error.name = 'AbortError';
  return error;
}

function errorCodeOf(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && code.length > 0 ? code : null;
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error) return error;
  return '未知网络错误';
}

function normalizeHeaders(input: Readonly<Record<string, string>> | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!input) return result;
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === 'string') result[key] = value;
  }
  return result;
}

function findHeaderKey(headers: Record<string, string>, name: string): string | null {
  const target = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) return key;
  }
  return null;
}

function removeHeader(headers: Record<string, string>, name: string): void {
  const key = findHeaderKey(headers, name);
  if (key !== null) delete headers[key];
}

function validateBaseUrl(raw: string, allowInsecureLocalhost: boolean): URL {
  const text = raw.trim();
  if (!text) throw new SyncTransportError('尚未配置同步服务器地址', { code: 'NETWORK_UNAVAILABLE' });
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch (error) {
    throw new SyncTransportError('同步服务器地址格式不正确', { code: 'INVALID_SERVER_URL', cause: error });
  }
  if (parsed.username || parsed.password) {
    throw new SyncTransportError('同步服务器地址不能包含账号或密码', { code: 'INVALID_SERVER_URL' });
  }
  if (parsed.protocol === 'https:') return parsed;
  if (
    parsed.protocol === 'http:' &&
    allowInsecureLocalhost &&
    LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  ) {
    return parsed;
  }
  throw new SyncTransportError('同步请求必须使用 HTTPS（仅调试时允许本机 localhost）', {
    code: 'INVALID_SERVER_URL',
  });
}

function normalizeBaseUrl(raw: string, allowInsecureLocalhost: boolean): string {
  const parsed = validateBaseUrl(raw, allowInsecureLocalhost);
  return parsed.origin;
}

function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/**
 * 原生 HTTPS 同步传输（`TriAtlasSyncHttp` 插件）。
 *
 * - 仅 HTTPS；调试 localhost 的 HTTP 例外必须显式开启。
 * - 只访问当前 baseUrl 同源下的相对路径；原生层禁止跟随重定向且不转发鉴权头。
 * - 响应有界读取：超过 maxResponseBytes 以 `SYNC_RESPONSE_TOO_LARGE` 失败，不截断。
 * - `auth: 'device'` 自动解析当前活动设备凭证并附加 Authorization；`auth: 'none'` 移除鉴权头。
 */
export function createNativeSyncTransport(options: NativeSyncTransportOptions = {}): MobileSyncTransport {
  const bridge = options.bridge ?? defaultBridge();
  const allowInsecureLocalhost = options.allowInsecureLocalhost === true;
  const clientVersion = options.clientVersion?.trim() ?? '';
  const defaultTimeoutMs = options.defaultTimeoutMs ?? SYNC_DEFAULTS.requestTimeoutMs;
  const defaultMaxResponseBytes = options.defaultMaxResponseBytes ?? SYNC_DEFAULTS.maxResponseBytes;
  let baseUrl = '';

  function setBaseUrl(url: string): void {
    const trimmed = url.trim();
    if (!trimmed) {
      baseUrl = '';
      return;
    }
    baseUrl = normalizeBaseUrl(trimmed, allowInsecureLocalhost);
  }

  function resolveTarget(request: SyncTransportRequest): URL {
    if (!baseUrl) throw new SyncTransportError('尚未配置同步服务器地址', { code: 'NETWORK_UNAVAILABLE' });
    if (!request.path.startsWith('/') || request.path.startsWith('//') || request.path.includes('\\')) {
      throw new SyncTransportError('同步请求路径必须是同源相对路径', { code: 'FORBIDDEN' });
    }
    let target: URL;
    try {
      target = new URL(request.path, baseUrl);
    } catch (error) {
      throw new SyncTransportError('同步请求路径不合法', { code: 'FORBIDDEN', cause: error });
    }
    if (target.origin !== baseUrl) {
      throw new SyncTransportError('同步请求不能访问其他来源', { code: 'FORBIDDEN' });
    }
    if (request.query) {
      for (const [key, value] of Object.entries(request.query)) {
        target.searchParams.set(key, value);
      }
    }
    return target;
  }

  async function resolveHeaders(request: SyncTransportRequest): Promise<Record<string, string>> {
    const headers = normalizeHeaders(request.headers);
    if (clientVersion && findHeaderKey(headers, 'x-tripatlas-client-version') === null) {
      headers['x-tripatlas-client-version'] = clientVersion;
    }
    if (request.auth === 'none') {
      removeHeader(headers, 'authorization');
    } else if (request.auth === 'device') {
      if (findHeaderKey(headers, 'authorization') === null && options.getDeviceToken) {
        const token = await options.getDeviceToken();
        if (token) headers['Authorization'] = `Bearer ${token}`;
      }
    }
    return headers;
  }

  async function invoke(
    request: SyncTransportRequest,
  ): Promise<{ status: number; headers: Record<string, string>; bodyText?: string; bodyBase64?: string }> {
    if (request.json !== undefined && request.body !== undefined) {
      throw new SyncTransportError('同步请求不能同时携带 JSON 与二进制请求体', { code: 'UNKNOWN' });
    }
    const target = resolveTarget(request);
    const headers = await resolveHeaders(request);
    if (request.json !== undefined && findHeaderKey(headers, 'content-type') === null) {
      headers['Content-Type'] = 'application/json';
    }
    if (request.body !== undefined && findHeaderKey(headers, 'content-type') === null) {
      headers['Content-Type'] = request.body.contentType;
    }

    let bodyBase64: string | undefined;
    if (request.json !== undefined) {
      bodyBase64 = bytesToBase64(encodeUtf8(JSON.stringify(request.json)));
    } else if (request.body !== undefined) {
      bodyBase64 = bytesToBase64(request.body.bytes);
    }

    const responseBinary = request.responseShape === 'binary';
    const requestId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `sync-${Date.now()}-${Math.random().toString(36).slice(2)}`;

    if (request.signal?.aborted) throw createAbortError();

    let removeAbort: (() => void) | null = null;
    let abortReject: ((reason: Error) => void) | null = null;
    const abortPromise = new Promise<never>((_, reject) => {
      abortReject = reject;
    });
    const onAbort = (): void => {
      try {
        void bridge.cancel?.({ requestId });
      } catch {
        // 取消是尽力而为，仍立即以 AbortError 结束本地等待。
      }
      abortReject?.(createAbortError());
    };
    if (request.signal) {
      request.signal.addEventListener('abort', onAbort, { once: true });
      removeAbort = () => request.signal?.removeEventListener('abort', onAbort);
    }

    try {
      const call = bridge.request({
        requestId,
        url: target.toString(),
        method: request.method,
        headers,
        ...(bodyBase64 !== undefined ? { bodyBase64 } : {}),
        responseBinary,
        timeoutMs: request.timeoutMs ?? defaultTimeoutMs,
        maxResponseBytes: request.maxResponseBytes ?? defaultMaxResponseBytes,
        allowInsecureLocalhost,
      });
      const response = await (request.signal ? Promise.race([call, abortPromise]) : call);
      return {
        status: response.status,
        headers: normalizeHeaders(response.headers),
        ...(response.bodyText !== undefined ? { bodyText: response.bodyText } : {}),
        ...(response.bodyBase64 !== undefined ? { bodyBase64: response.bodyBase64 } : {}),
      };
    } catch (error) {
      if (error instanceof SyncTransportError) throw error;
      if (error instanceof Error && error.name === 'AbortError') throw error;
      const code = errorCodeOf(error);
      if (code === 'CANCELLED') throw createAbortError();
      if (code === 'TIMEOUT') {
        throw new SyncTransportError('同步请求超时，请稍后重试', { code: 'NETWORK_UNAVAILABLE', cause: error });
      }
      if (code === 'TLS_ERROR') {
        throw new SyncTransportError('TLS 证书校验失败，无法建立安全连接', { code: 'TLS_ERROR', cause: error });
      }
      if (code === 'SYNC_RESPONSE_TOO_LARGE') {
        throw new SyncTransportError('同步响应超过大小上限', {
          code: 'SYNC_RESPONSE_TOO_LARGE',
          cause: error,
        });
      }
      if (code === 'REDIRECT_BLOCKED') {
        throw new SyncTransportError('同步服务器返回重定向，已拒绝跟随', { code: 'REDIRECT_BLOCKED', cause: error });
      }
      if (code === 'INSECURE_TRANSPORT' || code === 'INVALID_URL') {
        throw new SyncTransportError('同步服务器地址不合法或未使用 HTTPS', {
          code: 'INVALID_SERVER_URL',
          cause: error,
        });
      }
      throw new SyncTransportError(`网络请求失败：${errorMessageOf(error)}`, {
        code: 'NETWORK_UNAVAILABLE',
        cause: error,
      });
    } finally {
      removeAbort?.();
    }
  }

  async function send(request: SyncTransportRequest): Promise<SyncTransportResponse> {
    const response = await invoke(request);
    const headers = response.headers;
    if (request.responseShape === 'binary') {
      const bytes =
        response.bodyBase64 && response.bodyBase64.length > 0
          ? base64ToBytes(response.bodyBase64)
          : new Uint8Array(0);
      return { status: response.status, bytes, headers };
    }
    let json: unknown;
    if (typeof response.bodyText === 'string' && response.bodyText.length > 0) {
      try {
        json = JSON.parse(response.bodyText);
      } catch {
        // 非 JSON 错误正文保留状态码，由协调器按 HTTP 状态分类。
        json = undefined;
      }
    }
    return { status: response.status, ...(json !== undefined ? { json } : {}), headers };
  }

  async function download(request: SyncTransportRequest): Promise<SyncBlobDownloadResult> {
    const response = await invoke({ ...request, responseShape: 'binary' });
    const headerKey = findHeaderKey(response.headers, 'content-type');
    const rawMime = headerKey ? response.headers[headerKey] : undefined;
    const mimeType = rawMime ? rawMime.split(';')[0]?.trim() || null : null;
    const bytes =
      response.bodyBase64 && response.bodyBase64.length > 0
        ? base64ToBytes(response.bodyBase64)
        : undefined;
    return { status: response.status, ...(bytes ? { bytes } : {}), mimeType };
  }

  return {
    get baseUrl() {
      return baseUrl;
    },
    setBaseUrl,
    send,
    download,
  };
}

export interface FetchSyncTransportOptions {
  /** 仅调试：显式允许 http://localhost 等回环地址。 */
  readonly allowInsecureLocalhost?: boolean;
  readonly getDeviceToken?: () => Promise<string | null>;
  /** 同步协议版本头值，与协议协商的 `client_version` 使用同一来源。 */
  readonly clientVersion?: string;
  readonly defaultTimeoutMs?: number;
  readonly defaultMaxResponseBytes?: number;
  /** 测试注入；默认使用全局 fetch（仅开发回退使用）。 */
  readonly fetchImpl?: typeof fetch;
}

/**
 * WebView fetch 同步传输（仅开发回退）。
 *
 * 正式包只使用原生 `TriAtlasSyncHttp`；该实现遵守同样的路径/TLS/鉴权头/响应上限约束，
 * 用于浏览器开发调试或原生通道遇到明确网络错误时的开发期回退。
 */
export function createFetchSyncTransport(options: FetchSyncTransportOptions = {}): MobileSyncTransport {
  const allowInsecureLocalhost = options.allowInsecureLocalhost === true;
  const clientVersion = options.clientVersion?.trim() ?? '';
  const defaultTimeoutMs = options.defaultTimeoutMs ?? SYNC_DEFAULTS.requestTimeoutMs;
  const defaultMaxResponseBytes = options.defaultMaxResponseBytes ?? SYNC_DEFAULTS.maxResponseBytes;
  let baseUrl = '';

  function setBaseUrl(url: string): void {
    const trimmed = url.trim();
    if (!trimmed) {
      baseUrl = '';
      return;
    }
    baseUrl = normalizeBaseUrl(trimmed, allowInsecureLocalhost);
  }

  function resolveTarget(request: SyncTransportRequest): URL {
    if (!baseUrl) throw new SyncTransportError('尚未配置同步服务器地址', { code: 'NETWORK_UNAVAILABLE' });
    if (!request.path.startsWith('/') || request.path.startsWith('//') || request.path.includes('\\')) {
      throw new SyncTransportError('同步请求路径必须是同源相对路径', { code: 'FORBIDDEN' });
    }
    let target: URL;
    try {
      target = new URL(request.path, baseUrl);
    } catch (error) {
      throw new SyncTransportError('同步请求路径不合法', { code: 'FORBIDDEN', cause: error });
    }
    if (target.origin !== baseUrl) {
      throw new SyncTransportError('同步请求不能访问其他来源', { code: 'FORBIDDEN' });
    }
    if (request.query) {
      for (const [key, value] of Object.entries(request.query)) target.searchParams.set(key, value);
    }
    return target;
  }

  async function resolveHeaders(request: SyncTransportRequest): Promise<Record<string, string>> {
    const headers = normalizeHeaders(request.headers);
    if (clientVersion && findHeaderKey(headers, 'x-tripatlas-client-version') === null) {
      headers['x-tripatlas-client-version'] = clientVersion;
    }
    if (request.auth === 'none') {
      removeHeader(headers, 'authorization');
    } else if (request.auth === 'device') {
      if (findHeaderKey(headers, 'authorization') === null && options.getDeviceToken) {
        const token = await options.getDeviceToken();
        if (token) headers.Authorization = `Bearer ${token}`;
      }
    }
    return headers;
  }

  async function perform(request: SyncTransportRequest): Promise<{
    status: number;
    headers: Record<string, string>;
    bytes: Uint8Array;
  }> {
    if (request.json !== undefined && request.body !== undefined) {
      throw new SyncTransportError('同步请求不能同时携带 JSON 与二进制请求体', { code: 'UNKNOWN' });
    }
    const target = resolveTarget(request);
    const headers = await resolveHeaders(request);
    let body: BodyInit | undefined;
    if (request.json !== undefined) {
      if (findHeaderKey(headers, 'content-type') === null) headers['Content-Type'] = 'application/json';
      body = JSON.stringify(request.json);
    } else if (request.body !== undefined) {
      if (findHeaderKey(headers, 'content-type') === null) headers['Content-Type'] = request.body.contentType;
      body = request.body.bytes as unknown as BodyInit;
    }
    if (request.signal?.aborted) throw createAbortError();

    const controller = new AbortController();
    let timedOut = false;
    const timeoutMs = Math.max(1, Math.min(request.timeoutMs ?? defaultTimeoutMs, 600_000));
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onAbort = (): void => controller.abort();
    request.signal?.addEventListener('abort', onAbort, { once: true });
    const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    const maxBytes = Math.max(0, request.maxResponseBytes ?? defaultMaxResponseBytes);
    try {
      let response: Response;
      try {
        response = await fetchImpl(target.toString(), {
          method: request.method,
          headers,
          body,
          signal: controller.signal,
          redirect: 'manual',
          credentials: 'omit',
        });
      } catch (error) {
        if (request.signal?.aborted) throw createAbortError();
        if (timedOut) {
          throw new SyncTransportError('同步请求超时，请稍后重试', { code: 'NETWORK_UNAVAILABLE', cause: error });
        }
        const message = error instanceof Error ? error.message : String(error);
        throw new SyncTransportError(`网络请求失败：${message}`, { code: 'NETWORK_UNAVAILABLE', cause: error });
      }
      if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
        throw new SyncTransportError('同步服务器返回重定向，已拒绝跟随', { code: 'REDIRECT_BLOCKED' });
      }
      const declaredLength = Number(response.headers.get('content-length'));
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        throw new SyncTransportError('同步响应超过大小上限', { code: 'SYNC_RESPONSE_TOO_LARGE' });
      }
      let bytes: Uint8Array;
      try {
        bytes = await readFetchBody(response, maxBytes, request.signal);
      } catch (error) {
        if (request.signal?.aborted) throw createAbortError();
        if (timedOut) {
          throw new SyncTransportError('同步请求超时，请稍后重试', { code: 'NETWORK_UNAVAILABLE', cause: error });
        }
        throw error;
      }
      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        responseHeaders[key.toLowerCase()] = value;
      });
      return { status: response.status, headers: responseHeaders, bytes };
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', onAbort);
    }
  }

  async function readFetchBody(
    response: Response,
    maxBytes: number,
    signal: AbortSignal | undefined,
  ): Promise<Uint8Array> {
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new SyncTransportError('同步响应超过大小上限', { code: 'SYNC_RESPONSE_TOO_LARGE' });
          }
          chunks.push(value);
        }
      } catch (error) {
        if (signal?.aborted) throw createAbortError();
        throw error;
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return merged;
    }
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
      throw new SyncTransportError('同步响应超过大小上限', { code: 'SYNC_RESPONSE_TOO_LARGE' });
    }
    return buffer;
  }

  async function download(request: SyncTransportRequest): Promise<SyncBlobDownloadResult> {
    const response = await perform({ ...request, responseShape: 'binary' });
    const rawMime = response.headers['content-type'];
    const mimeType = rawMime ? rawMime.split(';')[0]?.trim() || null : null;
    return {
      status: response.status,
      ...(response.bytes.byteLength > 0 ? { bytes: response.bytes } : {}),
      mimeType,
    };
  }

  async function send(request: SyncTransportRequest): Promise<SyncTransportResponse> {
    const response = await perform(request);
    if (request.responseShape === 'binary') {
      return { status: response.status, bytes: response.bytes, headers: response.headers };
    }
    let json: unknown;
    const text = new TextDecoder().decode(response.bytes);
    if (text.length > 0) {
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
    }
    return { status: response.status, ...(json !== undefined ? { json } : {}), headers: response.headers };
  }

  return {
    get baseUrl() {
      return baseUrl;
    },
    setBaseUrl,
    send,
    download,
  };
}

/** 仅当原生通道报明确网络/CORS/插件不可用错误时才回退 WebView fetch；证书、上限、超时与策略错误不回退。 */
function isExplicitDevNetworkFailure(error: unknown): boolean {
  if (!(error instanceof SyncTransportError) || error.code !== 'NETWORK_UNAVAILABLE') return false;
  return /Failed to fetch|NetworkError|CORS|ECONNREFUSED|ECONNRESET|ENOTFOUND|ENETUNREACH|ERR_|Unable to resolve host|not implemented/i.test(
    error.message,
  );
}

/**
 * 开发期回退包装：原生通道为主，仅在明确网络/CORS 失败时尝试 WebView fetch。
 * 正式构建不应调用（组合根以 `import.meta.env.DEV` 门控）。
 */
export function withDevFetchFallback(
  primary: MobileSyncTransport,
  fallback: MobileSyncTransport,
): MobileSyncTransport {
  const setBaseUrl = (url: string): void => {
    const previous = primary.baseUrl;
    primary.setBaseUrl(url);
    try {
      fallback.setBaseUrl(url);
    } catch (error) {
      primary.setBaseUrl(previous);
      throw error;
    }
  };
  async function run<T>(call: (transport: MobileSyncTransport) => Promise<T>): Promise<T> {
    try {
      return await call(primary);
    } catch (error) {
      if (!isExplicitDevNetworkFailure(error)) throw error;
      try {
        return await call(fallback);
      } catch (fallbackError) {
        const fallbackMessage =
          fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
        const originalMessage = error instanceof Error ? error.message : String(error);
        throw new SyncTransportError(`${originalMessage}；WebView 回退失败：${fallbackMessage}`, {
          code: 'NETWORK_UNAVAILABLE',
          cause: fallbackError,
        });
      }
    }
  }
  return {
    get baseUrl() {
      return primary.baseUrl;
    },
    setBaseUrl,
    send: (request) => run((transport) => transport.send(request)),
    download: (request) => run((transport) => transport.download(request)),
  };
}

/**
 * 让 `SyncPort.connect(url)` 与传输层的 `baseUrl` 保持同步：
 * 先校验并设置传输 baseUrl，再调用端口 connect；连接失败回退传输 baseUrl。
 */
export function bindTransportToSyncPort(port: SyncPort, transport: MobileSyncTransport): SyncPort {
  return {
    ...port,
    async connect(url: string) {
      const previous = transport.baseUrl;
      transport.setBaseUrl(url);
      try {
        return await port.connect(url);
      } catch (error) {
        try {
          transport.setBaseUrl(previous);
        } catch {
          // 回退失败不覆盖原始错误。
        }
        throw error;
      }
    },
  };
}
