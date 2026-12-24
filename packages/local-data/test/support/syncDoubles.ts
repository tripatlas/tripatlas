/**
 * 本地同步测试替身（仅测试目录，不进生产导出）。
 *
 * 提供：内存凭证存储、可注入时钟/随机、可编程的假服务端传输（protocol/push/pull/snapshot/bind）。
 * 协调器与 SyncPort 测试复用本模块，避免各处重复造桩。
 */
import type {
  SyncBlobDownloadResult,
  SyncCredentialScope,
  SyncCredentialStore,
  SyncDeviceCredentialRecord,
  SyncSessionRecord,
  SyncTransport,
  SyncTransportRequest,
  SyncTransportResponse,
} from '@tripatlas/core';
import { SyncTransportError } from '@tripatlas/core';

/** 固定步长时钟：每次 `nowIso()` 前进 `stepMs`，测试可完全确定。 */
export function createSequenceClock(startIso = '2026-01-01T00:00:00.000Z', stepMs = 1_000): { nowIso(): string } {
  let current = new Date(startIso).getTime();
  let first = true;
  return {
    nowIso(): string {
      if (first) {
        first = false;
        return new Date(current).toISOString();
      }
      current += stepMs;
      return new Date(current).toISOString();
    },
  };
}

/** 固定随机源（返回常量，便于退避确定化）。 */
export function createFixedRandom(value = 0.5): () => number {
  return () => value;
}

function scopeKey(scope: SyncCredentialScope): string {
  return `${scope.instanceId}::${scope.spaceId?.trim() ?? ''}::${scope.accountId}`;
}

/** 内存凭证存储（设备凭证 + 会话 + 撤销标记）。 */
export class InMemorySyncCredentialStore implements SyncCredentialStore {
  private readonly deviceRecords = new Map<string, SyncDeviceCredentialRecord>();
  private readonly sessionRecords = new Map<string, SyncSessionRecord>();

  async read(scope: SyncCredentialScope): Promise<SyncDeviceCredentialRecord | null> {
    return this.deviceRecords.get(scopeKey(scope)) ?? null;
  }

  async write(record: SyncDeviceCredentialRecord): Promise<void> {
    this.deviceRecords.set(scopeKey(record.scope), record);
  }

  async markRevoked(input: { scope: SyncCredentialScope; revokedAt: string }): Promise<void> {
    const key = scopeKey(input.scope);
    const current = this.deviceRecords.get(key);
    if (!current) return;
    this.deviceRecords.set(key, { ...current, state: 'revoked', revokedAt: input.revokedAt });
  }

  async readSession(scope: SyncCredentialScope): Promise<SyncSessionRecord | null> {
    return this.sessionRecords.get(scopeKey(scope)) ?? null;
  }

  async writeSession(record: SyncSessionRecord): Promise<void> {
    this.sessionRecords.set(scopeKey(record.scope), record);
  }

  async clearSyncCredentials(scope?: SyncCredentialScope): Promise<number> {
    if (!scope) {
      const count = this.deviceRecords.size + this.sessionRecords.size;
      this.deviceRecords.clear();
      this.sessionRecords.clear();
      return count;
    }
    const key = scopeKey(scope);
    let removed = 0;
    if (this.deviceRecords.delete(key)) removed += 1;
    if (this.sessionRecords.delete(key)) removed += 1;
    return removed;
  }
}

export type FakeResponder = (request: SyncTransportRequest) => SyncTransportResponse | Promise<SyncTransportResponse>;

/** 可编程假服务端传输：按「方法 + 路径」顺序应答，记录全部请求。 */
export class FakeSyncServerTransport implements SyncTransport {
  readonly baseUrl: string;
  readonly requests: SyncTransportRequest[] = [];
  private readonly responders = new Map<string, FakeResponder[]>();

  constructor(options: { baseUrl?: string } = {}) {
    this.baseUrl = options.baseUrl ?? 'https://sync.test';
  }

  on(method: SyncTransportRequest['method'], path: string, responder: FakeResponder): this {
    const key = `${method} ${path}`;
    const list = this.responders.get(key) ?? [];
    list.push(responder);
    this.responders.set(key, list);
    return this;
  }

  onGet(path: string, responder: FakeResponder): this {
    return this.on('GET', path, responder);
  }

  onPost(path: string, responder: FakeResponder): this {
    return this.on('POST', path, responder);
  }

  onDelete(path: string, responder: FakeResponder): this {
    return this.on('DELETE', path, responder);
  }

  /** 查询某个「方法 + 路径」被调用次数。 */
  count(method: SyncTransportRequest['method'], path: string): number {
    return this.requests.filter((request) => request.method === method && request.path === path).length;
  }

  async send(request: SyncTransportRequest): Promise<SyncTransportResponse> {
    this.requests.push(request);
    const key = `${request.method} ${request.path}`;
    const list = this.responders.get(key);
    if (list && list.length > 0) {
      // 后注册者优先（便于测试覆盖默认应答）；仅一份时复用。
      const responder = list[list.length - 1];
      if (responder) return responder(request);
    }
    if (request.path.endsWith('/private-drafts/pull')) {
      const query = request.query as Record<string, unknown> | undefined;
      const since = Number(query?.['since'] ?? 0);
      return {
        status: 200,
        json: { drafts: [], nextCursor: Number.isFinite(since) ? since : 0, hasMore: false },
      };
    }
    if (request.path.endsWith('/private-drafts/push')) {
      return { status: 200, json: { results: [] } };
    }
    if (request.path.endsWith('/protocol')) {
      return {
        status: 200,
        json: {
          instance_id: 'inst-test',
          protocolVersion: 1,
          mergeRulesVersion: 1,
          minClientVersion: '0.2.0',
          quota: { max_storage_bytes: 10_000_000, max_blobs: 1_000 },
        },
      };
    }
    throw new SyncTransportError(`未配置的测试路由：${request.method} ${request.path}`, { code: 'UNKNOWN' });
  }

  async download(request: SyncTransportRequest): Promise<SyncBlobDownloadResult> {
    this.requests.push(request);
    throw new SyncTransportError(`未配置的测试下载路由：${request.method} ${request.path}`, { code: 'UNKNOWN' });
  }
}
