/**
 * AI 供应商协议适配与出站地址安全边界。
 */
import { describe, expect, it } from 'vitest';

import { AppError } from '../src/lib/errors.js';
import {
  AI_GENERATE_MAX_RESPONSE_BYTES,
  createAiProviderClient,
} from '../src/modules/ai/providers.js';
import {
  buildEndpointUrl,
  isPublicAddress,
  normalizeBaseUrl,
  resolvePublicHttpsTarget,
  type JsonRequestInput,
  type JsonResponse,
  type SafeTarget,
} from '../src/modules/ai/safeHttp.js';

const PUBLIC_LOOKUP = async (): Promise<Array<{ address: string; family: 4 }>> => [
  { address: '93.184.216.34', family: 4 },
];

function fakeTarget(baseUrl: string): SafeTarget {
  const url = new URL(normalizeBaseUrl(baseUrl));
  return { url, addresses: [{ address: '93.184.216.34', family: 4 }] };
}

describe('AI 出站地址安全边界', () => {
  it('只接受公网 HTTPS 地址并规范化末尾斜杠', async () => {
    expect(normalizeBaseUrl(' https://api.example.com/v1/ ')).toBe('https://api.example.com/v1');
    for (const raw of [
      'http://api.example.com/v1',
      'https://user:pass@api.example.com/v1',
      'https://api.example.com/v1?x=1',
      'https://api.example.com/v1#frag',
      'ftp://api.example.com',
      'not-a-url',
    ]) {
      expect(() => normalizeBaseUrl(raw)).toThrowError(AppError);
    }
  });

  it('拒绝内网 / 回环 / 链路本地 / 保留地址与本地域名', async () => {
    const blocked = [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.5',
      '192.168.1.9',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      'fe80::1',
      'fc00::1',
      '::ffff:127.0.0.1',
      '2001:db8::1',
    ];
    for (const address of blocked) {
      expect(isPublicAddress(address), address).toBe(false);
    }
    expect(isPublicAddress('93.184.216.34')).toBe(true);
    expect(isPublicAddress('2606:2800:220:1:248:1893:25c8:1946')).toBe(true);

    for (const raw of ['https://localhost/v1', 'https://foo.local/v1', 'https://foo.internal/v1', 'https://127.0.0.1/v1']) {
      await expect(resolvePublicHttpsTarget(raw, PUBLIC_LOOKUP)).rejects.toMatchObject({ code: expect.stringMatching(/AI_/) });
    }
  });

  it('域名解析到任一非公网地址即拒绝（不因有公网 A 记录而放行）', async () => {
    await expect(
      resolvePublicHttpsTarget('https://gateway.example.com/v1', async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.7', family: 4 },
      ]),
    ).rejects.toMatchObject({ code: 'AI_ENDPOINT_BLOCKED' });
    const ok = await resolvePublicHttpsTarget('https://gateway.example.com/v1/', PUBLIC_LOOKUP);
    expect(ok.url.toString()).toBe('https://gateway.example.com/v1');
    expect(ok.addresses[0]?.address).toBe('93.184.216.34');
  });

  it('按协议拼接端点：Gemini 模型走路径，Key 绝不进 URL', () => {
    expect(buildEndpointUrl('https://api.example.com/v1', 'openai_chat', 'm').toString()).toBe(
      'https://api.example.com/v1/chat/completions',
    );
    expect(buildEndpointUrl('https://api.anthropic.com/v1', 'anthropic_messages', 'm').toString()).toBe(
      'https://api.anthropic.com/v1/messages',
    );
    expect(
      buildEndpointUrl('https://generativelanguage.googleapis.com/v1beta', 'gemini_generate', 'models/gemini-x').toString(),
    ).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-x:generateContent');
  });
});

