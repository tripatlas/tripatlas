import { describe, expect, it, vi } from 'vitest';
import {
  SyncTransportError,
  type SyncPort,
  type SyncTransportRequest,
  type SyncTransportResponse,
} from '@tripatlas/core';

import { base64ToBytes, bytesToBase64 } from '../src/adapters/attachmentFileStore.js';
import {
  bindTransportToSyncPort,
  createFetchSyncTransport,
  createNativeSyncTransport,
  withDevFetchFallback,
} from '../src/adapters/syncTransport.js';

const BASE = 'https://sync.example.test';

function ok(extra: { headers?: Record<string, string>; bodyText?: string; bodyBase64?: string } = {}) {
  return { status: 200, headers: {}, ...extra };
}

function makeRequest(overrides: Partial<SyncTransportRequest> = {}): SyncTransportRequest {
  return {
    method: 'GET',
    path: '/api/sync/v1/protocol',
    auth: 'none',
    ...overrides,
  };
}

async function expectTransportCode(promise: Promise<unknown>, code: string): Promise<SyncTransportError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(SyncTransportError);
    expect((error as SyncTransportError).code).toBe(code);
    return error as SyncTransportError;
  }
  throw new Error('期望传输失败，但请求成功返回');
}

function expectInvalidUrl(run: () => void, messagePart: string): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(SyncTransportError);
    expect((error as SyncTransportError).code).toBe('INVALID_SERVER_URL');
    expect((error as SyncTransportError).message).toContain(messagePart);
    return;
  }
  throw new Error('期望地址校验失败，但未抛错');
}

