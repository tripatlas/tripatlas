/**
 * AI 供应商协议共享规则：请求构造与响应文本提取。
 * 本地核心通过注入传输发送，服务端通过安全出网传输发送；两边使用同一份协议口径。
 */
import type { AiProtocol } from '@tripatlas/core/ai';
import { sha256Hex } from '@tripatlas/core/contract';
import type { AiReasoningEffort } from '../contracts/ai.js';
import { isNativeReasoningEffort } from './aiNativeEffort.js';
import { isAiReasoningEffort } from './aiReasoning.js';
import {
  resolveAiProviderTransportMetadata,
  type AiCatalogSessionHeaderRule,
} from './aiProviderMetadata.js';

/** 最小协议配置（不含服务地址解析）。 */
export interface AiProtocolConfig {
  protocol: AiProtocol;
  model: string;
  apiKey: string;
  /** 可选服务地址，用于目录匹配供应商的传输元数据。 */
  baseUrl?: string;
}

/** 已构造的 JSON 请求（含 Content-Type）。 */
export interface AiProtocolRequest {
  headers: Record<string, string>;
  body: string;
}

/** 对话中的一条消息；稳定指令单独放在 `AiLayeredPrompt.system`。 */
export interface AiPromptMessage {
  role: 'user' | 'assistant';
  content: string;
}

/**
 * 分层提示词：稳定指令放 `system`，按时间顺序的消息放 `messages`。
 * 供应商的前缀缓存从第 0 个 token 起匹配，稳定的 `system` 可以跨请求、跨计划复用。
 */
export interface AiLayeredPrompt {
  system?: string;
  messages: readonly AiPromptMessage[];
}

/** 生成入参：单字符串提示词，或分层提示词。 */
export type AiPromptInput = string | AiLayeredPrompt;

/** 把分层提示词扁平化为单字符串（供本地调用与外部复制路径使用）。 */
export function flattenAiPrompt(prompt: AiPromptInput): string {
  if (typeof prompt === 'string') return prompt;
  return [prompt.system, ...prompt.messages.map((message) => message.content)]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join('\n\n');
}

function layeredOf(prompt: AiPromptInput): AiLayeredPrompt {
  return typeof prompt === 'string' ? { messages: [{ role: 'user', content: prompt }] } : prompt;
}