describe('AI 供应商协议适配', () => {
  function setup(protocol: 'openai_chat' | 'anthropic_messages' | 'gemini_generate', response: JsonResponse) {
    const requests: JsonRequestInput[] = [];
    const client = createAiProviderClient({
      resolveTarget: async (baseUrl) => fakeTarget(baseUrl),
      requester: async (input) => {
        requests.push(input);
        return response;
      },
    });
    return { client, requests, protocol };
  }

  it('OpenAI 兼容 Chat Completions：Bearer 头、max_tokens、响应提取', async () => {
    const { client, requests, protocol } = setup('openai_chat', {
      status: 200,
      json: { choices: [{ message: { content: '{"trip":{}}' } }] },
      bytes: 50,
    });
    const config = { protocol, baseUrl: 'https://api.example.com/v1', model: 'gpt-x', apiKey: 'sk-openai-secret' };
    const result = await client.generate(config, '生成行程', {});
    expect(result.text).toBe('{"trip":{}}');
    const request = requests[0]!;
    expect(request.url.toString()).toBe('https://api.example.com/v1/chat/completions');
    expect(request.headers['Authorization']).toBe('Bearer sk-openai-secret');
    expect(request.url.toString()).not.toContain('sk-openai-secret');
    const body = JSON.parse(request.body ?? '{}') as Record<string, unknown>;
    expect(body['model']).toBe('gpt-x');
    expect(body['max_tokens']).toBe(8192);
    expect((body['messages'] as Array<{ content: string }>)[0]?.content).toBe('生成行程');
    expect(request.addresses).toEqual([{ address: '93.184.216.34', family: 4 }]);
  });

  it('Anthropic Messages：x-api-key + 版本头，多段文本拼接', async () => {
    const { client, requests, protocol } = setup('anthropic_messages', {
      status: 200,
      json: { content: [{ type: 'text', text: '{"trip":' }, { type: 'text', text: '{"days":[]}}' }] },
      bytes: 50,
    });
    const config = { protocol, baseUrl: 'https://api.anthropic.com/v1', model: 'claude-x', apiKey: 'sk-ant-secret' };
    const result = await client.generate(config, '规划', {});
    expect(result.text).toBe('{"trip":{"days":[]}}');
    const request = requests[0]!;
    expect(request.url.toString()).toBe('https://api.anthropic.com/v1/messages');
    expect(request.headers['x-api-key']).toBe('sk-ant-secret');
    expect(request.headers['anthropic-version']).toBe('2023-06-01');
    expect(request.url.toString()).not.toContain('sk-ant-secret');
    const body = JSON.parse(request.body ?? '{}') as Record<string, unknown>;
    expect(body['max_tokens']).toBe(8192);
    expect(body).not.toHaveProperty('output_config');
    await client.generate({ ...config, baseUrl: 'https://gateway.example.com/v1', model: 'private-model' }, '规划', { reasoningEffort: 'max' });
    expect(requests[1]!.url.toString()).toBe('https://gateway.example.com/v1/messages');
    expect(JSON.parse(requests[1]!.body ?? '{}')).toMatchObject({ model: 'private-model', output_config: { effort: 'max' } });
  });

  it('Gemini generateContent：Key 放请求头，JSON 模式只在生成请求开启', async () => {
    const { client, requests, protocol } = setup('gemini_generate', {
      status: 200,
      json: { candidates: [{ content: { parts: [{ text: '{"trip":{}}' }] } }] },
      bytes: 50,
    });
    const config = { protocol, baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-x', apiKey: 'AIza-secret' };
    await client.generate(config, '规划', {});
    const generateRequest = requests[0]!;
    expect(generateRequest.url.toString()).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-x:generateContent',
    );
    expect(generateRequest.url.toString()).not.toContain('AIza-secret');
    expect(generateRequest.headers['x-goog-api-key']).toBe('AIza-secret');
    const genBody = JSON.parse(generateRequest.body ?? '{}') as { generationConfig: Record<string, unknown> };
    expect(genBody.generationConfig['responseMimeType']).toBe('application/json');

    const testResult = await client.testConnection(config);
    expect(testResult.ok).toBe(true);
    const testRequest = requests[1]!;
    expect(testRequest.url.toString()).not.toContain('AIza-secret');
    const testBody = JSON.parse(testRequest.body ?? '{}') as { generationConfig: Record<string, unknown> };
    expect(testBody.generationConfig['responseMimeType']).toBeUndefined();
    expect(testBody.generationConfig).not.toHaveProperty('thinkingConfig');
    await client.generate({ ...config, baseUrl: 'https://gateway.example.com/v1beta', model: 'private-model' }, '规划', { reasoningEffort: 'minimal' });
    expect(requests[2]!.url.toString()).toBe('https://gateway.example.com/v1beta/models/private-model:generateContent');
    expect(JSON.parse(requests[2]!.body ?? '{}')).toMatchObject({
      generationConfig: { thinkingConfig: { thinkingLevel: 'MINIMAL' }, responseMimeType: 'application/json' },
    });
  });

  it('连通测试只发最小提示，不携带业务数据；上游错误不泄漏正文', async () => {
    const requests: JsonRequestInput[] = [];
    const client = createAiProviderClient({
      resolveTarget: async (baseUrl) => fakeTarget(baseUrl),
      requester: async (input) => {
        requests.push(input);
        return { status: 401, json: { error: { message: 'Incorrect API key sk-leaked' } }, bytes: 60 };
      },
    });
    const config = { protocol: 'openai_chat' as const, baseUrl: 'https://api.example.com/v1', model: 'm', apiKey: 'sk-bad' };
    const result = await client.testConnection(config);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('AI_AUTH_FAILED');
    expect(result.message).not.toContain('sk-leaked');
    expect(result.message).not.toContain('Incorrect API key');
    const body = JSON.parse(requests[0]!.body ?? '{}') as { messages: Array<{ content: string }> };
    expect(body.messages[0]?.content).not.toContain('AI 规划测试');
  });

  it('402 / 429 / 404 / 5xx / 异常结构映射为稳定错误码', async () => {
    const cases: Array<[JsonResponse, string]> = [
      [{ status: 402, json: {}, bytes: 10 }, 'AI_PAYMENT_REQUIRED'],
      [{ status: 429, json: {}, bytes: 10 }, 'AI_RATE_LIMITED'],
      [{ status: 404, json: {}, bytes: 10 }, 'AI_MODEL_NOT_FOUND'],
      [{ status: 502, json: {}, bytes: 10 }, 'AI_UPSTREAM_ERROR'],
      [{ status: 200, json: { unexpected: true }, bytes: 10 }, 'AI_BAD_RESPONSE'],
    ];
    for (const [response, code] of cases) {
      const client = createAiProviderClient({
        resolveTarget: async (baseUrl) => fakeTarget(baseUrl),
        requester: async () => response,
      });
      await expect(
        client.generate(
          { protocol: 'openai_chat', baseUrl: 'https://api.example.com/v1', model: 'm', apiKey: 'sk-x' },
          'go',
          {},
        ),
      ).rejects.toMatchObject({ code });
    }
  });
});

