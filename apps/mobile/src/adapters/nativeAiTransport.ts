import { registerPlugin } from '@capacitor/core';
import type { AiHttpRequest, AiHttpResponse, AiTransport } from '@tripatlas/core';

/** 原生 HTTP 插件在桥上的调用形状（便于测试替换）。 */
export interface NativeHttpBridge {
  request(options: {
    url: string;
    method: 'POST';
    headers: Record<string, string>;
    body: string;
    timeoutMs: number;
  }): Promise<{ status: number; bodyText: string }>;
}

interface NativeHttpPlugin extends NativeHttpBridge {
  request(options: {
    url: string;
    method: 'POST';
    headers: Record<string, string>;
    body: string;
    timeoutMs: number;
  }): Promise<{ status: number; bodyText: string }>;
}

function defaultBridge(): NativeHttpBridge {
  return registerPlugin<NativeHttpPlugin>('TriAtlasHttp');
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 经原生 HTTP 插件直连用户配置的模型地址（不经过 TriAtlas 平台代理）。
 * WebView 因 CORS 拦截 fetch 时使用这条通道。
 */
export function createNativeAiTransport(
  timeoutMs = 120_000,
  bridge: NativeHttpBridge = defaultBridge(),
): AiTransport {
  return {
    async send(request: AiHttpRequest): Promise<AiHttpResponse> {
      try {
        const response = await bridge.request({
          url: request.url,
          method: request.method,
          headers: { ...request.headers },
          body: request.body,
          timeoutMs,
        });
        return { status: response.status, bodyText: response.bodyText ?? '' };
      } catch (error) {
        const message = errorText(error);
        if (message.includes('超时')) throw new Error(message);
        throw new Error(`网络请求失败：${message}`);
      }
    },
  };
}

/**
 * WebView fetch 优先、原生 HTTP 兜底的传输实现。
 * 两个通道都失败时返回合并错误，便于用户在设置页看到明确原因。
 */
export function createFallbackAiTransport(primary: AiTransport, fallback: AiTransport): AiTransport {
  return {
    async send(request: AiHttpRequest): Promise<AiHttpResponse> {
      try {
        return await primary.send(request);
      } catch (primaryError) {
        try {
          return await fallback.send(request);
        } catch (fallbackError) {
          throw new Error(`${errorText(primaryError)}；原生网络回退失败：${errorText(fallbackError)}`);
        }
      }
    },
  };
}
