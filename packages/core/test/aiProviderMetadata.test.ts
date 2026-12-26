import { describe, expect, it } from 'vitest';

import {
  buildAiGenerateRequest,
  getAiProviderTransportMetadata,
  resolveAiProviderTransportMetadata,
} from '../src/index.js';
import { callAiProvider } from '../src/services/aiProvider.js';

const OPENCODE_GO_BASE_URL = 'https://opencode.ai/inference/go/openai/v1';
const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';

describe('AI 目录传输元数据', () => {
  it('按目录 provider 元数据解析 OpenCode、OpenCode Go 与 OpenRouter', () => {
    expect(getAiProviderTransportMetadata('opencode-go')).toMatchObject({
      sessionHeader: { name: 'x-opencode-session', prefix: 'ses_', pathPrefix: '/inference/go' },
    });
    expect(getAiProviderTransportMetadata('openrouter')).toMatchObject({
      requestHeaders: { 'X-Title': 'TriAtlas Local' },
    });
    expect(getAiProviderTransportMetadata('opencode')).toMatchObject({
      modelCatalog: {
        modelsUrl: 'https://opencode.ai/inference/v1/models',
        headers: { Authorization: 'Bearer {apiKey}' },
        surfaceBaseUrlPrefix: 'https://opencode.ai/inference/',
      },
    });
    expect(getAiProviderTransportMetadata('unknown-provider')).toBeNull();
    expect(getAiProviderTransportMetadata(null)).toBeNull();

    expect(resolveAiProviderTransportMetadata({ baseUrl: OPENCODE_GO_BASE_URL, model: 'any-model' }))
      .toEqual(getAiProviderTransportMetadata('opencode-go'));
    expect(resolveAiProviderTransportMetadata({ baseUrl: `${OPENCODE_GO_BASE_URL}/`, model: 'any-model' }))
      .toEqual(getAiProviderTransportMetadata('opencode-go'));
    expect(resolveAiProviderTransportMetadata({ baseUrl: 'https://opencode.ai/inference/anthropic/v1' }))
      .toEqual(getAiProviderTransportMetadata('opencode'));
    expect(resolveAiProviderTransportMetadata({ baseUrl: 'https://opencode.ai/inference/google/v1beta' }))
      .toEqual(getAiProviderTransportMetadata('opencode'));
    expect(resolveAiProviderTransportMetadata({ baseUrl: OPENROUTER_BASE_URL, model: 'any-model' }))
      .toEqual(getAiProviderTransportMetadata('openrouter'));
    expect(resolveAiProviderTransportMetadata({ baseUrl: `${OPENROUTER_BASE_URL}/chat/completions` }))
      .toEqual(getAiProviderTransportMetadata('openrouter'));
    expect(resolveAiProviderTransportMetadata({ baseUrl: 'https://api.example.com/v1', model: 'any-model' }))
      .toBeNull();
  });

  it('buildAiGenerateRequest 通过元数据附加稳定会话头且不泄露密钥', () => {
    const config = {
      protocol: 'openai_chat' as const,
      baseUrl: OPENCODE_GO_BASE_URL,
      model: 'go-model',
      apiKey: 'go-secret-key',
    };
    const first = buildAiGenerateRequest(config, '你好', { maxTokens: 512, temperature: 0.2, reasoningEffort: null });
    const second = buildAiGenerateRequest(config, '你好', { maxTokens: 512, temperature: 0.2, reasoningEffort: null });

    const session = first.headers['x-opencode-session'];
    expect(session).toMatch(/^ses_[0-9a-f]{32}$/);
    expect(second.headers['x-opencode-session']).toBe(session);
    expect(session).not.toContain(config.apiKey);
    expect(first.body).not.toContain(config.apiKey);
    expect(first.headers['Content-Type']).toBe('application/json');
    expect(first.headers['Authorization']).toBe(`Bearer ${config.apiKey}`);

    const generic = buildAiGenerateRequest(
      { ...config, baseUrl: 'https://api.example.com/v1' },
      '你好',
      { maxTokens: 512 },
    );
    expect(generic.headers['x-opencode-session']).toBeUndefined();
    expect(generic.headers['X-Title']).toBeUndefined();
  });

  it('callAiProvider 通过目录元数据为 OpenRouter 添加标识头并保留鉴权头', async () => {
    const requests: Array<{ url: string; headers: Record<string, string> }> = [];
    const transport = {
      async send(request: { url: string; headers: Record<string, string> }) {
        requests.push({ url: request.url, headers: request.headers });
        return {
          status: 200,
          bodyText: JSON.stringify({ choices: [{ message: { content: 'ok' } }] }),
        };
      },
    };

    const openRouter = await callAiProvider(
      transport,
      {
        protocol: 'openai_chat',
        baseUrl: OPENROUTER_BASE_URL,
        model: 'openai/gpt-4o-mini',
        apiKey: 'or-secret-key',
      },
      [{ role: 'user', content: '你好' }],
    );
    expect(openRouter.ok).toBe(true);
    expect(requests[0]?.url).toBe(`${OPENROUTER_BASE_URL}/chat/completions`);
    expect(requests[0]?.headers['X-Title']).toBe('TriAtlas Local');
    expect(requests[0]?.headers['Authorization']).toBe('Bearer or-secret-key');
    expect(requests[0]?.headers['x-opencode-session']).toBeUndefined();

    const generic = await callAiProvider(
      transport,
      {
        protocol: 'openai_chat',
        baseUrl: 'https://api.example.com/v1',
        model: 'generic-model',
        apiKey: 'generic-secret',
      },
      [{ role: 'user', content: '你好' }],
    );
    expect(generic.ok).toBe(true);
    expect(requests[1]?.headers['X-Title']).toBeUndefined();
    expect(requests[1]?.headers['Authorization']).toBe('Bearer generic-secret');
  });
});