/** 构造请求的选项。 */
export interface AiGenerateRequestOptions {
  maxTokens?: number;
  /** 仅 Gemini 生成路径开启 JSON 输出约束。 */
  jsonMode?: boolean;
  /** 可选采样温度；未提供或显式设置原生思考强度时不下发。 */
  temperature?: number;
  /** 思考强度；provider_default / 未提供时不额外下发，遵循模型供应商默认。 */
  reasoningEffort?: AiReasoningEffort | null;
  /** 仅 OpenAI 兼容协议：请求流式 SSE 响应。 */
  stream?: boolean;
  /** 仅 OpenAI 兼容流式请求：下发 `stream_options.include_usage` 以拿到 usage（含缓存命中）。默认 true。 */
  includeStreamUsage?: boolean;
  /** 结构化输出：OpenAI 兼容 response_format / Gemini responseSchema。 */
  jsonSchema?: { name: string; schema: Record<string, unknown>; strict?: boolean };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * 按目录传输元数据派生稳定会话头：由地址 / 模型 / 密钥派生不透明会话 id，
 * 既不暴露密钥又在同一配置下保持稳定。
 */
function sessionIdFromRule(
  config: AiProtocolConfig,
  rule: AiCatalogSessionHeaderRule | undefined,
): string | undefined {
  if (!rule || !config.baseUrl) return undefined;
  let url: URL;
  try {
    url = new URL(config.baseUrl);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:') return undefined;
  const path = url.pathname.replace(/\/+$/, '');
  if (!path.startsWith(rule.pathPrefix)) return undefined;
  const digest = sha256Hex(`${url.origin}${path}\n${config.model}\n${config.apiKey}`);
  return `${rule.prefix}${digest.slice(0, 32)}`;
}

/**
 * 按协议构造生成请求；API Key 只进入鉴权头，不进入 URL。
 * 字符串入参保持单条 user 消息；分层入参把 system 放到协议对应的稳定前缀位置
 * （OpenAI system 消息 / Anthropic 带缓存断点的 system 块 / Gemini systemInstruction）。
 */
export function buildAiGenerateRequest(
  config: AiProtocolConfig,
  prompt: AiPromptInput,
  options: AiGenerateRequestOptions = {},
): AiProtocolRequest {
  const maxTokens = options.maxTokens ?? 4096;
  const temperature = options.temperature;
  const metadata = resolveAiProviderTransportMetadata({
    baseUrl: config.baseUrl,
    model: config.model,
  });
  const sessionId = sessionIdFromRule(config, metadata?.sessionHeader);
  const baseHeaders: Record<string, string> = {
    ...(metadata?.requestHeaders ?? {}),
    'Content-Type': 'application/json',
    ...(sessionId && metadata?.sessionHeader ? { [metadata.sessionHeader.name]: sessionId } : {}),
  };
  const layered = layeredOf(prompt);
  const system = layered.system && layered.system.trim() ? layered.system : undefined;
  const messages = layered.messages.map((message) => ({
    role: message.role,
    content: message.content,
  }));
  const candidateReasoning =
    typeof options.reasoningEffort === 'string'
      ? options.reasoningEffort.trim().toLowerCase()
      : '';
  const reasoningEffort =
    candidateReasoning !== 'provider_default' && isAiReasoningEffort(candidateReasoning)
      ? candidateReasoning
      : undefined;

  if (config.protocol === 'openai_chat') {
    // OpenAI 兼容协议只做语法校验并原样下发：档位是否受当前模型支持由模型目录在配置保存与
    // 生成预算解析时判定，避免目录在线更新后的新档位在请求构造阶段被旧内置目录丢弃。
    const stream = options.stream === true;
    const includeStreamUsage = stream && options.includeStreamUsage !== false;
    return {
      headers: {
        ...baseHeaders,
        ...(stream ? { Accept: 'text/event-stream' } : {}),
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model: config.model,
        messages: [...(system ? [{ role: 'system', content: system }] : []), ...messages],
        max_tokens: maxTokens,
        ...(stream ? { stream: true } : {}),
        ...(includeStreamUsage ? { stream_options: { include_usage: true } } : {}),
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
        ...(temperature !== undefined ? { temperature } : {}),
        ...(options.jsonSchema
          ? {
              response_format: {
                type: 'json_schema',
                json_schema: {
                  name: options.jsonSchema.name,
                  strict: options.jsonSchema.strict ?? false,
                  schema: options.jsonSchema.schema,
                },
              },
            }
          : {}),
      }),
    };
  }
  // 这里只检查原生协议可表达的档位；调用方负责按当前目录确认模型支持。
  const nativeEffort = reasoningEffort && isNativeReasoningEffort(config.protocol, reasoningEffort)
    ? reasoningEffort
    : undefined;
  const nativeSampling = !nativeEffort && temperature !== undefined ? { temperature } : {};
  if (config.protocol === 'anthropic_messages') {
    const thinkingOptions = nativeEffort === 'none'
      ? { thinking: { type: 'disabled' } }
      : nativeEffort
        ? { output_config: { effort: nativeEffort } }
        : {};
    return {
      headers: {
        ...baseHeaders,
        'x-api-key': config.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: config.model,
        max_tokens: maxTokens,
        // 只在跨请求稳定的 system 块上写缓存；按请求变化的 user 内容不付缓存写入溢价。
        ...(system
          ? { system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }] }
          : {}),
        messages,
        ...nativeSampling,
        ...thinkingOptions,
      }),
    };
  }
  // Gemini 的 none 表示显式关闭预算，不等于最低强度 MINIMAL。
  const thinkingConfig = nativeEffort === 'none'
    ? { thinkingBudget: 0 }
    : nativeEffort
      ? { thinkingLevel: nativeEffort.toUpperCase() }
      : undefined;
  return {
    headers: { ...baseHeaders, 'x-goog-api-key': config.apiKey },
    body: JSON.stringify({
      ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      contents: messages.map((message) => ({
        role: message.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: message.content }],
      })),
      generationConfig: {
        maxOutputTokens: maxTokens,
        ...(options.jsonSchema
          ? { responseMimeType: 'application/json', responseSchema: options.jsonSchema.schema }
          : options.jsonMode
            ? { responseMimeType: 'application/json' }
            : {}),
        ...nativeSampling,
        ...(thinkingConfig ? { thinkingConfig } : {}),
      },
    }),
  };
}

