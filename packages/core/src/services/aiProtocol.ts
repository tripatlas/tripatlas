/**
 * AI 供应商协议共享规则：请求构造与响应文本提取。
 * 本地核心通过注入传输发送，服务端通过安全出网传输发送；两边使用同一份协议口径。
 */
import type { AiProtocol } from '@tripatlas/core/ai';
import { sha256Hex } from '@tripatlas/core/contract';

/** 最小协议配置（不含服务地址解析）。 */
export interface AiProtocolConfig {
  protocol: AiProtocol;
  model: string;
  apiKey: string;
  /** 可选服务地址，用于识别需要稳定会话头的网关（如 OpenCode Go）。 */
  baseUrl?: string;
}

/** 已构造的 JSON 请求（含 Content-Type）。 */
export interface AiProtocolRequest {
  headers: Record<string, string>;
  body: string;
}

/** 构造请求的选项。 */
export interface AiGenerateRequestOptions {
  maxTokens?: number;
  /** 仅 Gemini 生成路径开启 JSON 输出约束。 */
  jsonMode?: boolean;
  /** 可选采样温度；未提供时不下发该字段。 */
  temperature?: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * OpenCode Go 网关要求每次请求携带稳定的会话头（用于路由与缓存）。
 * 由地址 / 模型 / 密钥派生不透明会话 id，既不暴露密钥又在同一配置下保持稳定。
 */
function opencodeSessionId(config: AiProtocolConfig): string | undefined {
  if (!config.baseUrl) return undefined;
  let url: URL;
  try {
    url = new URL(config.baseUrl);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'opencode.ai') return undefined;
  const path = url.pathname.replace(/\/+$/, '');
  if (!path.startsWith('/inference/go')) return undefined;
  const digest = sha256Hex(`${url.origin}${path}\n${config.model}\n${config.apiKey}`);
  return `ses_${digest.slice(0, 32)}`;
}

/** 按协议构造单轮用户提示的生成请求；API Key 只进入鉴权头，不进入 URL。 */
export function buildAiGenerateRequest(
  config: AiProtocolConfig,
  prompt: string,
  options: AiGenerateRequestOptions = {},
): AiProtocolRequest {
  const maxTokens = options.maxTokens ?? 4096;
  const temperature = options.temperature;
  const sessionId = opencodeSessionId(config);
  const baseHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(sessionId ? { 'x-opencode-session': sessionId } : {}),
  };

  if (config.protocol === 'openai_chat') {
    const model = config.model.trim().toLowerCase();
    const reasoningModel =
      model.startsWith('deepseek-v4') ||
      model.startsWith('deepseek-reasoner') ||
      model.startsWith('deepseek-r1');
    const goReasoningModel = Boolean(sessionId && reasoningModel);
    return {
      headers: { ...baseHeaders, Authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify({
        model: config.model,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: goReasoningModel ? Math.max(maxTokens, 16384) : maxTokens,
        // OpenCode Go 的 DeepSeek 推理模型默认开启思考，JSON 生成容易被推理耗尽输出额度；
        // 关闭思考并保留更宽的正文额度，避免只返回推理或正文被截断。
        ...(goReasoningModel ? { reasoning_effort: 'none' } : {}),
        ...(temperature !== undefined ? { temperature } : {}),
      }),
    };
  }
  if (config.protocol === 'anthropic_messages') {
    return {
      headers: {
        ...baseHeaders,
        'x-api-key': config.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: config.model,
        max_tokens: maxTokens,
        messages: [{ role: 'user', content: prompt }],
        ...(temperature !== undefined ? { temperature } : {}),
      }),
    };
  }
  return {
    headers: { ...baseHeaders, 'x-goog-api-key': config.apiKey },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        maxOutputTokens: maxTokens,
        ...(options.jsonMode ? { responseMimeType: 'application/json' } : {}),
        ...(temperature !== undefined ? { temperature } : {}),
      },
    }),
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
}

/** 从各协议响应 JSON 提取文本；不抛错，由调用方映射错误模型。 */
export function extractAiProviderText(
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
