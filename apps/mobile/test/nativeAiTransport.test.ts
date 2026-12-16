import { describe, expect, it, vi } from 'vitest';
import type { AiHttpRequest, AiTransport } from '@tripatlas/core';
import {
  createFallbackAiTransport,
  createNativeAiTransport,
  type NativeHttpBridge,
} from '../src/adapters/nativeAiTransport.js';

const REQUEST: AiHttpRequest = {
  url: 'https://ai.example.test/v1/chat/completions',
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: 'Bearer test' },
  body: '{"model":"m"}',
};

describe('移动端 AI 传输', () => {
  it('原生传输把请求交给插件并返回状态码与正文', async () => {
    const request = vi.fn(async () => ({ status: 200, bodyText: 'ok' }));
    const bridge: NativeHttpBridge = { request };
    const transport = createNativeAiTransport(30_000, bridge);

    await expect(transport.send(REQUEST)).resolves.toEqual({ status: 200, bodyText: 'ok' });
    expect(request).toHaveBeenCalledWith({
      url: REQUEST.url,
      method: 'POST',
      headers: REQUEST.headers,
      body: REQUEST.body,
      timeoutMs: 30_000,
    });
  });

  it('原生传输把插件失败包装为网络错误或超时', async () => {
    const timeout = createNativeAiTransport(1000, {
      request: vi.fn(async () => {
        throw new Error('请求超时（1 秒）');
      }),
    });
    await expect(timeout.send(REQUEST)).rejects.toThrow('请求超时（1 秒）');

    const network = createNativeAiTransport(1000, {
      request: vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    });
    await expect(network.send(REQUEST)).rejects.toThrow('网络请求失败：ECONNREFUSED');
  });

  it('WebView fetch 成功时不调用原生回退', async () => {
    const primary: AiTransport = { send: vi.fn(async () => ({ status: 200, bodyText: 'fetch' })) };
    const fallback: AiTransport = { send: vi.fn(async () => ({ status: 200, bodyText: 'native' })) };
    const transport = createFallbackAiTransport(primary, fallback);

    await expect(transport.send(REQUEST)).resolves.toEqual({ status: 200, bodyText: 'fetch' });
    expect(fallback.send).not.toHaveBeenCalled();
  });

  it('fetch 失败（CORS/网络）时改用原生传输，并合并双通道错误', async () => {
    const primary: AiTransport = {
      send: vi.fn(async () => {
        throw new Error('网络请求失败：Failed to fetch');
      }),
    };
    const fallback: AiTransport = {
      send: vi.fn(async () => ({ status: 201, bodyText: 'native' })),
    };
    const transport = createFallbackAiTransport(primary, fallback);
    await expect(transport.send(REQUEST)).resolves.toEqual({ status: 201, bodyText: 'native' });
    expect(fallback.send).toHaveBeenCalledWith(REQUEST);

    const failingFallback: AiTransport = {
      send: vi.fn(async () => {
        throw new Error('网络请求失败：插件不可用');
      }),
    };
    const failing = createFallbackAiTransport(primary, failingFallback);
    await expect(failing.send(REQUEST)).rejects.toThrow(
      '网络请求失败：Failed to fetch；原生网络回退失败：网络请求失败：插件不可用',
    );
  });
});
