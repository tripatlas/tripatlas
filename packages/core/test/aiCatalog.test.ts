import { describe, expect, it } from 'vitest';
import {
  buildAiCatalogPayload,
  buildAiCatalogSnapshot,
  createAiCatalog,
  getBundledAiCatalog,
  normalizeAiReasoningEffort,
  resolveAiGenerationLimits,
  resolveAiReasoningCapability,
} from '../src/index.js';
import { lookupAiCatalogReference } from '../src/services/aiCatalog.js';

const DEMO_RAW = {
  demo: {
    id: 'demo',
    name: 'Demo Gateway',
    api: 'https://api.demo.test/v1',
    models: {
      'demo-reasoner': {
        id: 'demo-reasoner',
        reasoning: true,
        reasoning_options: [
          { type: 'effort', values: ['low', 'high', 'ultra', 'default'] },
          { type: 'toggle' },
        ],
        limit: { output: 100000 },
      },
      'demo-off': {
        id: 'demo-off',
        reasoning: false,
        limit: { output: 8000 },
      },
      'demo-embed': {
        id: 'demo-embed',
        type: 'embedding',
        reasoning: false,
      },
      'vendor/model-alias': {
        id: 'vendor/model-alias',
        reasoning: true,
        reasoning_options: [{ type: 'effort', values: ['high'] }],
        limit: { output: 50000 },
        canonical_model_id: 'vendor/model-alias-2026',
      },
    },
  },
};

function buildDemoCatalog(outputOverride?: number) {
  const raw = structuredClone(DEMO_RAW) as Record<string, { models: Record<string, { limit?: { output?: number } }> }>;
  if (outputOverride !== undefined) {
    raw.demo!.models['demo-reasoner']!.limit = { output: outputOverride };
  }
  const snapshot = buildAiCatalogSnapshot(raw, {
    source: 'https://models.dev/api.json',
    fetchedAt: '2026-12-23T00:00:00.000Z',
  });
  return createAiCatalog(buildAiCatalogPayload(snapshot));
}

describe('AI 模型目录构造与校验', () => {
  it('随包内置目录可构建且计数、查找正常', () => {
    const bundled = getBundledAiCatalog();
    expect(bundled.providerCount).toBeGreaterThan(100);
    expect(bundled.modelCount).toBeGreaterThan(1000);
    expect(bundled.lookup({ baseUrl: 'https://api.openai.com/v1', model: 'gpt-6-sol' }).status).toBe('found');
  });

  it('从 models.dev 原始结构构造快照与目录：过滤非对话模型与 default 档位，保留未知档位与输出上限', () => {
    const snapshot = buildAiCatalogSnapshot(DEMO_RAW, {
      source: 'https://models.dev/api.json',
      fetchedAt: '2026-12-23T00:00:00.000Z',
    });
    expect(snapshot.providers).toHaveLength(1);
    const provider = snapshot.providers[0]!;
    expect(Object.keys(provider.models).sort()).toEqual([
      'demo-off',
      'demo-reasoner',
      'vendor/model-alias',
    ]);
    expect(provider.models['demo-reasoner']?.sig).toBe('toggle+effort:low,high,ultra');
    expect(provider.models['demo-off']?.sig).toBe('off');

    const catalog = createAiCatalog(
      buildAiCatalogPayload(snapshot),
    );
    expect(catalog.providerCount).toBe(1);
    expect(catalog.modelCount).toBe(3);
    const found = catalog.lookup({ baseUrl: 'https://api.demo.test/v1', model: 'demo-reasoner' });
    expect(found).toMatchObject({
      status: 'found',
      providerId: 'demo',
      modelId: 'demo-reasoner',
      spec: {
        reasoning: true,
        toggle: true,
        efforts: ['low', 'high', 'ultra'],
        maxOutputTokens: 100000,
      },
    });
    // canonical_model_id 带日期后缀时，未带后缀的模型别名仍可解析。
    const alias = catalog.lookup({ baseUrl: 'https://api.demo.test/v1', model: 'model-alias' });
    expect(alias).toMatchObject({ status: 'found', modelId: 'vendor/model-alias' });
    // 版本后缀差异（末尾 /v1）沿用同一服务商目录。
    expect(catalog.lookup({ baseUrl: 'https://api.demo.test', model: 'demo-off' }).status).toBe('found');
    expect(catalog.lookup({ baseUrl: 'https://other.demo.test/v1', model: 'demo-off' }).status).toBe(
      'unknown_provider',
    );
  });

  it('构造目录时拒绝版本不符、签名越界与非法模型元组', () => {
    const base = buildAiCatalogPayload(
      buildAiCatalogSnapshot(DEMO_RAW, {
        source: 'https://models.dev/api.json',
        fetchedAt: '2026-12-23T00:00:00.000Z',
      }),
    );
    expect(() => createAiCatalog({ ...base, v: 2 })).toThrow(/版本/);
    expect(() =>
      createAiCatalog({
        ...base,
        providers: [{ id: 'x', api: 'https://x.test/v1', models: { m: [99, 1000] } }],
      }),
    ).toThrow(/签名/);
    expect(() =>
      createAiCatalog({
        ...base,
        providers: [{ id: 'x', api: 'https://x.test/v1', models: { m: [0, -1] } }],
      }),
    ).toThrow(/输出上限/);
    expect(() =>
      createAiCatalog({
        ...base,
        providers: [{ id: 'x', api: 'https://x.test/v1', models: { m: ['0', 1000] } }],
      }),
    ).toThrow();
  });
});

