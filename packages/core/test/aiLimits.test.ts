import { describe, expect, it } from 'vitest';
import {
  AI_MAX_TOKENS_LIMIT,
  AI_REASONING_RESERVES,
  AI_REASONING_RESERVE_DEFAULT,
  AI_TIMEOUT_SECONDS_LIMIT,
  DEFAULT_AI_GENERATION_PARAMS,
  aiReasoningReserve,
  normalizeAiGenerationParams,
  resolveAiGenerationLimits,
} from '../src/services/aiLimits.js';
import { resolveAiReasoningCapability } from '../src/services/aiReasoning.js';

describe('AI 生成参数解析', () => {
  it('默认跟随供应商强度，并按行程天数与思考强度动态计算预算', () => {
    expect(normalizeAiGenerationParams()).toEqual(DEFAULT_AI_GENERATION_PARAMS);

    const shortNone = resolveAiGenerationLimits(
      { reasoning_effort: 'none', max_tokens_mode: 'auto' },
      4,
    );
    expect(shortNone.maxTokens).toBe(24576);
    expect(shortNone.timeoutSeconds).toBe(600);
    expect(shortNone.reasoningEffort).toBe('none');

    expect(
      resolveAiGenerationLimits({ reasoning_effort: 'low', max_tokens_mode: 'auto' }, 7).maxTokens,
    ).toBe(32768);
    expect(
      resolveAiGenerationLimits({ reasoning_effort: 'medium', max_tokens_mode: 'auto' }, 8)
        .maxTokens,
    ).toBe(45056);
    expect(
      resolveAiGenerationLimits(
        { reasoning_effort: 'provider_default', max_tokens_mode: 'auto' },
        15,
      ).maxTokens,
    ).toBe(49152);
    expect(
      resolveAiGenerationLimits({ reasoning_effort: 'high', max_tokens_mode: 'auto' }, 16)
        .maxTokens,
    ).toBe(AI_MAX_TOKENS_LIMIT);
  });

  it('支持不限与自定义输出上限，超出内置上限时按上限截断', () => {
    expect(
      resolveAiGenerationLimits({ max_tokens_mode: 'unlimited' }, 30).maxTokens,
    ).toBe(AI_MAX_TOKENS_LIMIT);
    const custom = resolveAiGenerationLimits(
      { max_tokens_mode: 'custom', max_tokens: 20000, timeout_mode: 'custom', timeout_seconds: 240 },
      4,
    );
    expect(custom.maxTokens).toBe(20000);
    expect(custom.timeoutSeconds).toBe(240);
    expect(
      normalizeAiGenerationParams({ max_tokens_mode: 'custom', max_tokens: 20000 }).max_tokens,
    ).toBe(20000);
    expect(
      normalizeAiGenerationParams({ timeout_mode: 'custom', timeout_seconds: 240 }).timeout_seconds,
    ).toBe(240);
  });

  it('自定义档位校验范围，未提供字段沿用已有配置', () => {
    expect(() =>
      normalizeAiGenerationParams({ max_tokens_mode: 'custom', max_tokens: 512 }),
    ).toThrow(/自定义最大输出/);
    expect(() =>
      normalizeAiGenerationParams({ max_tokens_mode: 'custom', max_tokens: 70000 }),
    ).toThrow(/自定义最大输出/);
    expect(() =>
      normalizeAiGenerationParams({ max_tokens_mode: 'custom', max_tokens: 12000.5 }),
    ).toThrow(/自定义最大输出/);
    expect(() =>
      normalizeAiGenerationParams({ timeout_mode: 'custom', timeout_seconds: 5 }),
    ).toThrow(/自定义生成超时/);
    expect(() =>
      normalizeAiGenerationParams({ timeout_mode: 'custom', timeout_seconds: 999 }),
    ).toThrow(/自定义生成超时/);

    const existing = normalizeAiGenerationParams({
      reasoning_effort: 'medium',
      max_tokens_mode: 'custom',
      max_tokens: 20000,
      timeout_mode: 'custom',
      timeout_seconds: 300,
    });
    expect(normalizeAiGenerationParams({ reasoning_effort: 'low' }, existing)).toEqual({
      reasoning_effort: 'low',
      max_tokens_mode: 'custom',
      max_tokens: 20000,
      timeout_mode: 'custom',
      timeout_seconds: 300,
    });
    const autoTimeout = normalizeAiGenerationParams({ timeout_mode: 'unlimited' }, existing);
    expect(autoTimeout.timeout_seconds).toBeNull();
    expect(resolveAiGenerationLimits(autoTimeout, 4).timeoutSeconds).toBe(AI_TIMEOUT_SECONDS_LIMIT);
  });

  it('自动超时随预算增长，并受内置上限约束', () => {
    expect(resolveAiGenerationLimits({ max_tokens_mode: 'custom', max_tokens: 1024 }, 4).timeoutSeconds).toBe(180);
    expect(resolveAiGenerationLimits({ max_tokens_mode: 'custom', max_tokens: 30000 }, 4).timeoutSeconds).toBe(600);
    expect(resolveAiGenerationLimits({ max_tokens_mode: 'custom', max_tokens: 2000 }, 4).timeoutSeconds).toBe(260);
  });

  it('预留表覆盖目录新增档位，未知档位使用默认预留', () => {
    expect(AI_REASONING_RESERVES).toMatchObject({
      none: 0,
      minimal: 4096,
      low: 8192,
      medium: 12288,
      high: 16384,
      xhigh: 24576,
      max: 32768,
    });
    expect(aiReasoningReserve('minimal')).toBe(4096);
    expect(aiReasoningReserve('xhigh')).toBe(24576);
    expect(aiReasoningReserve('max')).toBe(32768);
    expect(aiReasoningReserve('provider_default')).toBe(AI_REASONING_RESERVE_DEFAULT);
    expect(aiReasoningReserve('custom-tier')).toBe(AI_REASONING_RESERVE_DEFAULT);

    const short = resolveAiGenerationLimits({ reasoning_effort: 'max', max_tokens_mode: 'auto' }, 7);
    expect(short.maxTokens).toBe(24576 + 32768);
    const xhigh = resolveAiGenerationLimits({ reasoning_effort: 'xhigh', max_tokens_mode: 'auto' }, 16);
    expect(xhigh.maxTokens).toBe(Math.min(AI_MAX_TOKENS_LIMIT, 49152 + 24576));
  });

  it('提供能力输入时按模型目录输出上限截断，并归一化不支持的档位', () => {
    const groqQwen = {
      protocol: 'openai_chat' as const,
      baseUrl: 'https://api.groq.com/openai/v1',
      model: 'qwen/qwen3.8-27b',
    };
    const capability = resolveAiReasoningCapability(groqQwen);
    expect(capability.maxOutputTokens).toBe(16384);
    expect(
      resolveAiGenerationLimits({ reasoning_effort: 'none', max_tokens_mode: 'auto' }, 4, groqQwen),
    ).toMatchObject({ reasoningEffort: 'none', maxTokens: 16384 });
    expect(
      resolveAiGenerationLimits(
        { reasoning_effort: 'xhigh', max_tokens_mode: 'custom', max_tokens: 30000 },
        4,
        groqQwen,
      ),
    ).toMatchObject({ reasoningEffort: 'provider_default', maxTokens: 16384 });

    const openCodeGo = {
      protocol: 'openai_chat' as const,
      baseUrl: 'https://opencode.ai/inference/go/openai/v1',
      model: 'deepseek-v4.1-flash',
    };
    const max = resolveAiGenerationLimits(
      { reasoning_effort: 'max', max_tokens_mode: 'auto' },
      4,
      openCodeGo,
    );
    expect(max).toMatchObject({ reasoningEffort: 'max', maxTokens: 24576 + 32768 });
    expect(
      resolveAiGenerationLimits({ reasoning_effort: 'none', max_tokens_mode: 'auto' }, 4, openCodeGo),
    ).toMatchObject({ reasoningEffort: 'provider_default', maxTokens: 24576 + 16384 });
  });
});
