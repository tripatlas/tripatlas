import type { AiProtocol } from '@tripatlas/core/ai';

import type { AiTransport } from '../ports/ai.js';
import {
  buildAiGenerateRequest,
  extractAiProviderText,
  type ExtractedAiProviderText,
} from './aiProtocol.js';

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
  /** 上游结束原因为长度上限，正文可能被截断。 */
  truncated?: boolean;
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

/** Gemini 端点；API Key 由请求头携带，不进入 URL。 */
function buildGeminiUrl(baseUrl: string, model: string): string {
  const base = normalizeBaseUrl(baseUrl);
  const cleanModel = model.replace(/^models\//, '');
  return `${base}/models/${encodeURIComponent(cleanModel)}:generateContent`;
}

function buildProviderUrl(config: AiProviderConfig): string {
  if (config.protocol === 'openai_chat') return buildOpenAiUrl(config.baseUrl);
  if (config.protocol === 'anthropic_messages') return buildAnthropicUrl(config.baseUrl);
  return buildGeminiUrl(config.baseUrl, config.model);
}

function parseProviderResponse(
  protocol: AiProtocol,
  bodyText: string,
): ExtractedAiProviderText {
  try {
    const json: unknown = JSON.parse(bodyText);
    return extractAiProviderText(protocol, json);
  } catch {
    return { text: bodyText };
  }
}

export async function callAiProvider(
  transport: AiTransport,
  config: AiProviderConfig,
  messages: readonly AiChatMessage[],
  options?: {
    maxTokens?: number;
    temperature?: number;
    reasoningEffort?: import('../contracts/ai.js').AiReasoningEffort | null;
  },
): Promise<AiCallResult> {
  const request = buildAiGenerateRequest(
    config,
    messages.map((message) => message.content).join('\n\n'),
    {
      maxTokens: options?.maxTokens ?? 4096,
      temperature: options?.temperature ?? 0.4,
      reasoningEffort: options?.reasoningEffort ?? null,
    },
  );
  const headers = { ...request.headers };
  const url = buildProviderUrl(config);
  if (config.protocol === 'openai_chat' && /openrouter\.ai/i.test(url)) {
    headers['X-Title'] = 'TriAtlas Local';
  }

  const response = await transport.send({
    url,
    method: 'POST',
    headers,
    body: request.body,
  });

  const extracted = parseProviderResponse(config.protocol, response.bodyText);

  if (response.status < 200 || response.status >= 300) {
    const message = extracted.error ?? extracted.text.slice(0, 240);
    throw new AiProviderHttpError(response.status, message || `HTTP ${response.status}`);
  }
  if (extracted.malformed) {
    throw new AiProviderHttpError(
      response.status,
      '模型返回的内容结构无法识别，请检查协议与 Base URL 是否匹配（OpenAI 兼容需支持 /chat/completions）',
    );
  }
  if (extracted.error && !extracted.text) {
    throw new AiProviderHttpError(response.status, extracted.error);
  }
  if (!extracted.text.trim()) {
    throw new AiProviderHttpError(
      response.status,
      extracted.truncated
        ? '模型输出达到长度上限且未返回正文（推理模型可能耗尽输出额度）；请更换模型或提高输出额度后重试'
        : extracted.reasoningOnly
          ? '模型只返回了推理过程，没有给出最终回答；请更换非推理模型或提高输出额度后重试'
          : '模型返回了空内容',
    );
  }
  return {
    status: response.status,
    ok: true,
    text: extracted.text.trim(),
    rawText: response.bodyText,
    ...(extracted.truncated ? { truncated: true } : {}),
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
