import { describe, expect, it } from 'vitest';
import { parseReasoningDefaults } from '../src/ai/index.js';
import {
  aiReasoningDefaultLabel,
  aiReasoningEffortLabel,
  buildAiGenerateRequest,
  createAiCatalog,
  extractOpenAiSseText,
  isAiReasoningEffort,
  lookupAiCatalogModel,
  normalizeAiReasoningEffort,
  resolveAiGenerationLimits,
  resolveAiReasoningCapability,
} from '../src/index.js';

describe('省略思考参数时的展示', () => {
  const openai = { protocol: 'openai_chat', baseUrl: 'https://api.openai.com/v1/', model: 'gpt-5.2' } as const;
  it('独立知识按完整快照替换，不覆盖站点声明，不放宽档位，也不接收无来源或冲突数据', () => {
    const source = {
      owners: ['demo'], protocol: 'openai_chat', endpoint: 'https://demo.test/v1',
      sources: ['https://docs.demo.test/'], models: { sample: { level: 'low' } },
    };
    const input = { ...openai, model: 'alias', baseUrl: 'https://relay.test/v1' };
    const catalog = (provider: unknown) => createAiCatalog({
      v: 1, source: 'https://catalog.test', fetchedAt: '2026-12-29T00:00:00.000Z',
      signatures: ['effort:low,high'], reasoningDefaults: { v: 1, providers: [provider] },
      providers: [{ id: 'relay', api: input.baseUrl, models: { alias: [0, 2048, 'demo/sample'] } }],
    });
    expect(aiReasoningDefaultLabel(input, undefined, catalog(source))).toBe('默认（原厂参考：低）');
    expect(aiReasoningDefaultLabel(input, 'high', catalog(source))).toBe('默认（高）');
    expect(aiReasoningDefaultLabel(openai, undefined, catalog(source))).toBe('默认（由服务商决定）');
    expect(aiReasoningDefaultLabel(input, undefined, catalog({ ...source, models: { sample: { level: 'max' } } })))
      .toBe('默认（由服务商决定）');
    for (const patch of [{ sources: [] }, { sources: ['file:///docs'] }, { models: { sample: { level: 'invalid' } } },
      { owners: ['demo', 'demo'] }, { rule: { prefix: '.*', level: 'high' } }, { unexpected: true }]) {
      const invalid = { ...source, ...patch };
      expect(() => parseReasoningDefaults({ v: 1, providers: [invalid] })).toThrow();
      expect(aiReasoningDefaultLabel(openai, undefined, catalog(invalid))).toBe('默认（关闭）');
    }
  });

  it('明确归属的托管 OSS 模型只展示 Harmony 参考值', () => {
    expect(aiReasoningDefaultLabel({ ...openai, baseUrl: 'https://routellm.abacus.ai/v1', model: 'openai/gpt-oss-120b' }))
      .toBe('默认（原厂参考：中）');
  });

  it('按确切型号展示官方默认值，不推测未知变体或相似域名', () => {
    expect(aiReasoningDefaultLabel(openai)).toBe('默认（关闭）');
    expect(aiReasoningDefaultLabel({ ...openai, model: 'gpt-5.5' })).toBe('默认（中）');
    for (const model of ['gpt-5.2-pro', 'gpt-5.2-custom', 'anthropic/gpt-5.2', 'unknown']) {
      expect(aiReasoningDefaultLabel({ ...openai, model })).toBe('默认（由服务商决定）');
    }
    expect(aiReasoningDefaultLabel({ ...openai, baseUrl: 'https://api.openai.com.example/v1' })).toBe('默认（原厂参考：关闭）');
  });

  it.each(['gpt-6.2-sol', 'a6api/openai/gpt-6.2-astra'])('兼容站点 %s 区分推测与声明，默认不发强度', (model) => {
    const input = { ...openai, baseUrl: 'https://api-a6api.asia/v1', model };
    expect(optionValues(input)).toEqual(['provider_default', 'low', 'medium', 'high', 'xhigh', 'max']);
    expect(aiReasoningDefaultLabel(input)).toBe('默认（推测：中）');
    expect(aiReasoningDefaultLabel(input, 'high')).toBe('默认（高）');
    const request = buildAiGenerateRequest({ ...input, apiKey: 'test' }, 'x', { maxTokens: 4096, reasoningEffort: 'provider_default' });
    const body = JSON.parse(request.body);
    expect(body.model).toBe(model);
    expect(body).not.toHaveProperty('reasoning_effort');
  });

  it.each(['', 'openai/', 'auto/', 'default/', 'a6api/', 'relay/'])('站点声明优先于原厂参考：%s', (prefix) => {
    const input = { ...openai, baseUrl: 'https://relay.a6api.example/v1', model: `${prefix}gpt-5.2` };
    expect(aiReasoningDefaultLabel(input, 'high')).toBe('默认（高）');
    expect(aiReasoningDefaultLabel(input, 'default')).toBe('默认（原厂参考：关闭）');
  });

  it('生效目录决定身份与推测范围，不按名称、手动选项或冲突别名猜测', () => {
    const baseUrl = 'https://relay.example/v1';
    const catalog = createAiCatalog({
      v: 1, source: 'https://catalog.test', fetchedAt: '2026-12-29T00:00:00.000Z',
      signatures: ['effort:low,medium,high', 'effort:high', 'effort:none,low,high'],
      providers: [
        { id: 'relay', api: baseUrl, models: {
          private: [0, 2048, 'openai/gpt-8.1-sol'], limited: [1, 2048, 'openai/gpt-8.2-sol'],
          'openai/gpt-5.2': [0, 2048], renamed: [2, 1024, 'openai/gpt-5.2'],
          left: [0, 1024, 'openai/gpt-8-20260101'], right: [0, 1024, 'openai/gpt-8-20260202'],
          shared: [0, 1024, 'openai/gpt-8'], other: [0, 2048, 'vendor/bot'],
          mixed: [0, 2048, 'openai/gpt-8.5'], variant: [0, 2048, 'openai/gpt-8.1-private'],
        } },
        { id: 'second', api: baseUrl, models: { shared: [0, 2048, 'google/gemini-3.8-flash'] } },
      ],
    });
    const label = (model: string, declared?: string) => aiReasoningDefaultLabel({ ...openai, baseUrl, model }, declared, catalog);
    expect(label('private')).toBe('默认（推测：中）');
    expect(label('renamed')).toBe('默认（原厂参考：关闭）');
    expect(label('shared', 'low')).toBe('默认（低）');
    for (const model of ['limited', 'openai/gpt-5.2', 'other', 'shared', 'gpt-8', 'gpt-9-sol', 'mixed', 'variant']) {
      expect(label(model), model).toBe('默认（由服务商决定）');
    }
  });

  it.each([
    ['auto/deepseek-v4-pro', '原厂参考：高'], ['glm-5.4', '原厂参考：投入最高'],
    ['claude-fable-5-2', '原厂参考：投入高'], ['gemini-3.7-flash', '推测：中'],
    ['qwen3.8-max', '原厂参考：较高'], ['qwen4-max', '原厂参考：高'],
    ['kimi-k3', '原厂参考：最高'], ['minimax-m4', '原厂参考：最高'],
    ['grok-4.3', '原厂参考：低'], ['grok-4.7', '原厂参考：高'],
    ['gpt-5.4-pro', '原厂参考：中'], ['gpt-5.5-pro', '原厂参考：高'],
    ['gpt-5.3-codex', '由服务商决定'], ['private/gpt-6.2-sol', '由服务商决定'],
    ['a6api/gpt-5.2', '由服务商决定'], ['auto/default/gpt-5.2', '由服务商决定'],
  ])('兼容地址根据原厂证据区分投入、推测和未知：%s', (model, expected) => {
    expect(aiReasoningDefaultLabel({ ...openai, baseUrl: 'https://relay.example/v1', model })).toBe(`默认（${expected}）`);
  });

  it.each([
    ['anthropic_messages', 'https://api.anthropic.com/v1', 'claude-opus-4-6', '关闭，投入高'],
    ['anthropic_messages', 'https://api.anthropic.com/v1', 'claude-sonnet-5-6', '自适应，投入中'],
    ['gemini_generate', 'https://generativelanguage.googleapis.com/v1beta', 'models/gemini-3.1-flash-lite', '极低'],
    ['gemini_generate', 'https://generativelanguage.googleapis.com/v1beta', 'gemini-3-flash-preview', '高'],
  ] as const)('展示 %s 的默认行为而不发送推断参数：%s/%s', (protocol, baseUrl, model, label) => {
    const config = { protocol, baseUrl, model, apiKey: 'test' };
    expect(aiReasoningDefaultLabel(config)).toBe(`默认（${label}）`);
    const body = JSON.parse(buildAiGenerateRequest(config, 'x', { maxTokens: 4096, reasoningEffort: 'provider_default' }).body);
    expect(body.thinking).toBeUndefined();
    expect(body.output_config).toBeUndefined();
    expect(body.generationConfig?.thinkingConfig).toBeUndefined();
  });
});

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
  it('未知协议、未填写或无法识别的地址只开放默认选项', () => {
    expect(resolveAiReasoningCapability({ protocol: 'other' }).state).toBe('unsupported_protocol');
    expect(resolveAiReasoningCapability({ protocol: 'anthropic_messages', model: 'claude-sonnet-4-5' })).toMatchObject({
      state: 'incomplete',
      supported: false,
      options: [{ value: 'provider_default' }],
    });
    expect(resolveAiReasoningCapability({ protocol: 'gemini_generate', model: 'gemini-2.5-flash' })).toMatchObject({
      state: 'incomplete',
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
  });

  const gateway = { protocol: 'openai_chat', baseUrl: 'https://custom.example.com/v1' };
  it('已识别的原生模型只提供协议和目录共同支持的档位', () => {
    const gemini = { protocol: 'gemini_generate', baseUrl: 'https://generativelanguage.googleapis.com/v1beta' };
    expect(optionValues({ ...gemini, model: 'gemini-2.5-flash' })).toEqual(['provider_default', 'none']);
    expect(optionValues({ ...gemini, model: 'gemini-2.5-pro' })).toEqual(['provider_default']);
    expect(optionValues({ ...gemini, model: 'gemini-3-flash-preview' })).toEqual(['provider_default', 'minimal', 'low', 'medium', 'high']);
    expect(optionValues({ ...gemini, model: 'models/gemini-3-flash-preview' })).toEqual(['provider_default', 'minimal', 'low', 'medium', 'high']);
    const claude = { protocol: 'anthropic_messages', baseUrl: gateway.baseUrl };
    expect(optionValues({ ...claude, model: 'anthropic/claude-opus-4-6' })).toEqual(['provider_default', 'none', 'low', 'medium', 'high', 'max']);
  });
  it.each([
    ['anthropic_messages', ['none', 'low', 'medium', 'high', 'xhigh', 'max']],
    ['gemini_generate', ['none', 'minimal', 'low', 'medium', 'high', 'xhigh']],
  ] as const)('第三方 %s 私有模型可手动选档，不覆盖默认值或推断输出上限', (protocol, tiers) => {
    const input = { ...gateway, protocol, model: 'private-model' };
    expect(optionValues(input)).toEqual(['provider_default', ...tiers]);
    expect(resolveAiReasoningCapability(input)).toMatchObject({ supported: true, maxOutputTokens: null });
    expect(normalizeAiReasoningEffort(undefined, input)).toBe('provider_default');
    expect(normalizeAiReasoningEffort('high', input)).toBe('high');
  });
  it('使用生效目录的别名和明确前缀；多家同名时不任选其一', () => {
    const catalog = createAiCatalog({
      v: 1, source: 'https://catalog.test', fetchedAt: '2026-12-29T00:00:00.000Z',
      signatures: ['effort:high,ultra', 'off'],
      providers: [
        { id: 'openai', api: 'https://api.openai.com/v1', models: { shared: [0, 1024, 'openai/alias'] } },
        { id: 'deepseek', api: 'https://api.deepseek.com', models: { shared: [1, 4096] } },
      ],
    });
    const resolve = (model: string) => resolveAiReasoningCapability({ ...gateway, model }, catalog);
    expect(resolve('shared').state).toBe('unknown_provider');
    expect(resolve('openai/alias').options.map(({ value }) => value)).toEqual(['provider_default', 'high', 'ultra']);
    expect(resolve('deepseek/shared')).toMatchObject({ supported: false, maxOutputTokens: null });
  });

  it.each(['gpt-5.2', 'openai/gpt-5.2'])('未知网关按原厂 ID %s 参考档位，不借用输出上限', (model) => {
    const input = { ...gateway, model };
    expect(resolveAiReasoningCapability(input)).toMatchObject({
      supported: true, hint: expect.stringContaining('参考 OpenAI'), maxOutputTokens: null,
    });
    expect(optionValues(input)).toEqual(['provider_default', 'none', 'low', 'medium', 'high', 'xhigh']);
    expect(normalizeAiReasoningEffort('max', input)).toBe('provider_default');
    expect(resolveAiGenerationLimits({ reasoning_effort: 'high' }, 2, input).reasoningEffort).toBe('high');
  });

  it('原厂无思考能力时不开放手动档位，且不套用原厂较小的输出上限', () => {
    const input = { ...gateway, model: 'gpt-4o-mini' };
    expect(optionValues(input)).toEqual(['provider_default']);
    expect(resolveAiGenerationLimits({ max_tokens_mode: 'unlimited' }, 2, input).maxTokens).toBe(65536);
  });

  it.each(['private-model', 'other/gpt-5.2', 'gpt-5.2-private'])('未识别的 %s 可手动指定常用档，不猜测相似模型', (model) => {
    const input = { ...gateway, model };
    expect(resolveAiReasoningCapability(input)).toMatchObject({
      state: 'unknown_provider',
      supported: true, maxOutputTokens: null, hint: expect.stringContaining('手动'),
    });
    expect(optionValues(input)).toEqual(['provider_default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    expect(normalizeAiReasoningEffort('bogus', input)).toBe('provider_default');
    expect(normalizeAiReasoningEffort('high', input)).toBe('high');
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

  it('OpenAI 兼容请求只做语法校验并原样下发档位，不把同名字段发给原生协议', () => {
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
          model: 'claude-opus-4-6',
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