describe('无服务地址时参考模型目录', () => {
  it.each([
    ['gpt-5.2', 'openai', { efforts: ['none', 'low', 'medium', 'high', 'xhigh'] }],
    [' OPENAI/GPT-5.2 ', 'openai', { efforts: ['none', 'low', 'medium', 'high', 'xhigh'] }],
    ['claude-sonnet-4-6', 'anthropic', { toggle: true, efforts: ['low', 'medium', 'high', 'max'], budgetTokens: true }],
    ['gemini-2.5-pro', 'google', { budgetTokens: true }],
    ['qwen3.5-plus', 'alibaba', { toggle: true, budgetTokens: true }],
    ['deepseek/deepseek-v4-pro', 'deepseek', { toggle: true, efforts: ['low', 'high', 'max'] }],
    ['deepseek/deepseek-v4.1-flash', 'deepseek', { toggle: true, efforts: ['low', 'high', 'max'] }],
    ['deepseek-reasoner', null, {}],
  ] as const)('内置快照：%s', (model, providerId, spec) => {
    expect(lookupAiCatalogReference(model)).toEqual({
      providerId,
      spec: { reasoning: true, maxOutputTokens: null, ...spec },
    });
  });

  it('内置快照：旧型号可有无归属共识，冲突与代理私有的伪原厂 ID 不猜测', () => {
    expect(lookupAiCatalogReference('qwen3-max')).toEqual({
      providerId: null, spec: { reasoning: false, maxOutputTokens: null },
    });
    expect(lookupAiCatalogReference('claude-sonnet-4-5')).toBeNull();
    expect(lookupAiCatalogReference('qwen/qwen3.5-plus')).toBeNull();
    expect(lookupAiCatalogReference('openai/gpt-5.2-fast')).toBeNull();
  });

  const catalog = createAiCatalog({
    v: 1,
    source: 'https://models.dev/api.json',
    fetchedAt: '2026-12-23T00:00:00.000Z',
    signatures: ['off', 'effort:low,high', 'effort:high,low', 'toggle', 'fixed'],
    providers: [
      { id: 'maker', api: 'https://maker.test/v1', models: { m: [1, 21000], duo: [1, 21000] } },
      { id: 'other', api: 'https://other.test/v1', models: { n: [3, 2000], duo: [3, 2000] } },
      {
        id: 'proxy-a', api: 'https://proxy-a.test/v1', models: {
          'maker/m': [0, 999, 'maker/m'],
          'maker/private': [3, 999, 'maker/m'],
          'vendor/m-private': [3, 999, 'maker/m'],
          'custom/model': [1, 1000],
          shared: [1, 1000],
          conflict: [1, 1000],
          twin: [1, 1000, 'maker/m'],
          'maker/duo': [1, 1000, 'maker/duo'],
        },
      },
      {
        id: 'proxy-b', api: 'https://proxy-b.test/v1', models: {
          twin: [3, 5000, 'other/n'],
          shared: [2, 6000],
          conflict: [4, 7000],
          'other/duo': [3, 1000, 'other/duo'],
        },
      },
    ],
  });

  it('明确前缀取指定实际供应商，canonical 证实原厂时才压过有冲突的代理', () => {
    const original = { providerId: 'maker', spec: { reasoning: true, efforts: ['low', 'high'], maxOutputTokens: null } };
    expect(lookupAiCatalogReference('m', catalog)).toEqual(original);
    expect(lookupAiCatalogReference('maker/m', catalog)).toEqual(original);
    expect(lookupAiCatalogReference('proxy-a/maker/m', catalog)).toEqual({
      providerId: 'proxy-a', spec: { reasoning: false, maxOutputTokens: null },
    });
    expect(lookupAiCatalogReference('other/n', catalog)).toEqual({
      providerId: 'other', spec: { reasoning: true, toggle: true, maxOutputTokens: null },
    });
    expect(lookupAiCatalogReference('maker/private', catalog)).toBeNull();
    expect(lookupAiCatalogReference('vendor/m-private', catalog)).toEqual({
      providerId: 'proxy-a', spec: { reasoning: true, toggle: true, maxOutputTokens: null },
    });
  });

  it('非明确来源不任选冲突条目，能力一致时不借用单家身份或上限', () => {
    expect(lookupAiCatalogReference('shared', catalog)).toEqual({
      providerId: null, spec: { reasoning: true, efforts: ['low', 'high'], maxOutputTokens: null },
    });
    expect(lookupAiCatalogReference('conflict', catalog)).toBeNull();
    expect(lookupAiCatalogReference('twin', catalog)).toBeNull();
    expect(lookupAiCatalogReference('duo', catalog)).toBeNull();
    expect(lookupAiCatalogReference('unknown/m', catalog)).toBeNull();
    expect(lookupAiCatalogReference('unknown-model', catalog)).toBeNull();
    expect(lookupAiCatalogReference('  ', catalog)).toBeNull();
    expect(lookupAiCatalogReference('custom/model', catalog)).toMatchObject({ providerId: 'proxy-a' });
  });

  it('参考索引按目录实例隔离，不修改精确地址的模型 ID、能力或上限', () => {
    expect(lookupAiCatalogReference('model-alias', buildDemoCatalog())).toEqual({
      providerId: 'demo', spec: { reasoning: true, efforts: ['high'], maxOutputTokens: null },
    });
    expect(lookupAiCatalogReference('m', buildDemoCatalog())).toBeNull();
    expect(lookupAiCatalogReference('m', catalog)?.providerId).toBe('maker');
    expect(catalog.lookup({ baseUrl: 'https://proxy-a.test/v1', model: 'maker/m' })).toEqual({
      status: 'found', providerId: 'proxy-a', modelId: 'maker/m',
      spec: { reasoning: false, maxOutputTokens: 999 },
    });
  });
});

