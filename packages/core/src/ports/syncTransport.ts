/**
 * 同步传输端口（客户端协调器的唯一网络出口）。
 *
 * 只定义请求/响应形状与传输级错误；具体是原生 HTTPS 插件还是 WebView fetch 由端侧适配器实现。
 * 本文件为纯类型 + 一个错误类，不依赖 Node / DOM / React / MUI，也不导入 `@tripatlas/sync`。
 */
import type { SyncTransportErrorCode } from '../sync/errorCopy.js';

/** 上传体：blob 原始字节（实现侧可流式读取，不得转成字符串）。 */
export interface SyncBinaryBody {
  readonly bytes: Uint8Array;
  readonly contentType: string;
  readonly sha256: string;
  readonly byteSize: number;
}

/** 鉴权模式：无、Web 会话（设备管理）、设备凭证（同步端点）。 */
export type SyncAuthMode = 'none' | 'session' | 'device';

/** 一次同步请求。 */
export interface SyncTransportRequest {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** 相对服务端根的路径，形如 `/api/sync/v1/push`；实现拒绝跨源绝对地址。 */
  readonly path: string;
  readonly query?: Readonly<Record<string, string>>;
  /** JSON 请求体，与 `body` 互斥。 */
  readonly json?: unknown;
  readonly body?: SyncBinaryBody;
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  /** 响应体上限；超出以 `SYNC_RESPONSE_TOO_LARGE` 失败，不截断。 */
  readonly maxResponseBytes?: number;
  readonly responseShape?: 'json' | 'binary';
  readonly auth: SyncAuthMode;
  readonly signal?: AbortSignal;
}

/** 一次同步响应：HTTP 状态码原样返回，传输级失败才抛错。 */
export interface SyncTransportResponse {
  readonly status: number;
  readonly json?: unknown;
  readonly bytes?: Uint8Array;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface SyncTransportErrorOptions {
  readonly code: SyncTransportErrorCode;
  readonly retryAfterMs?: number;
  readonly cause?: unknown;
}

/**
 * 传输层失败（HTTP 状态码不在这里，由协调器统一分类）。
 *
 * - `code` 只描述传输级失败（网络不可用、限流、服务端错误、未知）；
 * - `retryAfterMs` 用于 429 的服务端提示（真正夹取交给退避策略）。
 */
export class SyncTransportError extends Error {
  readonly code: SyncTransportErrorCode;
  readonly retryAfterMs?: number;

  constructor(message: string, options: SyncTransportErrorOptions) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'SyncTransportError';
    this.code = options.code;
    if (options.retryAfterMs !== undefined) {
      this.retryAfterMs = options.retryAfterMs;
    }
  }
}

export interface SyncBlobDownloadResult {
  readonly status: number;
  readonly bytes?: Uint8Array;
  readonly mimeType: string | null;
}

/**
 * 同步传输端口。
 *
 * 实现约定：
 * - `baseUrl` 由 `connect()` 配置；必须 TLS-only（调试 localhost 例外由实现侧开关）；
 * - `send` 仅传输级失败抛 `SyncTransportError`，HTTP 状态码原样返回；
 * - `download` 返回字节与 MIME，响应头不暴露文件名。
 */
export interface SyncTransport {
  readonly baseUrl: string;
  send(request: SyncTransportRequest): Promise<SyncTransportResponse>;
  download(request: SyncTransportRequest): Promise<SyncBlobDownloadResult>;
  close?(): Promise<void>;
}
