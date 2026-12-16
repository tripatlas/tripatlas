/**
 * AI 供应商协议共享规则：请求构造与响应文本提取。
 * 本地核心通过注入传输发送，服务端通过安全出网传输发送；两边使用同一份协议口径。
 */
import type { AiProtocol } from '@tripatlas/shared/ai';

/** 最小协议配置（不含服务地址解析）。 */
export interface AiProtocolConfig {
  protocol: AiProtocol;
  model: string;
  apiKey: string;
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

/** 按协议构造单轮用户提示的生成请求；API Key 只进入鉴权头，不进入 URL。 */
export function buildAiGenerateRequest(
  config: AiProtocolConfig,
  prompt: string,
  options: AiGenerateRequestOptions = {},
): AiProtocolRequest {
  const maxTokens = options.maxTokens ?? 4096;
  const temperature = options.temperature;
  const baseHeaders = { 'Content-Type': 'application/json' };

  if (config.protocol === 'openai_chat') {
    return {
      headers: { ...baseHeaders, Authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify({
        model: config.model,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: maxTokens,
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
    const errorValue = root['error'];
    const errorText =
      typeof errorValue === 'string'
        ? errorValue
        : typeof asRecord(errorValue)?.['message'] === 'string'
          ? String(asRecord(errorValue)?.['message'])
          : undefined;
    if (typeof content === 'string') {
      return {
        text: content,
        ...(errorText ? { error: errorText } : {}),
        ...(first?.['finish_reason'] === 'length' ? { truncated: true } : {}),
      };
    }
    if (Array.isArray(content)) {
      const text = content
        .map((part) => {
          const block = asRecord(part);
          return typeof block?.['text'] === 'string' ? block['text'] : '';
        })
        .join('');
      if (text) return { text };
    }
    if (typeof first?.['text'] === 'string') return { text: first['text'] };
    if (errorText) return { text: '', error: errorText };
    return { text: '', malformed: true };
  }

  if (protocol === 'anthropic_messages') {
    const root = asRecord(json);
    if (!root) return { text: '', malformed: true };
    const content = root['content'];
    const errorValue = root['error'];
    const errorText =
      typeof asRecord(errorValue)?.['message'] === 'string'
        ? String(asRecord(errorValue)?.['message'])
        : undefined;
    if (!Array.isArray(content)) {
      return errorText ? { text: '', error: errorText } : { text: '', malformed: true };
    }
    const text = content
      .map((part) => {
        const block = asRecord(part);
        return block?.['type'] === 'text' && typeof block['text'] === 'string'
          ? block['text']
          : '';
      })
      .join('');
    return text ? { text } : { text: '', ...(errorText ? { error: errorText } : {}) };
  }

  const root = asRecord(json);
  if (!root) return { text: '', malformed: true };
  const candidates = root['candidates'];
  const first = Array.isArray(candidates) ? asRecord(candidates[0]) : null;
  const content = asRecord(first?.['content']);
  const parts = content?.['parts'];
  const errorValue = root['error'];
  const errorText =
    typeof asRecord(errorValue)?.['message'] === 'string'
      ? String(asRecord(errorValue)?.['message'])
      : undefined;
  if (!Array.isArray(parts)) {
    return errorText ? { text: '', error: errorText } : { text: '', malformed: true };
  }
  return {
    text: parts
      .map((part) => {
        const block = asRecord(part);
        return typeof block?.['text'] === 'string' ? block['text'] : '';
      })
      .join(''),
  };
}