describe('自定义目录驱动思考强度能力与预算', () => {
  const input = {
    protocol: 'openai_chat',
    baseUrl: 'https://api.demo.test/v1',
    model: 'demo-reasoner',
  };

  it('能力选项、标签、归一化与输出上限来自传入目录', () => {
    const catalog = buildDemoCatalog();
    const capability = resolveAiReasoningCapability(input, catalog);
    expect(capability.state).toBe('available');
    expect(capability.options.map((option) => option.value)).toEqual([
      'provider_default',
      'none',
      'low',
      'high',
      'ultra',
    ]);
    expect(capability.options.find((option) => option.value === 'ultra')?.label).toBe('ultra');
    expect(capability.maxOutputTokens).toBe(100000);
    expect(normalizeAiReasoningEffort('ultra', input, catalog)).toBe('ultra');
    // 未收录地址可手动选常用档，但 ultra 只能由实际服务商目录声明。
    expect(resolveAiReasoningCapability(input).state).toBe('unknown_provider');
    expect(normalizeAiReasoningEffort('ultra', input)).toBe('provider_default');
  });

  it('预算解析使用传入目录的档位与输出上限', () => {
    const catalog = buildDemoCatalog();
    const limits = resolveAiGenerationLimits(
      { reasoning_effort: 'ultra', max_tokens_mode: 'auto', timeout_mode: 'auto' },
      1,
      input,
      catalog,
    );
    expect(limits.reasoningEffort).toBe('ultra');
    expect(limits.maxTokens).toBe(24576 + 16384);

    const cappedCatalog = buildDemoCatalog(12000);
    const capped = resolveAiGenerationLimits(
      { reasoning_effort: 'provider_default', max_tokens_mode: 'unlimited', timeout_mode: 'auto' },
      16,
      input,
      cappedCatalog,
    );
    expect(capped.maxTokens).toBe(12000);
    expect(capped.timeoutSeconds).toBe(600);

    const offInput = { protocol: 'openai_chat', baseUrl: 'https://api.demo.test/v1', model: 'demo-off' };
    const off = resolveAiGenerationLimits(
      { reasoning_effort: 'high', max_tokens_mode: 'auto', timeout_mode: 'auto' },
      1,
      offInput,
      catalog,
    );
    expect(off.reasoningEffort).toBe('provider_default');
    expect(off.maxTokens).toBe(8000);
  });
});
