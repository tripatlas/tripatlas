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
    // 内置目录未收录该模型：同一配置在内置目录下只跟随供应商默认。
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
