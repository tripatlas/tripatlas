/**
 * AI 供应商传输/目录元数据。
 *
 * 目录按 provider id 查询，不在协议层/供应商层按主机名或服务商名称写特判。
 * 这些字段只描述请求头、会话头和模型目录入口，不改变 models.dev 的模型能力规格。
 */
import type { AiProtocol } from '@tripatlas/core/ai';

import { getBundledAiCatalog, lookupAiCatalogModel } from './aiCatalog.js';

/** 根据供应商标识派生稳定会话请求头的规则。 */
export interface AiCatalogSessionHeaderRule {
  /** 发送的请求头名称。 */
  readonly name: string;
  /** 会话值前缀（后接 32 位十六进制摘要）。 */
  readonly prefix: string;
  /** 要求请求路径以此前缀开头。 */
  readonly pathPrefix: string;
}

/** 模型目录响应中每个能力面的识别方式。 */
export interface AiCatalogModelSurface {
  /** 响应中 `api` 对象下对应的能力面键名。 */
  readonly apiKey: string;
  readonly protocol: AiProtocol;
}

/** 供应商专用模型目录入口与响应解析规则。 */
export interface AiCatalogModelCatalogRule {
  /** 使用该目录策略的请求基地址列表。 */
  readonly requestBaseUrls: readonly string[];
  /** 目录列表请求地址。 */
  readonly modelsUrl: string;
  /** 目录列表请求头模板；`{apiKey}` 会替换为当前密钥。 */
  readonly headers?: Readonly<Record<string, string>>;
  /** 能力面基地址必须以此前缀开头。 */
  readonly surfaceBaseUrlPrefix: string;
  /** 能力面列表。 */
  readonly surfaces: readonly AiCatalogModelSurface[];
}

/** 单个目录供应商的传输元数据。 */
export interface AiProviderTransportMetadata {
  /** 追加到生成/测试请求的请求头（不覆盖协议鉴权头）。 */
  readonly requestHeaders?: Readonly<Record<string, string>>;
  /** 派生稳定会话头的规则。 */
  readonly sessionHeader?: AiCatalogSessionHeaderRule;
  /** 专用模型目录入口与解析策略。 */
  readonly modelCatalog?: AiCatalogModelCatalogRule;
}

const AI_PROVIDER_TRANSPORT_METADATA: Readonly<Record<string, AiProviderTransportMetadata>> = {
  opencode: {
    modelCatalog: {
      requestBaseUrls: [
        'https://opencode.ai/inference/openai/v1',
        'https://opencode.ai/inference/anthropic/v1',
        'https://opencode.ai/inference/google/v1beta',
      ],
      modelsUrl: 'https://opencode.ai/inference/v1/models',
      headers: { Authorization: 'Bearer {apiKey}' },
      surfaceBaseUrlPrefix: 'https://opencode.ai/inference/',
      surfaces: [
        { apiKey: 'chat-completions', protocol: 'openai_chat' },
        { apiKey: 'messages', protocol: 'anthropic_messages' },
        { apiKey: 'generate-content', protocol: 'gemini_generate' },
      ],
    },
  },
  'opencode-go': {
    sessionHeader: {
      name: 'x-opencode-session',
      prefix: 'ses_',
      pathPrefix: '/inference/go',
    },
  },
  openrouter: {
    requestHeaders: { 'X-Title': 'TriAtlas Local' },
  },
};

function normalizeMetadataBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

function baseUrlCandidates(value: string): string[] {
  const normalized = normalizeMetadataBaseUrl(value);
  if (!normalized) return [];
  const candidates = [normalized];
  const lower = normalized.toLowerCase();
  for (const suffix of ['/chat/completions', '/messages']) {
    if (lower.endsWith(suffix)) {
      const stripped = normalizeMetadataBaseUrl(normalized.slice(0, -suffix.length));
      if (stripped) candidates.push(stripped);
    }
  }
  return [...new Set(candidates)];
}

/** 按目录 provider id 取供应商传输元数据。 */
export function getAiProviderTransportMetadata(
  providerId: string | null | undefined,
): AiProviderTransportMetadata | null {
  if (!providerId) return null;
  return AI_PROVIDER_TRANSPORT_METADATA[providerId] ?? null;
}

function catalogProviderIdForBaseUrl(candidate: string): string | null {
  for (const provider of getBundledAiCatalog().payload.providers) {
    if (!getAiProviderTransportMetadata(provider.id)) continue;
    const baseUrls = [provider.api, ...(provider.aliases ?? [])];
    if (baseUrls.some((url) => normalizeMetadataBaseUrl(url) === candidate)) {
      return provider.id;
    }
  }
  return null;
}

/**
 * 根据目录匹配解析供应商传输元数据；仅在请求地址属于目录供应商或元数据声明的
 * 目录入口时返回，不对任意主机名套用特例。
 */
export function resolveAiProviderTransportMetadata(input: {
  baseUrl?: string;
  model?: string;
  providerId?: string | null;
}): AiProviderTransportMetadata | null {
  if (input.providerId) return getAiProviderTransportMetadata(input.providerId);
  if (!input.baseUrl) return null;
  for (const candidate of baseUrlCandidates(input.baseUrl)) {
    for (const metadata of Object.values(AI_PROVIDER_TRANSPORT_METADATA)) {
      if (
        metadata.modelCatalog?.requestBaseUrls.some(
          (url) => normalizeMetadataBaseUrl(url) === candidate,
        )
      ) {
        return metadata;
      }
    }
    if (input.model) {
      const lookup = lookupAiCatalogModel(
        { baseUrl: candidate, model: input.model },
        getBundledAiCatalog(),
      );
      if (lookup.status === 'found' || lookup.status === 'unknown_model') {
        const metadata = getAiProviderTransportMetadata(lookup.providerId);
        if (metadata) return metadata;
      }
    }
    const providerId = catalogProviderIdForBaseUrl(candidate);
    if (providerId) {
      const metadata = getAiProviderTransportMetadata(providerId);
      if (metadata) return metadata;
    }
  }
  return null;
}
