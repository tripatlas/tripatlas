import { describe, expect, it } from 'vitest';

import {
  AppError,
  cleanApiKey,
  isAiProtocol,
  keyHintOf,
  parseModel,
  parseProtocol,
  buildAiGenerateRequest,
  extractAiProviderText,
  extractOpenAiSseText,
  flattenAiPrompt,
} from '../src/index.js';
import { callAiProvider } from '../src/services/aiProvider.js';

function expectValidation(work: () => unknown, messagePart: string, detailsPart?: string): void {
  try {
    work();
    throw new Error('expected validation error');
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    const appError = error as AppError;
    expect(appError.code).toBe('VALIDATION');
    expect(appError.message).toContain(messagePart);
    if (detailsPart) expect(JSON.stringify(appError.details)).toContain(detailsPart);
  }
}

describe('共享核心 AI 配置规则', () => {
  it('协议收窄并去除空白', () => {
    expect(isAiProtocol('openai_chat')).toBe(true);
    expect(isAiProtocol('unknown')).toBe(false);
    expect(parseProtocol('  anthropic_messages  ')).toBe('anthropic_messages');
    expectValidation(() => parseProtocol('unknown'), '不支持的 AI 协议', '可选值');
  });

  it('模型名拒绝空值、超长与空白/控制字符', () => {
    expect(parseModel('  gpt-4o-mini ')).toBe('gpt-4o-mini');
    expectValidation(() => parseModel('   '), '模型名称不合法', '长度 1–200');
    expectValidation(() => parseModel('a'.repeat(201)), '模型名称不合法', '长度 1–200');
    expectValidation(() => parseModel('gpt 4'), '模型名称不合法', '不能包含空白或控制字符');
    expectValidation(() => parseModel('gpt\u00074'), '模型名称不合法', '不能包含空白或控制字符');
  });

  it('API Key 空白视为未填写，超长或控制字符报错', () => {
    expect(cleanApiKey(undefined)).toBeUndefined();
    expect(cleanApiKey('   ')).toBeUndefined();
    expect(cleanApiKey('  sk-test-key  ')).toBe('sk-test-key');
    expectValidation(() => cleanApiKey('x'.repeat(4097)), 'API Key 格式不合法', 'api_key');
    expectValidation(() => cleanApiKey('sk\nkey'), 'API Key 格式不合法', 'api_key');
  });

  it('Key 提示只在长度足够时暴露末四位', () => {
    expect(keyHintOf('sk-12345678')).toBe('••••5678');
    expect(keyHintOf('short')).toBe('••••');
  });
});