describe('AI 模型列表', () => {
  it('OpenCode：按模型 API surface 推断协议与入口地址，过滤不受支持与决策模型并按名称排序', async () => {
    const requests: JsonRequestInput[] = [];
    const catalog = {
      object: 'list',
      data: [
        {
          id: 'deepseek-v4.1-flash',
          name: 'DeepSeek V4.1 Flash',
          type: 'chat',
          think_efforts: { default_effort: 'xhigh' },
          recommended_api: 'chat-completions',
          api: { 'chat-completions': { base_url: 'https://opencode.ai/inference/openai/v1' } },
        },
        {
          id: 'claude-sonnet-5',
          name: 'Claude Sonnet 5',
          type: 'chat',
          recommended_api: 'messages',
          api: { messages: { base_url: 'https://opencode.ai/inference/anthropic/v1' } },
        },
        {
          id: 'gemini-3.5-flash',
          name: 'Gemini 3.5 Flash',
          type: 'chat',
          recommended_api: 'interactions',
          api: {
            'generate-content': { base_url: 'https://opencode.ai/inference/google/v1beta' },
            interactions: {},
          },
        },
        {
          id: 'gpt-5',
          name: 'GPT-5',
          type: 'chat',
          recommended_api: 'responses',
          api: { responses: {} },
        },
        {
          id: 'zeta-hosted',
          name: 'Zeta Hosted',
          type: 'chat',
          recommended_api: 'messages',
          api: { messages: { base_url: 'https://evil.example/v1' } },
        },
        {
          id: 'jev-1.13',
          name: 'Jev',
          type: 'decision',
          recommended_api: 'systemone',
          api: { systemone: {} },
        },
      ],
    };
    const client = createAiProviderClient({
      resolveTarget: async (baseUrl) => fakeTarget(baseUrl),
      requester: async (input) => {
        requests.push(input);
        return { status: 200, json: catalog, bytes: 100 };
      },
    });

    const models = await client.listModels({
      protocol: 'openai_chat',
      baseUrl: 'https://opencode.ai/inference/openai/v1',
      apiKey: 'sk-oc-secret',
    });
    expect(models).toEqual([
      {
        id: 'claude-sonnet-5',
        label: 'Claude Sonnet 5',
        protocol: 'anthropic_messages',
        base_url: 'https://opencode.ai/inference/anthropic/v1',
      },
      {
        id: 'deepseek-v4.1-flash',
        label: 'DeepSeek V4.1 Flash',
        protocol: 'openai_chat',
        base_url: 'https://opencode.ai/inference/openai/v1',
        default_reasoning_effort: 'xhigh',
      },
      {
        id: 'gemini-3.5-flash',
        label: 'Gemini 3.5 Flash',
        protocol: 'gemini_generate',
        base_url: 'https://opencode.ai/inference/google/v1beta',
      },
      { id: 'zeta-hosted', label: 'Zeta Hosted', protocol: 'anthropic_messages' },
    ]);
    const request = requests[0]!;
    expect(request.url.toString()).toBe('https://opencode.ai/inference/v1/models');
    expect(request.method).toBe('GET');
    expect(request.body).toBeUndefined();
    expect(request.headers['Authorization']).toBe('Bearer sk-oc-secret');
    expect(request.headers['x-api-key']).toBeUndefined();
  });

  it('OpenCode：切到 Anthropic / Gemini 入口后仍读取公共模型目录', async () => {
    const requests: JsonRequestInput[] = [];
    const catalog = {
      object: 'list',
      data: [
        {
          id: 'claude-sonnet-5',
          name: 'Claude Sonnet 5',
          type: 'chat',
          recommended_api: 'messages',
          api: { messages: { base_url: 'https://opencode.ai/inference/anthropic/v1' } },
        },
      ],
    };
    const client = createAiProviderClient({
      resolveTarget: async (baseUrl) => fakeTarget(baseUrl),
      requester: async (input) => {
        requests.push(input);
        return { status: 200, json: catalog, bytes: 100 };
      },
    });

    await client.listModels({
      protocol: 'anthropic_messages',
      baseUrl: 'https://opencode.ai/inference/anthropic/v1',
      apiKey: 'sk-oc-secret',
    });
    await client.listModels({
      protocol: 'gemini_generate',
      baseUrl: 'https://opencode.ai/inference/google/v1beta',
      apiKey: 'sk-oc-secret',
    });
    expect(requests.map((item) => item.url.toString())).toEqual([
      'https://opencode.ai/inference/v1/models',
      'https://opencode.ai/inference/v1/models',
    ]);
    expect(requests.every((item) => item.headers['Authorization'] === 'Bearer sk-oc-secret')).toBe(true);
    expect(requests.every((item) => item.headers['x-api-key'] === undefined)).toBe(true);
    expect(requests.every((item) => item.headers['x-goog-api-key'] === undefined)).toBe(true);
  });

  it('OpenAI 兼容 / Anthropic / Gemini 各自的模型端点、鉴权头与解析', async () => {
    const requests: JsonRequestInput[] = [];
    const responses: JsonResponse[] = [
      {
        status: 200,
        json: {
          data: [
            { id: 'gpt-b', name: 'Model B', default_reasoning_effort: ' HIGH ', default_reasoning_level: 'low' },
            { id: 'gpt-a', name: 'Model A' },
          ],
        },
        bytes: 50,
      },
      {
        status: 200,
        json: {
          data: [
            { id: 'claude-b', display_name: 'Claude B', reasoning: { effort: { default: 'medium' } } },
            { id: 'claude-a', display_name: 'Claude A' },
          ],
        },
        bytes: 50,
      },
      {
        status: 200,
        json: {
          models: [
            {
              name: 'models/gemini-b',
              displayName: 'Gemini B',
              supportedGenerationMethods: ['generateContent'],
              default_reasoning_effort: 'auto',
              default_reasoning_level: 'minimal',
            },
            { name: 'models/embedding-a', displayName: 'Embedding A', supportedGenerationMethods: ['embedContent'] },
            { name: 'models/gemini-a', displayName: 'Gemini A' },
          ],
        },
        bytes: 50,
      },
    ];
    const client = createAiProviderClient({
      resolveTarget: async (baseUrl) => fakeTarget(baseUrl),
      requester: async (input) => {
        requests.push(input);
        return responses.shift()!;
      },
    });

    const openai = await client.listModels({ protocol: 'openai_chat', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-o' });
    expect(openai).toEqual([
      { id: 'gpt-a', label: 'Model A' },
      { id: 'gpt-b', label: 'Model B', default_reasoning_effort: 'high' },
    ]);
    expect(requests[0]!.url.toString()).toBe('https://api.example.com/v1/models');
    expect(requests[0]!.headers['Authorization']).toBe('Bearer sk-o');
    expect(requests[0]!.method).toBe('GET');

    const anthropic = await client.listModels({
      protocol: 'anthropic_messages',
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'sk-a',
    });
    expect(anthropic).toEqual([
      { id: 'claude-a', label: 'Claude A' },
      { id: 'claude-b', label: 'Claude B', default_reasoning_effort: 'medium' },
    ]);
    expect(requests[1]!.url.toString()).toBe('https://api.anthropic.com/v1/models?limit=1000');
    expect(requests[1]!.headers['x-api-key']).toBe('sk-a');
    expect(requests[1]!.headers['anthropic-version']).toBe('2023-06-01');
    expect(requests[1]!.url.toString()).not.toContain('sk-a');

    const gemini = await client.listModels({
      protocol: 'gemini_generate',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'AIza-secret',
    });
    expect(gemini).toEqual([
      { id: 'gemini-a', label: 'Gemini A' },
      { id: 'gemini-b', label: 'Gemini B', default_reasoning_effort: 'minimal' },
    ]);
    expect(requests[2]!.url.toString()).toBe('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000');
    expect(requests[2]!.headers['x-goog-api-key']).toBe('AIza-secret');
    expect(requests[2]!.url.toString()).not.toContain('AIza-secret');
  });

  it('不把支持的档位、未声明为默认的值或不合法的默认值透传为默认档位', async () => {
    const client = createAiProviderClient({
      resolveTarget: async (baseUrl) => fakeTarget(baseUrl),
      requester: async () => ({
        status: 200,
        json: {
          data: [
            { id: 'array-only', supported_reasoning_efforts: ['high'], think_efforts: ['low'] },
            { id: 'implicit-only', reasoning_effort: 'medium', reasoning: { effort: 'high' } },
            {
              id: 'invalid-defaults',
              default_reasoning_effort: 'custom_level',
              default_reasoning_level: 3,
              think_efforts: { default_effort: ['low'] },
              reasoning: { effort: { default: 'provider_default' } },
            },
            { id: 'explicit-disable', default_reasoning_effort: 'none' },
          ],
        },
        bytes: 100,
      }),
    });

    await expect(client.listModels({
      protocol: 'openai_chat', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test',
    })).resolves.toEqual([
      { id: 'array-only' },
      { id: 'explicit-disable', default_reasoning_effort: 'none' },
      { id: 'implicit-only' },
      { id: 'invalid-defaults' },
    ]);
  });

  it('模型列表上游鉴权失败映射为 AI_AUTH_FAILED 且不泄漏正文', async () => {
    const client = createAiProviderClient({
      resolveTarget: async (baseUrl) => fakeTarget(baseUrl),
      requester: async () => ({ status: 401, json: { error: 'bad key sk-leaked' }, bytes: 20 }),
    });
    await expect(
      client.listModels({ protocol: 'openai_chat', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-x' }),
    ).rejects.toMatchObject({ code: 'AI_AUTH_FAILED', message: expect.not.stringContaining('sk-leaked') });
  });

  it('OpenAI 兼容生成使用流式 SSE 请求并只累积最终正文', async () => {
    const textRequests: JsonRequestInput[] = [];
    const client = createAiProviderClient({
      resolveTarget: async (baseUrl) => fakeTarget(baseUrl),
      requester: async () => {
        throw new Error('SSE 生成不应走 JSON 请求器');
      },
      textRequester: async (input) => {
        textRequests.push(input);
        return {
          status: 200,
          bytes: 200,
          bodyText: [
            'data: {"choices":[{"delta":{"reasoning_content":"思考中"}}]}',
            '',
            'data: {"choices":[{"delta":{"content":"{\\"trip\\":"}}]}',
            '',
            'data: {"choices":[{"delta":{"content":"{}}"},"finish_reason":"stop"}]}',
            '',
            'data: [DONE]',
            '',
          ].join('\n'),
        };
      },
    });
    const result = await client.generate(
      {
        protocol: 'openai_chat',
        baseUrl: 'https://opencode.ai/inference/go/openai/v1',
        model: 'deepseek-v4.1-flash',
        apiKey: 'sk-secret',
      },
      '生成行程',
      { maxTokens: 8192, reasoningEffort: 'max' },
    );
    expect(result.text).toBe('{"trip":{}}');
    const request = textRequests[0]!;
    expect(request.headers['Accept']).toBe('text/event-stream');
    expect(request.headers['x-opencode-session']).toMatch(/^ses_[0-9a-f]{32}$/);
    expect(request.maxBytes).toBe(AI_GENERATE_MAX_RESPONSE_BYTES);
    expect(request.maxBytes).toBeGreaterThan(2 * 1024 * 1024);
    expect(JSON.parse(request.body ?? '{}')).toMatchObject({
      stream: true,
      max_tokens: 8192,
      reasoning_effort: 'max',
    });

    // 协议层只做语法校验并原样透传档位（目录过滤在配置保存与预算解析完成）；默认与非法值不下发。
    await client.generate(
      {
        protocol: 'openai_chat',
        baseUrl: 'https://opencode.ai/inference/go/openai/v1',
        model: 'deepseek-v4.1-flash',
        apiKey: 'sk-secret',
      },
      '再次生成',
      { maxTokens: 8192, reasoningEffort: 'medium' },
    );
    expect(JSON.parse(textRequests[1]!.body ?? '{}')).toMatchObject({ reasoning_effort: 'medium' });
    await client.generate(
      {
        protocol: 'openai_chat',
        baseUrl: 'https://opencode.ai/inference/go/openai/v1',
        model: 'deepseek-v4.1-flash',
        apiKey: 'sk-secret',
      },
      '默认档位',
      { maxTokens: 8192, reasoningEffort: 'provider_default' },
    );
    expect(JSON.parse(textRequests[2]!.body ?? '{}')).not.toHaveProperty('reasoning_effort');

    const customGateway = {
      protocol: 'openai_chat' as const,
      baseUrl: 'https://api.example.com/v1',
      model: 'openai/gpt-5.2',
      apiKey: 'sk-secret',
    };
    await client.generate(customGateway, '高档位', { reasoningEffort: 'high' });
    expect(textRequests[3]?.url.toString()).toBe('https://api.example.com/v1/chat/completions');
    expect(JSON.parse(textRequests[3]?.body ?? '{}')).toMatchObject({ model: 'openai/gpt-5.2', reasoning_effort: 'high' });
    await client.generate(customGateway, '默认档位', { reasoningEffort: 'provider_default' });
    const defaultBody = JSON.parse(textRequests[4]?.body ?? '{}');
    expect(defaultBody).toHaveProperty('model', 'openai/gpt-5.2');
    expect(defaultBody).not.toHaveProperty('reasoning_effort');
  });

  it('流式响应因长度上限结束时透传截断标记', async () => {
    const client = createAiProviderClient({
      resolveTarget: async (baseUrl) => fakeTarget(baseUrl),
      textRequester: async () => ({
        status: 200,
        bytes: 120,
        bodyText:
          'data: {"choices":[{"delta":{"content":"{\\"v\\":1"},"finish_reason":"length"}]}\n',
      }),
    });
    const result = await client.generate(
      {
        protocol: 'openai_chat',
        baseUrl: 'https://api.example.com/v1',
        model: 'reasoning-model',
        apiKey: 'sk-x',
      },
      '生成行程',
      { maxTokens: 32768 },
    );
    expect(result).toMatchObject({ text: '{"v":1', truncated: true });
  });

  it('流式响应只返回推理或上游报错时映射为可读错误', async () => {
    const createClient = (bodyText: string, status = 200) =>
      createAiProviderClient({
        resolveTarget: async (baseUrl) => fakeTarget(baseUrl),
        textRequester: async () => ({ status, bodyText, bytes: bodyText.length }),
      });
    const config = {
      protocol: 'openai_chat' as const,
      baseUrl: 'https://api.example.com/v1',
      model: 'reasoning-model',
      apiKey: 'sk-x',
    };
    await expect(
      createClient(
        'data: {"choices":[{"delta":{"reasoning_content":"只思考"},"finish_reason":"stop"}]}\ndata: [DONE]\n',
      ).generate(config, 'x', {}),
    ).rejects.toMatchObject({ code: 'AI_BAD_RESPONSE', message: expect.stringContaining('只返回了推理过程') });
    await expect(createClient('rate limited', 429).generate(config, 'x', {})).rejects.toMatchObject({
      code: 'AI_RATE_LIMITED',
      status: 429,
    });
  });
});

describe('AI 分层提示词与前缀缓存', () => {
  function setup(protocol: 'openai_chat' | 'anthropic_messages' | 'gemini_generate', response: JsonResponse) {
    const requests: JsonRequestInput[] = [];
    const client = createAiProviderClient({
      resolveTarget: async (baseUrl) => fakeTarget(baseUrl),
      requester: async (input) => {
        requests.push(input);
        return response;
      },
    });
    return { client, requests, protocol };
  }

  it('分层提示词按协议落到稳定前缀，并透传缓存命中用量', async () => {
    const layered = {
      system: '稳定系统指令',
      messages: [
        { role: 'user' as const, content: '第一轮需求' },
        { role: 'assistant' as const, content: '上次输出' },
        { role: 'user' as const, content: '校验问题' },
      ],
    };

    const anthropic = setup('anthropic_messages', {
      status: 200,
      json: {
        content: [{ type: 'text', text: '{"reply":"ok","ops":[]}' }],
        usage: {
          input_tokens: 100,
          output_tokens: 20,
          cache_read_input_tokens: 800,
          cache_creation_input_tokens: 50,
        },
      },
      bytes: 120,
    });
    const anthropicResult = await anthropic.client.generate(
      {
        protocol: 'anthropic_messages',
        baseUrl: 'https://api.anthropic.com/v1',
        model: 'claude-x',
        apiKey: 'sk-ant-secret',
      },
      layered,
      {},
    );
    const anthropicBody = JSON.parse(anthropic.requests[0]!.body ?? '{}') as Record<string, unknown>;
    expect(anthropicBody['system']).toEqual([
      { type: 'text', text: '稳定系统指令', cache_control: { type: 'ephemeral' } },
    ]);
    expect(anthropicBody['messages']).toEqual([
      { role: 'user', content: '第一轮需求' },
      { role: 'assistant', content: '上次输出' },
      { role: 'user', content: '校验问题' },
    ]);
    expect(anthropicResult.usage).toMatchObject({ cachedTokens: 800, cacheWriteTokens: 50 });

    const gemini = setup('gemini_generate', {
      status: 200,
      json: {
        candidates: [{ content: { parts: [{ text: '{"trip":{}}' }] } }],
        usageMetadata: {
          promptTokenCount: 1000,
          candidatesTokenCount: 50,
          totalTokenCount: 1050,
          cachedContentTokenCount: 600,
        },
      },
      bytes: 120,
    });
    const geminiResult = await gemini.client.generate(
      {
        protocol: 'gemini_generate',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        model: 'gemini-x',
        apiKey: 'AIza-secret',
      },
      layered,
      {},
    );
    const geminiBody = JSON.parse(gemini.requests[0]!.body ?? '{}') as Record<string, unknown>;
    expect(geminiBody['systemInstruction']).toEqual({ parts: [{ text: '稳定系统指令' }] });
    expect(geminiBody['contents']).toEqual([
      { role: 'user', parts: [{ text: '第一轮需求' }] },
      { role: 'model', parts: [{ text: '上次输出' }] },
      { role: 'user', parts: [{ text: '校验问题' }] },
    ]);
    expect(geminiResult.usage).toMatchObject({ cachedTokens: 600 });

    const textRequests: JsonRequestInput[] = [];
    const openai = createAiProviderClient({
      resolveTarget: async (baseUrl) => fakeTarget(baseUrl),
      textRequester: async (input) => {
        textRequests.push(input);
        return {
          status: 200,
          bytes: 200,
          bodyText: [
            'data: {"choices":[{"delta":{"content":"{\\"reply\\":\\"ok\\",\\"ops\\":[]}"},"finish_reason":"stop"}]}',
            'data: {"choices":[],"usage":{"prompt_tokens":2000,"completion_tokens":10,"total_tokens":2010,"prompt_tokens_details":{"cached_tokens":1500}}}',
            'data: [DONE]',
          ].join('\n'),
        };
      },
    });
    const openaiResult = await openai.generate(
      {
        protocol: 'openai_chat',
        baseUrl: 'https://api.example.com/v1',
        model: 'gpt-x',
        apiKey: 'sk-openai-secret',
      },
      layered,
      {},
    );
    const openaiBody = JSON.parse(textRequests[0]!.body ?? '{}') as Record<string, unknown>;
    expect(openaiBody['messages']).toEqual([
      { role: 'system', content: '稳定系统指令' },
      { role: 'user', content: '第一轮需求' },
      { role: 'assistant', content: '上次输出' },
      { role: 'user', content: '校验问题' },
    ]);
    expect(openaiBody['stream_options']).toEqual({ include_usage: true });
    expect(openaiResult.usage).toMatchObject({ cachedTokens: 1500 });
  });

  it('网关拒绝 stream_options 时去掉该字段重试一次', async () => {
    const textRequests: JsonRequestInput[] = [];
    const client = createAiProviderClient({
      resolveTarget: async (baseUrl) => fakeTarget(baseUrl),
      textRequester: async (input) => {
        textRequests.push(input);
        if (textRequests.length === 1) {
          return { status: 400, bodyText: '{"error":"unknown field stream_options"}', bytes: 40 };
        }
        return {
          status: 200,
          bytes: 120,
          bodyText: [
            'data: {"choices":[{"delta":{"content":"{\\"trip\\":{}}"},"finish_reason":"stop"}]}',
            'data: [DONE]',
          ].join('\n'),
        };
      },
    });
    const result = await client.generate(
      {
        protocol: 'openai_chat',
        baseUrl: 'https://api.example.com/v1',
        model: 'gpt-x',
        apiKey: 'sk-secret',
      },
      '生成行程',
      {},
    );
    expect(result.text).toBe('{"trip":{}}');
    expect(textRequests).toHaveLength(2);
    const first = JSON.parse(textRequests[0]!.body ?? '{}') as Record<string, unknown>;
    const second = JSON.parse(textRequests[1]!.body ?? '{}') as Record<string, unknown>;
    expect(first['stream']).toBe(true);
    expect(first['stream_options']).toEqual({ include_usage: true });
    expect(second['stream']).toBe(true);
    expect(second['stream_options']).toBeUndefined();
    expect(second['messages']).toEqual([{ role: 'user', content: '生成行程' }]);
  });

});
