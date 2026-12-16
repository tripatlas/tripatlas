import type { AiProtocol } from '@tripatlas/shared/ai';

import type { AiTransport } from '../ports/ai.js';

export interface AiProviderConfig {
  protocol: AiProtocol;
  baseUrl: string;
  model: string;
  apiKey: string;
}

export interface AiChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface AiCallResult {
  status: number;
  ok: boolean;
  text: string;
  rawText: string;
}

export function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '');
}

function buildOpenAiUrl(baseUrl: string): string {
  const base = normalizeBaseUrl(baseUrl);
  if (/\/chat\/completions$/i.test(base)) return base;
  return `${base}/chat/completions`;
}

function buildAnthropicUrl(baseUrl: string): string {
  const base = normalizeBaseUrl(baseUrl);
  if (/\/messages$/i.test(base)) return base;
  return `${base}/messages`;
}

function buildGeminiUrl(baseUrl: string, model: string, apiKey: string): string {
  const base = normalizeBaseUrl(baseUrl);
  const cleanModel = model.replace(/^models\//, '');
  const separator = base.includes('?') ? '&' : '?';
  return `${base}/models/${encodeURIComponent(cleanModel)}:generateContent${separator}key=${encodeURIComponent(apiKey)}`;
}

interface ExtractedAiText {
  text: string;
  error?: string;
  truncated?: boolean;
}

function extractOpenAiText(raw: string): ExtractedAiText {
  try {
    const json = JSON.parse(raw) as {
      choices?: Array<{ message?: { content?: string | null }; finish_reason?: string }>;
      error?: { message?: string } | string;
    };
    const choice = json.choices?.[0];
    const content = choice?.message?.content;
    if (typeof content === 'string' && content.length > 0) return { text: content };
    const err = typeof json.error === 'string' ? json.error : json.error?.message;
    return {
      text: typeof content === 'string' ? content : '',
      ...(err ? { error: err } : {}),
      ...(choice?.finish_reason === 'length' ? { truncated: true } : {}),
    };
  } catch {
    return { text: raw };
  }
}

function extractAnthropicText(raw: string): { text: string; error?: string } {
  try {
    const json = JSON.parse(raw) as {
      content?: Array<{ type?: string; text?: string }>;
      error?: { message?: string };
    };
    const text = (json.content ?? [])
      .filter((item) => item.type === 'text' || typeof item.text === 'string')
      .map((item) => item.text ?? '')
      .join('');
    return { text, ...(json.error?.message ? { error: json.error.message } : {}) };
  } catch {
    return { text: raw };
  }
}

function extractGeminiText(raw: string): { text: string; error?: string } {
  try {
    const json = JSON.parse(raw) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      error?: { message?: string };
    };
    const text = (json.candidates?.[0]?.content?.parts ?? [])
      .map((part) => part.text ?? '')
      .join('');
    return { text, ...(json.error?.message ? { error: json.error.message } : {}) };
  } catch {
    return { text: raw };
  }
}

export async function callAiProvider(
  transport: AiTransport,
  config: AiProviderConfig,
  messages: readonly AiChatMessage[],
  options?: { maxTokens?: number; temperature?: number },
): Promise<AiCallResult> {
  const maxTokens = options?.maxTokens ?? 4096;
  const temperature = options?.temperature ?? 0.4;

  let url: string;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  let body: Record<string, unknown>;

  if (config.protocol === 'openai_chat') {
    url = buildOpenAiUrl(config.baseUrl);
    headers.Authorization = `Bearer ${config.apiKey}`;
    if (/openrouter\.ai/i.test(url)) headers['X-Title'] = 'TriAtlas Local';
    body = { model: config.model, messages, max_tokens: maxTokens, temperature };
  } else if (config.protocol === 'anthropic_messages') {
    url = buildAnthropicUrl(config.baseUrl);
    headers['x-api-key'] = config.apiKey;
    headers['anthropic-version'] = '2023-06-01';
    body = { model: config.model, messages, max_tokens: maxTokens, temperature };
  } else {
    url = buildGeminiUrl(config.baseUrl, config.model, config.apiKey);
    body = {
      contents: messages.map((message) => ({
        role: message.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: message.content }],
      })),
      generationConfig: { maxOutputTokens: maxTokens, temperature },
    };
  }

  const response = await transport.send({
    url,
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });

  let extracted: ExtractedAiText;
  if (config.protocol === 'openai_chat') extracted = extractOpenAiText(response.bodyText);
  else if (config.protocol === 'anthropic_messages') extracted = extractAnthropicText(response.bodyText);
  else extracted = extractGeminiText(response.bodyText);

  if (response.status < 200 || response.status >= 300) {
    const message = extracted.error ?? extracted.text.slice(0, 240);
    throw new AiProviderHttpError(response.status, message || `HTTP ${response.status}`);
  }
  if (extracted.error && !extracted.text) {
    throw new AiProviderHttpError(response.status, extracted.error);
  }
  if (!extracted.text.trim()) {
    throw new AiProviderHttpError(
      response.status,
      extracted.truncated
        ? '模型输出达到长度上限且未返回正文（推理模型可能耗尽输出额度）；请更换模型或提高输出额度后重试'
        : '模型返回了空内容',
    );
  }
  return {
    status: response.status,
    ok: true,
    text: extracted.text.trim(),
    rawText: response.bodyText,
  };
}

export class AiProviderHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'AiProviderHttpError';
    this.status = status;
  }
}