describe('移动端原生 HTTPS 同步传输', () => {
  it('只接受 HTTPS 或显式调试开关下的回环 HTTP，并去除末尾路径', () => {
    const transport = createNativeSyncTransport({ bridge: { request: vi.fn() } });
    transport.setBaseUrl(`${BASE}/ignored/`);
    expect(transport.baseUrl).toBe(BASE);

    expectInvalidUrl(() => transport.setBaseUrl('http://sync.example.test'), 'HTTPS');
    expectInvalidUrl(() => transport.setBaseUrl('http://10.0.2.2:8080'), 'HTTPS');
    expectInvalidUrl(() => transport.setBaseUrl('https://user:pass@sync.example.test'), '账号或密码');
    expectInvalidUrl(() => transport.setBaseUrl('not-a-url'), '格式不正确');

    const debug = createNativeSyncTransport({
      bridge: { request: vi.fn() },
      allowInsecureLocalhost: true,
    });
    debug.setBaseUrl('http://localhost:8787');
    expect(debug.baseUrl).toBe('http://localhost:8787');
    expectInvalidUrl(() => debug.setBaseUrl('http://192.168.1.2:8787'), 'HTTPS');
    debug.setBaseUrl('');
    expect(debug.baseUrl).toBe('');
  });

  it('构造同源 URL、查询串与 JSON 请求体，并自动附加设备凭证', async () => {
    const request = vi.fn(async () => ok({ bodyText: '{"ok":true}' }));
    const getDeviceToken = vi.fn(async () => 'device-token-1');
    const transport = createNativeSyncTransport({ bridge: { request }, getDeviceToken });
    transport.setBaseUrl(BASE);

    const response = await transport.send(
      makeRequest({
        method: 'POST',
        path: '/api/sync/v1/push',
        query: { since: '42' },
        json: { ops: [] },
        auth: 'device',
        timeoutMs: 1234,
        maxResponseBytes: 4096,
      }),
    );

    expect(response).toEqual({ status: 200, json: { ok: true }, headers: {} });
    expect(getDeviceToken).toHaveBeenCalledTimes(1);
    const args = request.mock.calls[0]?.[0];
    expect(args).toMatchObject({
      url: `${BASE}/api/sync/v1/push?since=42`,
      method: 'POST',
      responseBinary: false,
      timeoutMs: 1234,
      maxResponseBytes: 4096,
      allowInsecureLocalhost: false,
    });
    expect(args?.headers).toMatchObject({
      Authorization: 'Bearer device-token-1',
      'Content-Type': 'application/json',
    });
    expect(JSON.parse(new TextDecoder().decode(base64ToBytes(args?.bodyBase64 ?? '')))).toEqual({ ops: [] });
  });

  it('none 模式剥离 Authorization，session 模式保留调用方提供的头', async () => {
    const request = vi.fn(async () => ok({ bodyText: '{}' }));
    const transport = createNativeSyncTransport({ bridge: { request }, getDeviceToken: async () => 'dev' });
    transport.setBaseUrl(BASE);

    await transport.send(makeRequest({ auth: 'none', headers: { Authorization: 'Bearer leak' } }));
    expect(request.mock.calls[0]?.[0].headers).toEqual({});

    await transport.send(
      makeRequest({
        method: 'POST',
        path: '/api/auth/device-credentials',
        auth: 'session',
        headers: { authorization: 'Bearer session-1' },
      }),
    );
    expect(request.mock.calls[1]?.[0].headers).toEqual({ authorization: 'Bearer session-1' });
  });

  it('自动附带同步协议客户端版本头且不覆盖显式值', async () => {
    const request = vi.fn(async () => ok({ bodyText: '{}' }));
    const transport = createNativeSyncTransport({ bridge: { request }, clientVersion: '0.2.0' });
    transport.setBaseUrl(BASE);

    await transport.send(makeRequest());
    await transport.send(makeRequest({ headers: { 'x-tripatlas-client-version': '0.3.0' } }));

    expect(request.mock.calls[0]?.[0].headers['x-tripatlas-client-version']).toBe('0.2.0');
    expect(request.mock.calls[1]?.[0].headers['x-tripatlas-client-version']).toBe('0.3.0');
  });

  it('上传二进制 blob 并使用二进制响应与 MIME 下载', async () => {
    const bytes = new Uint8Array([1, 2, 3, 250]);
    const encoded = bytesToBase64(bytes);
    const request = vi.fn(async () => ok({ headers: { 'Content-Type': 'image/png; charset=binary' }, bodyBase64: encoded }));
    const transport = createNativeSyncTransport({ bridge: { request } });
    transport.setBaseUrl(BASE);

    await transport.send(
      makeRequest({
        method: 'POST',
        path: '/api/sync/v1/bind/s1/blobs',
        auth: 'device',
        headers: { Authorization: 'Bearer dev' },
        body: { bytes, contentType: 'application/octet-stream', sha256: 'abc', byteSize: bytes.byteLength },
      }),
    );
    const upload = request.mock.calls[0]?.[0];
    expect(upload?.headers['Content-Type']).toBe('application/octet-stream');
    expect(base64ToBytes(upload?.bodyBase64 ?? '')).toEqual(bytes);
    expect(upload?.responseBinary).toBe(false);

    request.mockClear();
    const binarySend = await transport.send(
      makeRequest({ path: '/api/sync/v1/snapshot', responseShape: 'binary', auth: 'device', headers: { Authorization: 'Bearer dev' } }),
    );
    expect(binarySend.bytes).toEqual(bytes);
    expect(request.mock.calls[0]?.[0].responseBinary).toBe(true);

    const downloaded = await transport.download(makeRequest({ path: '/api/sync/v1/blobs/sha', auth: 'device' }));
    expect(downloaded).toEqual({ status: 200, bytes, mimeType: 'image/png' });
  });

  it('拒绝跨源或畸形路径与同传 JSON+二进制请求体', async () => {
    const request = vi.fn(async () => ok({ bodyText: '{}' }));
    const transport = createNativeSyncTransport({ bridge: { request } });
    transport.setBaseUrl(BASE);

    for (const path of ['https://evil.example/x', '//evil.example/x', '/api/..\\evil', 'api/sync']) {
      await expectTransportCode(transport.send(makeRequest({ path })), 'FORBIDDEN');
    }
    await expectTransportCode(
      transport.send(
        makeRequest({
          method: 'POST',
          path: '/api/sync/v1/push',
          json: {},
          body: { bytes: new Uint8Array(0), contentType: 'a/b', sha256: '', byteSize: 0 },
        }),
      ),
      'UNKNOWN',
    );
    expect(request).not.toHaveBeenCalled();
  });

  it('HTTP 状态码原样返回；非 JSON 正文保留状态码且不伪造 json', async () => {
    const request = vi.fn(async () => ({ status: 503, headers: {}, bodyText: '<html>down</html>' }));
    const transport = createNativeSyncTransport({ bridge: { request } });
    transport.setBaseUrl(BASE);

    const result: SyncTransportResponse = await transport.send(makeRequest());
    expect(result).toEqual({ status: 503, headers: {} });
    expect('json' in result).toBe(false);
  });

  it('把原生传输错误映射为稳定错误码与可读文案', async () => {
    const cases: Array<[unknown, string, string]> = [
      [{ code: 'TIMEOUT' }, 'NETWORK_UNAVAILABLE', '超时'],
      [{ code: 'TLS_ERROR' }, 'TLS_ERROR', 'TLS 证书校验失败'],
      [{ code: 'SYNC_RESPONSE_TOO_LARGE' }, 'SYNC_RESPONSE_TOO_LARGE', '超过大小上限'],
      [{ code: 'REDIRECT_BLOCKED' }, 'REDIRECT_BLOCKED', '重定向'],
      [{ code: 'INSECURE_TRANSPORT' }, 'INVALID_SERVER_URL', 'HTTPS'],
      [new Error('ECONNREFUSED'), 'NETWORK_UNAVAILABLE', '网络请求失败'],
    ];
    for (const [failure, code, message] of cases) {
      const transport = createNativeSyncTransport({
        bridge: {
          request: vi.fn(async () => {
            throw failure;
          }),
        },
      });
      transport.setBaseUrl(BASE);
      const error = await expectTransportCode(transport.send(makeRequest()), code);
      expect(error.message).toContain(message);
    }
  });

  it('AbortSignal 预先取消或请求中取消时停止等待并通知原生层', async () => {
    const cancel = vi.fn();
    const pending = new Promise<never>(() => {});
    const request = vi.fn(() => pending);
    const transport = createNativeSyncTransport({ bridge: { request, cancel } });
    transport.setBaseUrl(BASE);

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(transport.send(makeRequest({ signal: preAborted.signal }))).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(request).not.toHaveBeenCalled();

    const controller = new AbortController();
    const promise = transport.send(makeRequest({ signal: controller.signal }));
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    controller.abort();
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(cancel).toHaveBeenCalledWith({ requestId: request.mock.calls[0]?.[0].requestId });

    const nativeCancelled = createNativeSyncTransport({
      bridge: {
        request: vi.fn(async () => {
          throw { code: 'CANCELLED' };
        }),
      },
    });
    nativeCancelled.setBaseUrl(BASE);
    await expect(nativeCancelled.send(makeRequest())).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('bindTransportToSyncPort 在 connect 前同步 baseUrl，失败时回退旧值', async () => {
    const transport = createNativeSyncTransport({ bridge: { request: vi.fn(async () => ok({ bodyText: '{}' })) } });
    const connect = vi.fn(async (url: string) => {
      if (url.includes('bad')) throw new Error('connect failed');
      return { phase: 'connected_signed_out', serverUrl: url } as never;
    });
    const port = { connect } as unknown as SyncPort;
    const wrapped = bindTransportToSyncPort(port, transport);

    await wrapped.connect(BASE);
    expect(transport.baseUrl).toBe(BASE);
    expect(connect).toHaveBeenCalledWith(BASE);

    await expect(wrapped.connect('https://bad.example.test')).rejects.toThrow('connect failed');
    expect(transport.baseUrl).toBe(BASE);
  });

  it('开发回退包装只在明确网络/CORS 错误时改用 WebView fetch', async () => {
    const primarySend = vi
      .fn()
      .mockRejectedValueOnce(new SyncTransportError('网络请求失败：Failed to fetch', { code: 'NETWORK_UNAVAILABLE' }))
      .mockRejectedValueOnce(new SyncTransportError('TLS 证书校验失败', { code: 'TLS_ERROR' }))
      .mockRejectedValueOnce(new SyncTransportError('同步请求超时，请稍后重试', { code: 'NETWORK_UNAVAILABLE' }));
    const fallbackSend = vi.fn(async () => ({ status: 200, json: { ok: true }, headers: {} }));
    const primary = {
      baseUrl: BASE,
      setBaseUrl: vi.fn(),
      send: primarySend,
      download: vi.fn(async () => ({ status: 200, mimeType: null })),
    };
    const fallback = {
      baseUrl: '',
      setBaseUrl: vi.fn(),
      send: fallbackSend,
      download: vi.fn(async () => ({ status: 200, mimeType: 'image/png', bytes: new Uint8Array([1]) })),
    };
    const wrapper = withDevFetchFallback(primary, fallback);
    wrapper.setBaseUrl(BASE);
    expect(primary.setBaseUrl).toHaveBeenCalledWith(BASE);
    expect(fallback.setBaseUrl).toHaveBeenCalledWith(BASE);

    const req = makeRequest({ auth: 'device' });
    await expect(wrapper.send(req)).resolves.toEqual({ status: 200, json: { ok: true }, headers: {} });
    expect(fallbackSend).toHaveBeenCalledWith(req);

    await expectTransportCode(wrapper.send(req), 'TLS_ERROR');
    await expectTransportCode(wrapper.send(req), 'NETWORK_UNAVAILABLE');
    expect(fallbackSend).toHaveBeenCalledTimes(1);
    expect(primarySend).toHaveBeenCalledTimes(3);

    fallbackSend.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    primarySend.mockRejectedValueOnce(
      new SyncTransportError('网络请求失败：ECONNREFUSED', { code: 'NETWORK_UNAVAILABLE' }),
    );
    const failed = await expectTransportCode(wrapper.send(req), 'NETWORK_UNAVAILABLE');
    expect(failed.message).toContain('ECONNREFUSED');
    expect(failed.message).toContain('WebView 回退失败');
  });

  it('WebView fetch 回退遵守 TLS/同源路径/鉴权与响应上限，并解析 JSON 与二进制', async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const headers = {
      get(name: string) {
        return name.toLowerCase() === 'content-type' ? 'application/json' : null;
      },
      forEach(callback: (value: string, key: string) => void) {
        callback('application/json', 'content-type');
      },
    };
    const responseBody = new TextEncoder().encode('{"hello":"世界"}');
    const fakeResponse = (init: { status?: number; type?: string; body?: Uint8Array; hdrs?: typeof headers } = {}) =>
      ({
        status: init.status ?? 200,
        type: init.type ?? 'basic',
        headers: init.hdrs ?? headers,
        body: null,
        arrayBuffer: async () => {
          const bytes = init.body ?? responseBody;
          return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        },
      }) as unknown as Response;
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(url), init: init ?? {} });
      return fakeResponse();
    }) as unknown as typeof fetch;
    const transport = createFetchSyncTransport({
      fetchImpl,
      getDeviceToken: async () => 'dev-token',
      allowInsecureLocalhost: false,
      clientVersion: '0.2.0',
    });
    expectInvalidUrl(() => transport.setBaseUrl('http://localhost:8787'), 'HTTPS');
    transport.setBaseUrl(`${BASE}/base`);
    expect(transport.baseUrl).toBe(BASE);

    const sent = await transport.send(
      makeRequest({
        method: 'POST',
        path: '/api/sync/v1/push',
        query: { since: '7' },
        json: { ops: [1] },
        auth: 'device',
      }),
    );
    expect(sent).toEqual({ status: 200, json: { hello: '世界' }, headers: { 'content-type': 'application/json' } });
    expect(seen[0]?.url).toBe(`${BASE}/api/sync/v1/push?since=7`);
    expect(seen[0]?.init).toMatchObject({ method: 'POST', body: '{"ops":[1]}', redirect: 'manual', credentials: 'omit' });
    expect((seen[0]?.init.headers as Record<string, string>).Authorization).toBe('Bearer dev-token');
    expect((seen[0]?.init.headers as Record<string, string>)['x-tripatlas-client-version']).toBe('0.2.0');
    await expectTransportCode(transport.send(makeRequest({ path: 'https://evil.test/x' })), 'FORBIDDEN');

    // 二进制下载与 MIME（Content-Type 带参数时去除参数）
    fetchImpl.mockResolvedValueOnce(
      fakeResponse({
        body: new Uint8Array([9, 8, 7]),
        hdrs: {
          get(name: string) {
            return name.toLowerCase() === 'content-type' ? 'image/png; charset=binary' : null;
          },
          forEach(callback: (value: string, key: string) => void) {
            callback('image/png; charset=binary', 'content-type');
          },
        } as typeof headers,
      }),
    );
    const downloaded = await transport.download(makeRequest({ path: '/api/sync/v1/blobs/abc', auth: 'device' }));
    expect(downloaded).toEqual({ status: 200, bytes: new Uint8Array([9, 8, 7]), mimeType: 'image/png' });

    // 重定向拒绝跟随
    fetchImpl.mockResolvedValueOnce(fakeResponse({ status: 302 }));
    await expectTransportCode(transport.send(makeRequest()), 'REDIRECT_BLOCKED');

    // 响应大小上限按数组缓冲与 Content-Length 检查
    fetchImpl.mockResolvedValueOnce(fakeResponse({ body: new Uint8Array(8) }));
    await expectTransportCode(transport.send(makeRequest({ maxResponseBytes: 4 })), 'SYNC_RESPONSE_TOO_LARGE');
    const hugeHeaders = {
      get(name: string) {
        return name.toLowerCase() === 'content-length' ? '999999' : null;
      },
      forEach() {},
    } as typeof headers;
    fetchImpl.mockResolvedValueOnce(fakeResponse({ hdrs: hugeHeaders }));
    await expectTransportCode(transport.send(makeRequest({ maxResponseBytes: 4 })), 'SYNC_RESPONSE_TOO_LARGE');

    fetchImpl.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expectTransportCode(transport.send(makeRequest()), 'NETWORK_UNAVAILABLE');

    const aborted = new AbortController();
    aborted.abort();
    await expect(transport.send(makeRequest({ signal: aborted.signal }))).rejects.toMatchObject({ name: 'AbortError' });
  });
});