/** 供应商返回的 token 用量（用于成本核算与参数调优）。 */
export interface AiProviderUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  reasoningTokens?: number;
  /** 命中供应商前缀缓存的输入 token。 */
  cachedTokens?: number;
  /** 写入供应商缓存的输入 token（如 Anthropic cache_creation_input_tokens）。 */
  cacheWriteTokens?: number;
  /** 未命中缓存的输入 token（如 DeepSeek prompt_cache_miss_tokens）。 */
  cacheMissTokens?: number;
}

function nonNegNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function extractUsageFromRoot(protocol: AiProtocol, root: Record<string, unknown>): AiProviderUsage | undefined {
  if (protocol === 'anthropic_messages') {
    const usage = asRecord(root['usage']);
    if (!usage) return undefined;
    const input = nonNegNumber(usage['input_tokens']);
    const output = nonNegNumber(usage['output_tokens']);
    const cacheRead = nonNegNumber(usage['cache_read_input_tokens']);
    const cacheWrite = nonNegNumber(usage['cache_creation_input_tokens']);
    const hasPrompt = input !== undefined || cacheRead !== undefined || cacheWrite !== undefined;
    if (!hasPrompt && output === undefined) return undefined;
    // Anthropic 的 input_tokens 不含缓存读写，promptTokens 统一为三者之和。
    const prompt = hasPrompt ? (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0) : undefined;
    return {
      ...(prompt !== undefined ? { promptTokens: prompt } : {}),
      ...(output !== undefined ? { completionTokens: output } : {}),
      ...(prompt !== undefined && output !== undefined ? { totalTokens: prompt + output } : {}),
      ...(cacheRead !== undefined ? { cachedTokens: cacheRead } : {}),
      ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
    };
  }
  if (protocol === 'gemini_generate') {
    const usage = asRecord(root['usageMetadata']);
    if (!usage) return undefined;
    const prompt = nonNegNumber(usage['promptTokenCount']);
    const completion = nonNegNumber(usage['candidatesTokenCount']);
    const total = nonNegNumber(usage['totalTokenCount']);
    const reasoning = nonNegNumber(usage['thoughtsTokenCount']);
    const cached = nonNegNumber(usage['cachedContentTokenCount']);
    if (prompt === undefined && completion === undefined && total === undefined) return undefined;
    return {
      ...(prompt !== undefined ? { promptTokens: prompt } : {}),
      ...(completion !== undefined ? { completionTokens: completion } : {}),
      ...(total !== undefined ? { totalTokens: total } : {}),
      ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
      ...(cached !== undefined ? { cachedTokens: cached } : {}),
    };
  }
  const usage = asRecord(root['usage']);
  if (!usage) return undefined;
  const prompt = nonNegNumber(usage['prompt_tokens']);
  const completion = nonNegNumber(usage['completion_tokens']);
  const total = nonNegNumber(usage['total_tokens']);
  const completionDetails = asRecord(usage['completion_tokens_details']);
  const reasoning = nonNegNumber(completionDetails?.['reasoning_tokens']);
  const promptDetails = asRecord(usage['prompt_tokens_details']);
  const cached =
    nonNegNumber(promptDetails?.['cached_tokens']) ?? nonNegNumber(usage['prompt_cache_hit_tokens']);
  const cacheWrite = nonNegNumber(promptDetails?.['cache_write_tokens']);
  const cacheMiss = nonNegNumber(usage['prompt_cache_miss_tokens']);
  if (prompt === undefined && completion === undefined && total === undefined) return undefined;
  return {
    ...(prompt !== undefined ? { promptTokens: prompt } : {}),
    ...(completion !== undefined ? { completionTokens: completion } : {}),
    ...(total !== undefined ? { totalTokens: total } : {}),
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
    ...(cached !== undefined ? { cachedTokens: cached } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
    ...(cacheMiss !== undefined ? { cacheMissTokens: cacheMiss } : {}),
  };
}

/** 协议响应文本提取结果。 */
export interface ExtractedAiProviderText {
  text: string;
  error?: string;
  truncated?: boolean;
  /** 只返回了推理 / 思考内容，没有最终正文。 */
  reasoningOnly?: boolean;
  /** 响应结构不符合协议约定（调用方映射为 AI_BAD_RESPONSE）。 */
  malformed?: boolean;
  /** token 用量（若供应商返回）。 */
  usage?: AiProviderUsage;
}

/** 从各协议响应 JSON 提取文本；不抛错，由调用方映射错误模型。 */
export function extractAiProviderText(
  protocol: AiProtocol,
  json: unknown,
): ExtractedAiProviderText {
  const extracted = extractAiProviderTextCore(protocol, json);
  const root = asRecord(json);
  const usage = root ? extractUsageFromRoot(protocol, root) : undefined;
  return usage ? { ...extracted, usage } : extracted;
}

function extractAiProviderTextCore(
  protocol: AiProtocol,
  json: unknown,
): ExtractedAiProviderText {
  if (protocol === 'openai_chat') {
    const root = asRecord(json);
    if (!root) return { text: '', malformed: true };
    const choices = root['choices'];
    const first = Array.isArray(choices) ? asRecord(choices[0]) : null;
    const message = asRecord(first?.['message']);
    const content = message?.['content'];
    const finishReason = typeof first?.['finish_reason'] === 'string' ? first['finish_reason'] : undefined;
    const truncated = finishReason === 'length';
    const errorValue = root['error'];
    const errorText =
      typeof errorValue === 'string'
        ? errorValue
        : typeof asRecord(errorValue)?.['message'] === 'string'
          ? String(asRecord(errorValue)?.['message'])
          : undefined;
    const reasoningText =
      typeof message?.['reasoning_content'] === 'string'
        ? message['reasoning_content']
        : typeof message?.['reasoning'] === 'string'
          ? message['reasoning']
          : '';
    const refusalText = typeof message?.['refusal'] === 'string' ? message['refusal'] : '';
    if (typeof content === 'string') {
      return {
        text: content,
        ...(errorText ? { error: errorText } : {}),
        ...(truncated ? { truncated: true } : {}),
      };
    }
    if (Array.isArray(content)) {
      let text = '';
      let sawReasoning = false;
      for (const part of content) {
        const block = asRecord(part);
        if (!block) continue;
        const type = block['type'];
        if (type === 'reasoning' || type === 'thinking' || type === 'reasoning_text') {
          sawReasoning = true;
          continue;
        }
        if (typeof block['text'] === 'string') text += block['text'];
      }
      if (text) {
        return {
          text,
          ...(errorText ? { error: errorText } : {}),
          ...(truncated ? { truncated: true } : {}),
        };
      }
      if (truncated) {
        return { text: '', truncated: true, ...(errorText ? { error: errorText } : {}) };
      }
      if (sawReasoning || reasoningText) {
        return { text: '', reasoningOnly: true, ...(errorText ? { error: errorText } : {}) };
      }
      if (errorText) return { text: '', error: errorText };
      return { text: '', malformed: true };
    }
    if (typeof first?.['text'] === 'string') {
      return { text: first['text'], ...(truncated ? { truncated: true } : {}) };
    }
    if (truncated) {
      return { text: '', truncated: true, ...(errorText ? { error: errorText } : {}) };
    }
    if (refusalText) return { text: '', error: `模型拒绝回答：${refusalText}` };
    if (reasoningText) {
      return { text: '', reasoningOnly: true, ...(errorText ? { error: errorText } : {}) };
    }
    if (errorText) return { text: '', error: errorText };
    return { text: '', malformed: true };
  }

  if (protocol === 'anthropic_messages') {
    const root = asRecord(json);
    if (!root) return { text: '', malformed: true };
    const content = root['content'];
    const stopReason = typeof root['stop_reason'] === 'string' ? root['stop_reason'] : undefined;
    const truncated = stopReason === 'max_tokens';
    const errorValue = root['error'];
    const errorText =
      typeof asRecord(errorValue)?.['message'] === 'string'
        ? String(asRecord(errorValue)?.['message'])
        : undefined;
    if (!Array.isArray(content)) {
      return errorText ? { text: '', error: errorText } : { text: '', malformed: true };
    }
    let text = '';
    let sawReasoning = false;
    for (const part of content) {
      const block = asRecord(part);
      if (!block) continue;
      if (block['type'] === 'text' && typeof block['text'] === 'string') {
        text += block['text'];
      } else if (block['type'] === 'thinking' || block['type'] === 'reasoning') {
        sawReasoning = true;
      }
    }
    if (text) return { text, ...(truncated ? { truncated: true } : {}) };
    if (truncated) {
      return { text: '', truncated: true, ...(errorText ? { error: errorText } : {}) };
    }
    if (sawReasoning) {
      return { text: '', reasoningOnly: true, ...(errorText ? { error: errorText } : {}) };
    }
    return { text: '', ...(errorText ? { error: errorText } : {}) };
  }

  const root = asRecord(json);
  if (!root) return { text: '', malformed: true };
  const candidates = root['candidates'];
  const first = Array.isArray(candidates) ? asRecord(candidates[0]) : null;
  const content = asRecord(first?.['content']);
  const parts = content?.['parts'];
  const finishReason = typeof first?.['finishReason'] === 'string' ? first['finishReason'] : undefined;
  const truncated = finishReason === 'MAX_TOKENS';
  const errorValue = root['error'];
  const errorText =
    typeof asRecord(errorValue)?.['message'] === 'string'
      ? String(asRecord(errorValue)?.['message'])
      : undefined;
  const promptFeedback = asRecord(root['promptFeedback']);
  const blockReason =
    typeof promptFeedback?.['blockReason'] === 'string' ? promptFeedback['blockReason'] : undefined;
  if (!Array.isArray(parts)) {
    if (errorText) return { text: '', error: errorText };
    if (blockReason) return { text: '', error: `请求被安全策略拦截（${blockReason}）` };
    return { text: '', malformed: true };
  }
  let text = '';
  let sawReasoning = false;
  for (const part of parts) {
    const block = asRecord(part);
    if (!block) continue;
    if (block['thought'] === true) {
      sawReasoning = true;
      continue;
    }
    if (typeof block['text'] === 'string') text += block['text'];
  }
  if (text) return { text, ...(truncated ? { truncated: true } : {}) };
  if (truncated) return { text: '', truncated: true, ...(errorText ? { error: errorText } : {}) };
  if (sawReasoning) return { text: '', reasoningOnly: true, ...(errorText ? { error: errorText } : {}) };
  return { text: '', ...(errorText ? { error: errorText } : {}) };
}

function errorTextOf(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value;
  const record = asRecord(value);
  if (record && typeof record['message'] === 'string' && record['message'].trim()) {
    return record['message'];
  }
  return undefined;
}

/**
 * 解析 OpenAI 兼容协议的流式 SSE 响应：只累积最终正文（不拼接 reasoning_content），
 * 同时保留 finish_reason=length 截断与错误事件信息。
 */
export function extractOpenAiSseText(bodyText: string): ExtractedAiProviderText {
  let text = '';
  let sawReasoning = false;
  let sawValidChunk = false;
  let sawDone = false;
  let error: string | undefined;
  let refusal: string | undefined;
  let truncated = false;
  let malformedChunk = false;
  let usage: AiProviderUsage | undefined;

  for (const rawLine of bodyText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload) continue;
    if (payload === '[DONE]') {
      sawDone = true;
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      malformedChunk = true;
      continue;
    }
    const root = asRecord(parsed);
    if (!root) {
      malformedChunk = true;
      continue;
    }
    const rootError = errorTextOf(root['error']);
    if (rootError) {
      if (!error) error = rootError;
      continue;
    }
    const frameUsage = extractUsageFromRoot('openai_chat', root);
    if (frameUsage) usage = frameUsage;
    const choices = root['choices'];
    if (!Array.isArray(choices)) {
      // 有些兼容实现会单独发送 usage 帧或心跳帧。
      if (root['usage'] !== undefined || root['object'] === 'chat.completion.chunk') {
        sawValidChunk = true;
      } else {
        malformedChunk = true;
      }
      continue;
    }
    if (choices.length === 0) {
      sawValidChunk = true;
      continue;
    }
    const first = asRecord(choices[0]);
    if (!first) {
      malformedChunk = true;
      continue;
    }
    if (typeof first['finish_reason'] === 'string' && first['finish_reason'] === 'length') {
      truncated = true;
    }
    const delta = asRecord(first['delta']) ?? asRecord(first['message']);
    if (delta) {
      sawValidChunk = true;
      const content = delta['content'];
      if (typeof content === 'string') {
        text += content;
      } else if (Array.isArray(content)) {
        for (const part of content) {
          const block = asRecord(part);
          if (!block) continue;
          const type = block['type'];
          if (type === 'reasoning' || type === 'thinking' || type === 'reasoning_text') {
            sawReasoning = true;
            continue;
          }
          if (typeof block['text'] === 'string') text += block['text'];
        }
      }
      const reasoning =
        typeof delta['reasoning_content'] === 'string'
          ? delta['reasoning_content']
          : typeof delta['reasoning'] === 'string'
            ? delta['reasoning']
            : '';
      if (reasoning) sawReasoning = true;
      if (typeof delta['refusal'] === 'string' && delta['refusal']) refusal = delta['refusal'];
      continue;
    }
    if (typeof first['text'] === 'string') {
      sawValidChunk = true;
      text += first['text'];
      continue;
    }
    if (typeof first['finish_reason'] === 'string') {
      sawValidChunk = true;
      continue;
    }
    malformedChunk = true;
  }

  const withUsage = (result: ExtractedAiProviderText): ExtractedAiProviderText =>
    usage ? { ...result, usage } : result;
  if (text) {
    return withUsage({ text, ...(error ? { error } : {}), ...(truncated ? { truncated: true } : {}) });
  }
  if (error) return withUsage({ text: '', error });
  if (truncated) return withUsage({ text: '', truncated: true });
  if (sawReasoning) return withUsage({ text: '', reasoningOnly: true });
  if (refusal) return withUsage({ text: '', error: `模型拒绝回答：${refusal}` });
  if (!sawValidChunk) {
    return withUsage(bodyText.trim() || malformedChunk ? { text: '', malformed: true } : { text: '' });
  }
  if (!sawDone) {
    // 合法 chunk 但没有任何正文：让上层按空响应处理，不误判为协议错误。
    return withUsage({ text: '' });
  }
  return withUsage({ text: '' });
}
