import type {
  AiGenerationConfigInput,
  AiGenerationParams,
  AiMaxTokensMode,
  AiReasoningEffort,
  AiTimeoutMode,
} from '../contracts/ai.js';
import {
  normalizeAiReasoningEffort,
  type AiReasoningCapabilityInput,
} from './aiReasoning.js';

/** 内置上限：max_tokens 计入思考与正文输出，不包含输入提示词。 */
export const AI_MAX_TOKENS_LIMIT = 65_536;
export const AI_MAX_TOKENS_MIN = 1_024;
export const AI_TIMEOUT_SECONDS_LIMIT = 600;
export const AI_TIMEOUT_SECONDS_MIN = 15;

const AUTO_BASE_TOKENS_SHORT = 24_576;
const AUTO_BASE_TOKENS_MEDIUM = 32_768;
const AUTO_BASE_TOKENS_LONG = 49_152;
const REASONING_RESERVE_LOW = 8_192;
const REASONING_RESERVE_MEDIUM = 12_288;
const REASONING_RESERVE_HIGH = 16_384;

export const DEFAULT_AI_GENERATION_PARAMS: AiGenerationParams = {
  reasoning_effort: 'provider_default',
  max_tokens_mode: 'auto',
  max_tokens: null,
  timeout_mode: 'auto',
  timeout_seconds: null,
};

const REASONING_EFFORTS: readonly AiReasoningEffort[] = [
  'provider_default',
  'none',
  'low',
  'medium',
  'high',
];
const MAX_TOKENS_MODES: readonly AiMaxTokensMode[] = ['auto', 'unlimited', 'custom'];
const TIMEOUT_MODES: readonly AiTimeoutMode[] = ['auto', 'unlimited', 'custom'];

export function isAiReasoningEffort(value: unknown): value is AiReasoningEffort {
  return typeof value === 'string' && (REASONING_EFFORTS as readonly string[]).includes(value);
}

export function isAiMaxTokensMode(value: unknown): value is AiMaxTokensMode {
  return typeof value === 'string' && (MAX_TOKENS_MODES as readonly string[]).includes(value);
}

export function isAiTimeoutMode(value: unknown): value is AiTimeoutMode {
  return typeof value === 'string' && (TIMEOUT_MODES as readonly string[]).includes(value);
}

function isValidCustomMaxTokens(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= AI_MAX_TOKENS_MIN &&
    value <= AI_MAX_TOKENS_LIMIT
  );
}

function isValidCustomTimeout(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= AI_TIMEOUT_SECONDS_MIN &&
    value <= AI_TIMEOUT_SECONDS_LIMIT
  );
}

/**
 * 归一化生成参数：未提供的字段沿用 fallback（已有配置）或默认值。
 * 自定义档位必须给出有效数值，避免把非法预算带入运行期。
 */
export function normalizeAiGenerationParams(
  input?: AiGenerationConfigInput | null,
  fallback?: Partial<AiGenerationParams> | null,
): AiGenerationParams {
  const base: AiGenerationParams = {
    reasoning_effort: isAiReasoningEffort(fallback?.reasoning_effort)
      ? fallback.reasoning_effort
      : DEFAULT_AI_GENERATION_PARAMS.reasoning_effort,
    max_tokens_mode: isAiMaxTokensMode(fallback?.max_tokens_mode)
      ? fallback.max_tokens_mode
      : DEFAULT_AI_GENERATION_PARAMS.max_tokens_mode,
    max_tokens: isValidCustomMaxTokens(fallback?.max_tokens) ? fallback.max_tokens : null,
    timeout_mode: isAiTimeoutMode(fallback?.timeout_mode)
      ? fallback.timeout_mode
      : DEFAULT_AI_GENERATION_PARAMS.timeout_mode,
    timeout_seconds: isValidCustomTimeout(fallback?.timeout_seconds) ? fallback.timeout_seconds : null,
  };

  const reasoningEffort = input?.reasoning_effort ?? base.reasoning_effort;
  if (!isAiReasoningEffort(reasoningEffort)) {
    throw new Error('思考强度选项无效。');
  }
  const maxTokensMode = input?.max_tokens_mode ?? base.max_tokens_mode;
  if (!isAiMaxTokensMode(maxTokensMode)) {
    throw new Error('最大输出模式选项无效。');
  }
  let maxTokens: number | null = null;
  if (maxTokensMode === 'custom') {
    const candidate =
      input?.max_tokens !== undefined && input?.max_tokens !== null
        ? input.max_tokens
        : base.max_tokens_mode === 'custom'
          ? base.max_tokens
          : null;
    if (!isValidCustomMaxTokens(candidate)) {
      throw new Error(
        `自定义最大输出需填写 ${AI_MAX_TOKENS_MIN}–${AI_MAX_TOKENS_LIMIT} 之间的整数。`,
      );
    }
    maxTokens = candidate;
  }
  const timeoutMode = input?.timeout_mode ?? base.timeout_mode;
  if (!isAiTimeoutMode(timeoutMode)) {
    throw new Error('生成超时模式选项无效。');
  }
  let timeoutSeconds: number | null = null;
  if (timeoutMode === 'custom') {
    const candidate =
      input?.timeout_seconds !== undefined && input?.timeout_seconds !== null
        ? input.timeout_seconds
        : base.timeout_mode === 'custom'
          ? base.timeout_seconds
          : null;
    if (!isValidCustomTimeout(candidate)) {
      throw new Error(
        `自定义生成超时需填写 ${AI_TIMEOUT_SECONDS_MIN}–${AI_TIMEOUT_SECONDS_LIMIT} 之间的整数秒。`,
      );
    }
    timeoutSeconds = candidate;
  }

  return {
    reasoning_effort: reasoningEffort,
    max_tokens_mode: maxTokensMode,
    max_tokens: maxTokens,
    timeout_mode: timeoutMode,
    timeout_seconds: timeoutSeconds,
  };
}

