import { describe, expect, it } from 'vitest';
import {
  aiReasoningEffortLabel,
  buildAiGenerateRequest,
  extractOpenAiSseText,
  isAiReasoningEffort,
  lookupAiCatalogModel,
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

const OPENAI = {
  protocol: 'openai_chat' as const,
  baseUrl: 'https://api.openai.com/v1',
};

const optionValues = (input: Parameters<typeof resolveAiReasoningCapability>[0]): string[] =>
  resolveAiReasoningCapability(input).options.map((item) => item.value);

describe('AI 思考强度能力解析', () => {
  it('非 OpenAI 兼容协议、未填写或无法识别的地址只开放默认选项', () => {
    expect(resolveAiReasoningCapability({ protocol: 'anthropic_messages', model: 'claude-sonnet-4-5' })).toMatchObject({
      state: 'unsupported_protocol',
      supported: false,
      options: [{ value: 'provider_default' }],
    });
    expect(resolveAiReasoningCapability({ protocol: 'gemini_generate', model: 'gemini-2.5-flash' })).toMatchObject({
      state: 'unsupported_protocol',
      supported: false,
      options: [{ value: 'provider_default' }],
    });
    expect(resolveAiReasoningCapability({ protocol: 'openai_chat', baseUrl: '', model: '' })).toMatchObject({
      state: 'incomplete',
      supported: false,
      options: [{ value: 'provider_default' }],
    });
    expect(
      resolveAiReasoningCapability({ protocol: 'openai_chat', baseUrl: 'not-a-url', model: 'gpt-6-sol' }),
    ).toMatchObject({ state: 'invalid_url', supported: false });
    expect(
      resolveAiReasoningCapability({ protocol: 'openai_chat', baseUrl: 'https://custom.example.com/v1', model: 'gpt-6-sol' }),
    ).toMatchObject({
      state: 'unknown_provider',
      supported: false,
      options: [{ value: 'provider_default' }],
      hint: expect.stringMatching(/模型目录未收录当前服务地址/),
    });
  });

  it('按模型目录返回不同网关与模型的真实档位', () => {
    expect(resolveAiReasoningCapability(GO_DEEPSEEK)).toMatchObject({
      state: 'available',
      supported: true,
      maxOutputTokens: 384000,
    });
    expect(optionValues(GO_DEEPSEEK)).toEqual(['provider_default', 'low', 'high', 'max']);

    // OpenCode 按量入口的同一模型带 toggle，因此额外提供 none。
    expect(optionValues(OPENCODE_DEEPSEEK)).toEqual(['provider_default', 'none', 'low', 'high', 'max']);

    // 目录未收录的模型不能套用同网关其他模型的档位。
    expect(resolveAiReasoningCapability({ ...GO_DEEPSEEK, model: 'other-model' })).toMatchObject({
      state: 'unknown_model',
      supported: false,
      options: [{ value: 'provider_default' }],
      hint: expect.stringMatching(/模型目录未收录当前模型/),
    });

    // 仅声明 toggle 的模型只额外提供 none。
    expect(resolveAiReasoningCapability({ ...GO_DEEPSEEK, model: 'minimax-m3' })).toMatchObject({
      state: 'available',
      supported: true,
    });
    expect(optionValues({ ...GO_DEEPSEEK, model: 'minimax-m3' })).toEqual(['provider_default', 'none']);

    // 固定启用思考、无档位的模型保持禁用。
    expect(resolveAiReasoningCapability({ ...GO_DEEPSEEK, model: 'mimo-v2.5' })).toMatchObject({
      state: 'fixed_reasoning',
      supported: false,
      maxOutputTokens: 128000,
    });

    expect(resolveAiReasoningCapability({ ...OPENAI, model: 'gpt-6-sol' })).toMatchObject({
      state: 'available',
      supported: true,
      maxOutputTokens: 128000,
    });
    expect(optionValues({ ...OPENAI, model: 'gpt-6-sol' })).toEqual([
      'provider_default',
      'none',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    expect(resolveAiReasoningCapability({ ...OPENAI, model: 'gpt-4o-mini' })).toMatchObject({
      state: 'non_reasoning',
      supported: false,
      maxOutputTokens: 16384,
      hint: expect.stringMatching(/不声明思考能力/),
    });

    // OpenRouter 的该模型只声明 toggle，不应显示不存在的分级档位。
    expect(optionValues({
      protocol: 'openai_chat',
      baseUrl: 'https://openrouter.ai/api/v1',
      model: 'anthropic/claude-sonnet-4.5',
    })).toEqual(['provider_default', 'none']);
  });

  it('忽略版本段差异并通过 canonical 模型别名解析新模型 ID', () => {
    expect(lookupAiCatalogModel({ baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-v4.1-flash' })).toMatchObject({
      status: 'found',
      providerId: 'deepseek',
      spec: { reasoning: true, toggle: true, efforts: ['low', 'high', 'max'] },
    });
    expect(optionValues({
      protocol: 'openai_chat',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-v4.1-flash',
    })).toEqual(['provider_default', 'none', 'low', 'high', 'max']);

    expect(lookupAiCatalogModel({ baseUrl: 'https://api.minimaxi.com/v1', model: 'MiniMax-M4' })).toMatchObject({
      status: 'found',
      providerId: 'minimax-cn',
    });
    expect(optionValues({
      protocol: 'openai_chat',
      baseUrl: 'https://api.minimaxi.com/v1',
      model: 'MiniMax-M4',
    })).toEqual(['provider_default', 'low', 'medium', 'high', 'xhigh', 'max']);

    expect(lookupAiCatalogModel({ ...GO_DEEPSEEK, model: 'other-model' })).toEqual({
      status: 'unknown_model',
      providerId: 'opencode-go',
    });
    expect(lookupAiCatalogModel({ baseUrl: 'https://custom.example.com/v1', model: 'gpt-6-sol' })).toEqual({
      status: 'unknown_provider',
    });
  });

  it('目录中的非标准档位值按目录保留，字面量 default 不作为档位', () => {
    const capability = resolveAiReasoningCapability({
      protocol: 'openai_chat',
      baseUrl: 'https://api.groq.com/openai/v1',
      model: 'qwen/qwen3.8-27b',
    });
    expect(capability.state).toBe('available');
    expect(capability.options.map((item) => item.value)).toEqual([
      'provider_default',
      'none',
      'low',
      'medium',
      'high',
    ]);
    expect(capability.maxOutputTokens).toBe(16384);
  });

  it('档位展示名与语法校验不依赖固定枚举', () => {
    expect(aiReasoningEffortLabel('provider_default')).toBe('跟随模型供应商（默认）');
    expect(aiReasoningEffortLabel('none')).toBe('关闭思考（none）');
    expect(aiReasoningEffortLabel('minimal')).toBe('极低（minimal）');
    expect(aiReasoningEffortLabel('high')).toBe('高（high）');
    expect(aiReasoningEffortLabel('xhigh')).toBe('较高（xhigh）');
    expect(aiReasoningEffortLabel('max')).toBe('最高（max）');
    expect(aiReasoningEffortLabel('ultra')).toBe('ultra');
    expect(aiReasoningEffortLabel(' MAX ')).toBe('最高（max）');

    expect(isAiReasoningEffort('provider_default')).toBe(true);
    expect(isAiReasoningEffort('max')).toBe(true);
    expect(isAiReasoningEffort('xhigh')).toBe(true);
    expect(isAiReasoningEffort('custom_tier-2')).toBe(true);
    expect(isAiReasoningEffort('')).toBe(false);
    expect(isAiReasoningEffort('HIGH')).toBe(false);
    expect(isAiReasoningEffort('has space')).toBe(false);
    expect(isAiReasoningEffort('1abc')).toBe(false);
    expect(isAiReasoningEffort('a'.repeat(33))).toBe(false);
    expect(isAiReasoningEffort(null)).toBe(false);
  });

  it('不支持或非法的档位归一化为供应商默认，支持的新档位保留', () => {
    expect(normalizeAiReasoningEffort('medium', GO_DEEPSEEK)).toBe('provider_default');
    expect(normalizeAiReasoningEffort('none', GO_DEEPSEEK)).toBe('provider_default');
    expect(normalizeAiReasoningEffort('high', GO_DEEPSEEK)).toBe('high');
    expect(normalizeAiReasoningEffort('max', GO_DEEPSEEK)).toBe('max');
    expect(normalizeAiReasoningEffort(' MAX ', GO_DEEPSEEK)).toBe('max');
    expect(normalizeAiReasoningEffort('none', OPENCODE_DEEPSEEK)).toBe('none');
    expect(normalizeAiReasoningEffort('xhigh', GO_DEEPSEEK)).toBe('provider_default');
    expect(normalizeAiReasoningEffort('high', { ...GO_DEEPSEEK, model: 'other-model' })).toBe('provider_default');
    expect(normalizeAiReasoningEffort('none', { protocol: 'anthropic_messages' })).toBe('provider_default');
    expect(normalizeAiReasoningEffort('bogus', GO_DEEPSEEK)).toBe('provider_default');
    expect(normalizeAiReasoningEffort(undefined, GO_DEEPSEEK)).toBe('provider_default');
  });

  it('协议请求只做语法校验并原样下发档位，目录过滤由能力解析与预算解析负责', () => {
    const requestBody = (config: typeof GO_DEEPSEEK | typeof OPENCODE_DEEPSEEK, effort: string, extra: { stream?: boolean } = {}) =>
      JSON.parse(
        buildAiGenerateRequest(
          { ...config, apiKey: 'oc_sk_test' },
          'x',
          { maxTokens: 4096, reasoningEffort: effort, ...extra },
        ).body,
      ) as Record<string, unknown>;

    expect(requestBody(GO_DEEPSEEK, 'medium').reasoning_effort).toBe('medium');
    expect(requestBody(GO_DEEPSEEK, 'none').reasoning_effort).toBe('none');
    expect(requestBody(GO_DEEPSEEK, 'low').reasoning_effort).toBe('low');
    expect(requestBody(GO_DEEPSEEK, ' HIGH ').reasoning_effort).toBe('high');
    expect(requestBody(GO_DEEPSEEK, 'max').reasoning_effort).toBe('max');
    expect(requestBody(GO_DEEPSEEK, 'provider_default').reasoning_effort).toBeUndefined();
    expect(requestBody(GO_DEEPSEEK, 'bogus value').reasoning_effort).toBeUndefined();
    expect(requestBody(OPENCODE_DEEPSEEK, 'none')).toMatchObject({ reasoning_effort: 'none' });

    const streamed = buildAiGenerateRequest(
      { ...GO_DEEPSEEK, apiKey: 'oc_sk_test' },
      'x',
      { maxTokens: 4096, reasoningEffort: 'max', stream: true },
    );
    expect(streamed.headers['Accept']).toBe('text/event-stream');
    expect(JSON.parse(streamed.body)).toMatchObject({ stream: true, reasoning_effort: 'max' });

    const anthropic = JSON.parse(
      buildAiGenerateRequest(
        {
          protocol: 'anthropic_messages',
          baseUrl: 'https://api.anthropic.com/v1',
          model: 'claude-sonnet-4-5',
          apiKey: 'sk-ant',
        },
        'x',
        { maxTokens: 4096, reasoningEffort: 'max' },
      ).body,
    );
    expect(anthropic.reasoning_effort).toBeUndefined();
  });

  it('生成预算按目录档位预留，并受模型目录输出上限约束', () => {
    const sanitized = resolveAiGenerationLimits(
      { reasoning_effort: 'medium', max_tokens_mode: 'auto' },
      4,
      GO_DEEPSEEK,
    );
    expect(sanitized.reasoningEffort).toBe('provider_default');
    expect(sanitized.maxTokens).toBe(40960);
    const raw = resolveAiGenerationLimits({ reasoning_effort: 'medium', max_tokens_mode: 'auto' }, 4);
    expect(raw.maxTokens).toBe(36864);

    const max = resolveAiGenerationLimits(
      { reasoning_effort: 'max', max_tokens_mode: 'auto' },
      4,
      GO_DEEPSEEK,
    );
    expect(max.reasoningEffort).toBe('max');
    expect(max.maxTokens).toBe(57344);

    const unsupported = resolveAiGenerationLimits(
      { reasoning_effort: 'xhigh', max_tokens_mode: 'auto' },
      4,
      GO_DEEPSEEK,
    );
    expect(unsupported.reasoningEffort).toBe('provider_default');
    expect(unsupported.maxTokens).toBe(40960);

    // 目录标注的输出上限低于内置上限时，自动 / 不限 / 自定义都不超过该上限。
    const smallOutput = { ...OPENAI, model: 'gpt-4o-mini' };
    expect(resolveAiGenerationLimits({ max_tokens_mode: 'auto' }, 4, smallOutput).maxTokens).toBe(16384);
    expect(resolveAiGenerationLimits({ max_tokens_mode: 'unlimited' }, 4, smallOutput).maxTokens).toBe(16384);
    expect(
      resolveAiGenerationLimits({ max_tokens_mode: 'custom', max_tokens: 20000 }, 4, smallOutput).maxTokens,
    ).toBe(16384);

    // 目录输出上限高于内置上限时，仍以内置上限为准。
    expect(
      resolveAiGenerationLimits(
        { reasoning_effort: 'max', max_tokens_mode: 'unlimited' },
        4,
        { ...OPENAI, model: 'gpt-6-sol' },
      ).maxTokens,
    ).toBe(65536);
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
