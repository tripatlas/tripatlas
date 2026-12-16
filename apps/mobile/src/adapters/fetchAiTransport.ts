import type { AiHttpRequest, AiHttpResponse, AiTransport } from '@tripatlas/core';

/**
 * 应用内直连外部模型 API 的传输实现。
 * 不经过任何 TriAtlas 服务端或平台代理；超时或网络失败抛出普通 Error，由 core 归类为 AI 请求失败。
 */
export function createFetchAiTransport(timeoutMs = 120_000): AiTransport {
  return {
    async send(request: AiHttpRequest): Promise<AiHttpResponse> {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetch(request.url, {
          method: request.method,
          headers: { ...request.headers },
          body: request.body,
          signal: controller.signal,
        });
        const bodyText = await response.text();
        return { status: response.status, bodyText };
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') {
          throw new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒）`);
        }
        throw new Error(`网络请求失败：${error instanceof Error ? error.message : String(error)}`);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
