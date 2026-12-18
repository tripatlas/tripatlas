/**
 * 同步传输测试替身（仅测试目录，不进生产导出）。
 *
 * 记录全部请求，按「方法 + 路径」或纯路径匹配应答器，可顺序返回多条响应，用于同步协调器测试。
 */
import type {
  SyncBlobDownloadResult,
  SyncTransport,
  SyncTransportRequest,
  SyncTransportResponse,
} from '../../../src/ports/syncTransport.js';
import { SyncTransportError } from '../../../src/ports/syncTransport.js';

export type FakeRouteHandler = (
  request: SyncTransportRequest,
) => SyncTransportResponse | Promise<SyncTransportResponse>;

export type FakeDownloadHandler = (
  request: SyncTransportRequest,
) => SyncBlobDownloadResult | Promise<SyncBlobDownloadResult>;

interface RouteEntry {
  readonly handler: FakeRouteHandler;
}

/** 默认协议协商响应（未显式配置 `/protocol` 时使用）。 */
export function defaultProtocolResponse(): SyncTransportResponse {
  return {
    status: 200,
    json: {
      instance_id: 'inst-test',
      protocol_version: 1,
      merge_rules_version: 1,
      min_client_version: '0.1.0',
      max_storage_bytes: 10_000_000,
      max_blobs: 1_000,
    },
  };
}

export class FakeSyncTransport implements SyncTransport {
  readonly baseUrl: string;
  readonly requests: SyncTransportRequest[] = [];
  readonly downloadRequests: SyncTransportRequest[] = [];
  private readonly routes = new Map<string, RouteEntry[]>();
  private readonly downloadRoutes = new Map<string, FakeDownloadHandler[]>();
  private closed = false;

  constructor(options: { baseUrl?: string } = {}) {
    this.baseUrl = options.baseUrl ?? 'https://sync.test';
  }

  /** 注册一次性/顺序应答（按注册顺序消费，耗尽后复用最后一条）。 */
  on(method: SyncTransportRequest['method'], path: string, handler: FakeRouteHandler): this {
    const key = this.routeKey(method, path);
    const list = this.routes.get(key) ?? [];
    list.push({ handler });
    this.routes.set(key, list);
    return this;
  }

  /** 便捷：为 GET 路径注册应答。 */
  onGet(path: string, handler: FakeRouteHandler): this {
    return this.on('GET', path, handler);
  }

  /** 便捷：为 POST 路径注册应答。 */
  onPost(path: string, handler: FakeRouteHandler): this {
    return this.on('POST', path, handler);
  }

  onDownload(method: SyncTransportRequest['method'], path: string, handler: FakeDownloadHandler): this {
    const key = this.routeKey(method, path);
    const list = this.downloadRoutes.get(key) ?? [];
    list.push(handler);
    this.downloadRoutes.set(key, list);
    return this;
  }

  /** 查询某个路径被调用的次数。 */
  count(method: SyncTransportRequest['method'], path: string): number {
    return this.requests.filter((req) => req.method === method && req.path === path).length;
  }

  get closedFlag(): boolean {
    return this.closed;
  }

  async send(request: SyncTransportRequest): Promise<SyncTransportResponse> {
    this.requests.push(request);
    const key = this.routeKey(request.method, request.path);
    const fromMethod = this.routes.get(key);
    if (fromMethod && fromMethod.length > 0) {
      return this.consume(fromMethod)(request);
    }
    const fromPath = this.routes.get(request.path);
    if (fromPath && fromPath.length > 0) {
      return this.consume(fromPath)(request);
    }
    if (request.path.endsWith('/protocol')) {
      return defaultProtocolResponse();
    }
    throw new SyncTransportError(`未配置的测试路由：${request.method} ${request.path}`, {
      code: 'UNKNOWN',
    });
  }

  async download(request: SyncTransportRequest): Promise<SyncBlobDownloadResult> {
    this.downloadRequests.push(request);
    const key = this.routeKey(request.method, request.path);
    const handlers = this.downloadRoutes.get(key);
    const handler = handlers && handlers.length > 0 ? handlers.shift() : undefined;
    if (!handler) {
      throw new SyncTransportError(`未配置的测试下载路由：${request.method} ${request.path}`, {
        code: 'UNKNOWN',
      });
    }
    return handler(request);
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  private consume(list: RouteEntry[]): FakeRouteHandler {
    const entry = list.length > 1 ? list.shift() : list[0];
    if (!entry) {
      throw new SyncTransportError('测试路由为空', { code: 'UNKNOWN' });
    }
    return entry.handler;
  }

  private routeKey(method: SyncTransportRequest['method'], path: string): string {
    return `${method} ${path}`;
  }
}
