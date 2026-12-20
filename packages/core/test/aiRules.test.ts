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
} from '../src/index.js';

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

  it('请求构造按显式思考强度与输出上限下发，默认跟随模型供应商', () => {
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