describe('共享核心 AI 协议请求与响应规则', () => {
  it('三种协议把密钥放入鉴权头并构造对应请求体', () => {
    const openai = buildAiGenerateRequest(
      { protocol: 'openai_chat', model: 'gpt-x', apiKey: 'sk-openai' },
      '生成行程',
      { maxTokens: 8192, temperature: 0 },
    );
    expect(openai.headers).toMatchObject({
      'Content-Type': 'application/json',
      Authorization: 'Bearer sk-openai',
    });
    expect(JSON.parse(openai.body)).toMatchObject({
      model: 'gpt-x',
      max_tokens: 8192,
      temperature: 0,
      messages: [{ role: 'user', content: '生成行程' }],
    });

    const anthropic = buildAiGenerateRequest(
      { protocol: 'anthropic_messages', model: 'claude-x', apiKey: 'sk-ant' },
      '规划',
      { maxTokens: 512 },
    );
    expect(anthropic.headers).toMatchObject({
      'x-api-key': 'sk-ant',
      'anthropic-version': '2023-06-01',
    });
    expect(JSON.parse(anthropic.body)).toEqual({
      model: 'claude-x',
      max_tokens: 512,
      messages: [{ role: 'user', content: '规划' }],
    });

    const gemini = buildAiGenerateRequest(
      { protocol: 'gemini_generate', model: 'models/gemini-x', apiKey: 'AIza-secret' },
      '整理',
      { maxTokens: 1000, jsonMode: true },
    );
    expect(gemini.headers).toMatchObject({
      'x-goog-api-key': 'AIza-secret',
    });
    expect(gemini.headers['Authorization']).toBeUndefined();
    expect(JSON.parse(gemini.body)).toMatchObject({
      contents: [{ role: 'user', parts: [{ text: '整理' }] }],
      generationConfig: { maxOutputTokens: 1000, responseMimeType: 'application/json' },
    });
  });

  it('OpenCode Go 网关自动携带稳定会话头，普通地址不添加', () => {
    const config = {
      protocol: 'openai_chat' as const,
      baseUrl: 'https://opencode.ai/inference/go/openai/v1',
      model: 'subq-savant-1.4-free',
      apiKey: 'oc_sk_test_key',
    };
    const first = buildAiGenerateRequest(config, '你好');
    const second = buildAiGenerateRequest({ ...config, baseUrl: `${config.baseUrl}/` }, '再次请求');
    expect(first.headers['x-opencode-session']).toMatch(/^ses_[0-9a-f]{32}$/);
    expect(second.headers['x-opencode-session']).toBe(first.headers['x-opencode-session']);
    expect(first.headers['x-opencode-session']).not.toContain(config.apiKey);
    const regular = buildAiGenerateRequest(
      { ...config, baseUrl: 'https://api.example.com/v1' },
      '你好',
    );
    expect(regular.headers['x-opencode-session']).toBeUndefined();
  });

  it('请求构造按显式思考强度与输出上限原样下发，默认跟随模型供应商', () => {
    const goConfig = {
      protocol: 'openai_chat' as const,
      baseUrl: 'https://opencode.ai/inference/go/openai/v1',
      model: 'deepseek-v4.1-flash',
      apiKey: 'oc_sk_test_key',
    };
    const baseRequest = buildAiGenerateRequest(goConfig, '生成行程', { maxTokens: 8192 });
    const baseBody = JSON.parse(baseRequest.body);
    expect(baseBody.reasoning_effort).toBeUndefined();
    expect(baseBody.max_tokens).toBe(8192);

    const defaultEffort = JSON.parse(
      buildAiGenerateRequest(goConfig, 'x', { maxTokens: 8192, reasoningEffort: 'provider_default' }).body,
    );
    expect(defaultEffort.reasoning_effort).toBeUndefined();

    // 协议层只做语法校验并原样下发；是否受当前模型支持由目录在保存配置与预算解析时判定。
    expect(
      JSON.parse(buildAiGenerateRequest(goConfig, 'x', { maxTokens: 8192, reasoningEffort: 'none' }).body)
        .reasoning_effort,
    ).toBe('none');
    expect(
      JSON.parse(buildAiGenerateRequest(goConfig, 'x', { maxTokens: 8192, reasoningEffort: 'low' }).body)
        .reasoning_effort,
    ).toBe('low');
    expect(
      JSON.parse(buildAiGenerateRequest(goConfig, 'x', { maxTokens: 20000, reasoningEffort: 'high' }).body),
    ).toMatchObject({ max_tokens: 20000, reasoning_effort: 'high' });
    expect(
      JSON.parse(buildAiGenerateRequest(goConfig, 'x', { maxTokens: 8192, reasoningEffort: ' MAX ' }).body)
        .reasoning_effort,
    ).toBe('max');
    expect(
      JSON.parse(buildAiGenerateRequest(goConfig, 'x', { maxTokens: 8192, reasoningEffort: 'bogus value' }).body)
        .reasoning_effort,
    ).toBeUndefined();
    expect(baseRequest.headers['x-opencode-session']).toMatch(/^ses_[0-9a-f]{32}$/);

    const anthropicBody = JSON.parse(
      buildAiGenerateRequest(
        {
          protocol: 'anthropic_messages',
          baseUrl: 'https://api.anthropic.com/v1',
          model: 'claude-sonnet-4-5',
          apiKey: 'sk-ant',
        },
        '生成行程',
        { maxTokens: 12000, reasoningEffort: 'low' },
      ).body,
    );
    expect(anthropicBody.reasoning_effort).toBeUndefined();
    expect(anthropicBody.max_tokens).toBe(12000);
  });

  it('按协议提取响应文本，结构不符标记为 malformed', () => {
    expect(
      extractAiProviderText('openai_chat', {
        choices: [{ message: { content: [{ type: 'text', text: '{"trip":' }, { type: 'text', text: '1}' }] } }],
      }),
    ).toEqual({ text: '{"trip":1}' });
    expect(
      extractAiProviderText('anthropic_messages', {
        content: [{ type: 'text', text: 'A' }, { type: 'thinking', text: 'B' }, { type: 'text', text: 'C' }],
      }),
    ).toEqual({ text: 'AC' });
    expect(
      extractAiProviderText('gemini_generate', {
        candidates: [{ content: { parts: [{ text: '答' }, { text: '案' }] } }],
      }),
    ).toEqual({ text: '答案' });
    expect(extractAiProviderText('openai_chat', { unexpected: true })).toMatchObject({
      malformed: true,
    });
    expect(extractAiProviderText('anthropic_messages', { content: 'bad' })).toMatchObject({
      malformed: true,
    });
    expect(extractAiProviderText('gemini_generate', { candidates: [] })).toMatchObject({
      malformed: true,
    });
  });

  it('区分推理耗尽、仅返回推理与拒绝回答，不误报结构无法识别', () => {
    expect(
      extractAiProviderText('openai_chat', {
        choices: [{ message: { content: null, reasoning_content: '想了很久' }, finish_reason: 'length' }],
      }),
    ).toMatchObject({ text: '', truncated: true });
    expect(
      extractAiProviderText('openai_chat', {
        choices: [{ message: { content: null, reasoning_content: '只推理' }, finish_reason: 'stop' }],
      }),
    ).toMatchObject({ text: '', reasoningOnly: true });
    expect(
      extractAiProviderText('openai_chat', {
        choices: [
          {
            message: {
              content: [
                { type: 'reasoning', text: '推理' },
                { type: 'text', text: '正文' },
              ],
            },
            finish_reason: 'stop',
          },
        ],
      }),
    ).toEqual({ text: '正文' });
    expect(
      extractAiProviderText('anthropic_messages', {
        content: [{ type: 'thinking', thinking: '想' }],
        stop_reason: 'max_tokens',
      }),
    ).toMatchObject({ text: '', truncated: true });
    expect(
      extractAiProviderText('anthropic_messages', {
        content: [{ type: 'thinking', thinking: '想' }],
        stop_reason: 'end_turn',
      }),
    ).toMatchObject({ text: '', reasoningOnly: true });
    expect(
      extractAiProviderText('gemini_generate', {
        candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ thought: true, text: '想' }] } }],
      }),
    ).toMatchObject({ text: '', truncated: true });
    expect(
      extractAiProviderText('gemini_generate', {
        candidates: [{ content: { parts: [{ thought: true, text: '想' }] } }],
      }),
    ).toMatchObject({ text: '', reasoningOnly: true });
    expect(
      extractAiProviderText('openai_chat', {
        choices: [{ message: { content: null, refusal: '不能帮助' }, finish_reason: 'stop' }],
      }),
    ).toMatchObject({ text: '', error: '模型拒绝回答：不能帮助' });
  });
});


