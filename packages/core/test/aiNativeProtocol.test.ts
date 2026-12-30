import { describe, expect, it } from 'vitest';

import { buildAiGenerateRequest, type AiLayeredPrompt } from '../src/services/aiProtocol.js';

const anthropic = {
  protocol: 'anthropic_messages',
  baseUrl: 'https://api.anthropic.com/v1',
  model: 'claude-opus-4-5',
  apiKey: 'test-key',
} as const;
const gemini = {
  protocol: 'gemini_generate',
  baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  model: 'gemini-test-model',
  apiKey: 'test-key',
} as const;

const prompt: AiLayeredPrompt = {
  system: '按约定格式输出',
  messages: [{ role: 'user', content: '生成行程' }, { role: 'assistant', content: '收到' }],
};
const schema = { type: 'object', properties: { trip: { type: 'string' } } };
const options = { maxTokens: 12000, temperature: 0.3, stream: true, jsonSchema: { name: 'trip', schema } };

describe('原生 AI 请求的思考强度', () => {
  it.each([
    { model: 'claude-opus-4-5', reasoningEffort: 'low', effort: 'low' },
    { model: 'claude-opus-4-5', reasoningEffort: 'medium', effort: 'medium' },
    { model: 'claude-opus-4-5', reasoningEffort: 'high', effort: 'high' },
    { model: 'claude-opus-4-8', reasoningEffort: 'xhigh', effort: 'xhigh' },
    { model: 'claude-opus-4-8', reasoningEffort: ' MAX ', effort: 'max' },
  ])('Anthropic 用 output_config.effort 表达 $reasoningEffort，保留缓存块与鉴权', ({ model, reasoningEffort, effort }) => {
    const request = buildAiGenerateRequest({ ...anthropic, model }, prompt, { ...options, reasoningEffort });

    expect(request.headers).toEqual({
      'Content-Type': 'application/json',
      'x-api-key': 'test-key',
      'anthropic-version': '2023-06-01',
    });
    expect(JSON.parse(request.body)).toEqual({
      model,
      max_tokens: 12000,
      system: [{ type: 'text', text: '按约定格式输出', cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: '生成行程' }, { role: 'assistant', content: '收到' }],
      output_config: { effort },
    });
  });

  it('Anthropic 的 none 明确关闭思考，不下发 effort 或温度', () => {
    const request = buildAiGenerateRequest(anthropic, '生成行程', { ...options, reasoningEffort: 'none' });

    expect(JSON.parse(request.body)).toEqual({
      model: 'claude-opus-4-5',
      max_tokens: 12000,
      messages: [{ role: 'user', content: '生成行程' }],
      thinking: { type: 'disabled' },
    });
  });

  it.each([
    ['minimal', 'MINIMAL'], ['low', 'LOW'], ['medium', 'MEDIUM'], [' HIGH ', 'HIGH'], ['xhigh', 'XHIGH'],
  ])('Gemini 用 REST 枚举表达 %s，保留结构化输出与鉴权', (reasoningEffort, thinkingLevel) => {
    const request = buildAiGenerateRequest(gemini, prompt, { ...options, reasoningEffort });

    expect(request.headers).toEqual({ 'Content-Type': 'application/json', 'x-goog-api-key': 'test-key' });
    expect(JSON.parse(request.body)).toEqual({
      systemInstruction: { parts: [{ text: '按约定格式输出' }] },
      contents: [
        { role: 'user', parts: [{ text: '生成行程' }] },
        { role: 'model', parts: [{ text: '收到' }] },
      ],
      generationConfig: {
        maxOutputTokens: 12000,
        responseMimeType: 'application/json',
        responseSchema: schema,
        thinkingConfig: { thinkingLevel },
      },
    });
  });

  it('可关闭思考的 Gemini 预算模型用 thinkingBudget: 0 表达 none', () => {
    const request = buildAiGenerateRequest({ ...gemini, model: 'gemini-2.5-flash' }, '生成行程', {
      maxTokens: 4000, jsonMode: true, temperature: 0.3, reasoningEffort: 'none',
    });

    expect(JSON.parse(request.body)).toEqual({
      contents: [{ role: 'user', parts: [{ text: '生成行程' }] }],
      generationConfig: {
        maxOutputTokens: 4000,
        responseMimeType: 'application/json',
        thinkingConfig: { thinkingBudget: 0 },
      },
    });
  });

  it('未设置、供应商默认及非法档位保持现有请求体与采样温度', () => {
    const commonEfforts = [undefined, null, 'provider_default', 'HIGH!', 'custom_tier'];
    for (const reasoningEffort of [...commonEfforts, 'minimal']) {
      const request = buildAiGenerateRequest(anthropic, '生成行程', { temperature: 0, reasoningEffort });
      expect(JSON.parse(request.body)).toEqual({
        model: 'claude-opus-4-5',
        max_tokens: 4096,
        messages: [{ role: 'user', content: '生成行程' }],
        temperature: 0,
      });
    }
    for (const reasoningEffort of [...commonEfforts, 'max']) {
      const request = buildAiGenerateRequest(gemini, '生成行程', { temperature: 0, reasoningEffort });
      expect(JSON.parse(request.body)).toEqual({
        contents: [{ role: 'user', parts: [{ text: '生成行程' }] }],
        generationConfig: { maxOutputTokens: 4096, temperature: 0 },
      });
    }
  });
});
