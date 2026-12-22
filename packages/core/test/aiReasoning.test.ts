import { describe, expect, it } from 'vitest';
import {
  buildAiGenerateRequest,
  extractOpenAiSseText,
  normalizeAiReasoningEffort,
  resolveAiGenerationLimits,
  resolveAiReasoningCapability,
} from '../src/index.js';

const GO_DEEPSEEK = {
  protocol: 'openai_chat' as const,
  baseUrl: 'https://opencode.ai/inference/go/openai/v1',
  model: 'deepseek-v4.1-flash',
};

const OPENCODE_DEEPSEEK = {
  protocol: 'openai_chat' as const,
  baseUrl: 'https://opencode.ai/inference/openai/v1',
  model: 'deepseek-v4.1-flash',
};

describe('AI 思考强度能力解析', () => {
  it('非 OpenAI 兼容协议和未知服务商仅开放默认选项', () => {
    expect(resolveAiReasoningCapability({ protocol: 'anthropic_messages', model: 'claude-sonnet-4-5' })).toMatchObject({
      supported: false,
      options: [{ value: 'provider_default' }],
    });
    expect(resolveAiReasoningCapability({ protocol: 'gemini_generate', model: 'gemini-2.5-flash' })).toMatchObject({
      supported: false,
      options: [{ value: 'provider_default' }],
    });
    expect(
      resolveAiReasoningCapability({ protocol: 'openai_chat', baseUrl: 'https://custom.example.com/v1', model: 'gpt-5' }),
    ).toMatchObject({ supported: false, options: [{ value: 'provider_default' }] });
  });

  it('按服务商与模型返回受支持的档位', () => {
    expect(resolveAiReasoningCapability(GO_DEEPSEEK).options.map((item) => item.value)).toEqual([
      'provider_default',
      'none',
      'low',
      'high',
    ]);
    expect(
      resolveAiReasoningCapability({ ...GO_DEEPSEEK, model: 'other-model' }).options.map((item) => item.value),
    ).toEqual(['provider_default', 'none', 'low', 'medium', 'high']);
    expect(resolveAiReasoningCapability(OPENCODE_DEEPSEEK).options.map((item) => item.value)).toEqual([
      'provider_default',
      'none',
      'low',
      'high',
    ]);
    expect(
      resolveAiReasoningCapability({ ...OPENCODE_DEEPSEEK, model: 'other-model' }).options.map((item) => item.value),
    ).toEqual(['provider_default', 'none', 'low', 'medium', 'high']);
    expect(
      resolveAiReasoningCapability({
        protocol: 'openai_chat',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-5',
      }).options.map((item) => item.value),
    ).toEqual(['provider_default', 'low', 'medium', 'high']);
    expect(
      resolveAiReasoningCapability({
        protocol: 'openai_chat',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
      }).supported,
    ).toBe(false);
    expect(
      resolveAiReasoningCapability({
        protocol: 'openai_chat',
        baseUrl: 'https://openrouter.ai/api/v1',
        model: 'anthropic/claude-sonnet-4.5',
      }).options.map((item) => item.value),
    ).toEqual(['provider_default', 'low', 'medium', 'high']);
  });

  it('不支持或非法的档位归一化为供应商默认', () => {
    expect(normalizeAiReasoningEffort('medium', GO_DEEPSEEK)).toBe('provider_default');
    expect(normalizeAiReasoningEffort('high', GO_DEEPSEEK)).toBe('high');
    expect(normalizeAiReasoningEffort('none', { protocol: 'anthropic_messages' })).toBe('provider_default');
    expect(normalizeAiReasoningEffort('bogus', GO_DEEPSEEK)).toBe('provider_default');
  });

  it('请求构造会过滤模型不支持的思考强度并支持流式参数', () => {
    const filtered = JSON.parse(
      buildAiGenerateRequest(
        { ...GO_DEEPSEEK, apiKey: 'oc_sk_test' },
        'x',
        { maxTokens: 4096, reasoningEffort: 'medium' },
      ).body,
    );
    expect(filtered.reasoning_effort).toBeUndefined();

    const streamed = buildAiGenerateRequest(
      { ...GO_DEEPSEEK, apiKey: 'oc_sk_test' },
      'x',
      { maxTokens: 4096, reasoningEffort: 'none', stream: true },
    );
    expect(streamed.headers['Accept']).toBe('text/event-stream');
    expect(JSON.parse(streamed.body)).toMatchObject({ stream: true, reasoning_effort: 'none' });
  });

  it('生成预算解析使用归一化后的思考强度', () => {
    const sanitized = resolveAiGenerationLimits(
      { reasoning_effort: 'medium', max_tokens_mode: 'auto' },
      4,
      GO_DEEPSEEK,
    );
    expect(sanitized.reasoningEffort).toBe('provider_default');
    expect(sanitized.maxTokens).toBe(40960);
    const raw = resolveAiGenerationLimits({ reasoning_effort: 'medium', max_tokens_mode: 'auto' }, 4);
    expect(raw.maxTokens).toBe(36864);
  });
});

describe('OpenAI 兼容 SSE 响应解析', () => {
  it('累积正文、忽略思考片段并识别结束与截断', () => {
    const sse = [
      'data: {"choices":[{"delta":{"reasoning_content":"先想一想"}}]}',
      '',
      'data: {"choices":[{"delta":{"content":"{\\"trip\\":"}}]}',
      '',
      'data: {"choices":[{"delta":{"content":"{}}"},"finish_reason":"stop"}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    expect(extractOpenAiSseText(sse)).toEqual({ text: '{"trip":{}}' });

    const truncated = [
      'data: {"choices":[{"delta":{"reasoning_content":"想"}}]}',
      'data: {"choices":[{"delta":{"content":"部分正文"},"finish_reason":"length"}]}',
    ].join('\n');
    expect(extractOpenAiSseText(truncated)).toEqual({ text: '部分正文', truncated: true });
  });

  it('只返回推理内容时标记 reasoningOnly，错误事件透出错误', () => {
    expect(
      extractOpenAiSseText(
        'data: {"choices":[{"delta":{"reasoning_content":"只有思考"},"finish_reason":"stop"}]}\ndata: [DONE]\n',
      ),
    ).toMatchObject({ text: '', reasoningOnly: true });
    expect(
      extractOpenAiSseText('data: {"choices":[{"delta":{"content":"好"}}]}\n'),
    ).toEqual({ text: '好' });
    expect(extractOpenAiSseText('data: {"error":{"message":"上游错误"}}')).toEqual({
      text: '',
      error: '上游错误',
    });
    expect(extractOpenAiSseText('not-sse')).toEqual({ text: '', malformed: true });
    expect(extractOpenAiSseText('')).toEqual({ text: '' });
  });
});