describe('共享核心 AI 分层提示词与前缀缓存计量', () => {
  const layered = {
    system: '稳定系统指令',
    messages: [
      { role: 'user' as const, content: '第一轮需求' },
      { role: 'assistant' as const, content: '上次输出' },
      { role: 'user' as const, content: '校验问题' },
    ],
  };

  it('flattenAiPrompt 兼容字符串与分层提示词', () => {
    expect(flattenAiPrompt('原样返回')).toBe('原样返回');
    expect(flattenAiPrompt(layered)).toBe('稳定系统指令\n\n第一轮需求\n\n上次输出\n\n校验问题');
    expect(flattenAiPrompt({ messages: [{ role: 'user', content: '仅消息' }] })).toBe('仅消息');
  });

  it('OpenAI 兼容：system 消息在前，多轮消息保持顺序，流式请求带 include_usage 且可关闭', () => {
    const config = { protocol: 'openai_chat' as const, model: 'gpt-x', apiKey: 'sk-openai' };
    const body = JSON.parse(buildAiGenerateRequest(config, layered, { maxTokens: 100 }).body);
    expect(body.messages).toEqual([
      { role: 'system', content: '稳定系统指令' },
      { role: 'user', content: '第一轮需求' },
      { role: 'assistant', content: '上次输出' },
      { role: 'user', content: '校验问题' },
    ]);
    expect(body.stream_options).toBeUndefined();

    const streaming = JSON.parse(
      buildAiGenerateRequest(config, layered, { maxTokens: 100, stream: true }).body,
    );
    expect(streaming.stream).toBe(true);
    expect(streaming.stream_options).toEqual({ include_usage: true });

    const withoutUsage = JSON.parse(
      buildAiGenerateRequest(config, layered, {
        maxTokens: 100,
        stream: true,
        includeStreamUsage: false,
      }).body,
    );
    expect(withoutUsage.stream).toBe(true);
    expect(withoutUsage.stream_options).toBeUndefined();

    // 字符串入参不产生 system 消息，保持旧请求形态。
    const plain = JSON.parse(buildAiGenerateRequest(config, '生成行程', { stream: true }).body);
    expect(plain.messages).toEqual([{ role: 'user', content: '生成行程' }]);
    expect(plain.stream_options).toEqual({ include_usage: true });
  });

  it('Anthropic：system 块带 ephemeral 缓存断点，消息透传；无 system 时不下发', () => {
    const config = { protocol: 'anthropic_messages' as const, model: 'claude-x', apiKey: 'sk-ant' };
    const body = JSON.parse(buildAiGenerateRequest(config, layered, { maxTokens: 512 }).body);
    expect(body.system).toEqual([
      { type: 'text', text: '稳定系统指令', cache_control: { type: 'ephemeral' } },
    ]);
    expect(body.messages).toEqual([
      { role: 'user', content: '第一轮需求' },
      { role: 'assistant', content: '上次输出' },
      { role: 'user', content: '校验问题' },
    ]);

    const noSystem = JSON.parse(
      buildAiGenerateRequest(
        config,
        { messages: [{ role: 'user', content: '单轮' }] },
        { maxTokens: 512 },
      ).body,
    );
    expect(noSystem.system).toBeUndefined();
    expect(noSystem.messages).toEqual([{ role: 'user', content: '单轮' }]);
  });

  it('Gemini：systemInstruction 独立，assistant 映射为 model 角色', () => {
    const config = { protocol: 'gemini_generate' as const, model: 'models/gemini-x', apiKey: 'AIza' };
    const body = JSON.parse(buildAiGenerateRequest(config, layered, { maxTokens: 1000 }).body);
    expect(body.systemInstruction).toEqual({ parts: [{ text: '稳定系统指令' }] });
    expect(body.contents).toEqual([
      { role: 'user', parts: [{ text: '第一轮需求' }] },
      { role: 'model', parts: [{ text: '上次输出' }] },
      { role: 'user', parts: [{ text: '校验问题' }] },
    ]);
  });

  it('从各协议 usage 提取缓存命中、缓存写入与未命中 token', () => {
    const openai = extractAiProviderText('openai_chat', {
      choices: [{ message: { content: 'ok' } }],
      usage: {
        prompt_tokens: 1200,
        completion_tokens: 30,
        total_tokens: 1230,
        prompt_tokens_details: { cached_tokens: 900, cache_write_tokens: 120 },
      },
    });
    expect(openai.usage).toEqual({
      promptTokens: 1200,
      completionTokens: 30,
      totalTokens: 1230,
      cachedTokens: 900,
      cacheWriteTokens: 120,
    });

    // DeepSeek：prompt_tokens = hit + miss。
    const deepseek = extractAiProviderText('openai_chat', {
      choices: [{ message: { content: 'ok' } }],
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 20,
        total_tokens: 1020,
        prompt_cache_hit_tokens: 700,
        prompt_cache_miss_tokens: 300,
      },
    });
    expect(deepseek.usage).toMatchObject({ cachedTokens: 700, cacheMissTokens: 300 });

    // Anthropic：input_tokens 不含缓存读写，promptTokens 取三者之和。
    const anthropic = extractAiProviderText('anthropic_messages', {
      content: [{ type: 'text', text: 'ok' }],
      usage: {
        input_tokens: 100,
        output_tokens: 20,
        cache_read_input_tokens: 800,
        cache_creation_input_tokens: 50,
      },
    });
    expect(anthropic.usage).toEqual({
      promptTokens: 950,
      completionTokens: 20,
      totalTokens: 970,
      cachedTokens: 800,
      cacheWriteTokens: 50,
    });

    const gemini = extractAiProviderText('gemini_generate', {
      candidates: [{ content: { parts: [{ text: 'ok' }] } }],
      usageMetadata: {
        promptTokenCount: 1000,
        candidatesTokenCount: 100,
        totalTokenCount: 1100,
        cachedContentTokenCount: 600,
      },
    });
    expect(gemini.usage).toEqual({
      promptTokens: 1000,
      completionTokens: 100,
      totalTokens: 1100,
      cachedTokens: 600,
    });
  });

  it('流式 SSE 的末尾 usage 帧同样保留缓存命中字段', () => {
    const sse = [
      'data: {"choices":[{"delta":{"content":"{\\"ok\\":1}"},"finish_reason":"stop"}]}',
      'data: {"choices":[],"usage":{"prompt_tokens":2000,"completion_tokens":10,"total_tokens":2010,"prompt_tokens_details":{"cached_tokens":1500}}}',
      'data: [DONE]',
    ].join('\n');
    const extracted = extractOpenAiSseText(sse);
    expect(extracted.text).toBe('{"ok":1}');
    expect(extracted.usage).toEqual({
      promptTokens: 2000,
      completionTokens: 10,
      totalTokens: 2010,
      cachedTokens: 1500,
    });
  });

  it('本地生成调用透传上游长度截断标记', async () => {
    const result = await callAiProvider(
      {
        async send() {
          return {
            status: 200,
            bodyText: JSON.stringify({
              choices: [{ message: { content: '{"v":1' }, finish_reason: 'length' }],
            }),
          };
        },
      },
      {
        protocol: 'openai_chat',
        baseUrl: 'https://api.example.com/v1',
        model: 'reasoning-model',
        apiKey: 'sk-x',
      },
      [{ role: 'user', content: '生成行程' }],
      { maxTokens: 1000 },
    );
    expect(result).toMatchObject({ ok: true, text: '{"v":1', truncated: true });
  });
});