function reasoningReserve(effort: AiReasoningEffort): number {
  switch (effort) {
    case 'none':
      return 0;
    case 'low':
      return REASONING_RESERVE_LOW;
    case 'medium':
      return REASONING_RESERVE_MEDIUM;
    case 'high':
    case 'provider_default':
      return REASONING_RESERVE_HIGH;
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export interface ResolvedAiGenerationLimits {
  /** 下发给模型的最大输出 tokens（含思考与正文）。 */
  maxTokens: number;
  /** 单次生成请求的超时时间（秒）。 */
  timeoutSeconds: number;
  /** 需要在请求中显式下发的思考强度；provider_default 时不额外下发。 */
  reasoningEffort: AiReasoningEffort;
}

/** 结合行程天数与生成参数，解析本次生成实际使用的输出预算和超时。 */
export function resolveAiGenerationLimits(
  params: Partial<AiGenerationParams> | null | undefined,
  days: number,
  capability?: AiReasoningCapabilityInput,
): ResolvedAiGenerationLimits {
  const normalized = normalizeAiGenerationParams(null, params);
  if (capability) {
    normalized.reasoning_effort = normalizeAiReasoningEffort(normalized.reasoning_effort, capability);
  }
  const dayCount = Number.isFinite(days) && days > 0 ? Math.ceil(days) : 1;
  const baseBudget =
    dayCount <= 7
      ? AUTO_BASE_TOKENS_SHORT
      : dayCount <= 15
        ? AUTO_BASE_TOKENS_MEDIUM
        : AUTO_BASE_TOKENS_LONG;
  let maxTokens: number;
  if (normalized.max_tokens_mode === 'unlimited') {
    maxTokens = AI_MAX_TOKENS_LIMIT;
  } else if (normalized.max_tokens_mode === 'custom' && normalized.max_tokens !== null) {
    maxTokens = clamp(normalized.max_tokens, AI_MAX_TOKENS_MIN, AI_MAX_TOKENS_LIMIT);
  } else {
    maxTokens = Math.min(
      AI_MAX_TOKENS_LIMIT,
      baseBudget + reasoningReserve(normalized.reasoning_effort),
    );
  }
  let timeoutSeconds: number;
  if (normalized.timeout_mode === 'unlimited') {
    timeoutSeconds = AI_TIMEOUT_SECONDS_LIMIT;
  } else if (normalized.timeout_mode === 'custom' && normalized.timeout_seconds !== null) {
    timeoutSeconds = clamp(
      normalized.timeout_seconds,
      AI_TIMEOUT_SECONDS_MIN,
      AI_TIMEOUT_SECONDS_LIMIT,
    );
  } else {
    timeoutSeconds = clamp(60 + Math.ceil(maxTokens / 10), 180, AI_TIMEOUT_SECONDS_LIMIT);
  }
  return { maxTokens, timeoutSeconds, reasoningEffort: normalized.reasoning_effort };
}
